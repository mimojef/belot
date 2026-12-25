// Домино — канал на мача (Етап 5Е): игрови команди, защитено състояние към участниците, връщане в играта и непоказани резултати. Тънък слой между връзките (WebSocket) и модула на мачовете (runtime + трайно хранилище).
//
// Принципи (заданието на собственика за 5Е):
//   • Идентичността е само от удостоверената сървърна сесия: профилът е от връзката (`getConnection`), ролята/флагът — от общата проверка на 5А (`evaluateDominoAccess`); съобщението не носи „кой съм“.
//     Команда от изместена/остаряла връзка (`status !== 'connected'`) се игнорира без отговор и без промяна (W2) — мястото принадлежи на актуалната връзка.
//   • Състоянието към клиента е защитеният изглед на получателя от runtime (`getDelivery`): собствена ръка, брой плочки на другите — никога чужди ръце. Праща се към ЖИВАТА връзка на всеки участник при всеки приет
//     преход и при възстановяване на мача; при заявка — пълно състояние. Старите игрови команди никога не се повтарят автоматично: неясен запис → `pending`, окончателният изход идва със следващо съобщение.
//   • Активният мач се открива по ПРОФИЛ в трайното хранилище (не по връзка, браузър, устройство или сесия, и независимо от продължителността на прекъсването); при удостоверяване на връзката сървърът праща
//     `domino_active_match` (задължителното известие за връщане в играта — визуалният попъп е Етап 7), а при непоказани резултати — `domino_results`.
//   • Потвърждението на резултата от играча (`acknowledge_domino_result` → `markResultSeen`) е отделно от потвърждението на outbox към финансите.
//   • Без време, таймери и случайност (часът се подава); грешка на получател или модул никога не се разпространява към другите игри: всяко съобщение се обработва в защитена обвивка.

import type { DominoMatchEventView, DominoMatchView } from '../engine/index.js'
import type { DominoRuntimeCommandResult, DominoRuntimeDelivery, DominoRuntimeNotification } from '../runtime/index.js'
import type { DominoMarkResultSeen, DominoStoreActionResult, DominoStoreRead, DominoUnseenResult } from '../store/index.js'
import { evaluateDominoAccess, type DominoAccessSession } from '../tables/dominoAccess.js'
import { isDominoTestFeatureEnabled } from '../tables/dominoFeatureFlag.js'
import type { DominoMatchClientMessage, DominoMatchErrorCode, DominoMatchServerMessage, DominoMatchStateCause, DominoWireCommand, DominoWireResult } from '../protocol/dominoMatchProtocol.js'
import { readDominoMatchRequestId } from '../protocol/dominoMatchProtocol.js'

export type DominoChannelConnection = { profileId: string | null; status: string }

/** Какво каналът иска от модула на мачовете (структурно; `DominoMatchModule` го изпълнява). */
export type DominoChannelModulePort = {
  /** Команда към runtime (липсва runtime → отказ `module-not-ready`). */
  submitCommand: (matchId: string, actorId: string, command: unknown) => DominoRuntimeCommandResult
  getDelivery: (matchId: string, viewerId: string) => DominoRuntimeDelivery | null
  /** Участниците по места (за разпращането); null — мачът не е в runtime. */
  getMatchPlayers: (matchId: string) => readonly string[] | null
  /** Активният мач по профил от трайното хранилище; `unavailable` ≠ „няма“. */
  findActiveMatchOf: (profileId: string) => { status: 'ok'; matchId: string | null } | { status: 'unavailable' }
  findUnseenResults: (profileId: string) => DominoStoreRead<readonly DominoUnseenResult[]>
  markResultSeen: (matchId: string, profileId: string, seenAt: number) => DominoStoreActionResult<DominoMarkResultSeen>
}

export type DominoMatchChannelDeps = {
  getConnection: (connectionId: string) => DominoChannelConnection | null
  /** Авторитетната сесия на връзката (валидна, неотменена); null — няма. */
  getSession: (connectionId: string) => DominoAccessSession
  send: (connectionId: string, message: DominoMatchServerMessage) => void
  module: DominoChannelModulePort
  /** Епоха в ms (за `result_seen_at`). */
  nowMs: () => number
  isFeatureEnabled?: () => boolean
  onError: (cause: unknown) => void
}

const MESSAGES: Record<DominoMatchErrorCode, string> = {
  unauthenticated: 'Трябва да влезеш в профила си.',
  domino_not_available: 'Домино не е достъпно за този профил.',
  server_unavailable: 'Домино не е достъпно в момента. Опитай отново.',
  invalid_input: 'Невалидно съобщение.',
  match_not_found: 'Този мач не е намерен.',
  not_a_participant: 'Не участваш в този мач.',
  busy: 'Сървърът е зает. Опитай отново.',
}

export function createDominoMatchChannel(deps: DominoMatchChannelDeps) {
  const isFeatureEnabled = deps.isFeatureEnabled ?? isDominoTestFeatureEnabled
  /** Живата връзка на профила (една; по-новата измества по-старата) — само за разпращане; командите се оценяват спрямо състоянието на връзката. */
  const liveByProfile = new Map<string, string>()
  /** Команди с неясен запис, чийто изход още не е известен: `matchId|actorId` → къде да се върне окончателният изход. Без повторение. */
  const pending = new Map<string, { connectionId: string; requestId: string | undefined }>()
  const players = new Map<string, readonly string[]>()
  const counters = { commands: 0, accepted: 0, rejected: 0, pending: 0, ignoredDisplaced: 0, deliveries: 0, stateRequests: 0, announced: 0, errors: 0 }
  let stopped = false

  function report(cause: unknown): void {
    counters.errors += 1
    try { deps.onError(cause) } catch { /* грешката на самия отчет не се разпространява */ }
  }
  function send(connectionId: string | undefined, message: DominoMatchServerMessage): void {
    if (connectionId === undefined) return
    try { deps.send(connectionId, message) } catch (cause) { report(cause) }
  }
  function sendError(connectionId: string, code: DominoMatchErrorCode, options: { requestId?: string; matchId?: string } = {}): void {
    send(connectionId, {
      type: 'domino_match_error',
      code,
      message: MESSAGES[code],
      ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
      ...(options.matchId === undefined ? {} : { matchId: options.matchId }),
    })
  }
  const withRequest = (requestId: string | undefined): { requestId?: string } => (requestId === undefined ? {} : { requestId })

  // ── Достъп ──
  /**
   * `entitled` — флагът е включен и ролята е допустима (общата проверка на 5А): само такъв профил ползва лобито и нови маси. Профил БЕЗ право (изключен флаг, липсваща/загубена роля) пак е удостоверен и има достъп
   * САМО до собствения си активен мач (команди, състояние, връщане, резултати) — започнатите мачове се довършват независимо от флага (Етап 5З).
   */
  type Access = { allowed: true; profileId: string; entitled: boolean } | { allowed: false; code: 'unauthenticated' }
  /** Профилът е от връзката; сесията трябва да е валидна и на същия профил; правото за Домино е отделно (виж `Access`). */
  function accessOf(connectionId: string): Access {
    const connection = deps.getConnection(connectionId)
    const profileId = connection?.profileId ?? null
    let session: DominoAccessSession = null
    try { session = deps.getSession(connectionId) } catch (cause) { report(cause) }
    if (session === null || profileId === null || session.profile.profileId !== profileId) return { allowed: false, code: 'unauthenticated' }
    return { allowed: true, profileId, entitled: evaluateDominoAccess(session, isFeatureEnabled).allowed }
  }

  /** Собственият активен мач на профил без право на Домино: единственият, до който има достъп. */
  function ownMatchOf(profileId: string): { ok: true; matchId: string } | { ok: false; code: 'domino_not_available' | 'server_unavailable' } {
    const found = deps.module.findActiveMatchOf(profileId)
    if (found.status !== 'ok') return { ok: false, code: 'server_unavailable' }
    return found.matchId === null ? { ok: false, code: 'domino_not_available' } : { ok: true, matchId: found.matchId }
  }

  // ── Изгледи ──
  const botControlledOf = (view: DominoMatchView, profileId: string): boolean =>
    view.players.some((player) => player.playerId === profileId && player.status === 'active' && player.control === 'bot')

  function stateMessage(delivery: DominoRuntimeDelivery, cause: DominoMatchStateCause, requestId: string | undefined, full: boolean): DominoMatchServerMessage {
    const resync = full || delivery.resync === true
    return {
      type: 'domino_match_state',
      matchId: delivery.matchId,
      ...withRequest(requestId),
      cause,
      revision: delivery.revision,
      prevRevision: delivery.prevRevision,
      resync,
      view: delivery.view,
      events: resync ? [] : (delivery.events as readonly DominoMatchEventView[]),
    }
  }

  function playersOf(matchId: string): readonly string[] | null {
    const known = players.get(matchId)
    if (known !== undefined) return known
    const fresh = deps.module.getMatchPlayers(matchId)
    if (fresh !== null) players.set(matchId, fresh)
    return fresh
  }

  /** Към живата връзка на всеки участник — неговият защитен изглед (кеширан за ревизията в runtime). Връзка без право/изместена не получава нищо. */
  function deliverToParticipants(matchId: string, cause: DominoMatchStateCause): void {
    const participants = playersOf(matchId)
    if (participants === null) return
    for (const profileId of participants) {
      const connectionId = liveByProfile.get(profileId)
      if (connectionId === undefined) continue
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected' || connection.profileId !== profileId) { liveByProfile.delete(profileId); continue }
      try {
        const delivery = deps.module.getDelivery(matchId, profileId)
        if (delivery === null || delivery.audience !== 'participant') continue
        counters.deliveries += 1
        send(connectionId, stateMessage(delivery, cause, undefined, cause !== 'update'))
      } catch (cause2) {
        report(cause2)
      }
    }
  }

  // ── Връщане в играта ──
  /** Задължителното известие за активен мач (по профил) и непоказаните резултати: при удостоверяване на връзката и при заявка. */
  function announce(connectionId: string, profileId: string): boolean {
    const found = deps.module.findActiveMatchOf(profileId)
    const hasMatch = found.status === 'ok' && found.matchId !== null
    if (found.status === 'ok' && found.matchId !== null) {
      let botControlled = false
      let phase = 'recovering'
      try {
        const delivery = deps.module.getDelivery(found.matchId, profileId)
        if (delivery !== null) { botControlled = botControlledOf(delivery.view, profileId); phase = delivery.view.phase }
      } catch (cause) { report(cause) }
      counters.announced += 1
      send(connectionId, { type: 'domino_active_match', matchId: found.matchId, botControlled, phase })
    }
    const results = unseenResults(profileId)
    if (results !== null && results.length > 0) send(connectionId, { type: 'domino_results', results })
    return hasMatch
  }

  function unseenResults(profileId: string): DominoWireResult[] | null {
    const unseen = deps.module.findUnseenResults(profileId)
    if (unseen.status !== 'ok') return null
    return unseen.value.map((item) => ({
      matchId: item.matchId,
      winnerProfileId: item.result.winnerProfileId,
      reason: item.result.reason,
      winnerControlledByBot: item.result.winnerControlledByBot,
      finishedAt: item.result.finishedAt,
      finalScore: item.participant.finalScore,
      resultDue: item.participant.resultDue,
    }))
  }

  // ── Команди на клиента ──
  function submit(connectionId: string, profileId: string, message: Extract<DominoMatchClientMessage, { type: 'submit_domino_command' }>): void {
    counters.commands += 1
    // Идентичността е от сесията: липсващ `playerId` се попълва; подаден различен се отказва от двигателя (`actor-mismatch`).
    const command: DominoWireCommand & { matchId: string } = { ...message.command, matchId: message.matchId, playerId: message.command.playerId ?? profileId }
    const result = deps.module.submitCommand(message.matchId, profileId, command)
    if (result.status === 'accepted') {
      counters.accepted += 1
      send(connectionId, { type: 'domino_command_result', matchId: message.matchId, ...withRequest(message.requestId), status: 'accepted', revision: result.revision })
      return
    }
    if (result.status === 'pending') {
      counters.pending += 1
      pending.set(`${message.matchId}\u0000${profileId}`, { connectionId, requestId: message.requestId })
      send(connectionId, { type: 'domino_command_result', matchId: message.matchId, ...withRequest(message.requestId), status: 'pending' })
      return
    }
    counters.rejected += 1
    // Отказът (вкл. `module-not-ready`/`server-unavailable`/`overloaded`) се връща като е; клиентът решава изрично дали да опита пак — сървърът никога не повтаря команда.
    send(connectionId, { type: 'domino_command_result', matchId: message.matchId, ...withRequest(message.requestId), status: 'rejected', reason: result.reason })
  }

  function requestState(connectionId: string, profileId: string, message: Extract<DominoMatchClientMessage, { type: 'request_domino_match_state' }>): void {
    counters.stateRequests += 1
    let matchId = message.matchId
    if (matchId === undefined) {
      const found = deps.module.findActiveMatchOf(profileId)
      if (found.status !== 'ok') { sendError(connectionId, 'server_unavailable', withRequest(message.requestId)); return }
      if (found.matchId === null) { send(connectionId, { type: 'domino_match_none', ...withRequest(message.requestId) }); return }
      matchId = found.matchId
    }
    const delivery = deps.module.getDelivery(matchId, profileId)
    if (delivery === null) {
      // Мачът не е в runtime: още не е възстановен (повтори по-късно) или не съществува.
      const found = deps.module.findActiveMatchOf(profileId)
      const known = found.status === 'ok' && found.matchId === matchId
      sendError(connectionId, known || found.status !== 'ok' ? 'server_unavailable' : 'match_not_found', { ...withRequest(message.requestId), matchId })
      return
    }
    if (delivery.audience !== 'participant') { sendError(connectionId, 'not_a_participant', { ...withRequest(message.requestId), matchId }); return }
    liveByProfile.set(profileId, connectionId)
    send(connectionId, stateMessage(delivery, 'request', message.requestId, true))
  }

  /**
   * Входът на съобщенията на мача. Никога не хвърля. Изместена/остаряла връзка — без отговор; без достъп — типизиран отказ; докато сървърът се спира — `server_unavailable`.
   */
  function handle(connectionId: string, message: DominoMatchClientMessage, shuttingDown = false): void {
    try {
      const connection = deps.getConnection(connectionId)
      if (connection === null) return
      if (connection.status !== 'connected') { counters.ignoredDisplaced += 1; return } // W2
      const requestId = message.requestId
      const access = accessOf(connectionId)
      if (!access.allowed) { sendError(connectionId, access.code, withRequest(requestId)); return }
      if (shuttingDown || stopped) { sendError(connectionId, 'server_unavailable', withRequest(requestId)); return }
      const profileId = access.profileId
      switch (message.type) {
        case 'submit_domino_command': {
          if (!access.entitled) {
            const own = ownMatchOf(profileId)
            if (!own.ok) { sendError(connectionId, own.code, { ...withRequest(requestId), matchId: message.matchId }); return }
            if (own.matchId !== message.matchId) { sendError(connectionId, 'domino_not_available', { ...withRequest(requestId), matchId: message.matchId }); return }
          }
          submit(connectionId, profileId, message)
          return
        }
        case 'request_domino_match_state': {
          let asked = message
          if (!access.entitled) {
            const own = ownMatchOf(profileId)
            if (!own.ok) { sendError(connectionId, own.code, withRequest(requestId)); return }
            if (message.matchId !== undefined && message.matchId !== own.matchId) { sendError(connectionId, 'domino_not_available', { ...withRequest(requestId), matchId: message.matchId }); return }
            asked = { ...message, matchId: own.matchId }
          }
          requestState(connectionId, profileId, asked)
          return
        }
        case 'request_domino_results': {
          const results = unseenResults(profileId)
          if (results === null) { sendError(connectionId, 'server_unavailable', withRequest(requestId)); return }
          send(connectionId, { type: 'domino_results', ...withRequest(requestId), results })
          return
        }
        case 'acknowledge_domino_result': {
          const marked = deps.module.markResultSeen(message.matchId, profileId, deps.nowMs())
          if (marked.status !== 'done') { sendError(connectionId, 'server_unavailable', { ...withRequest(requestId), matchId: message.matchId }); return }
          send(connectionId, { type: 'domino_result_acknowledged', ...withRequest(requestId), matchId: message.matchId, status: marked.value })
          return
        }
      }
    } catch (cause) {
      report(cause)
    }
  }

  /** Познат тип на мача със грешна форма: типизиран отказ (след проверка на достъпа и връзката), без промяна. */
  function rejectInvalid(connectionId: string, raw: unknown): void {
    try {
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected') return
      const requestId = readDominoMatchRequestId(raw)
      const access = accessOf(connectionId)
      sendError(connectionId, access.allowed ? 'invalid_input' : access.code, withRequest(requestId))
    } catch (cause) {
      report(cause)
    }
  }

  /** Удостоверена връзка (нова или възстановена): тя е живата връзка на профила; ако профилът има активен мач/резултати — известие. Без достъп — нищо. */
  function onConnectionOpened(connectionId: string): void {
    try {
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected') return
      const access = accessOf(connectionId)
      if (!access.allowed) return
      if (access.entitled) liveByProfile.set(access.profileId, connectionId)
      // Профил без право на Домино се регистрира като жива връзка само ако има собствен активен мач (иначе каналът не пази нищо за него).
      const hasMatch = announce(connectionId, access.profileId)
      if (!access.entitled && hasMatch) liveByProfile.set(access.profileId, connectionId)
    } catch (cause) {
      report(cause)
    }
  }

  /** Затворена връзка: не е напускане на мача. Освобождава само разпращането към нея; висящите изходи на команди не се повтарят. */
  function onConnectionClosed(connectionId: string): void {
    for (const [profileId, live] of liveByProfile) if (live === connectionId) liveByProfile.delete(profileId)
    for (const [key, entry] of pending) if (entry.connectionId === connectionId) pending.delete(key)
  }

  /** Известията на runtime (през модула): състоянието към участниците; окончателният изход на команда с неясен запис. */
  function onNotification(note: DominoRuntimeNotification): void {
    try {
      switch (note.kind) {
        case 'match-updated':
          deliverToParticipants(note.matchId, 'update')
          return
        case 'match-recovered':
          players.delete(note.matchId)
          deliverToParticipants(note.matchId, 'recovered')
          return
        case 'match-finished':
          players.delete(note.matchId)
          return
        case 'command-resolved': {
          const key = `${note.matchId}\u0000${note.actorId}`
          const entry = pending.get(key)
          if (entry === undefined) return
          pending.delete(key)
          send(entry.connectionId, {
            type: 'domino_command_result',
            matchId: note.matchId,
            ...withRequest(entry.requestId),
            status: note.outcome,
            resolved: true,
            revision: note.revision,
            ...(note.outcome === 'rejected' ? { reason: note.reason } : {}),
          })
          return
        }
        default:
          return
      }
    } catch (cause) {
      report(cause)
    }
  }

  /** Мачът току-що е започнал (след доказан запис): първото състояние към участниците (клиентът го получава и без заявка). */
  function onMatchStarted(matchId: string): void {
    try {
      players.delete(matchId)
      deliverToParticipants(matchId, 'update')
    } catch (cause) {
      report(cause)
    }
  }

  function shutdown(): void {
    stopped = true
    liveByProfile.clear()
    pending.clear()
    players.clear()
  }

  return {
    handle,
    rejectInvalid,
    onConnectionOpened,
    onConnectionClosed,
    onNotification,
    onMatchStarted,
    shutdown,
    stats: () => ({ ...counters, live: liveByProfile.size, pending: pending.size, cachedMatches: players.size }),
  }
}

export type DominoMatchChannel = ReturnType<typeof createDominoMatchChannel>
