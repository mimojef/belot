// Net-recovery, Етап 1А-1 — структурирана диагностика на Ludo lifecycle:
// напускане на мач, приключване на мач, прекъсване/връщане на връзка и
// поемане от бот. САМО наблюдение (D11/D12 в docs/net-recovery/INCIDENT.md).
//
// Правила (виж и ARCHITECTURE.md A§11.1, A§12):
//  - Нищо тук не променя игрови правила, финанси, статистика, таймери или
//    логиката на ludoMatchRuntime. Модулът само ЧЕТЕ вече взети решения.
//  - Без DB записи, без файлове, без таймери: един лог ред (PM2 stdout) на
//    събитие, всеки ред се сглобява от изричен whitelist на полета.
//  - Никога: токени, cookies, IP, имена, e-mail, карти. Само опаки
//    идентификатори (matchId, profileId, connectionId) — както `[resume]`.
//  - Обемът е ограничен: прозорец с лимит на редове за всеки таг (с един
//    обобщаващ ред за пропуснатите), за `[ludo-link]` — още и cooldown по
//    ключ със сгъване на повторенията; всички карти са с горна граница.
//  - Грешка в диагностиката НИКОГА не стига до игровия control flow.

import { createRateLimitedLogWriter, sanitizeDiagnosticText } from './reconnectDiagnostics.js'

const MINUTE_MS = 60_000
/** Редове в минута за таг (по ARCHITECTURE A§11.1; link е по-висок заради пикове при масово прекъсване). */
export const LUDO_LEAVE_LINES_PER_MINUTE = 60
export const LUDO_FINISH_LINES_PER_MINUTE = 60
export const LUDO_LINK_LINES_PER_MINUTE = 120
/** Повторение на същото `[ludo-link]` събитие за същия мач/профил в този интервал се сгъва (брои се в `collapsed`). */
export const LUDO_LINK_KEY_COOLDOWN_MS = 2_000
/** Горна граница на картите за cooldown и дедупликация (ограничена памет). */
export const LUDO_LINK_MAX_TRACKED_KEYS = 256
export const LUDO_FINISH_MAX_TRACKED_MATCHES = 2_000

// ─── Източник на напускане (диагностичен, НЕ авторитетен) ─────────────────

export const LUDO_LEAVE_SOURCE_CLAIMS = ['back_confirm', 'exit_confirm', 'end_ack'] as const
/**
 * `back_confirm` — системен Back след потвърждение; `exit_confirm` — бутон
 * „Изход“ след потвърждение; `end_ack` — потвърждение след приключил мач;
 * `unknown_legacy` — полето липсва (стар клиент); `invalid` — непозната стойност.
 * Клиентът го праща само за диагностика; сървърът НИКОГА не го ползва за решение.
 */
export type LudoLeaveSource = (typeof LUDO_LEAVE_SOURCE_CLAIMS)[number] | 'unknown_legacy' | 'invalid'

/** undefined → стар клиент; известна стойност → тя; всичко друго (вкл. null, числа, обекти) → invalid. */
export function normalizeLudoLeaveSource(raw: unknown): LudoLeaveSource {
  if (raw === undefined) return 'unknown_legacy'
  if (typeof raw === 'string' && (LUDO_LEAVE_SOURCE_CLAIMS as readonly string[]).includes(raw)) return raw as LudoLeaveSource
  return 'invalid'
}

// ─── Напускане: състояние ПРЕДИ leave() и резултат ────────────────────────

export type LudoLeaveMatchStatus = 'in_progress' | 'finished' | 'absent'
export type LudoLeaveResult = 'ok' | 'already_left' | 'not_found' | 'not_participant' | 'unavailable'
export type LudoLeavePreState = { matchStatus: LudoLeaveMatchStatus; alreadyLeft: boolean }

type LudoMatchLike = {
  state: { status: string; leftColors: readonly string[] }
  players: readonly { profileId: string; color: string }[]
}

/** Сървърно състояние на мача преди leave() — никога от клиента. */
export function readLudoLeavePreState(match: LudoMatchLike | undefined, profileId: string): LudoLeavePreState {
  if (match === undefined) return { matchStatus: 'absent', alreadyLeft: false }
  const color = match.players.find((player) => player.profileId === profileId)?.color
  return {
    matchStatus: match.state.status === 'finished' ? 'finished' : 'in_progress',
    alreadyLeft: color !== undefined && match.state.leftColors.includes(color),
  }
}

export function classifyLudoLeaveResult(
  outcome: { ok: true } | { ok: false; code: string },
  pre: LudoLeavePreState,
): LudoLeaveResult {
  if (outcome.ok) return pre.matchStatus === 'in_progress' && pre.alreadyLeft ? 'already_left' : 'ok'
  if (outcome.code === 'ludo_match_not_found') return 'not_found'
  if (outcome.code === 'ludo_match_not_participant') return 'not_participant'
  return 'unavailable'
}

// ─── Приключване: действителната причина е терминалният преход ────────────

export type LudoFinishReason = 'natural_win' | 'forfeit_last_standing' | 'recovered_unknown'

/**
 * Причина за край по СЪБИТИЯТА на терминалния преход (in_progress → finished),
 * не по `leftColors`: reducer-ът завършва мач само по два начина —
 * естествен край на ход (без `player_forfeited`) или forfeit, оставящ един
 * играч (`player_forfeited` в същия преход). Мач, в който някой е напуснал по-
 * рано, но е завършил естествено, е `natural_win`.
 * `null` (няма терминални събития — напр. финален snapshot, прочетен при boot
 * recovery) → `recovered_unknown`.
 */
export function classifyLudoFinishReason(terminalEvents: readonly { type: string }[] | null): LudoFinishReason {
  if (terminalEvents === null) return 'recovered_unknown'
  return terminalEvents.some((event) => event.type === 'player_forfeited') ? 'forfeit_last_standing' : 'natural_win'
}

// ─── Връзка: прекъсване, връщане, поемане от бот ──────────────────────────

export type LudoLinkEvent = 'disconnect' | 'reconnect' | 'takeover' | 'reclaim' | 'ignored_stale'
/** `deadline` — поемане при изтекъл срок (в прехода има ход на бота); `disconnect` — поемане след прекъсната връзка. */
export type LudoTakeoverOrigin = 'deadline' | 'disconnect'

export type LudoLinkEntry = {
  evt: LudoLinkEvent
  matchId: string
  profileId: string | null
  connId: string | null
  /** disconnect: цветът вече е под управление на бот (runtime-ът няма да направи нищо ново). */
  bot?: boolean
  color?: string
  origin?: LudoTakeoverOrigin
  /** reconnect: предишната връзка на играча в мача (null — нямаше). */
  prevConnId?: string | null
}

/** Състоянието на играча в мача (read-only), снето ПРЕДИ действието на runtime-а. */
export type LudoPlayerLinkState = {
  matchId: string
  connectionId: string
  color: string
  matchStatus: string
  botControlled: boolean
}

type LudoLinkRuntimeLike = {
  requestState(profileId: string): { matchId: string } | null
  getMatch(matchId: string): {
    state: { status: string }
    players: readonly { profileId: string; color: string; connectionId: string }[]
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    botControlledColors: { has(color: any): boolean }
  } | undefined
}

/**
 * Само четене: текущата връзка на играча в неговия мач, снета ПРЕДИ действието
 * на runtime-а. null — профилът не е в мач (най-честият случай: един Map
 * lookup) или грешка (диагностиката никога не хвърля).
 */
export function readLudoPlayerLinkState(runtime: LudoLinkRuntimeLike, profileId: string): LudoPlayerLinkState | null {
  try {
    const matchId = runtime.requestState(profileId)?.matchId
    if (matchId === undefined) return null
    const match = runtime.getMatch(matchId)
    const player = match?.players.find((candidate) => candidate.profileId === profileId)
    if (!match || !player) return null
    return {
      matchId,
      connectionId: player.connectionId,
      color: player.color,
      matchStatus: match.state.status,
      botControlled: match.botControlledColors.has(player.color),
    }
  } catch {
    return null
  }
}

/**
 * Затваряне на сокет на играч в мач. Runtime-ът действа само ако затворената
 * връзка е текущата на играча (`player.connectionId === connectionId`) и мачът
 * тече; иначе затварянето е без ефект (`ignored_stale`). Решението тук огледално
 * следва тези условия, без да ги променя.
 */
export function decideLudoDisconnectLink(state: LudoPlayerLinkState | null, connectionId: string, profileId: string): LudoLinkEntry | null {
  if (state === null || state.matchStatus === 'finished') return null
  if (state.connectionId === connectionId) {
    return { evt: 'disconnect', matchId: state.matchId, profileId, connId: connectionId, bot: state.botControlled, color: state.color }
  }
  return { evt: 'ignored_stale', matchId: state.matchId, profileId, connId: connectionId, color: state.color }
}

/**
 * `ludo_game_state_request` е идемпотентна заявка (стартира се при всяко
 * монтиране на борда). Реално (пре)свързване е само когато връзката на
 * играча в мача се СМЕНЯ; повторна заявка от същата връзка не се логва.
 */
export function decideLudoReconnectLink(state: LudoPlayerLinkState | null, connectionId: string, profileId: string): LudoLinkEntry | null {
  if (state === null || state.connectionId === connectionId) return null
  return {
    evt: 'reconnect', matchId: state.matchId, profileId, connId: connectionId, bot: state.botControlled, color: state.color,
    prevConnId: state.connectionId === '' ? null : state.connectionId,
  }
}

type SnapshotLike = {
  matchId: string
  state: { status: string; winnerColor: string | null; leftColors: readonly string[] }
  players: readonly { profileId: string; color: string }[]
  botControlledColors: readonly string[]
  events: readonly { type: string; color?: string }[]
}

/**
 * Събития за контрол от публикуван snapshot. `bot_takeover_started` се
 * произвежда на две места в runtime-а: при изтекъл срок (в същия преход има
 * `piece_moved` на бота) и при прекъсната връзка (преходът съдържа само
 * събитията за контрол). `human_control_resumed` — играчът е върнал контрола.
 */
export type LudoControlEventInfo = { evt: 'takeover' | 'reclaim'; color: string; origin?: LudoTakeoverOrigin }

export function describeLudoControlEvents(events: readonly { type: string; color?: string }[]): LudoControlEventInfo[] {
  const hasMove = events.some((event) => event.type === 'piece_moved')
  const out: LudoControlEventInfo[] = []
  for (const event of events) {
    if (typeof event.color !== 'string') continue
    if (event.type === 'bot_takeover_started') out.push({ evt: 'takeover', color: event.color, origin: hasMove ? 'deadline' : 'disconnect' })
    else if (event.type === 'human_control_resumed') out.push({ evt: 'reclaim', color: event.color })
  }
  return out
}

// ─── Форматиране (whitelist; един ред = един запис) ───────────────────────

function iso(now: number): string {
  return new Date(now).toISOString()
}
function idText(value: string | null | undefined): string | null {
  return value === null || value === undefined ? null : sanitizeDiagnosticText(value, 64)
}

export function formatLudoLeaveLogLine(entry: {
  matchId: string
  profileId: string
  source: LudoLeaveSource
  pre: LudoLeavePreState
  result: LudoLeaveResult
}, now: number = Date.now()): string {
  return `[ludo-leave] ${JSON.stringify({
    at: iso(now),
    matchId: idText(entry.matchId),
    profileId: idText(entry.profileId),
    src: entry.source,
    matchStatus: entry.pre.matchStatus,
    result: entry.result,
  })}`
}

export function formatLudoFinishLogLine(entry: {
  matchId: string
  reason: LudoFinishReason
  winnerColor: string | null
  botControlledWinner: boolean
  leftCount: number
}, now: number = Date.now()): string {
  return `[ludo-finish] ${JSON.stringify({
    at: iso(now),
    matchId: idText(entry.matchId),
    reason: entry.reason,
    winnerColor: entry.winnerColor === null ? null : sanitizeDiagnosticText(entry.winnerColor, 16),
    botControlledWinner: entry.botControlledWinner,
    leftCount: entry.leftCount,
  })}`
}

export function formatLudoLinkLogLine(entry: LudoLinkEntry, collapsed: number, now: number = Date.now()): string {
  const payload: Record<string, unknown> = {
    at: iso(now),
    evt: entry.evt,
    matchId: idText(entry.matchId),
    profileId: idText(entry.profileId),
    connId: idText(entry.connId),
  }
  if (entry.color !== undefined) payload.color = sanitizeDiagnosticText(entry.color, 16)
  if (entry.bot !== undefined) payload.bot = entry.bot
  if (entry.origin !== undefined) payload.origin = entry.origin
  if (entry.prevConnId !== undefined) payload.prevConnId = idText(entry.prevConnId)
  if (collapsed > 0) payload.collapsed = collapsed
  return `[ludo-link] ${JSON.stringify(payload)}`
}

// ─── Писач с ограничен обем ───────────────────────────────────────────────

export type LudoLifecycleDiagnostics = {
  leave(entry: { matchId: string; profileId: string; source: LudoLeaveSource; pre: LudoLeavePreState; result: LudoLeaveResult }): void
  link(entry: LudoLinkEntry | null): void
  /** Всеки приложен и публикуван snapshot: край на мач (веднъж на мач) и събития за контрол. */
  recordSnapshot(snapshot: SnapshotLike): void
  /** Финален snapshot, прочетен при boot recovery (без терминалните събития). */
  recordRecoveredFinish(snapshot: Omit<SnapshotLike, 'events'>): void
}

export function createLudoLifecycleDiagnostics(options: { write: (line: string) => void; now?: () => number }): LudoLifecycleDiagnostics {
  const now = options.now ?? Date.now
  const writeLeave = createRateLimitedLogWriter({ tag: '[ludo-leave]', maxPerWindow: LUDO_LEAVE_LINES_PER_MINUTE, windowMs: MINUTE_MS, write: options.write, now })
  const writeFinish = createRateLimitedLogWriter({ tag: '[ludo-finish]', maxPerWindow: LUDO_FINISH_LINES_PER_MINUTE, windowMs: MINUTE_MS, write: options.write, now })
  const writeLink = createRateLimitedLogWriter({ tag: '[ludo-link]', maxPerWindow: LUDO_LINK_LINES_PER_MINUTE, windowMs: MINUTE_MS, write: options.write, now })
  const finishedLogged = new Map<string, true>()
  const linkKeys = new Map<string, { at: number; collapsed: number }>()

  function pruneLinkKeys(current: number): void {
    for (const [key, value] of linkKeys) {
      if (current - value.at >= LUDO_LINK_KEY_COOLDOWN_MS) linkKeys.delete(key)
    }
  }

  function link(entry: LudoLinkEntry | null): void {
    if (entry === null) return
    const current = now()
    const key = `${entry.evt}|${entry.matchId}|${entry.profileId ?? ''}|${entry.color ?? ''}`
    const known = linkKeys.get(key)
    if (known !== undefined && current - known.at < LUDO_LINK_KEY_COOLDOWN_MS) {
      known.collapsed += 1
      return
    }
    let collapsed = 0
    if (known !== undefined) {
      collapsed = known.collapsed
      known.at = current
      known.collapsed = 0
    } else {
      if (linkKeys.size >= LUDO_LINK_MAX_TRACKED_KEYS) pruneLinkKeys(current)
      // Картата е ограничена: при препълване (всички ключове още „пресни“) ключът не се следи — действа само лимитът на прозореца.
      if (linkKeys.size < LUDO_LINK_MAX_TRACKED_KEYS) linkKeys.set(key, { at: current, collapsed: 0 })
    }
    writeLink(formatLudoLinkLogLine(entry, collapsed, current))
  }

  function finish(snapshot: Omit<SnapshotLike, 'events'>, reason: LudoFinishReason): void {
    if (finishedLogged.has(snapshot.matchId)) return
    if (finishedLogged.size >= LUDO_FINISH_MAX_TRACKED_MATCHES) {
      const oldest = finishedLogged.keys().next()
      if (!oldest.done) finishedLogged.delete(oldest.value)
    }
    finishedLogged.set(snapshot.matchId, true)
    const winnerColor = snapshot.state.winnerColor
    writeFinish(formatLudoFinishLogLine({
      matchId: snapshot.matchId,
      reason,
      winnerColor,
      botControlledWinner: winnerColor !== null && snapshot.botControlledColors.includes(winnerColor),
      leftCount: snapshot.state.leftColors.length,
    }, now()))
  }

  return {
    leave(entry) {
      try { writeLeave(formatLudoLeaveLogLine(entry, now())) } catch { /* диагностика — никога не стига до играта */ }
    },
    link(entry) {
      try { link(entry) } catch { /* диагностика */ }
    },
    recordSnapshot(snapshot) {
      try {
        for (const control of describeLudoControlEvents(snapshot.events)) {
          const player = snapshot.players.find((candidate) => candidate.color === control.color)
          link({
            evt: control.evt, matchId: snapshot.matchId, profileId: player?.profileId ?? null, connId: null,
            color: control.color, ...(control.origin !== undefined ? { origin: control.origin } : {}),
          })
        }
        if (snapshot.state.status === 'finished') finish(snapshot, classifyLudoFinishReason(snapshot.events))
      } catch { /* диагностика */ }
    },
    recordRecoveredFinish(snapshot) {
      try { finish(snapshot, classifyLudoFinishReason(null)) } catch { /* диагностика */ }
    },
  }
}
