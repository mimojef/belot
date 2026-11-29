/**
 * checkTableTurnTime.ts — Етап 3В: време за действие при ход в „Свара“ и „Не се сърди човече“.
 *
 *  [P] стойности 15/20/30; липса → 15 s; невалидни → отказ (общ модул, парсер на Свара и на Човече; Белот — непроменен)
 *  [S*] Свара (реална временна SQLite база, платен режим, управляем часовник, истинското лоби):
 *       срокът 'turn' за 15/20/30 и без поле; изтичане точно в срока → „Липсва“ + пас (същата последователност);
 *       действие 1 ms преди срока; действие след срока (и при закъснял таймер); защита от стар таймер;
 *       reconnect по време на ход; рестарт — същият абсолютен срок и същият избор; стар запис без полето;
 *       валидация на записа; финалните 15 s, бюджетът 360 s и другите срокове — непроменени;
 *       удържането при старт — същото за 15 и 30
 *  [L*] Човече (runtime с управляеми таймери): срокът за избор на ход 15/20/30 и без поле; зарът 5 s и
 *       ботът 1.5 s — непроменени; изтичане (поемане от бот); ход 1 ms преди срока; ход след срока;
 *       стар таймер; reconnect; рестарт — оставащото време на хода (и изтекъл по време на рестарта);
 *       ход точно на/1 ms след срока преди таймера → отказ, изтичането веднъж; зарът при рестарт — пълни 5 s;
 *       стар запис без полето; повреден запис; атомарният старт записва избора, удържането — непроменено
 *
 * Само временна база. Пускане (от server/): npx tsx scripts/checkTableTurnTime.ts
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraEconomyStore } from '../src/db/svaraEconomyStore.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import { parseSvaraLobbyMessage } from '../src/games/svara/protocol/svaraLobbyProtocol.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { validateSvaraStoredMatch } from '../src/games/svara/runtime/svaraStoredMatchValidation.js'
import { SvaraPersistenceError } from '../src/games/svara/runtime/svaraPersistence.js'
import { SVARA_JOIN_MS, SVARA_PRESENCE_WAIT_MS, SVARA_REVEAL_CHOICE_MS, SVARA_REVEAL_DISPLAY_MS, SVARA_SHOWDOWN_DISPLAY_MS, SVARA_TURN_MS, type SvaraDeadline } from '../src/games/svara/runtime/svaraDeadlines.js'
import { SVARA_ABSENCE_BUDGET_MS } from '../src/games/svara/runtime/svaraAbsenceBudget.js'
import { describeSvaraMatchOptions } from '../src/games/svara/engine/svaraMatch.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { SVARA_TEST_ENTRY_FEES } from '../src/games/svara/svaraTableCreationOptions.js'
import type { SvaraAccessSession } from '../src/games/svara/svaraAccess.js'
import { createLudoMatchRuntime, LUDO_SERVER_BOT_THINK_DELAY_MS, LUDO_SERVER_MOVE_TIMEOUT_MS, LUDO_SERVER_ROLL_TIMEOUT_MS, type LudoMatchSnapshot } from '../src/game/ludoMatchRuntime.js'
import { createLudoRoomsStore, type LudoRoom } from '../src/game/ludoRoomsStore.js'
import { createAttemptLudoRoomStart } from '../src/game/attemptLudoRoomStart.js'
import type { LudoGameState } from '../src/game/ludoEngine/ludoEngineTypes.js'
import { parseClientMessage } from '../src/protocol/parseClientMessage.js'
import { DEFAULT_TABLE_TURN_SECONDS, parseTableTurnSeconds, TABLE_TURN_SECONDS, type TableTurnSeconds } from '../src/tables/tableTurnTime.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 1200)}`}`) }
}
const S = 1_000

/** Управляем часовник: schedule пази callback-ите, advance изпълнява дължимите по ред. */
class ManualClock implements SvaraClock {
  time: number
  private seq = 0
  private timers = new Map<number, { at: number; run: () => void }>()
  constructor(start = 1_800_000_000_000) { this.time = start }
  now = () => this.time
  schedule = (run: () => void, delay: number) => {
    const id = ++this.seq
    this.timers.set(id, { at: this.time + Math.max(0, delay), run })
    return () => { this.timers.delete(id) }
  }
  defer = (run: () => void) => this.schedule(run, 0)
  advance(ms: number): void {
    const target = this.time + ms
    for (let guard = 0; guard < 10_000; guard += 1) {
      const due = [...this.timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      this.timers.delete(due[0])
      this.time = Math.max(this.time, due[1].at)
      due[1].run()
    }
    this.time = target
  }
  /** Само мести часовника (таймерите „закъсняват“). */
  jump(ms: number): void { this.time += ms }
}

// ─── [P] Стойности ──────────────────────────────────────────────────────────
console.log('\ncheckTableTurnTime\n')
console.log('[P] Разрешени стойности, по подразбиране, невалидни')
const INVALID: unknown[] = [0, 5, 10, 25, 45, 60, -15, 15.5, '15', '30', null, true, {}, [20]]
{
  check('разрешени: 15/20/30; по подразбиране 15', JSON.stringify(TABLE_TURN_SECONDS) === '[15,20,30]' && DEFAULT_TABLE_TURN_SECONDS === 15
    && TABLE_TURN_SECONDS.every((s) => parseTableTurnSeconds(s)?.seconds === s))
  check('липсващо поле → { ok: true } без стойност (сървърът прилага 15 s)', JSON.stringify(parseTableTurnSeconds(undefined)) === JSON.stringify({ ok: true }))
  check('невалидни изрично подадени → null (без тихо коригиране)', INVALID.every((v) => parseTableTurnSeconds(v) === null) && parseTableTurnSeconds(Number.NaN) === null)
  const svara = (turnSeconds: unknown) => parseSvaraLobbyMessage({ type: 'create_svara_table', requestId: 'r', capacity: 2, entryFee: 8000, startMode: 'auto', ...(turnSeconds === undefined ? {} : { turnSeconds }) }) as any
  check('Свара: всяка разрешена стойност се пази; липса → без полето', TABLE_TURN_SECONDS.every((s) => svara(s)?.turnSeconds === s) && svara(undefined) !== null && !('turnSeconds' in svara(undefined)))
  check('Свара: невалидна стойност → заявката се отказва', INVALID.every((v) => svara(v) === null))
  const ludo = (turnSeconds: unknown) => parseClientMessage(JSON.stringify({ type: 'create_ludo_room', stake: 1000, playerCount: 2, manualStart: false, ...(turnSeconds === undefined ? {} : { turnSeconds }) })) as any
  check('Човече: всяка разрешена стойност се пази; липса → без полето', TABLE_TURN_SECONDS.every((s) => ludo(s)?.turnSeconds === s) && ludo(undefined) !== null && !('turnSeconds' in ludo(undefined)))
  check('Човече: невалидна стойност → заявката се отказва', INVALID.every((v) => ludo(v) === null))
  const belotWith = parseClientMessage(JSON.stringify({ type: 'create_private_room', stake: 1000, isLocked: false, turnSeconds: 30 }))
  const belotWithout = parseClientMessage(JSON.stringify({ type: 'create_private_room', stake: 1000, isLocked: false }))
  check('Белот: полето не влияе на заявката (без промяна в парсера на Белот)', JSON.stringify(belotWith) === JSON.stringify(belotWithout) && !JSON.stringify(belotWith).includes('turnSeconds'))
}

// ─── [S] Свара ──────────────────────────────────────────────────────────────
console.log('\n[S] Свара')
process.env.SVARA_TEST_ENABLED = '1'
const dir = mkdtempSync(join(tmpdir(), 'table-turn-time-'))
const dbPath = join(dir, 'svara.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
const raw = new DatabaseSync(dbPath)
const economy = await createSvaraEconomyStore(dbPath)
const store = await createSvaraMatchSnapshotStore(dbPath)
for (const fee of SVARA_TEST_ENTRY_FEES) {
  raw.prepare('INSERT OR IGNORE INTO match_rooms (stake_amount, min_level, prize_amount, is_enabled, site_commission_bps) VALUES (?, 1, ?, 1, 2000)').run(fee, fee * 8 / 5)
}
const FEE = 8_000
const profile = (id: string, balance = 100_000) => {
  raw.prepare('INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)').run(id, `Ник ${id}`, id)
  raw.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(id, balance)
}
const balance = (id: string) => (raw.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(id) as { b: number }).b
const ledgerTypes = (matchId: string) => (raw.prepare('SELECT entry_type AS t, amount AS a FROM svara_match_economy_ledger WHERE match_id LIKE ? ORDER BY rowid').all(`${matchId}%`) as Array<{ t: string; a: number }>)
const rawJson = (matchId: string) => (raw.prepare('SELECT snapshot_json AS j FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { j: string }).j

function makeLobby(clock: ManualClock) {
  const lobby = createSvaraLobby({ persistence: store, clock, paidEconomy: economy, hasOtherGameCommitment: () => false,
    getPublicProfile: (id) => ({ displayName: `Ник ${id}`, avatarUrl: null }) })
  if (lobby.initializeRecovery() !== 'ready') throw new Error('recovery not ready')
  const frames = new Map<string, any[]>()
  const attach = (id: string, fresh = true) => {
    if (fresh && !frames.has(id)) profile(id)
    const session = { account: { role: 'admin' }, profile: { profileId: id } } as SvaraAccessSession
    frames.set(id, [])
    lobby.attachConnection(id, { profileId: id, getSession: () => session, send: (f) => frames.get(id)!.push(typeof f === 'string' ? JSON.parse(f) : f) })
  }
  const create = (id: string, extra: Record<string, unknown> = {}) => {
    lobby.handle(id, { type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: FEE, entryPercent: 1, startMode: 'auto', ...extra } as never)
    return lobby.findCommitment(id)?.matchId ?? null
  }
  const join = (id: string, matchId: string) => lobby.handle(id, { type: 'join_svara_table', matchId, requestId: randomUUID() } as never)
  const submit = (id: string, matchId: string, command: unknown) => {
    const commandId = randomUUID()
    lobby.handle(id, { type: 'submit_svara_command', matchId, commandId, expectedRevision: store.load(matchId)!.revision, command } as never)
    return frames.get(id)!.findLast((f) => f.type === 'svara_command_result' && f.commandId === commandId)
  }
  const lastError = (id: string) => frames.get(id)!.findLast((f) => f.type === 'svara_lobby_error')
  return { lobby, frames, attach, create, join, submit, lastError }
}
const deadline = (matchId: string, kind: SvaraDeadline['kind']) => store.load(matchId)!.deadlines.find((d) => d.kind === kind) ?? null
const statusOf = (matchId: string, playerId: string) => store.load(matchId)!.state.status[playerId]
/** Старт на маса за двама и минаване през раздаването — до отварянето на първия ход. */
function startHeadsUp(t: ReturnType<typeof makeLobby>, clock: ManualClock, a: string, b: string, extra: Record<string, unknown> = {}) {
  t.attach(a); t.attach(b)
  const matchId = t.create(a, extra)!
  t.join(b, matchId)
  const dealing = deadline(matchId, 'dealing')
  if (dealing) clock.advance(dealing.deadlineAt - clock.now())
  return matchId
}
/** Действие без пас (за да мине ходът към другия играч). */
function nonFoldAction(matchId: string, playerId: string): unknown {
  const o = describeSvaraMatchOptions(store.load(matchId)!.state, playerId)
  if (!o?.canAct) return null
  if (o.noBet) return { type: 'act', action: { kind: 'no-bet' } }
  if (o.call !== null) return { type: 'act', action: { kind: 'call' } }
  if (o.bet) return { type: 'act', action: { kind: 'bet', total: o.bet.min } }
  if (o.blindBet) return { type: 'act', action: { kind: 'blind-bet', total: o.blindBet.min } }
  return null
}

try {
  // [S1] 15/20/30 и без поле — срокът 'turn' от отварянето на хода.
  for (const seconds of [...TABLE_TURN_SECONDS, undefined] as Array<TableTurnSeconds | undefined>) {
    const clock = new ManualClock()
    const t = makeLobby(clock)
    const label = seconds === undefined ? 'без поле' : `${seconds} s`
    const m = startHeadsUp(t, clock, `s1a${seconds}`, `s1b${seconds}`, seconds === undefined ? {} : { turnSeconds: seconds })
    const turn = deadline(m, 'turn')
    const expected = (seconds ?? 15) * S
    check(`[S1] ${label}: срокът за ход = ${expected / S} s от отварянето на хода`, turn !== null && turn.deadlineAt - clock.now() === expected, { turn, now: clock.now() })
    const stored = store.load(m)!
    check(`[S1] ${label}: в config — ${seconds === undefined || seconds === 15 ? 'без поле (15 s е досегашното)' : `turnSeconds ${seconds}`}`,
      seconds === undefined || seconds === 15 ? stored.state.config.turnSeconds === undefined && !rawJson(m).includes('turnSeconds') : stored.state.config.turnSeconds === seconds)
    t.lobby.handle(`s1a${seconds}`, { type: 'request_svara_table_state', matchId: m } as never)
    const snap = t.frames.get(`s1a${seconds}`)!.findLast((f) => f.type === 'svara_match_snapshot' && f.matchId === m)
    const timing = t.frames.get(`s1a${seconds}`)!.findLast((f) => f.type === 'svara_match_timing' && f.matchId === m)
    const listed = t.lobby.handle(`s1b${seconds}`, { type: 'request_svara_tables_list' } as never)
    void listed
    check(`[S1] ${label}: протоколът показва turnSeconds ${seconds ?? 15} (snapshot), сървърният срок — в timing`, snap?.table.turnSeconds === (seconds ?? 15)
      && timing?.deadlines.some((d: any) => d.kind === 'turn' && d.remainingMs === expected))
    t.lobby.shutdown()
  }

  // [S2] Невалидни стойности през лобито.
  {
    const t = makeLobby(new ManualClock())
    t.attach('s2a')
    for (const v of [25, '30', 0, null]) {
      t.lobby.handle('s2a', { type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: FEE, entryPercent: 1, startMode: 'auto', turnSeconds: v } as never)
    }
    check('[S2] лоби: невалидна стойност → маса не се създава (защита и без парсера)', t.lobby.findCommitment('s2a') === null && t.lastError('s2a') !== undefined)
    t.lobby.shutdown()
  }

  // [S3] Изтичане точно в срока (30 s): „Липсва“ + пас; финалните правила — непроменени.
  {
    const clock = new ManualClock()
    const t = makeLobby(clock)
    const m = startHeadsUp(t, clock, 's3a', 's3b', { turnSeconds: 30 })
    const turn = deadline(m, 'turn')!
    const actor = turn.playerId!, other = actor === 's3a' ? 's3b' : 's3a'
    clock.advance(30 * S - 1)
    check('[S3] 1 ms преди срока: играчът е активен, срокът е същият', statusOf(m, actor) === 'active' && deadline(m, 'turn')?.generation === turn.generation)
    clock.advance(1)
    const after = store.load(m)!
    const record = after.state.history.at(-1)
    check('[S3] точно в срока: „Липсва“ (absent) и принудителен пас — същата последователност', after.state.status[actor] === 'absent'
      && (record?.folded.includes(actor) === true || (after.state.round as any)?.betting?.folded?.includes(actor) === true || after.state.round?.kind === 'reveal-choice'), { status: after.state.status, round: after.state.round?.kind })
    const limit = deadline(m, 'absence-limit')
    check(`[S3] бюджетът за отсъствие — непроменен (${SVARA_ABSENCE_BUDGET_MS / S} s от „Липсва“)`, SVARA_ABSENCE_BUDGET_MS === 360 * S && limit?.playerId === actor && limit.deadlineAt === turn.deadlineAt + SVARA_ABSENCE_BUDGET_MS, limit)
    // Минаваме през прозорците (Покажи/Скрий и т.н.) до финалното изчакване.
    let presence: SvaraDeadline | null = null
    for (let i = 0; i < 8 && !presence; i += 1) {
      presence = deadline(m, 'presence-wait')
      if (presence) break
      const next = store.load(m)!.deadlines.filter((d) => d.kind !== 'absence-limit').sort((a, b) => a.deadlineAt - b.deadlineAt)[0]
      if (!next) break
      clock.advance(next.deadlineAt - clock.now())
    }
    check('[S3] финалните 15 s при един активен играч — непроменени (не 30)', presence !== null && presence.playerId === other && presence.deadlineAt - clock.now() === SVARA_PRESENCE_WAIT_MS && SVARA_PRESENCE_WAIT_MS === 15 * S, presence)
    t.lobby.shutdown()
  }

  // [S4] Действие 1 ms преди срока (20 s) + защита от стар таймер.
  {
    const clock = new ManualClock()
    const t = makeLobby(clock)
    const m = startHeadsUp(t, clock, 's4a', 's4b', { turnSeconds: 20 })
    const turn = deadline(m, 'turn')!
    const actor = turn.playerId!, other = actor === 's4a' ? 's4b' : 's4a'
    clock.advance(20 * S - 1)
    const command = nonFoldAction(m, actor)
    const result = t.submit(actor, m, command)
    const next = deadline(m, 'turn')
    check('[S4] действие 1 ms преди срока → приложено; играчът остава активен', result?.status === 'applied' && statusOf(m, actor) === 'active', { result, command })
    check('[S4] ходът е на другия играч с пълни 20 s от действието (не остатък)', next?.playerId === other && next.deadlineAt - clock.now() === 20 * S && next.generation !== turn.generation, next)
    const revision = store.load(m)!.revision
    clock.advance(2) // старият срок минава
    check('[S4] стар таймер: след стария срок — нищо (нито „Липсва“, нито нова ревизия)', statusOf(m, actor) === 'active' && statusOf(m, other) === 'active' && store.load(m)!.revision === revision)
    clock.advance(next!.deadlineAt - clock.now())
    check('[S4] … а новият срок изтича в своя момент', statusOf(m, other) === 'absent')
    t.lobby.shutdown()
  }

  // [S5] Действие след срока: при изпълнен таймер и при закъснял таймер.
  {
    const clock = new ManualClock()
    const t = makeLobby(clock)
    const m = startHeadsUp(t, clock, 's5a', 's5b', { turnSeconds: 30 })
    const actor = deadline(m, 'turn')!.playerId!
    const command = nonFoldAction(m, actor) ?? { type: 'act', action: { kind: 'fold' } }
    clock.advance(30 * S)
    const late = t.submit(actor, m, command)
    check('[S5] действие след изтичане (таймерът изпълнен) → отказ; играчът е „Липсва“', late?.status !== 'applied' && statusOf(m, actor) === 'absent', late)
    t.lobby.shutdown()

    const clock2 = new ManualClock()
    const t2 = makeLobby(clock2)
    const m2 = startHeadsUp(t2, clock2, 's5c', 's5d', { turnSeconds: 30 })
    const actor2 = deadline(m2, 'turn')!.playerId!
    const command2 = nonFoldAction(m2, actor2)
    clock2.jump(30 * S) // таймерът още не е изпълнен
    const late2 = t2.submit(actor2, m2, command2)
    check('[S5] закъснял таймер: сървърът първо прилага срока, после отказва действието (часовникът на сървъра решава)', late2?.status !== 'applied' && statusOf(m2, actor2) === 'absent', late2)
    t2.lobby.shutdown()
  }

  // [S6] Reconnect по време на ход: срокът не се нулира.
  {
    const clock = new ManualClock()
    const t = makeLobby(clock)
    const m = startHeadsUp(t, clock, 's6a', 's6b', { turnSeconds: 30 })
    const turn = deadline(m, 'turn')!
    const actor = turn.playerId!
    clock.advance(12 * S)
    t.attach(actor, false) // нова връзка
    t.lobby.handle(actor, { type: 'request_svara_table_state', matchId: m } as never)
    t.submit(actor, m, { type: 'look' })
    const timing = t.frames.get(actor)!.findLast((f) => f.type === 'svara_match_timing' && f.matchId === m)
    const now = deadline(m, 'turn')!
    check('[S6] reconnect + поглед в картите: същият срок (генерация и абсолютен момент), остават 18 s', now.generation === turn.generation && now.deadlineAt === turn.deadlineAt
      && timing?.deadlines.some((d: any) => d.kind === 'turn' && d.remainingMs === 18 * S), { now, timing })
    t.lobby.shutdown()
  }

  // [S7] Рестарт по време на ход: същият абсолютен срок и същият избор (30 s).
  {
    const clock = new ManualClock()
    const t = makeLobby(clock)
    const m = startHeadsUp(t, clock, 's7a', 's7b', { turnSeconds: 30 })
    const turn = deadline(m, 'turn')!
    const actor = turn.playerId!, other = actor === 's7a' ? 's7b' : 's7a'
    clock.advance(10 * S)
    t.lobby.shutdown()
    const later = new ManualClock(clock.now() + 5 * S)
    const r = makeLobby(later)
    r.attach('s7a', false); r.attach('s7b', false)
    const restored = deadline(m, 'turn')
    check('[S7] след рестарт: същият абсолютен срок (без нови 30 s) и turnSeconds 30 в записа', restored?.deadlineAt === turn.deadlineAt && restored.generation === turn.generation
      && store.load(m)!.state.config.turnSeconds === 30, restored)
    const command = nonFoldAction(m, actor)
    const result = r.submit(actor, m, command)
    const next = deadline(m, 'turn')
    check('[S7] след рестарт следващият ход отново е 30 s (изборът не се сменя)', result?.status === 'applied' && next?.playerId === other && next.deadlineAt - later.now() === 30 * S, { result, next })
    later.advance(next!.deadlineAt - later.now() - 1)
    check('[S7] 1 ms преди срока — активен', statusOf(m, other) === 'active')
    later.advance(1)
    check('[S7] … „Липсва“ точно в срока', statusOf(m, other) === 'absent')
    r.lobby.shutdown()
  }

  // [S8] Стар запис без полето; валидация на записа.
  {
    const runtime = createSvaraMatchRuntime()
    const sampleId = `sample-${randomUUID()}`.slice(0, 40)
    runtime.registerMatch({ matchId: sampleId, creator: { playerId: 's8h' }, capacity: 2, entryFee: FEE, startMode: 'manual' })
    const sample = runtime.exportStoredMatchForServer(sampleId)
    const valid = (turnSeconds: unknown): boolean => {
      const copy = structuredClone(sample) as any
      if (turnSeconds !== undefined) copy.state.config.turnSeconds = turnSeconds
      try { validateSvaraStoredMatch(copy); return true } catch (e) { return !(e instanceof SvaraPersistenceError) }
    }
    check('[S8] стар запис (без turnSeconds) е валиден; 15/20/30 — валидни', valid(undefined) && TABLE_TURN_SECONDS.every((s) => valid(s)))
    check('[S8] повреден turnSeconds (25, "30", null, 0) → невалиден запис (не се зарежда с непознат срок)', !valid(25) && !valid('30') && !valid(null) && !valid(0))
    check('[S8] engine: невалидна стойност при създаване → отказ', (() => { try { runtime.registerMatch({ matchId: `bad-${randomUUID()}`.slice(0, 40), creator: { playerId: 's8x' }, capacity: 2, entryFee: FEE, startMode: 'manual', turnSeconds: 25 as never }); return false } catch { return true } })())

    // Стар игрови запис (в ход, без поле) след рестарт → 15 s.
    const clock = new ManualClock()
    const t = makeLobby(clock)
    const m = startHeadsUp(t, clock, 's8a', 's8b')
    const turn = deadline(m, 'turn')!
    t.lobby.shutdown()
    const r = makeLobby(new ManualClock(clock.now() + 3 * S))
    check('[S8] стар мач в ход (без поле) след рестарт: срокът е същият, 15 s от отварянето', deadline(m, 'turn')?.deadlineAt === turn.deadlineAt && turn.deadlineAt - clock.now() === SVARA_TURN_MS
      && store.load(m)!.state.config.turnSeconds === undefined)
    r.lobby.shutdown()
  }

  // [S9] Другите срокове и финансите — непроменени.
  {
    const src = readFileSync(new URL('../src/games/svara/runtime/svaraDeadlines.ts', import.meta.url), 'utf8')
    const uses = src.split('\n').filter((line) => line.includes('svaraTurnMs(state)'))
    check('[S9] изборът се ползва САМО за срока \'turn\' (един ред в планировчика)', uses.length === 1 && uses[0]!.includes("want('turn'"), uses)
    check('[S9] константите на другите срокове — непроменени (присъединяване 15, финал 15, покажи 5, показ 3, сравнение 3)',
      SVARA_JOIN_MS === 15 * S && SVARA_PRESENCE_WAIT_MS === 15 * S && SVARA_REVEAL_CHOICE_MS === 5 * S && SVARA_REVEAL_DISPLAY_MS === 3 * S && SVARA_SHOWDOWN_DISPLAY_MS === 3 * S && SVARA_TURN_MS === 15 * S)

    const clock = new ManualClock()
    const t = makeLobby(clock)
    const m15 = startHeadsUp(t, clock, 'f15a', 'f15b')
    const m30 = startHeadsUp(t, clock, 'f30a', 'f30b', { turnSeconds: 30 })
    const shape = (m: string) => ledgerTypes(m).map((e) => `${e.t}:${e.a}`).join(',')
    check('[S9] удържането при старт е същото за 15 и 30 s (суми и вид на записите)', shape(m15) !== '' && shape(m15) === shape(m30)
      && balance('f15a') === balance('f30a') && balance('f15b') === balance('f30b'), { m15: shape(m15), m30: shape(m30) })
    t.lobby.shutdown()
  }
} finally {
  store.close(); economy.close(); raw.close()
  rmSync(dir, { recursive: true, force: true })
}

// ─── [L] Не се сърди човече ─────────────────────────────────────────────────
console.log('\n[L] Не се сърди човече')
/** Управляеми таймери за ludoMatchRuntime (той ползва глобалните setTimeout/clearTimeout). */
const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout
let ludoNow = 500_000
const ludoTimers = new Map<number, { at: number; run: () => void }>()
let ludoTimerSeq = 0
;(globalThis as any).setTimeout = (run: () => void, delay = 0) => {
  const id = ++ludoTimerSeq
  ludoTimers.set(id, { at: ludoNow + Math.max(0, delay), run })
  return { id, unref() { return this }, ref() { return this }, hasRef: () => false, [Symbol.toPrimitive]: () => id }
}
;(globalThis as any).clearTimeout = (handle: any) => { if (handle && typeof handle === 'object' && 'id' in handle) ludoTimers.delete(handle.id) }
function ludoAdvance(ms: number): void {
  const target = ludoNow + ms
  for (let guard = 0; guard < 10_000; guard += 1) {
    const due = [...ludoTimers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
    if (!due) break
    ludoTimers.delete(due[0])
    ludoNow = Math.max(ludoNow, due[1].at)
    due[1].run()
  }
  ludoNow = target
}

let roomSerial = 0
function room(turnSeconds?: TableTurnSeconds): LudoRoom {
  roomSerial += 1
  return {
    id: `room-${roomSerial}`, stake: 100, playerCount: 2, manualStart: false, hostProfileId: 'p1', createdAt: 1,
    players: [
      { connectionId: 'c1', profileId: 'p1', displayName: 'Player 1', avatarUrl: null },
      { connectionId: 'c2', profileId: 'p2', displayName: 'Player 2', avatarUrl: null },
    ],
    ...(turnSeconds !== undefined && turnSeconds !== 15 ? { turnSeconds } : {}),
  }
}
function redOnTrackState(): LudoGameState {
  return {
    turnOrder: ['red', 'yellow'], activeColor: 'red', turnPhase: 'waiting_for_roll', diceValue: null,
    legalMoves: [], status: 'in_progress', winnerColor: null, turnVersion: 0, pendingExtraRoll: false, leftColors: [],
    pieces: [
      { color: 'red', slot: 0, position: { kind: 'track', trackIndex: 0 } },
      { color: 'red', slot: 1, position: { kind: 'home', slot: 1 } },
      { color: 'red', slot: 2, position: { kind: 'home', slot: 2 } },
      { color: 'red', slot: 3, position: { kind: 'home', slot: 3 } },
      { color: 'yellow', slot: 0, position: { kind: 'track', trackIndex: 20 } },
      { color: 'yellow', slot: 1, position: { kind: 'home', slot: 1 } },
      { color: 'yellow', slot: 2, position: { kind: 'home', slot: 2 } },
      { color: 'yellow', slot: 3, position: { kind: 'home', slot: 3 } },
    ],
  } as LudoGameState
}
function makeLudoRuntime() {
  const snapshots: LudoMatchSnapshot[] = []
  const runtime = createLudoMatchRuntime({
    now: () => ludoNow, randomDie: () => 3, randomTwoPlayerCreatorColor: () => 'red',
    initialStateFactory: () => redOnTrackState(), onSnapshot: (s) => snapshots.push(s),
  })
  return { runtime, snapshots, last: () => snapshots.at(-1)! }
}
/** Мач, в който червеният (p1) вече е хвърлил и избира ход. */
function ludoAtMove(turnSeconds?: TableTurnSeconds) {
  const h = makeLudoRuntime()
  const started = h.runtime.createMatch(room(turnSeconds), `match-${++roomSerial}`)
  const roll = h.runtime.roll(started.matchId, 'p1', started.revision)
  if (!roll.ok) throw new Error('roll')
  return { ...h, started, matchId: started.matchId }
}

try {
  for (const seconds of [...TABLE_TURN_SECONDS, undefined] as Array<TableTurnSeconds | undefined>) {
    const label = seconds === undefined ? 'без поле' : `${seconds} s`
    const h = makeLudoRuntime()
    const started = h.runtime.createMatch(room(seconds), `match-${++roomSerial}`)
    check(`[L1] ${label}: зарът — 5 s (непроменен)`, started.deadlineAt! - started.serverNow === LUDO_SERVER_ROLL_TIMEOUT_MS && LUDO_SERVER_ROLL_TIMEOUT_MS === 5 * S)
    h.runtime.roll(started.matchId, 'p1', started.revision)
    const atMove = h.last()
    check(`[L1] ${label}: изборът на ход — ${(seconds ?? 15)} s; в записа ${seconds === undefined || seconds === 15 ? 'без поле' : `turnSeconds ${seconds}`}`,
      atMove.state.turnPhase === 'awaiting_move_selection' && atMove.deadlineAt! - atMove.serverNow === (seconds ?? 15) * S
      && (seconds === undefined || seconds === 15 ? !('turnSeconds' in atMove) : atMove.turnSeconds === seconds), atMove.deadlineAt! - atMove.serverNow)
    h.runtime.destroy()
  }
  check('[L1] константите: ход по подразбиране 15 s, бот 1.5 s', LUDO_SERVER_MOVE_TIMEOUT_MS === 15 * S && LUDO_SERVER_BOT_THINK_DELAY_MS === 1_500)

  {
    const h = ludoAtMove(30)
    const at = h.last()
    ludoAdvance(30 * S - 1)
    check('[L2] 1 ms преди срока (30 s): още ходът е на човека, без поемане от бот', h.last().revision === at.revision && h.last().state.turnPhase === 'awaiting_move_selection')
    ludoAdvance(1)
    const after = h.last()
    check('[L2] точно в срока: автоматичен ход + поемане от бот (същият механизъм)', after.revision > at.revision && after.botControlledColors.includes('red')
      && after.events.some((e) => e.type === 'bot_takeover_started'))
    const late = h.runtime.move(h.matchId, 'p1', at.revision, at.state.legalMoves[0]!.slot)
    check('[L2] ход след изтичането → отказ (стара ревизия/не е негов ред)', !late.ok)
    h.runtime.destroy()
  }

  {
    const h = ludoAtMove(20)
    const at = h.last()
    ludoAdvance(20 * S - 1)
    const moved = h.runtime.move(h.matchId, 'p1', at.revision, at.state.legalMoves[0]!.slot)
    const after = h.last()
    check('[L3] ход 1 ms преди срока → приет; без бот; следващият (жълт) е на зар с 5 s', moved.ok && !after.botControlledColors.includes('red')
      && after.state.activeColor === 'yellow' && after.state.turnPhase === 'waiting_for_roll' && after.deadlineAt! - after.serverNow === LUDO_SERVER_ROLL_TIMEOUT_MS)
    const revision = after.revision
    ludoAdvance(2)
    check('[L3] стар таймер: след стария срок — нищо не се случва', h.last().revision === revision && !h.last().botControlledColors.includes('red'))
    h.runtime.destroy()
  }

  {
    const h = ludoAtMove(30)
    const at = h.last()
    ludoAdvance(11 * S)
    const reconnected = h.runtime.reconnect('p1', 'c1-new')!
    check('[L4] reconnect по време на ход: същият абсолютен срок, остават 19 s, изборът е запазен', reconnected.deadlineAt === at.deadlineAt
      && reconnected.deadlineAt! - reconnected.serverNow === 19 * S && reconnected.turnSeconds === 30)
    h.runtime.destroy()
  }

  {
    // [L5] Рестарт: ОСТАВАЩОТО време на същия ход (решение на собственика) — 30 s, изминали 25 s, рестартът трае 2 s.
    const h = ludoAtMove(30)
    const openedAt = ludoNow
    ludoAdvance(25 * S)
    const persisted = structuredClone(h.last()) // последният записан snapshot (onSnapshot → базата)
    check('[L5] (подготовка) записът носи абсолютния срок и за кой ход е (deadlineTurn)', persisted.deadlineAt === openedAt + 30 * S
      && persisted.deadlineTurn?.turnPhase === 'awaiting_move_selection' && persisted.deadlineTurn.color === 'red' && persisted.deadlineTurn.turnVersion === persisted.state.turnVersion, persisted.deadlineTurn)
    h.runtime.destroy(); ludoTimers.clear()
    ludoAdvance(2 * S)
    const r = makeLudoRuntime()
    r.runtime.restoreMatch(persisted)
    const restored = r.runtime.requestState('p1')!
    check('[L5] след рестарт: остават 3 s (30 − 25 − 2 за рестарта), същият абсолютен срок; изборът 30 s е запазен',
      restored.deadlineAt === persisted.deadlineAt && restored.deadlineAt! - restored.serverNow === 3 * S && restored.turnSeconds === 30, restored.deadlineAt! - restored.serverNow)
    ludoAdvance(3 * S - 1)
    check('[L5] 1 ms преди срока — ходът още е на човека (нищо не е изпълнено)', r.snapshots.length === 0)
    ludoAdvance(1)
    check('[L5] … точно в срока — поемане от бот (същият механизъм), веднъж', r.snapshots.length === 1 && r.last().events.filter((e) => e.type === 'bot_takeover_started').length === 1)
    r.runtime.destroy()

    // [L5b] Срокът изтича по време на рестарта (рестарт 10 s): веднага при възстановяването; ход на човека — отказ; без двойно изпълнение.
    ludoTimers.clear()
    const h2 = ludoAtMove(30)
    ludoAdvance(25 * S)
    const persisted2 = structuredClone(h2.last())
    h2.runtime.destroy(); ludoTimers.clear()
    ludoAdvance(10 * S)
    const r2 = makeLudoRuntime()
    r2.runtime.restoreMatch(persisted2)
    const restored2 = r2.runtime.requestState('p1')!
    check('[L5b] изтекъл по време на рестарта: срокът остава в миналото (не нови 30 s)', restored2.deadlineAt === persisted2.deadlineAt && restored2.deadlineAt! <= restored2.serverNow)
    const lateMove = r2.runtime.move(persisted2.matchId, 'p1', persisted2.revision, persisted2.state.legalMoves[0]!.slot)
    check('[L5b] ход веднага след рестарта → отказ; изтичането е приложено точно веднъж (поемане от бот)', !lateMove.ok && r2.snapshots.length === 1
      && r2.snapshots[0]!.events.filter((e) => e.type === 'bot_takeover_started').length === 1 && r2.snapshots[0]!.revision === persisted2.revision + 1)
    ludoAdvance(0)
    check('[L5b] таймерът на възстановяването след това — нищо (без двойно изпълнение)', r2.snapshots.length === 1)
    r2.runtime.destroy()

    // [L6] Стари записи и съвместимост.
    const legacy = structuredClone(persisted) as any
    delete legacy.turnSeconds; delete legacy.deadlineTurn
    const r3 = makeLudoRuntime()
    r3.runtime.restoreMatch(legacy)
    const legacyState = r3.runtime.requestState('p1')!
    check('[L6] стар мач (без turnSeconds и deadlineTurn) → досегашното: пълни 15 s от възстановяването', !('turnSeconds' in legacyState) && legacyState.deadlineAt! - legacyState.serverNow === 15 * S)
    r3.runtime.destroy()

    ludoTimers.clear()
    const h4 = ludoAtMove()
    ludoAdvance(10 * S)
    const persisted4 = structuredClone(h4.last())
    h4.runtime.destroy(); ludoTimers.clear()
    ludoAdvance(1 * S)
    const r4 = makeLudoRuntime()
    r4.runtime.restoreMatch(persisted4)
    const s4 = r4.runtime.requestState('p1')!
    check('[L6] нов мач с 15 s (без turnSeconds) след рестарт: оставащите 4 s', !('turnSeconds' in s4) && s4.deadlineAt! - s4.serverNow === 4 * S)
    r4.runtime.destroy()

    const mismatched = { ...structuredClone(persisted), deadlineTurn: { ...persisted.deadlineTurn!, turnVersion: persisted.state.turnVersion + 1 } }
    const r5 = makeLudoRuntime()
    r5.runtime.restoreMatch(mismatched)
    const s5 = r5.runtime.requestState('p1')!
    check('[L6] срок за ДРУГ ход (несъвпадаща версия) не се ползва → пълен прозорец (30 s)', s5.deadlineAt! - s5.serverNow === 30 * S)
    r5.runtime.destroy()

    let corruptOk = true
    for (const corrupt of [25, '30', null, -1]) {
      const bad = { ...structuredClone(legacy), matchId: `bad-${randomUUID()}`, turnSeconds: corrupt } as any
      const r6 = makeLudoRuntime()
      r6.runtime.restoreMatch(bad)
      const s6 = r6.runtime.requestState('p1')!
      if (!(s6.deadlineAt! - s6.serverNow === 15 * S && !('turnSeconds' in s6))) corruptOk = false
      r6.runtime.destroy()
    }
    check('[L6] повреден turnSeconds (25, "30", null, -1) → 15 s, без да блокира възстановяването', corruptOk)
  }

  {
    // [L9] Ход около крайния момент, преди таймерът да е изпълнен (часовникът се мести без таймерите).
    for (const [offset, label] of [[0, 'точно на срока'], [1, '1 ms след срока']] as const) {
      ludoTimers.clear()
      const h = ludoAtMove(20)
      const at = h.last()
      const before = h.snapshots.length
      ludoNow = at.deadlineAt! + offset
      const res = h.runtime.move(h.matchId, 'p1', at.revision, at.state.legalMoves[0]!.slot)
      const added = h.snapshots.slice(before)
      check(`[L9] ход ${label} (таймерът още не е изпълнен) → отказ; изтичането е приложено веднъж (поемане от бот + автоматичен ход)`,
        !res.ok && added.length === 1 && added[0]!.revision === at.revision + 1 && added[0]!.events.filter((e) => e.type === 'bot_takeover_started').length === 1, { res, added: added.length })
      ludoAdvance(0)
      check(`[L9] ${label}: закъснелият таймер след това — нищо (без двойно изпълнение)`, h.snapshots.length === before + 1)
      h.runtime.destroy()
    }

    // [L10] Зарът: срокът 5 s е непроменен и се спазва по същия начин; без двойно хвърляне.
    ludoTimers.clear()
    const z = makeLudoRuntime()
    const started = z.runtime.createMatch(room(30), `match-${++roomSerial}`)
    ludoNow = started.deadlineAt!
    const lateRoll = z.runtime.roll(started.matchId, 'p1', started.revision)
    check('[L10] хвърляне точно на 5-ия s → отказ; системното хвърляне е приложено веднъж', !lateRoll.ok && z.snapshots.length === 2 && z.snapshots[1]!.revision === started.revision + 1 && z.snapshots[1]!.state.diceValue !== null, z.snapshots.map((x) => x.revision))
    ludoAdvance(0)
    check('[L10] без второ хвърляне от таймера', z.snapshots.length === 2)
    z.runtime.destroy()

    ludoTimers.clear()
    const zr = makeLudoRuntime()
    const zs = zr.runtime.createMatch(room(30), `match-${++roomSerial}`)
    const persistedRoll = structuredClone(zs)
    zr.runtime.destroy(); ludoTimers.clear()
    ludoAdvance(3 * S)
    const zr2 = makeLudoRuntime()
    zr2.runtime.restoreMatch(persistedRoll)
    const zState = zr2.runtime.requestState('p1')!
    check('[L10] рестарт при чакащ зар → досегашното: пълни 5 s (механизмът за зара не е променен)', zState.state.turnPhase === 'waiting_for_roll' && zState.deadlineAt! - zState.serverNow === LUDO_SERVER_ROLL_TIMEOUT_MS && !('deadlineTurn' in zState))
    zr2.runtime.destroy()
  }

  {
    // Бот: закъснението (1.5 s) не зависи от избора.
    const h = ludoAtMove(30)
    ludoAdvance(30 * S) // поемане от бот за червения
    const yellowRoll = h.last()
    const yellowRolled = h.runtime.roll(h.matchId, 'p2', yellowRoll.revision)
    const yellowAtMove = h.last()
    check('[L7] (подготовка) жълтият хвърли и избира ход с 30 s', yellowRolled.ok && yellowAtMove.deadlineAt! - yellowAtMove.serverNow === 30 * S)
    h.runtime.move(h.matchId, 'p2', yellowAtMove.revision, yellowAtMove.state.legalMoves[0]!.slot)
    const botTurn = h.last()
    check('[L7] ходът на бота (червен) — 1.5 s, не 30', botTurn.state.activeColor === 'red' && botTurn.deadlineAt! - botTurn.serverNow === LUDO_SERVER_BOT_THINK_DELAY_MS)
    h.runtime.destroy()
  }

  {
    // Стаи и атомарният старт: изборът е в записа от старта; удържането — непроменено.
    const store = createLudoRoomsStore({ onRoomsChanged: () => {}, onRoomReady: () => {}, onMemberKicked: () => {}, onRoomRemoved: () => {} })
    const debits: Array<{ ids: string[]; stake: number; snapshot: LudoMatchSnapshot }> = []
    const attempt = createAttemptLudoRoomStart({
      ludoRoomsStore: store,
      ludoEconomyStore: { collectLudoMatchStakesWithInitialSnapshot: (_m: string, ids: string[], stake: number, snapshot: LudoMatchSnapshot) => { debits.push({ ids, stake, snapshot }); return { ok: true } } } as never,
      buildInitialMatch: (r) => ({ players: r.players.map((p, i) => ({ profileId: p.profileId, displayName: p.displayName, avatarUrl: null, color: (['red', 'yellow'] as const)[i]! })), state: {} as never }),
      hasEnoughBalance: () => true, onPlayerEjectedForInsufficientBalance: () => {}, onRoomUpdated: () => {},
    })
    const p = (id: string) => ({ connectionId: `c-${id}`, profileId: id, displayName: id, avatarUrl: null })
    const r30 = store.createRoom({ ...p('h30'), stake: 1000, playerCount: 2, manualStart: false, turnSeconds: 30 })
    const r15 = store.createRoom({ ...p('h15'), stake: 1000, playerCount: 2, manualStart: false, turnSeconds: 15 })
    const rDef = store.createRoom({ ...p('hd'), stake: 1000, playerCount: 2, manualStart: false })
    check('[L8] стаята пази избора; 15 и без поле → без поле (15 s)', r30.ok && r30.room.turnSeconds === 30 && r15.ok && r15.room.turnSeconds === undefined && rDef.ok && rDef.room.turnSeconds === undefined)
    if (r30.ok && rDef.ok) {
      store.joinRoom({ roomId: r30.room.id, ...p('g30') }); store.joinRoom({ roomId: rDef.room.id, ...p('gd') })
      const s30 = attempt(r30.room.id), sDef = attempt(rDef.room.id)
      const d30 = debits.find((d) => d.ids.includes('h30')), dDef = debits.find((d) => d.ids.includes('hd'))
      check('[L8] атомарният старт записва turnSeconds 30 в началния запис (оцелява срив преди createMatch)', s30.outcome === 'started' && d30?.snapshot.turnSeconds === 30)
      check('[L8] без избор — началният запис е без поле (както досега)', sDef.outcome === 'started' && dDef !== undefined && !('turnSeconds' in dDef.snapshot))
      check('[L8] удържането — непроменено: същият залог и същите играчи', d30?.stake === 1000 && dDef?.stake === 1000 && d30.ids.length === 2 && dDef.ids.length === 2)
    }
  }
} finally {
  ;(globalThis as any).setTimeout = realSetTimeout
  ;(globalThis as any).clearTimeout = realClearTimeout
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
