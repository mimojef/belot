// Домино — админ изглед САМО ЗА ЧЕТЕНЕ на активните мачове и чакащите маси (Етап 9А, раздел 53 на docs/domino-architecture.md; ред „8 Админ“ от плана: „изглед на активните мачове“).
//
// Принципи:
//   • Само публични данни: профили, места, статус и управление (човек/бот), точки, номер на рунда, чий е ходът, условията на масата. НИКОГА ръце, купчина, семе или вътрешно състояние — изгледът се строи от
//     ОБЩИЯ публичен изглед на runtime (`getDelivery` за непознат наблюдател → един и същ публичен изглед за всички, R5), а не от копието на авторитетното състояние.
//   • Без действия: няма команда, която променя мач, участник или пари (в Домино няма админ уреждане на мачове — раздел 27.1); изгледът не отваря транзакция и не пише.
//   • Ограничен: най-много `DOMINO_ADMIN_MATCH_LIMIT` мача и `DOMINO_ADMIN_TABLE_LIMIT` маси на отговор (`truncated` показва, че има още) — защита от скъпа заявка при голям брой мачове.
//   • Недостъпно хранилище ≠ „няма мачове“: отговорът носи `available: false` (администраторът не бива да счита празния списък за доказателство).
// Модулът познава само структурни портове (не импортира хранилището и runtime) — като останалите модули на свързването.

import type { DominoWaitingRoom } from '../tables/dominoWaitingRoomsStore.js'

export const DOMINO_ADMIN_MATCH_LIMIT = 200
export const DOMINO_ADMIN_TABLE_LIMIT = 200

export type DominoAdminMatchPlayer = {
  profileId: string
  seat: number
  /** Статус на участника в трайното хранилище ('active' | 'leaving' | 'eliminated'). */
  status: string
  /** Управление в runtime ('human' | 'bot'); null — мачът не е в runtime (възстановява се/недостъпен). */
  control: string | null
  score: number | null
}

export type DominoAdminMatch = {
  matchId: string
  tableId: string
  creatorProfileId: string
  entryFee: number
  capacity: 2 | 4
  turnSeconds: number
  targetScore: number
  startedAt: number
  /** 'active' — в runtime; 'recovering' — в хранилището, още не е в runtime (рестарт/възстановяване). */
  runtime: 'active' | 'recovering'
  phase: string | null
  roundNo: number | null
  currentPlayerId: string | null
  players: DominoAdminMatchPlayer[]
}

export type DominoAdminTable = {
  roomId: string
  creatorProfileId: string
  capacity: 2 | 4
  entryFee: number
  startMode: string
  turnSeconds: number
  locked: boolean
  voiceEnabled: boolean
  expiresAt: number
  startState: string
  memberProfileIds: string[]
}

export type DominoAdminMatchesResult = { available: boolean; matches: DominoAdminMatch[]; truncated: boolean }

type StoreRead<T> = { status: 'ok'; value: T } | { status: 'unavailable'; reason: string; retryable: boolean }

/** Минималният порт на трайното хранилище за прегледа (структурно подмножество на `DominoMatchStore`; само четене). */
export type DominoAdminStorePort = {
  listActiveMatchIds: () => StoreRead<readonly string[]>
  getTableRecord: (matchId: string) => StoreRead<{ tableId: string; creatorProfileId: string; entryFee: number; capacity: 2 | 4; turnSeconds: number; targetScore: number; startedAt: number } | null>
  listParticipants: (matchId: string) => StoreRead<ReadonlyArray<{ profileId: string; seat: number; status: string }>>
}

/** Минималният порт на runtime за прегледа (структурно подмножество на `DominoRuntime`). */
export type DominoAdminRuntimePort = {
  getDelivery: (matchId: string, viewerId: string | null) => {
    view: {
      phase: string
      roundNo: number
      players: ReadonlyArray<{ playerId: string; control: string; score: number }>
      round: { currentPlayerId: string | null }
    }
  } | null
}

/** Активните мачове от ТРАЙНОТО хранилище (истината) допълнени с публичния изглед от runtime. Никога не хвърля. */
export function listDominoAdminMatches(store: DominoAdminStorePort | null, runtime: DominoAdminRuntimePort | null): DominoAdminMatchesResult {
  if (store === null) return { available: false, matches: [], truncated: false }
  try {
    const ids = store.listActiveMatchIds()
    if (ids.status !== 'ok') return { available: false, matches: [], truncated: false }
    const matches: DominoAdminMatch[] = []
    for (const matchId of ids.value.slice(0, DOMINO_ADMIN_MATCH_LIMIT)) {
      const table = store.getTableRecord(matchId)
      const participants = store.listParticipants(matchId)
      if (table.status !== 'ok' || table.value === null || participants.status !== 'ok') continue
      let delivery: ReturnType<DominoAdminRuntimePort['getDelivery']> = null
      try { delivery = runtime?.getDelivery(matchId, null) ?? null } catch { delivery = null }
      const byPlayer = new Map((delivery?.view.players ?? []).map((player) => [player.playerId, player]))
      matches.push({
        matchId,
        tableId: table.value.tableId,
        creatorProfileId: table.value.creatorProfileId,
        entryFee: table.value.entryFee,
        capacity: table.value.capacity,
        turnSeconds: table.value.turnSeconds,
        targetScore: table.value.targetScore,
        startedAt: table.value.startedAt,
        runtime: delivery === null ? 'recovering' : 'active',
        phase: delivery?.view.phase ?? null,
        roundNo: delivery?.view.roundNo ?? null,
        currentPlayerId: delivery?.view.round.currentPlayerId ?? null,
        players: [...participants.value].sort((a, b) => a.seat - b.seat).map((participant) => ({
          profileId: participant.profileId,
          seat: participant.seat,
          status: participant.status,
          control: byPlayer.get(participant.profileId)?.control ?? null,
          score: byPlayer.get(participant.profileId)?.score ?? null,
        })),
      })
    }
    return { available: true, matches, truncated: ids.value.length > DOMINO_ADMIN_MATCH_LIMIT }
  } catch {
    return { available: false, matches: [], truncated: false }
  }
}

/** Чакащите маси (в паметта) — само условията и съставът; без покани и без списък на премахнатите. */
export function listDominoAdminTables(rooms: readonly DominoWaitingRoom[]): { tables: DominoAdminTable[]; truncated: boolean } {
  const tables = rooms.slice(0, DOMINO_ADMIN_TABLE_LIMIT).map((room): DominoAdminTable => ({
    roomId: room.id,
    creatorProfileId: room.creatorProfileId,
    capacity: room.capacity,
    entryFee: room.entryFee,
    startMode: room.startMode,
    turnSeconds: room.turnSeconds,
    locked: room.locked,
    voiceEnabled: room.voiceEnabled,
    expiresAt: room.expiresAt,
    startState: room.startState,
    memberProfileIds: room.members.map((member) => member.profileId),
  }))
  return { tables, truncated: rooms.length > DOMINO_ADMIN_TABLE_LIMIT }
}

/** Пълният отговор на прегледа (HTTP слоят добавя само проверката на правата и серизирането). */
export type DominoAdminOverview = {
  ok: true
  serverNow: number
  module: { state: string }
  settings: {
    featureFlagEnabled: boolean
    newMatchesEnabled: boolean
    publicAccessEnabled: boolean
    targetScore2Players: number
    targetScore4Players: number
    /** Само показване: платените мачове се отварят единствено от отделно решение на собственика (константа в кода, не настройка). */
    paidMatchesOpen: boolean
  }
  tables: { tables: DominoAdminTable[]; truncated: boolean }
  matches: DominoAdminMatchesResult
  names: Record<string, string | null>
}

export type DominoAdminOverviewDeps = {
  now: () => number
  moduleState: () => string
  featureFlagEnabled: () => boolean
  settings: () => { newMatchesEnabled: boolean; publicAccessEnabled: boolean; targetScore2Players: number; targetScore4Players: number }
  paidMatchesOpen: () => boolean
  rooms: () => readonly DominoWaitingRoom[]
  matches: () => DominoAdminMatchesResult
  /** Публичното име на профил (само за прегледа); null — непознат. */
  displayNameOf: (profileId: string) => string | null
}

/** Събира прегледа (чисто четене). Грешка при име на профил не пречи на отговора. */
export function buildDominoAdminOverview(deps: DominoAdminOverviewDeps): DominoAdminOverview {
  const matches = deps.matches()
  const tables = listDominoAdminTables(deps.rooms())
  const profileIds = new Set<string>()
  for (const table of tables.tables) { profileIds.add(table.creatorProfileId); for (const id of table.memberProfileIds) profileIds.add(id) }
  for (const match of matches.matches) { profileIds.add(match.creatorProfileId); for (const player of match.players) profileIds.add(player.profileId) }
  const names: Record<string, string | null> = {}
  for (const id of profileIds) {
    try { names[id] = deps.displayNameOf(id) } catch { names[id] = null }
  }
  const settings = deps.settings()
  return {
    ok: true,
    serverNow: deps.now(),
    module: { state: deps.moduleState() },
    settings: { featureFlagEnabled: deps.featureFlagEnabled(), ...settings, paidMatchesOpen: deps.paidMatchesOpen() },
    tables,
    matches,
    names,
  }
}
