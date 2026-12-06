// Диагностика на лаг в „Белот“ — сървърна част (Етап 2, само наблюдение).
//
//   GET  /api/belot-lag/probe   -> 204 (HTTP пробата на клиента; без работа)
//   POST /api/belot-lag/report  -> един кратък ред [belot-lag] в PM2 лога
//
// Без база (нито четене, нито запис): отчетът се удостоверява в паметта с
// connectionId + attemptProof на ТЕКУЩАТА WS връзка. Строга валидация (затворени
// изброявания, числа в граници, id по шаблон) — клиентът не може да вкара
// произволен текст в лога. Без карти, чат, имена, IP, токени и profileId.
//
// Защити, в този ред: изключвател -> общ лимит ПРЕДИ четене на тялото -> размер
// -> proof -> лимит по профил -> лимит на редовете (минута и денонощие).
//
// Изключване независимо от играта: BELOT_LAG_DIAGNOSTICS_ENABLED=0 (при старт)
// или файл database/diagnostics/belot-lag.off (без рестарт, до ~30 s).

import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRateLimitedLogWriter } from './reconnectDiagnostics.js'

export const BELOT_LAG_API_BASE_PATH = '/api/belot-lag'
export const BELOT_LAG_MAX_BODY_BYTES = 6_000
export const BELOT_LAG_MAX_LINE_LENGTH = 2_400
export const BELOT_LAG_ADMISSIONS_PER_MINUTE = 60
export const BELOT_LAG_PROBES_PER_MINUTE = 600
export const BELOT_LAG_REPORTS_PER_PROFILE_PER_MINUTE = 2
export const BELOT_LAG_REPORTS_PER_PROFILE_PER_DAY = 30
export const BELOT_LAG_LINES_PER_MINUTE = 20
export const BELOT_LAG_LINES_PER_DAY = 1_000
const MAX_TRACKED_PROFILES = 2_000
const MAX_EVENTS = 56
const MAX_INT = 600_000
const SWITCH_CHECK_MS = 30_000
const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
/** Оценката на клиента за сървърното време извън този прозорец не се приема. */
const SERVER_AT_MAX_AGE_MS = 30 * MINUTE_MS

/** Имената на кодовете от src/app/diagnostics/belotLagDiagnostics.ts (LAG_EVENT), по номер. */
export const LAG_EVENT_NAMES = [
  '', 'state', 'rendered', 'myTurn', 'click', 'sent', 'ack', 'watchdog1', 'watchdog2', 'explicitResume', 'silentResume',
  'closeCalled', 'socketClosed', 'connectStart', 'open', 'connected', 'recovered', 'online', 'offline', 'visibility',
  'jsStall', 'missedTurn', 'rejected', 'probe', 'resumed', 'resumeFailed',
] as const
const TRIGGERS = ['watchdog', 'late_ack', 'late_state', 'late_render', 'js_stall', 'missed_turn', 'late_action', 'connection_lost'] as const
const CLASSES = ['ws_stuck', 'network', 'ws_delay', 'js_block', 'mixed', 'render_delay', 'missed_turn', 'late_action', 'hidden_tab', 'other'] as const
const SUMMARY_NUMBERS = ['deliveryMs', 'renderMs', 'stallMs', 'ackMs', 'watchdog1LateMs', 'watchdog2LateMs', 'longTaskMs', 'probe', 'pointerDowns'] as const
const SUMMARY_FLAGS = ['closed', 'hidden'] as const
/** Незадължителни (06.12.2026): липсват при стар клиент; невалидна стойност се пропуска. */
const SUMMARY_OPTIONAL_NUMBERS = ['jsCorrMs'] as const
/** Огледало на LAG_TAP на клиента — по номер. */
export const BELOT_LAG_TAP_NAMES = ['ok', 'bad', 'dialog', 'other', 'retarget', 'blocked'] as const
const COUNTER_MAX = 999

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const BUILD_PATTERN = /^[A-Za-z0-9_.:-]{1,48}$/

export type BelotLagServerReport = {
  build: string
  roomId: string
  connectionId: string
  trigger: string
  cls: string
  turnMs: number
  thresholdMs: number
  serverAt: number | null
  sum: Record<string, number | boolean>
  ev: number[][]
  /** Докосвания в хода на епизода (BELOT_LAG_TAP_NAMES) и потиснати епизоди по причина (TRIGGERS). */
  taps: number[] | null
  sup: number[] | null
}

function isCounterArray(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= COUNTER_MAX)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isBoundedInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= MAX_INT
}

/** null -> невалиден отчет (400). Непознати полета се игнорират. */
export function parseBelotLagReport(value: unknown): BelotLagServerReport | null {
  if (!isRecord(value) || value.v !== 1) return null
  const { build, roomId, connectionId, trigger, cls, turnMs, thresholdMs, serverAt, sum, ev } = value
  if (typeof build !== 'string' || !BUILD_PATTERN.test(build)) return null
  if (typeof roomId !== 'string' || !ID_PATTERN.test(roomId)) return null
  if (typeof connectionId !== 'string' || !ID_PATTERN.test(connectionId)) return null
  if (!(TRIGGERS as readonly unknown[]).includes(trigger) || !(CLASSES as readonly unknown[]).includes(cls)) return null
  if (!isBoundedInt(turnMs) || !isBoundedInt(thresholdMs)) return null
  if (serverAt !== null && (typeof serverAt !== 'number' || !Number.isSafeInteger(serverAt))) return null
  if (!isRecord(sum) || !Array.isArray(ev) || ev.length > MAX_EVENTS) return null
  const cleanSum: Record<string, number | boolean> = {}
  for (const key of SUMMARY_NUMBERS) {
    if (!isBoundedInt(sum[key])) return null
    cleanSum[key] = sum[key] as number
  }
  for (const key of SUMMARY_FLAGS) {
    if (typeof sum[key] !== 'boolean') return null
    cleanSum[key] = sum[key] as boolean
  }
  for (const key of SUMMARY_OPTIONAL_NUMBERS) {
    if (isBoundedInt(sum[key])) cleanSum[key] = sum[key] as number
  }
  const ext = isRecord(value.ext) ? value.ext : null
  const taps = ext && isCounterArray(ext.taps, BELOT_LAG_TAP_NAMES.length) ? [...ext.taps] : null
  const sup = ext && isCounterArray(ext.sup, TRIGGERS.length) ? [...ext.sup] : null
  const cleanEvents: number[][] = []
  for (const item of ev as unknown[]) {
    if (!Array.isArray(item) || item.length !== 4 || !item.every(isBoundedInt)) return null
    const code = item[1] as number
    if (code < 1 || code >= LAG_EVENT_NAMES.length) return null
    cleanEvents.push(item as number[])
  }
  return { build, roomId, connectionId, trigger: trigger as string, cls: cls as string, turnMs, thresholdMs, serverAt: serverAt as number | null, sum: cleanSum, ev: cleanEvents, taps, sup }
}

/** Само ненулевите броячи, с имена (кратко и четимо в реда). */
function namedCounters(values: number[] | null, names: readonly string[]): Record<string, number> | undefined {
  if (values === null) return undefined
  const out: Record<string, number> = {}
  values.forEach((n, i) => { if (n > 0) out[names[i]!] = n })
  return Object.keys(out).length > 0 ? out : undefined
}

/** Един ред, най-много BELOT_LAG_MAX_LINE_LENGTH знака — при нужда отпадат най-старите събития. */
export function formatBelotLagLogLine(report: BelotLagServerReport, input: { now: number; currentConnectionId: string; roomMatch: boolean; seat: string | null }): string {
  const sum: Record<string, number | boolean> = {}
  for (const [key, value] of Object.entries(report.sum)) if (value !== 0 && value !== false) sum[key] = value
  const from = report.serverAt !== null && Math.abs(input.now - report.serverAt) <= SERVER_AT_MAX_AGE_MS ? new Date(report.serverAt).toISOString() : null
  const taps = namedCounters(report.taps ?? null, BELOT_LAG_TAP_NAMES)
  const sup = namedCounters(report.sup ?? null, TRIGGERS)
  const build = (events: string[], dropped: number): string => `[belot-lag] ${JSON.stringify({
    at: new Date(input.now).toISOString(),
    from,
    room: report.roomId,
    roomMatch: input.roomMatch,
    seat: input.seat,
    conn: report.connectionId,
    nowConn: input.currentConnectionId,
    build: report.build,
    trigger: report.trigger,
    cls: report.cls,
    turnMs: report.turnMs,
    thr: report.thresholdMs,
    sum,
    ...(taps ? { taps } : {}),
    ...(sup ? { sup } : {}),
    ...(dropped > 0 ? { dropped } : {}),
    ev: events.join('|'),
  })}`
  const events = report.ev.map(([t, code, a, b]) => `${t} ${LAG_EVENT_NAMES[code!]}${a !== 0 || b !== 0 ? ` ${a}` : ''}${b !== 0 ? ` ${b}` : ''}`)
  let dropped = 0
  let line = build(events, dropped)
  while (line.length > BELOT_LAG_MAX_LINE_LENGTH && events.length > 0) {
    events.shift()
    dropped += 1
    line = build(events, dropped)
  }
  return line.slice(0, BELOT_LAG_MAX_LINE_LENGTH)
}

function createWindowCounter(limit: number, windowMs: number, now: () => number): () => boolean {
  let startedAt = now()
  let used = 0
  return () => {
    const current = now()
    if (current - startedAt >= windowMs) {
      startedAt = current
      used = 0
    }
    if (used >= limit) return false
    used += 1
    return true
  }
}

export function getBelotLagDiagnosticsOffFile(): string {
  return join(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'), 'database', 'diagnostics', 'belot-lag.off')
}

/** Включено, освен ако env е '0' или съществува файлът-изключвател (проверка най-много веднъж на 30 s, без таймер). */
export function createBelotLagSwitch(options: { envValue: string | undefined; offFile: string; now?: () => number; exists?: (path: string) => boolean }): () => boolean {
  if (options.envValue === '0') return () => false
  const now = options.now ?? Date.now
  const exists = options.exists ?? existsSync
  let checkedAt = -Infinity
  let enabled = true
  return () => {
    const current = now()
    if (current - checkedAt >= SWITCH_CHECK_MS) {
      checkedAt = current
      try {
        enabled = !exists(options.offFile)
      } catch {
        enabled = false
      }
    }
    return enabled
  }
}

export type BelotLagConnectionInfo = { profileId: string; currentRoomId: string | null; currentSeat: string | null }

export type BelotLagHttpDeps = {
  isEnabled: () => boolean
  isAllowedOrigin: (req: IncomingMessage) => boolean
  readJsonBody: (req: IncomingMessage, maxBytes: number) => Promise<unknown>
  /** Живата връзка с този proof или null — само от паметта. */
  resolveConnection: (connectionId: string, proof: string) => BelotLagConnectionInfo | null
  write: (line: string) => void
  now?: () => number
}

export function createBelotLagHttpHandler(deps: BelotLagHttpDeps): (req: IncomingMessage, res: ServerResponse, pathname: string) => Promise<boolean> {
  const now = deps.now ?? Date.now
  const admit = createWindowCounter(BELOT_LAG_ADMISSIONS_PER_MINUTE, MINUTE_MS, now)
  const admitProbe = createWindowCounter(BELOT_LAG_PROBES_PER_MINUTE, MINUTE_MS, now)
  const admitDailyLine = createWindowCounter(BELOT_LAG_LINES_PER_DAY, DAY_MS, now)
  const writeLine = createRateLimitedLogWriter({ tag: '[belot-lag]', maxPerWindow: BELOT_LAG_LINES_PER_MINUTE, windowMs: MINUTE_MS, write: deps.write, now })
  // Вмъкване по ред -> най-старият профил отпада при препълване.
  const profiles = new Map<string, { minuteAt: number; minute: number; dayAt: number; day: number }>()

  function admitProfile(profileId: string): boolean {
    const current = now()
    const entry = profiles.get(profileId) ?? { minuteAt: current, minute: 0, dayAt: current, day: 0 }
    if (current - entry.minuteAt >= MINUTE_MS) {
      entry.minuteAt = current
      entry.minute = 0
    }
    if (current - entry.dayAt >= DAY_MS) {
      entry.dayAt = current
      entry.day = 0
    }
    if (entry.minute >= BELOT_LAG_REPORTS_PER_PROFILE_PER_MINUTE || entry.day >= BELOT_LAG_REPORTS_PER_PROFILE_PER_DAY) return false
    entry.minute += 1
    entry.day += 1
    profiles.delete(profileId)
    profiles.set(profileId, entry)
    if (profiles.size > MAX_TRACKED_PROFILES) profiles.delete(profiles.keys().next().value as string)
    return true
  }

  function end(req: IncomingMessage, res: ServerResponse, status: number): true {
    req.resume() // непрочетеното тяло се изхвърля
    if (!res.headersSent && !res.writableEnded) {
      res.writeHead(status, { 'Cache-Control': 'no-store' })
      res.end()
    }
    return true
  }

  return async (req, res, pathname) => {
    if (!pathname.startsWith(`${BELOT_LAG_API_BASE_PATH}/`)) return false
    if (!deps.isEnabled()) return end(req, res, 403)

    if (pathname === `${BELOT_LAG_API_BASE_PATH}/probe`) {
      if (req.method !== 'GET') return end(req, res, 405)
      return end(req, res, admitProbe() ? 204 : 429)
    }
    if (pathname !== `${BELOT_LAG_API_BASE_PATH}/report`) return end(req, res, 404)
    if (req.method !== 'POST') return end(req, res, 405)
    if (!admit()) return end(req, res, 429)
    if (!deps.isAllowedOrigin(req)) return end(req, res, 400)
    if (Number(req.headers['content-length'] ?? 0) > BELOT_LAG_MAX_BODY_BYTES) return end(req, res, 413)

    let body: unknown
    try {
      body = await deps.readJsonBody(req, BELOT_LAG_MAX_BODY_BYTES)
    } catch {
      return end(req, res, 400)
    }
    if (!isRecord(body) || typeof body.connectionId !== 'string' || typeof body.proof !== 'string' || !ID_PATTERN.test(body.connectionId)) return end(req, res, 400)
    const connection = deps.resolveConnection(body.connectionId, body.proof)
    if (connection === null) return end(req, res, 401)
    const report = parseBelotLagReport(body.report)
    if (report === null) return end(req, res, 400)
    if (!admitProfile(connection.profileId)) return end(req, res, 429)
    if (!admitDailyLine()) return end(req, res, 429)

    const roomMatch = connection.currentRoomId === report.roomId
    writeLine(formatBelotLagLogLine(report, {
      now: now(),
      currentConnectionId: body.connectionId,
      roomMatch,
      seat: roomMatch ? connection.currentSeat : null,
    }))
    return end(req, res, 204)
  }
}
