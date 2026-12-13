// Общи покани за заключени частни маси (Етап 3А на общата система за маси).
//
// Модел — същият като поканите на Белот (privateRoomsStore.pendingInvites +
// authorizedProfileIds):
//   * канят само седнали участници на ЧАКАЩА ЗАКЛЮЧЕНА маса, само приятели;
//   * поканата е еднократна, със срок (60 s, както в Белот) и се консумира при
//     отговор; отменя се от участник в масата и изчезва при старт/закриване;
//   * приемането НЕ сяда — само дава право за сядане на ТАЗИ маса за целия ѝ
//     живот (adapter.authorize). Реалното сядане минава през обичайното
//     присъединяване на играта, където правото се проверява наново
//     непосредствено преди заемането на място (заедно с всички други проверки).
//
// Изолация: поканата е вързана към (gameId, tableId) и към конкретния поканен
// профил. Чужда покана, покана за друга игра/маса и повторно приемане дават
// един и същ отказ invite_not_found (без разкриване дали съществува).
//
// Белот засега остава със своите *_private_room_invite съобщения (кешираните
// PWA клиенти); тук се регистрират само Свара и Човече — индивидуални игри,
// за които административната „Забрана за съвместна игра“ НЕ важи (тя е само
// за Белот, решение на собственика). Състоянието е само в
// паметта: висящите покани не оцеляват рестарт (правото за сядане — според
// играта: Свара го пази в записа на чакащата маса).

import { randomUUID } from 'node:crypto'
import type {
  TableInviteErrorCode,
  TableInviteOutgoingMessage,
  TableInviteRejectionCode,
} from '../protocol/messageTypes.js'
import { isGameTableGameId } from './gameTableRegistry.js'

/** Срокът на поканата — като поканите на Белот (invite_to_private_room). */
export const TABLE_INVITE_TTL_MS = 60_000
/** Най-много поканени в една заявка (структурна граница на парсера). */
export const TABLE_INVITE_MAX_TARGETS = 16
/** Най-много висящи покани за една маса. */
export const TABLE_INVITE_MAX_PENDING_PER_TABLE = 16

/** Авторитетният изглед на масата за поканите — само от сървърното състояние на играта. */
export type TableInviteTableView = {
  tableId: string
  locked: boolean
  /** Чакаща (преди старта) — само тогава се канят и приемат покани. */
  waiting: boolean
  /** Седналите (реални) участници. */
  seatedProfileIds: readonly string[]
  /** Профилите с право за сядане (създателят + приелите покана). */
  authorizedProfileIds: readonly string[]
  freeSeats: number
  /**
   * Профилите, отстранени от създателя на ТАЗИ маса (Свара) — не се канят и не
   * получават право за сядане, докато масата съществува. Липсва → никой.
   */
  removedProfileIds?: readonly string[]
}

export type TableInviteGameAdapter = {
  gameId: string
  /** Чакащата маса, на която профилът седи през ТАЗИ връзка (поканилият), или null. */
  findSeatedTable: (connectionId: string, profileId: string) => TableInviteTableView | null
  /** Масата по id (null — не съществува). */
  getTable: (tableId: string) => TableInviteTableView | null
  /**
   * Право за сядане за целия живот на масата. false — масата вече не приема
   * (не е чакаща/заключена или е достигнат таванът). Не хвърля за очаквани откази.
   */
  authorize: (tableId: string, profileId: string) => boolean
  /** Достъп на профила до играта (Свара — ролята). Липсва → всички имат достъп. */
  canAccessGame?: (profileId: string) => boolean
  /** Етап 5: всички маси на играта — за собствените права за сядане (request_table_invite_state). */
  listTables?: () => readonly TableInviteTableView[]
}

export type TableInvite = {
  inviteId: string
  gameId: string
  tableId: string
  fromProfileId: string
  fromDisplayName: string
  toProfileId: string
  sentAt: number
  expiresAt: number
}

export type TableInviteServiceDeps = {
  adapters: readonly TableInviteGameAdapter[]
  areFriends: (profileId: string, otherProfileId: string) => boolean
  /** Блокиране в която и да е посока. */
  isBlockedEitherWay: (profileId: string, otherProfileId: string) => boolean
  getPublicProfile: (profileId: string) => { displayName: string; avatarUrl: string | null } | null
  /** Към всички отворени връзки на профила. */
  sendToProfile: (profileId: string, message: TableInviteOutgoingMessage) => void
  sendToConnection: (connectionId: string, message: TableInviteOutgoingMessage) => void
  now?: () => number
  ttlMs?: number
  /** Таймер за изтичането; връща функция за отмяна. */
  schedule?: (callback: () => void, delayMs: number) => () => void
  createId?: () => string
  onError?: (error: unknown) => void
}

const ERROR_MESSAGES: Record<TableInviteErrorCode, string> = {
  unauthenticated: 'Трябва да влезеш в профила си.',
  unsupported_game: 'Поканите не са достъпни за тази игра.',
  not_seated: 'Не си в тази маса.',
  table_not_locked: 'Само заключени маси поддържат покани.',
  table_not_waiting: 'Играта вече е започнала.',
  table_full: 'Масата е пълна.',
  table_unavailable: 'Масата вече не е налична.',
  invite_not_found: 'Поканата не съществува или е изтекла.',
  invite_expired: 'Поканата е изтекла.',
  no_game_access: 'Нямаш достъп до тази игра.',
}

type Entry = { invite: TableInvite; cancelTimer: () => void }

export function createTableInviteService(deps: TableInviteServiceDeps) {
  const adapters = new Map<string, TableInviteGameAdapter>()
  for (const adapter of deps.adapters) {
    if (!isGameTableGameId(adapter.gameId)) throw new Error(`table_invite_invalid_game_id:${adapter.gameId}`)
    if (adapters.has(adapter.gameId)) throw new Error(`table_invite_duplicate_game_id:${adapter.gameId}`)
    adapters.set(adapter.gameId, adapter)
  }
  const now = deps.now ?? Date.now
  const ttlMs = deps.ttlMs ?? TABLE_INVITE_TTL_MS
  const schedule = deps.schedule ?? ((callback: () => void, delayMs: number) => {
    const timer = setTimeout(callback, delayMs)
    return () => clearTimeout(timer)
  })
  const createId = deps.createId ?? randomUUID
  const entries = new Map<string, Entry>()
  /** gameId:tableId -> inviteId-та (gameId не съдържа ':'). */
  const byTable = new Map<string, Set<string>>()
  const tableKey = (gameId: string, tableId: string) => `${gameId}:${tableId}`

  function error(connectionId: string, gameId: string, code: TableInviteErrorCode, inviteId?: string): void {
    deps.sendToConnection(connectionId, {
      type: 'table_invite_error',
      gameId,
      code,
      message: ERROR_MESSAGES[code],
      ...(inviteId !== undefined ? { inviteId } : {}),
    })
  }

  function safe<T>(run: () => T, fallback: T): T {
    try { return run() } catch (cause) { deps.onError?.(cause); return fallback }
  }

  function remove(inviteId: string): TableInvite | null {
    const entry = entries.get(inviteId)
    if (entry === undefined) return null
    entries.delete(inviteId)
    entry.cancelTimer()
    const key = tableKey(entry.invite.gameId, entry.invite.tableId)
    const ids = byTable.get(key)
    ids?.delete(inviteId)
    if (ids?.size === 0) byTable.delete(key)
    return entry.invite
  }

  function closedMessage(type: 'table_invite_cancelled' | 'table_invite_expired', invite: TableInvite): TableInviteOutgoingMessage {
    return { type, inviteId: invite.inviteId, gameId: invite.gameId, tableId: invite.tableId }
  }

  function expire(inviteId: string): void {
    const invite = remove(inviteId)
    if (invite === null) return
    const message = closedMessage('table_invite_expired', invite)
    deps.sendToProfile(invite.toProfileId, message)
    deps.sendToProfile(invite.fromProfileId, message)
  }

  function pendingFor(gameId: string, tableId: string): TableInvite[] {
    const ids = byTable.get(tableKey(gameId, tableId))
    if (ids === undefined) return []
    return [...ids].flatMap((id) => {
      const entry = entries.get(id)
      return entry === undefined ? [] : [entry.invite]
    })
  }

  function invite(
    connectionId: string,
    profileId: string | null | undefined,
    input: { gameId: string; tableId: string; toProfileIds: readonly string[] },
  ): void {
    const adapter = adapters.get(input.gameId) ?? null
    if (adapter === null) { error(connectionId, input.gameId, 'unsupported_game'); return }
    if (!profileId) { error(connectionId, input.gameId, 'unauthenticated'); return }
    const table = safe(() => adapter.findSeatedTable(connectionId, profileId), null)
    // tableId от клиента само се сравнява: покана за чужда маса = not_seated.
    if (table === null || table.tableId !== input.tableId) { error(connectionId, input.gameId, 'not_seated'); return }
    if (!table.waiting) { error(connectionId, input.gameId, 'table_not_waiting'); return }
    if (!table.locked) { error(connectionId, input.gameId, 'table_not_locked'); return }
    if (table.freeSeats <= 0) { error(connectionId, input.gameId, 'table_full'); return }

    const sender = safe(() => deps.getPublicProfile(profileId), null)
    const fromDisplayName = sender?.displayName ?? ''
    const sent: Array<{ inviteId: string; toProfileId: string; expiresAt: number }> = []
    const rejected: Array<{ toProfileId: string; code: TableInviteRejectionCode }> = []
    const pending = pendingFor(input.gameId, table.tableId)
    const reject = (toProfileId: string, code: TableInviteRejectionCode) => { rejected.push({ toProfileId, code }) }

    for (const toProfileId of new Set(input.toProfileIds)) {
      if (typeof toProfileId !== 'string' || toProfileId.trim() === '' || toProfileId === profileId) { reject(String(toProfileId), 'invalid_target'); continue }
      if (table.seatedProfileIds.includes(toProfileId)) { reject(toProfileId, 'already_seated'); continue }
      if (table.removedProfileIds?.includes(toProfileId)) { reject(toProfileId, 'invalid_target'); continue }
      if (pending.some((item) => item.toProfileId === toProfileId)) { reject(toProfileId, 'already_invited'); continue }
      if (!safe(() => deps.areFriends(profileId, toProfileId), false)) { reject(toProfileId, 'not_friend'); continue }
      if (safe(() => deps.isBlockedEitherWay(profileId, toProfileId), true)) { reject(toProfileId, 'blocked'); continue }
      if (adapter.canAccessGame !== undefined && !safe(() => adapter.canAccessGame!(toProfileId), false)) { reject(toProfileId, 'no_game_access'); continue }
      if (pending.length >= TABLE_INVITE_MAX_PENDING_PER_TABLE) { reject(toProfileId, 'invite_limit'); continue }

      const sentAt = now()
      const created: TableInvite = {
        inviteId: createId(),
        gameId: input.gameId,
        tableId: table.tableId,
        fromProfileId: profileId,
        fromDisplayName,
        toProfileId,
        sentAt,
        expiresAt: sentAt + ttlMs,
      }
      const cancelTimer = schedule(() => {
        try { expire(created.inviteId) } catch (cause) { deps.onError?.(cause) }
      }, ttlMs)
      entries.set(created.inviteId, { invite: created, cancelTimer })
      const key = tableKey(created.gameId, created.tableId)
      const ids = byTable.get(key) ?? new Set<string>()
      ids.add(created.inviteId)
      byTable.set(key, ids)
      pending.push(created)
      sent.push({ inviteId: created.inviteId, toProfileId, expiresAt: created.expiresAt })
      deps.sendToProfile(toProfileId, {
        type: 'table_invite_received',
        inviteId: created.inviteId,
        gameId: created.gameId,
        tableId: created.tableId,
        fromProfileId: profileId,
        fromDisplayName,
        fromAvatarUrl: sender?.avatarUrl ?? null,
        expiresAt: created.expiresAt,
      })
    }

    deps.sendToConnection(connectionId, { type: 'table_invite_result', gameId: input.gameId, tableId: table.tableId, sent, rejected })
  }

  function cancel(connectionId: string, profileId: string | null | undefined, input: { gameId: string; inviteId: string }): void {
    const adapter = adapters.get(input.gameId) ?? null
    if (adapter === null) { error(connectionId, input.gameId, 'unsupported_game'); return }
    if (!profileId) { error(connectionId, input.gameId, 'unauthenticated'); return }
    const entry = entries.get(input.inviteId)
    // Отменя участник в СЪЩАТА маса (както в Белот); иначе — като непозната покана.
    const table = entry !== undefined && entry.invite.gameId === input.gameId
      ? safe(() => adapter.findSeatedTable(connectionId, profileId), null)
      : null
    if (entry === undefined || table === null || table.tableId !== entry.invite.tableId) {
      error(connectionId, input.gameId, 'invite_not_found', input.inviteId)
      return
    }
    const invite = remove(input.inviteId)!
    const message = closedMessage('table_invite_cancelled', invite)
    deps.sendToProfile(invite.toProfileId, message)
    deps.sendToConnection(connectionId, message)
  }

  function respond(
    connectionId: string,
    profileId: string | null | undefined,
    input: { gameId: string; inviteId: string; accept: boolean },
  ): void {
    const adapter = adapters.get(input.gameId) ?? null
    if (adapter === null) { error(connectionId, input.gameId, 'unsupported_game'); return }
    if (!profileId) { error(connectionId, input.gameId, 'unauthenticated'); return }
    const entry = entries.get(input.inviteId)
    // Чужда покана / покана за друга игра / вече отговорена — един и същ отказ.
    if (entry === undefined || entry.invite.gameId !== input.gameId || entry.invite.toProfileId !== profileId) {
      error(connectionId, input.gameId, 'invite_not_found', input.inviteId)
      return
    }
    const invite = entry.invite
    const responder = safe(() => deps.getPublicProfile(profileId), null)
    const toDisplayName = responder?.displayName ?? ''

    if (invite.expiresAt <= now()) {
      expire(invite.inviteId)
      error(connectionId, input.gameId, 'invite_expired', input.inviteId)
      return
    }

    if (!input.accept) {
      remove(invite.inviteId)
      deps.sendToProfile(invite.fromProfileId, {
        type: 'table_invite_declined', inviteId: invite.inviteId, gameId: invite.gameId, tableId: invite.tableId, toDisplayName,
      })
      return
    }

    const table = safe(() => adapter.getTable(invite.tableId), null)
    if (table === null || !table.waiting || !table.locked || table.removedProfileIds?.includes(profileId)) {
      remove(invite.inviteId)
      error(connectionId, input.gameId, 'table_unavailable', input.inviteId)
      return
    }
    // Повторна проверка на достъпа при приемане (може да се е променил).
    // Отказ без промяна на масата и на поканата — както в Белот.
    if (adapter.canAccessGame !== undefined && !safe(() => adapter.canAccessGame!(profileId), false)) {
      error(connectionId, input.gameId, 'no_game_access', input.inviteId)
      return
    }
    if (!safe(() => adapter.authorize(invite.tableId, profileId), false)) {
      remove(invite.inviteId)
      error(connectionId, input.gameId, 'table_unavailable', input.inviteId)
      return
    }
    remove(invite.inviteId)
    deps.sendToConnection(connectionId, {
      type: 'table_invite_accept_confirmed', inviteId: invite.inviteId, gameId: invite.gameId, tableId: invite.tableId,
    })
    deps.sendToProfile(invite.fromProfileId, {
      type: 'table_invite_accepted', inviteId: invite.inviteId, gameId: invite.gameId, tableId: invite.tableId, toDisplayName,
    })
  }

  /**
   * Етап 5: възстановяване след refresh. Само за питащия профил: още валидните
   * покани, изпратени ОТ НЕГО, за чакащата заключена маса, на която седи през
   * тази връзка (същото условие като за поканата/отмяната), и чакащите заключени
   * маси, за които ТОЙ има право за сядане и още не седи. Чужди покани (и на
   * съотборници в същата маса) не се разкриват. Само четене — без промяна.
   */
  function state(connectionId: string, profileId: string | null | undefined, input: { gameId: string }): void {
    const adapter = adapters.get(input.gameId) ?? null
    if (adapter === null) { error(connectionId, input.gameId, 'unsupported_game'); return }
    if (!profileId) { error(connectionId, input.gameId, 'unauthenticated'); return }
    const table = safe(() => adapter.findSeatedTable(connectionId, profileId), null)
    const ownTable = table !== null && table.waiting && table.locked ? table : null
    const at = now()
    const outgoing = ownTable === null
      ? []
      : pendingFor(input.gameId, ownTable.tableId)
        .filter((item) => item.fromProfileId === profileId && item.expiresAt > at)
        .map((item) => ({ inviteId: item.inviteId, toProfileId: item.toProfileId, expiresAt: item.expiresAt }))
    const hasAccess = adapter.canAccessGame === undefined || safe(() => adapter.canAccessGame!(profileId), false)
    const authorizedTableIds = !hasAccess || adapter.listTables === undefined
      ? []
      : safe(() => adapter.listTables!(), [] as readonly TableInviteTableView[])
        .filter((view) => view.waiting && view.locked && view.authorizedProfileIds.includes(profileId) && !view.seatedProfileIds.includes(profileId))
        .map((view) => view.tableId)
    // Още неотговорените покани КЪМ питащия — същото съдържание като
    // table_invite_received (възстановяване след refresh; само при достъп до играта).
    const incoming = !hasAccess ? [] : [...entries.values()]
      .map((entry) => entry.invite)
      .filter((item) => item.gameId === input.gameId && item.toProfileId === profileId && item.expiresAt > at)
      .map((item) => ({
        inviteId: item.inviteId,
        tableId: item.tableId,
        fromProfileId: item.fromProfileId,
        fromDisplayName: item.fromDisplayName,
        fromAvatarUrl: safe(() => deps.getPublicProfile(item.fromProfileId)?.avatarUrl ?? null, null),
        expiresAt: item.expiresAt,
      }))
    deps.sendToConnection(connectionId, { type: 'table_invite_state', gameId: input.gameId, tableId: table?.tableId ?? null, outgoing, authorizedTableIds, incoming })
  }

  /** Масата стартира/закрива/изчезва → висящите ѝ покани се отменят (поканените получават известие). */
  function clearTable(gameId: string, tableId: string): void {
    const ids = byTable.get(tableKey(gameId, tableId))
    if (ids === undefined) return
    for (const inviteId of [...ids]) {
      const invite = remove(inviteId)
      if (invite !== null) deps.sendToProfile(invite.toProfileId, closedMessage('table_invite_cancelled', invite))
    }
  }

  function shutdown(): void {
    for (const entry of entries.values()) entry.cancelTimer()
    entries.clear()
    byTable.clear()
  }

  return {
    invite,
    cancel,
    respond,
    state,
    clearTable,
    shutdown,
    /** Висящите покани на масата (копия) — за тестове и бъдещи snapshot-и. */
    listPendingForTable: (gameId: string, tableId: string): TableInvite[] => pendingFor(gameId, tableId).map((item) => ({ ...item })),
    gameIds: (): readonly string[] => [...adapters.keys()],
  }
}

export type TableInviteService = ReturnType<typeof createTableInviteService>
