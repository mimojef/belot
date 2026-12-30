// Домино — НАБЛЮДЕНИЕ на активен мач („Гледай“). Регистърът на зрителите и доставката на публичния изглед; по образеца на Свара и Човече, върху вече готовия публичен изглед на runtime (`audience: 'public'`).
//
// Правила (заданието на собственика):
//   • Зрителят вижда САМО публичното: брой плочки на всеки играч, публичната верига, брой в купчината, редът и срокът на хода, точките. Скритите плочки и купчината никога не разкриват стойностите си — дори в
//     сървърните съобщения: всяка доставка минава през `isPublicSafe` (fail-closed: подозрителен изглед не се праща никому, наблюдението се прекратява).
//   • Зрителят НЕ влиза в runtime, в оркестратора и във финансите: тук няма запис, няма команда към мача, няма емотикон, няма глас и няма чат. Командите на връзка, която гледа, се отказват (виж `isSpectating`).
//   • Достъп (същите ограничения като Свара/Човече), проверявани при записването И наново при всяка доставка и периодично (`revalidate`): достъп до Домино (флаг + роля), профил, който НЕ е участник в мача
//     (никога не гледа собствения си и няма собствен активен мач), мачът е в ход, заключена маса — само за поканените, активен VIP. Една връзка гледа най-много един мач.
//   • Краят е изричен: `domino_spectator_ended` с причина (мачът приключи, вече не е наличен, правото отпадна, VIP изтече, зрителят си тръгна). При край на мача зрителят първо получава крайното състояние.
//   • Участниците получават кой гледа (`domino_spectators`) — никога обратното.
// Без време, таймери и случайност (периодичната проверка се вика отвън); грешка в получател или модул никога не се разпространява към другите игри.

import type { DominoRuntimeDelivery, DominoRuntimeNotification } from '../runtime/index.js'
import type { DominoGiftServerMessage } from '../protocol/dominoMatchProtocol.js'
import { evaluateDominoAccess, type DominoAccessSession } from '../tables/dominoAccess.js'
import { isDominoTestFeatureEnabled } from '../tables/dominoFeatureFlag.js'
import { readDominoSpectatorRequestId, type DominoSpectatorClientMessage, type DominoSpectatorEndReason, type DominoSpectatorErrorCode, type DominoSpectatorServerMessage, type DominoSpectatorViewer } from '../protocol/dominoSpectatorProtocol.js'
import type { DominoWatchAccess } from './dominoWatchAccess.js'

export type DominoSpectatorConnection = { profileId: string | null; status: string }

/** Какво зрителите искат от модула на мачовете (структурно; `DominoMatchModule` го изпълнява). Само четене. */
export type DominoSpectatorModulePort = {
  /** Публичният изглед на мача (един общ за всички зрители; кеширан от runtime за ревизията); null — мачът не е в runtime. */
  getPublicDelivery: (matchId: string) => DominoRuntimeDelivery | null
  /** Участниците на мача по места; null — мачът не е в runtime. */
  getMatchPlayers: (matchId: string) => readonly string[] | null
  /** Заключена маса и поканените, записани при старта; `unavailable` — хранилището не отговаря (fail-closed). */
  getWatchAccess: (matchId: string) => { status: 'ok'; value: DominoWatchAccess } | { status: 'unavailable' }
  /** Активният мач на профила (по профил); `unavailable` ≠ „няма“. */
  findActiveMatchOf: (profileId: string) => { status: 'ok'; matchId: string | null } | { status: 'unavailable' }
}

export type DominoSpectatorDeps = {
  getConnection: (connectionId: string) => DominoSpectatorConnection | null
  /** Авторитетната сесия на връзката (валидна, неотменена); null — няма. */
  getSession: (connectionId: string) => DominoAccessSession
  send: (connectionId: string, message: DominoSpectatorServerMessage | DominoGiftServerMessage) => void
  module: DominoSpectatorModulePort
  /** Активен VIP на профила (наблюдението е VIP функция, както в Свара и Човече). */
  isVipActive: (profileId: string) => boolean
  /** Публичното име за индикатора към участниците; null — непознато. */
  getDisplayName: (profileId: string) => string | null
  /** Известие към живите връзки на участниците на мача. */
  sendToParticipants: (matchId: string, message: DominoSpectatorServerMessage) => void
  /** Зрителят току-що започна да гледа (след първото публично състояние): пресен изглед на несъстоянийните неща — активните подаръци върху аватарите (без полет). */
  onWatchStarted?: (connectionId: string, matchId: string) => void
  isFeatureEnabled?: () => boolean
  onError: (cause: unknown) => void
}

const MESSAGES: Record<DominoSpectatorErrorCode, string> = {
  unauthenticated: 'Трябва да влезеш в профила си.',
  domino_not_available: 'Домино не е достъпно за този профил.',
  server_unavailable: 'Наблюдението не е достъпно в момента. Опитай отново.',
  invalid_input: 'Невалидно съобщение.',
  match_not_found: 'Този мач не е намерен.',
  table_locked: 'Масата е заключена — наблюдението е само за поканени.',
  vip_required: 'Наблюдението е само за VIP.',
  wrong_phase: 'Мачът вече не е в ход.',
  not_allowed: 'Не можеш да гледаш този мач.',
}

/**
 * Ключове, които никога не бива да присъстват в съобщение към зрител (скрити плочки, купчина, позиции, семе, глас, награда). Допълнителна защита поверх публичния изглед на двигателя; личният дял на изгледа
 * (`round.own`) е null и се проверява структурно (самият ключ `own` е част от формата).
 */
const FORBIDDEN_KEYS = /"(?:slotId|slotIds|drawSlotIds|seed|snapshot|botActionAt|boneyard|hand|hands|actions|voiceTableId|voiceSpeak|prizeAmount)"\s*:/

type Watcher = { matchId: string; profileId: string; lastRevision: number | null }

export function createDominoSpectators(deps: DominoSpectatorDeps) {
  const isFeatureEnabled = deps.isFeatureEnabled ?? isDominoTestFeatureEnabled
  const watchers = new Map<string, Watcher>()
  const byMatch = new Map<string, Set<string>>()
  /** Участниците на мача (непроменими за живота му) и правото за наблюдение — четат се веднъж на мач. */
  const participantsOf = new Map<string, readonly string[]>()
  const accessOf = new Map<string, DominoWatchAccess>()
  /** Проверен веднъж на ревизия публичен изглед (обектът е замразен и кеширан от runtime). */
  const verified = new WeakMap<DominoRuntimeDelivery, boolean>()
  const counters = { watches: 0, rejected: 0, deliveries: 0, ended: 0, unsafe: 0, errors: 0 }
  let stopped = false

  function report(cause: unknown): void {
    counters.errors += 1
    try { deps.onError(cause) } catch { /* грешката на самия отчет не се разпространява */ }
  }
  function send(connectionId: string, message: DominoSpectatorServerMessage | DominoGiftServerMessage): void {
    try { deps.send(connectionId, message) } catch (cause) { report(cause) }
  }
  function sendError(connectionId: string, code: DominoSpectatorErrorCode, options: { requestId?: string; matchId?: string } = {}): void {
    counters.rejected += 1
    send(connectionId, {
      type: 'domino_spectator_error',
      code,
      message: MESSAGES[code],
      ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
      ...(options.matchId === undefined ? {} : { matchId: options.matchId }),
    })
  }

  // ── Публичност на изгледа ──
  function isPublicSafe(delivery: DominoRuntimeDelivery): boolean {
    const known = verified.get(delivery)
    if (known !== undefined) return known
    let safe = false
    try {
      const round = delivery.view.round
      safe = delivery.audience === 'public' && round.own === null && round.viewer.playerId === null && round.viewer.role === 'spectator'
        && !delivery.events.some((event) => event.type === 'tile-drawn' && ('tile' in event || 'slotId' in event))
        && !FORBIDDEN_KEYS.test(JSON.stringify({ view: delivery.view, events: delivery.events }))
    } catch (cause) {
      report(cause)
    }
    verified.set(delivery, safe)
    return safe
  }

  // ── Право ──
  type Rights = { ok: true; profileId: string } | { ok: false; code: DominoSpectatorErrorCode; reason: DominoSpectatorEndReason }

  function participants(matchId: string): readonly string[] | null {
    const known = participantsOf.get(matchId)
    if (known !== undefined) return known
    const fresh = deps.module.getMatchPlayers(matchId)
    if (fresh !== null) participantsOf.set(matchId, fresh)
    return fresh
  }
  function watchAccess(matchId: string): DominoWatchAccess | null {
    const known = accessOf.get(matchId)
    if (known !== undefined) return known
    const fresh = deps.module.getWatchAccess(matchId)
    if (fresh.status !== 'ok') return null
    accessOf.set(matchId, fresh.value)
    return fresh.value
  }

  /** Правото на връзката да гледа мача — проверява се при записването и наново при всяка доставка. НЕ проверява фазата (крайното състояние се доставя на вече записаните). */
  function evaluateRights(connectionId: string, matchId: string): Rights {
    const connection = deps.getConnection(connectionId)
    if (connection === null || connection.status !== 'connected') return { ok: false, code: 'unauthenticated', reason: 'forbidden' }
    let session: DominoAccessSession = null
    try { session = deps.getSession(connectionId) } catch (cause) { report(cause) }
    const profileId = connection.profileId
    if (session === null || profileId === null || session.profile.profileId !== profileId) return { ok: false, code: 'unauthenticated', reason: 'forbidden' }
    if (!evaluateDominoAccess(session, isFeatureEnabled).allowed) return { ok: false, code: 'domino_not_available', reason: 'forbidden' }
    const players = participants(matchId)
    if (players === null) return { ok: false, code: 'match_not_found', reason: 'unavailable' }
    if (players.includes(profileId)) return { ok: false, code: 'not_allowed', reason: 'forbidden' }
    const access = watchAccess(matchId)
    if (access === null) return { ok: false, code: 'server_unavailable', reason: 'unavailable' }
    if (access.locked && !access.authorizedProfileIds.has(profileId)) return { ok: false, code: 'table_locked', reason: 'forbidden' }
    if (!deps.isVipActive(profileId)) return { ok: false, code: 'vip_required', reason: 'vip_required' }
    return { ok: true, profileId }
  }

  // ── Регистър ──
  function viewersOf(matchId: string): DominoSpectatorViewer[] {
    const result: DominoSpectatorViewer[] = []
    const seen = new Set<string>()
    for (const connectionId of byMatch.get(matchId) ?? []) {
      const watcher = watchers.get(connectionId)
      if (watcher === undefined || seen.has(watcher.profileId)) continue
      seen.add(watcher.profileId)
      let displayName: string | null = null
      try { displayName = deps.getDisplayName(watcher.profileId) } catch (cause) { report(cause) }
      result.push({ profileId: watcher.profileId, displayName: displayName ?? 'Играч' })
    }
    return result
  }
  function publishViewers(matchId: string): void {
    try { deps.sendToParticipants(matchId, { type: 'domino_spectators', matchId, spectators: viewersOf(matchId) }) } catch (cause) { report(cause) }
  }
  function drop(connectionId: string): Watcher | undefined {
    const watcher = watchers.get(connectionId)
    if (watcher === undefined) return undefined
    watchers.delete(connectionId)
    const set = byMatch.get(watcher.matchId)
    set?.delete(connectionId)
    if (set !== undefined && set.size === 0) byMatch.delete(watcher.matchId)
    return watcher
  }
  /** Прекратява наблюдението на връзката: изричен край към зрителя (по желание) и ново състояние на индикатора при участниците. */
  function end(connectionId: string, reason: DominoSpectatorEndReason, notify = true): void {
    const watcher = drop(connectionId)
    if (watcher === undefined) return
    counters.ended += 1
    if (notify) send(connectionId, { type: 'domino_spectator_ended', matchId: watcher.matchId, reason })
    publishViewers(watcher.matchId)
  }
  function endAll(matchId: string, reason: DominoSpectatorEndReason): void {
    for (const connectionId of [...(byMatch.get(matchId) ?? [])]) end(connectionId, reason)
  }
  function forgetMatch(matchId: string): void {
    participantsOf.delete(matchId)
    accessOf.delete(matchId)
  }

  // ── Доставка ──
  function deliver(connectionId: string, matchId: string, delivery: DominoRuntimeDelivery, forceFull: boolean): void {
    const watcher = watchers.get(connectionId)
    if (watcher === undefined || watcher.matchId !== matchId) return
    const rights = evaluateRights(connectionId, matchId)
    if (!rights.ok) { end(connectionId, rights.reason); return }
    // Пълно състояние: първо за връзката, пропуснат преход или състояние без игрови събития (компенсация/възстановяване); иначе — събитията на прехода за анимацията.
    const resync = forceFull || watcher.lastRevision === null || delivery.resync === true || watcher.lastRevision !== delivery.prevRevision
    watcher.lastRevision = delivery.revision
    counters.deliveries += 1
    send(connectionId, {
      type: 'domino_spectator_update',
      matchId,
      revision: delivery.revision,
      prevRevision: delivery.prevRevision,
      resync,
      view: delivery.view,
      events: resync ? [] : delivery.events,
    })
  }

  /** Публичното състояние към всички зрители на мача. Подозрителен изглед → никой не го получава, наблюдението се прекратява. */
  function deliverToWatchers(matchId: string, forceFull: boolean): void {
    const connections = byMatch.get(matchId)
    if (connections === undefined || connections.size === 0) return
    const delivery = deps.module.getPublicDelivery(matchId)
    if (delivery === null) { endAll(matchId, 'unavailable'); return }
    if (!isPublicSafe(delivery)) {
      counters.unsafe += 1
      report(new Error(`domino spectators: the public view of ${matchId} failed the safety check — spectating ended`))
      endAll(matchId, 'unavailable')
      return
    }
    for (const connectionId of [...connections]) deliver(connectionId, matchId, delivery, forceFull)
  }

  // ── Входът на съобщенията ──
  function watch(connectionId: string, profileId: string, message: Extract<DominoSpectatorClientMessage, { type: 'watch_domino_match' }>): void {
    const requestId = message.requestId
    const context = { ...(requestId === undefined ? {} : { requestId }), matchId: message.matchId }
    const rights = evaluateRights(connectionId, message.matchId)
    if (!rights.ok) { sendError(connectionId, rights.code, context); return }
    const delivery = deps.module.getPublicDelivery(message.matchId)
    if (delivery === null) { sendError(connectionId, 'match_not_found', context); return }
    if (delivery.view.phase === 'finished') { sendError(connectionId, 'wrong_phase', context); return }
    // Участник в друг (собствен) активен мач не гледа: състоянието му е отделно и задължително („Върни се“); неясно → отказ.
    const own = deps.module.findActiveMatchOf(profileId)
    if (own.status !== 'ok') { sendError(connectionId, 'server_unavailable', context); return }
    if (own.matchId !== null) { sendError(connectionId, 'not_allowed', context); return }
    if (!isPublicSafe(delivery)) {
      counters.unsafe += 1
      report(new Error(`domino spectators: the public view of ${message.matchId} failed the safety check — watch refused`))
      sendError(connectionId, 'server_unavailable', context)
      return
    }
    const previous = watchers.get(connectionId)
    if (previous !== undefined && previous.matchId !== message.matchId) end(connectionId, 'left', false)
    let current = watchers.get(connectionId)
    if (current === undefined) {
      current = { matchId: message.matchId, profileId, lastRevision: null }
      watchers.set(connectionId, current)
      const set = byMatch.get(message.matchId) ?? new Set<string>()
      set.add(connectionId)
      byMatch.set(message.matchId, set)
      counters.watches += 1
    }
    current.lastRevision = null // повторно „Гледай“ на същия мач → ново пълно състояние
    deliver(connectionId, message.matchId, delivery, true)
    if (watchers.get(connectionId)?.matchId === message.matchId) {
      try { deps.onWatchStarted?.(connectionId, message.matchId) } catch (cause) { report(cause) }
    }
    publishViewers(message.matchId)
  }

  function handle(connectionId: string, message: DominoSpectatorClientMessage, shuttingDown = false): void {
    try {
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected') return // изместена/остаряла връзка — без отговор
      const requestId = message.requestId
      const withRequest = { ...(requestId === undefined ? {} : { requestId }), matchId: message.matchId }
      let session: DominoAccessSession = null
      try { session = deps.getSession(connectionId) } catch (cause) { report(cause) }
      const profileId = connection.profileId
      if (session === null || profileId === null || session.profile.profileId !== profileId) { sendError(connectionId, 'unauthenticated', withRequest); return }
      if (message.type === 'unwatch_domino_match') {
        // Изходът винаги е позволен (и при спиране на сървъра): само ако наистина гледа този мач.
        if (watchers.get(connectionId)?.matchId === message.matchId) end(connectionId, 'left')
        return
      }
      if (shuttingDown || stopped) { sendError(connectionId, 'server_unavailable', withRequest); return }
      watch(connectionId, profileId, message)
    } catch (cause) {
      report(cause)
    }
  }

  /** Познат тип със грешна форма: типизиран отказ (след проверка на връзката), без промяна. */
  function rejectInvalid(connectionId: string, raw: unknown): void {
    try {
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected') return
      const requestId = readDominoSpectatorRequestId(raw)
      let session: DominoAccessSession = null
      try { session = deps.getSession(connectionId) } catch (cause) { report(cause) }
      const authenticated = session !== null && connection.profileId !== null && session.profile.profileId === connection.profileId
      sendError(connectionId, authenticated ? 'invalid_input' : 'unauthenticated', requestId === undefined ? {} : { requestId })
    } catch (cause) {
      report(cause)
    }
  }

  // ── Събития на runtime ──
  function onNotification(note: DominoRuntimeNotification): void {
    try {
      switch (note.kind) {
        case 'match-updated':
          deliverToWatchers(note.matchId, false)
          return
        case 'match-recovered':
          // Мачът е възстановен след повреда/рестарт: участниците (и кешът) се четат наново; зрителите получават пълно състояние.
          forgetMatch(note.matchId)
          deliverToWatchers(note.matchId, true)
          return
        case 'match-finished':
          // Крайното състояние (ако още не е доставено) и после изричният край: екранът на зрителя показва резултата и се връща в лобито при изход.
          deliverToWatchers(note.matchId, false)
          endAll(note.matchId, 'finished')
          forgetMatch(note.matchId)
          return
        case 'match-faulted':
          endAll(note.matchId, 'unavailable')
          forgetMatch(note.matchId)
          return
        default:
          return
      }
    } catch (cause) {
      report(cause)
    }
  }

  /** Затворена връзка: зрителят изчезва (без съобщение към него); участниците виждат новия списък. */
  function onConnectionClosed(connectionId: string): void {
    try { end(connectionId, 'left', false) } catch (cause) { report(cause) }
  }

  /** Периодична повторна проверка (VIP, роля/флаг, мач): всеки зрител, загубил правото си, получава изричен край. Вика се отвън (общият таймер на сървъра). */
  function revalidate(): void {
    try {
      for (const [connectionId, watcher] of [...watchers]) {
        const rights = evaluateRights(connectionId, watcher.matchId)
        if (!rights.ok) { end(connectionId, rights.reason); continue }
        if (deps.module.getPublicDelivery(watcher.matchId) === null) end(connectionId, 'unavailable')
      }
    } catch (cause) {
      report(cause)
    }
  }

  /** Профилите са започнали собствен мач: наблюдението на всички техни връзки приключва (без съобщение за „мачът приключи“ — той тече). */
  function endForProfiles(profileIds: readonly string[]): void {
    try {
      const ids = new Set(profileIds)
      for (const [connectionId, watcher] of [...watchers]) if (ids.has(watcher.profileId)) end(connectionId, 'forbidden')
    } catch (cause) {
      report(cause)
    }
  }

  /**
   * Списъкът на зрителите за участник, който току-що е получил пълно състояние. Праща се ВИНАГИ (и празен): така клиентът има начален списък за мача — първият списък след пълно състояние е без звук,
   * а звукът при появата на иконата „Гледат“ е само при реален преход от 0 към ≥ 1 (като в Белот, „Свара“ и „Човече“).
   */
  function viewersMessage(matchId: string): DominoSpectatorServerMessage {
    return { type: 'domino_spectators', matchId, spectators: viewersOf(matchId) }
  }

  function shutdown(): void {
    stopped = true
    watchers.clear()
    byMatch.clear()
    participantsOf.clear()
    accessOf.clear()
  }

  return {
    handle,
    rejectInvalid,
    onNotification,
    onConnectionClosed,
    revalidate,
    shutdown,
    endForProfiles,
    viewersMessage,
    /** Подарък в мача към всички, които в момента го гледат (презентация; само публични полета). */
    sendToWatchers: (matchId: string, message: DominoGiftServerMessage): void => {
      for (const connectionId of [...(byMatch.get(matchId) ?? [])]) send(connectionId, message)
    },
    /** Връзката гледа мач (общо) / точно този мач (за отказ на игрови команди към него). */
    isSpectating: (connectionId: string): boolean => watchers.has(connectionId),
    isWatching: (connectionId: string, matchId: string): boolean => watchers.get(connectionId)?.matchId === matchId,
    /** Профилът гледа мач през някоя връзка (общият изглед за администратор/диагностика). */
    isProfileSpectating: (profileId: string): boolean => { for (const watcher of watchers.values()) if (watcher.profileId === profileId) return true; return false },
    spectatorCount: (matchId: string): number => byMatch.get(matchId)?.size ?? 0,
    stats: () => ({ ...counters, watching: watchers.size, matches: byMatch.size }),
  }
}

export type DominoSpectators = ReturnType<typeof createDominoSpectators>
