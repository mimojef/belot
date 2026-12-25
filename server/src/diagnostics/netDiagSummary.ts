// Телеметрия на тихите възстановявания — сървърна част (net-recovery, S1Φ;
// ARCHITECTURE A§11.3).
//
//   POST /api/net-diag/summary  -> 204 (приет) | 4xx (отхвърлен, без ред в лога)
//
// Агрегирано резюме на страница, изпратено само при hidden/pagehide. Без база,
// без агрегиране в паметта: един ред `[net-diag]` в PM2 лога; агрегирането е
// офлайн (RUNBOOK §3). Строг whitelist (изброявания и числа с граници) — клиентът
// не може да вкара произволен текст. Без профил, IP, текст, URL, токени.
//
// Защити, в този ред: изключвател (файл net-diag.off + флаг `telemetry`) ->
// метод -> общ лимит на заявките и лимит по IP ПРЕДИ четене на тялото -> произход
// -> размер (≤1 KB, ограничено четене ПРЕДИ парсиране) -> whitelist -> общ лимит
// на редовете (пропуснатите се отчитат с един обобщаващ ред).
//
// Картите за лимитите са ≤2000 записа и се чистят при достъп (без таймер).

import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { createRateLimitedLogWriter } from './reconnectDiagnostics.js'

export const NET_DIAG_API_BASE_PATH = '/api/net-diag'
export const NET_DIAG_SUMMARY_PATH = '/api/net-diag/summary'
export const NET_DIAG_OFF_FILE_NAME = 'net-diag.off'
export const NET_DIAG_MAX_BODY_BYTES = 1_024
export const NET_DIAG_REQUESTS_PER_MINUTE = 120
export const NET_DIAG_PER_IP_PER_MINUTE = 10
export const NET_DIAG_LINES_PER_MINUTE = 30
export const NET_DIAG_MAX_TRACKED_IPS = 2_000
/** Ключът за лимита по клиент се реже до тази дължина (паметта на картата е ограничена и в байтове). */
export const NET_DIAG_MAX_CLIENT_KEY_LENGTH = 64
export const NET_DIAG_SWITCH_CHECK_MS = 30_000
const MINUTE_MS = 60_000

const BUILD_PATTERN = /^[A-Za-z0-9_.:-]{1,48}$/
const MAX_VISIBLE_SECONDS = 7 * 24 * 3_600
const MAX_COUNTER = 999
const MAX_EPOCH_SECONDS = 9_999_999_999

/** Имената на включените флагове (whitelist; A§10.4). */
export const NET_DIAG_FLAG_NAMES = [
  'telemetry', 'ludoCtx', 'ludoLiveness', 'ludoEndResolve', 'svaraCtx', 'dominoCtx', 'lobbyReconcile', 'lobbySoftRetry',
  'firstConnectNoReload', 'reloadPolicy', 'supervisor', 'wakeObserve', 'wakeAct', 'pwaSafe',
] as const
export const NET_DIAG_MAX_FLAGS_LISTED = 8
/** Броячите (≤20; A§11.3). */
export const NET_DIAG_COUNTER_NAMES = [
  'lb_outage', 'lb_softOk', 'lb_reloadAuto', 'lb_reloadUser', 'lb_retryClick', 'lb_retryOk',
  'lu_outage', 'lu_softOk', 'lu_reloadAuto', 'lu_reloadUser', 'lu_retryClick', 'lu_retryOk',
  'watchdog', 'wakeSuspect', 'liveAbandon', 'unresolved',
] as const
/** Кофите на хистограмата: <2 s, <5 s, <15 s, <60 s, <300 s, ≥300 s. */
export const NET_DIAG_HISTOGRAM_BUCKETS = 6

const TOP_LEVEL_KEYS = new Set(['v', 'at', 'build', 'layout', 'standalone', 'vis', 'f', 'c', 'h'])

export type NetDiagSummary = {
  v: 1
  build: string
  layout: 'm' | 'd'
  standalone: 0 | 1
  vis: { lb: number; lu: number; ot: number }
  f: string[]
  c: Record<string, number>
  h: number[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function boundedInt(value: unknown, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : null
}

/** Строга проверка: всичко непознато или извън границите → null (4xx, без ред в лога). */
export function parseNetDiagSummary(body: unknown): NetDiagSummary | null {
  if (!isRecord(body)) return null
  for (const key of Object.keys(body)) {
    if (!TOP_LEVEL_KEYS.has(key)) return null
  }
  if (body.v !== 1) return null
  if (body.at !== undefined && boundedInt(body.at, MAX_EPOCH_SECONDS) === null) return null // само се проверява; редът носи сървърното време
  if (typeof body.build !== 'string' || !BUILD_PATTERN.test(body.build)) return null
  if (body.layout !== 'm' && body.layout !== 'd') return null
  if (body.standalone !== 0 && body.standalone !== 1) return null

  if (!isRecord(body.vis)) return null
  for (const key of Object.keys(body.vis)) {
    if (key !== 'lb' && key !== 'lu' && key !== 'ot') return null
  }
  const lb = boundedInt(body.vis.lb, MAX_VISIBLE_SECONDS)
  const lu = boundedInt(body.vis.lu, MAX_VISIBLE_SECONDS)
  const ot = boundedInt(body.vis.ot, MAX_VISIBLE_SECONDS)
  if (lb === null || lu === null || ot === null) return null

  if (!Array.isArray(body.f) || body.f.length > NET_DIAG_MAX_FLAGS_LISTED) return null
  const knownFlags: readonly string[] = NET_DIAG_FLAG_NAMES
  const flagSet = new Set<string>()
  for (const name of body.f) {
    if (typeof name !== 'string' || !knownFlags.includes(name)) return null
    flagSet.add(name)
  }

  if (!isRecord(body.c)) return null
  const knownCounters: readonly string[] = NET_DIAG_COUNTER_NAMES
  const counters: Record<string, number> = {}
  for (const [name, value] of Object.entries(body.c)) {
    if (!knownCounters.includes(name)) return null
    const count = boundedInt(value, MAX_COUNTER)
    if (count === null) return null
    counters[name] = count
  }

  if (!Array.isArray(body.h) || body.h.length !== NET_DIAG_HISTOGRAM_BUCKETS) return null
  const histogram: number[] = []
  for (const bucket of body.h) {
    const count = boundedInt(bucket, MAX_COUNTER)
    if (count === null) return null
    histogram.push(count)
  }

  return {
    v: 1,
    build: body.build,
    layout: body.layout,
    standalone: body.standalone,
    vis: { lb, lu, ot },
    f: [...flagSet].sort(),
    c: counters,
    h: histogram,
  }
}

/**
 * Изключвател: файл `net-diag.off` (проверка най-много веднъж на 30 s, без таймер)
 * И флагът `telemetry` > 0. Без файла и при флаг 0 → телеметрията е изключена.
 */
export function createNetDiagSwitch(options: {
  offFile: string
  getTelemetryPercent: () => number
  now?: () => number
  exists?: (path: string) => boolean
  checkIntervalMs?: number
}): () => boolean {
  const now = options.now ?? Date.now
  const exists = options.exists ?? existsSync
  const interval = options.checkIntervalMs ?? NET_DIAG_SWITCH_CHECK_MS
  let checkedAt = Number.NEGATIVE_INFINITY
  let offFilePresent = false
  return () => {
    if (options.getTelemetryPercent() <= 0) return false
    const current = now()
    if (current - checkedAt >= interval) {
      checkedAt = current
      try {
        offFilePresent = exists(options.offFile)
      } catch {
        offFilePresent = true // fail-closed
      }
    }
    return !offFilePresent
  }
}

function isLoopbackAddress(address: string): boolean {
  const value = address.toLowerCase()
  if (value === '::1') return true
  const mapped = value.startsWith('::ffff:') ? value.slice(7) : value
  return isIP(mapped) === 4 && mapped.startsWith('127.')
}

/**
 * Ключ за лимита по клиент на ТЕЛЕМЕТРИЯТА (глобалният `getRequestIp` не се променя и НЕ се ползва).
 * Заглавието за препратен адрес се вярва само ако TCP връзката идва от loopback (Nginx на същата
 * машина) — и тогава се взема ПОСЛЕДНИЯТ запис на X-Forwarded-For (добавен от прокситото; първият е
 * подаден от клиента и може да е подправен) и само ако е валиден IP адрес (node:net isIP). Директна
 * връзка (не-loopback) → адресът на самата връзка. Липсващ/невалиден запис → адресът на самата връзка
 * (зад Nginx това е loopback: общ лимит за всички такива клиенти — при съмнение предпочитаме общ лимит
 * пред възможност за заобикаляне); неизвестен/невалиден адрес на връзката → 'unknown'.
 * Резултатът е най-много NET_DIAG_MAX_CLIENT_KEY_LENGTH знака.
 */
export function getNetDiagClientKey(req: IncomingMessage): string {
  const peer = req.socket?.remoteAddress
  if (typeof peer !== 'string' || isIP(peer) === 0) return 'unknown'
  if (!isLoopbackAddress(peer)) return peer.toLowerCase().slice(0, NET_DIAG_MAX_CLIENT_KEY_LENGTH)
  const header = req.headers['x-forwarded-for']
  const text = Array.isArray(header) ? header.join(',') : (header ?? '')
  const last = text.split(',').at(-1)?.trim() ?? ''
  if (isIP(last) !== 0) return last.toLowerCase().slice(0, NET_DIAG_MAX_CLIENT_KEY_LENGTH)
  return peer.toLowerCase().slice(0, NET_DIAG_MAX_CLIENT_KEY_LENGTH)
}

export function getNetDiagOffFile(diagnosticsDir: string): string {
  return join(diagnosticsDir, NET_DIAG_OFF_FILE_NAME)
}

function createWindowCounter(limit: number, windowMs: number, now: () => number): () => boolean {
  let windowStartedAt = now()
  let used = 0
  return () => {
    const current = now()
    if (current - windowStartedAt >= windowMs) {
      windowStartedAt = current
      used = 0
    }
    if (used >= limit) return false
    used += 1
    return true
  }
}

export type NetDiagHttpDeps = {
  isEnabled: () => boolean
  isAllowedOrigin: (req: IncomingMessage) => boolean
  readJsonBody: (req: IncomingMessage, maxBytes: number) => Promise<unknown>
  /** Ключ за лимита по клиент (IP). Не се записва никъде. */
  getClientKey: (req: IncomingMessage) => string
  write: (line: string) => void
  now?: () => number
  /** Само за тестове: подмяна на лимитите. */
  limits?: { requestsPerMinute?: number; perClientPerMinute?: number; maxTrackedClients?: number }
}

export type NetDiagHttpHandler = ((req: IncomingMessage, res: ServerResponse, pathname: string) => Promise<boolean>) & {
  /** Брой следени клиенти (≤ NET_DIAG_MAX_TRACKED_IPS). */
  trackedClients: () => number
}

export function createNetDiagHttpHandler(deps: NetDiagHttpDeps): NetDiagHttpHandler {
  const now = deps.now ?? Date.now
  const perClientLimit = deps.limits?.perClientPerMinute ?? NET_DIAG_PER_IP_PER_MINUTE
  const maxTracked = deps.limits?.maxTrackedClients ?? NET_DIAG_MAX_TRACKED_IPS
  const admitRequest = createWindowCounter(deps.limits?.requestsPerMinute ?? NET_DIAG_REQUESTS_PER_MINUTE, MINUTE_MS, now)
  const writeLine = createRateLimitedLogWriter({ tag: '[net-diag]', maxPerWindow: NET_DIAG_LINES_PER_MINUTE, windowMs: MINUTE_MS, write: deps.write, now })
  // Реда на вмъкване → най-старият отпада при препълване; изтеклите се чистят при достъп.
  const perClient = new Map<string, { windowStartedAt: number; count: number }>()

  function sweepExpired(current: number): void {
    for (const [key, entry] of perClient) {
      if (current - entry.windowStartedAt >= MINUTE_MS) perClient.delete(key)
      else break // вмъкнатите по-късно са по-нови (на всяка употреба записът се вмъква наново)
    }
  }

  function admitClient(key: string): boolean {
    const current = now()
    sweepExpired(current)
    const existing = perClient.get(key)
    const entry = existing !== undefined && current - existing.windowStartedAt < MINUTE_MS
      ? existing
      : { windowStartedAt: current, count: 0 }
    if (entry.count >= perClientLimit) return false
    entry.count += 1
    if (existing === undefined || entry !== existing) {
      perClient.delete(key)
      perClient.set(key, entry)
    }
    while (perClient.size > maxTracked) {
      const oldest = perClient.keys().next().value
      if (oldest === undefined) break
      perClient.delete(oldest)
    }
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

  const handler = async (req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> => {
    if (!pathname.startsWith(`${NET_DIAG_API_BASE_PATH}/`)) return false
    if (!deps.isEnabled()) return end(req, res, 403)
    if (pathname !== NET_DIAG_SUMMARY_PATH) return end(req, res, 404)
    if (req.method !== 'POST') return end(req, res, 405)
    if (!admitRequest()) return end(req, res, 429)
    if (!admitClient(deps.getClientKey(req).slice(0, NET_DIAG_MAX_CLIENT_KEY_LENGTH))) return end(req, res, 429)
    if (!deps.isAllowedOrigin(req)) return end(req, res, 400)
    if (Number(req.headers['content-length'] ?? 0) > NET_DIAG_MAX_BODY_BYTES) return end(req, res, 413)

    let body: unknown
    try {
      body = await deps.readJsonBody(req, NET_DIAG_MAX_BODY_BYTES)
    } catch {
      return end(req, res, 400)
    }
    const summary = parseNetDiagSummary(body)
    if (summary === null) return end(req, res, 400)

    writeLine(`[net-diag] ${JSON.stringify({ at: new Date(now()).toISOString(), ...summary })}`)
    return end(req, res, 204)
  }
  return Object.assign(handler, { trackedClients: () => perClient.size })
}
