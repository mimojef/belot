// netFlags — контролирана активация на новите поведенчески reconnect механизми
// (net-recovery, S1Φ; ARCHITECTURE A§10.1). Без база, без polling в покой.
//
// Файл: database/diagnostics/net-flags.json (извън git)
//   { "v": 1, "flags": { "<име>": <0..100>, ... } }
// Липсващ файл, повреден файл, невалидна стойност или непознат формат = 0
// (изключено, fail-closed). Стойността е процент cohort: клиентът е включен,
// ако неговият bucket (0..99) е по-малък от нея.
//
// Откриване на промяна: fs.watch на ДИРЕКТОРИЯТА (атомарната подмяна сменя
// inode-а, наблюдение на файла би се загубило), филтър по име, debounce, едно
// четене наведнъж (single-flight). Ако наблюдението не е налично — лениво
// препрочитане при `connected` (най-много веднъж на 30 s, без таймер).
//
// Broadcast само при РЕАЛНА промяна на ефективните флагове (сравнение по
// нормализирано съдържание, не по mtime или брой събития); rev е монотонен:
// max(предишен rev + 1, mtimeMs).

import { watch as fsWatch } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRateLimitedLogWriter } from './reconnectDiagnostics.js'

export const NET_FLAGS_FILE_NAME = 'net-flags.json'
export const NET_FLAGS_MAX_FILE_BYTES = 2_048
export const NET_FLAGS_MAX_COUNT = 32
export const NET_FLAGS_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,31}$/
export const NET_FLAGS_DEBOUNCE_MS = 300
export const NET_FLAGS_LAZY_REREAD_MS = 30_000
export const NET_FLAGS_LOG_LINES_PER_MINUTE = 20
/** Най-много толкова незабавни повторни отваряния на наблюдението след грешка; после — лениво препрочитане. */
export const NET_FLAGS_MAX_WATCH_REOPENS = 3

export type NetFlagsValues = Readonly<Record<string, number>>
export type NetFlagsState = { readonly rev: number; readonly flags: NetFlagsValues }
export type NetFlagsInvalidReason = 'size' | 'json' | 'shape' | 'version' | 'count' | 'entry' | 'read'

export type NetFlagsParseResult =
  | { ok: true; flags: NetFlagsValues; issue: NetFlagsInvalidReason | null }
  | { ok: false; reason: NetFlagsInvalidReason }

export function getNetFlagsDirectory(): string {
  return join(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'), 'database', 'diagnostics')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Чист разбор на съдържанието на файла. Цялостно повреден файл → `ok:false`
 * (всичко 0). Отделен невалиден запис (име/стойност) → само той е 0, останалите
 * важат, а `issue` е 'entry'. В резултата има само флагове със стойност > 0.
 */
export function parseNetFlagsFile(text: string, byteLength: number = Buffer.byteLength(text, 'utf8')): NetFlagsParseResult {
  if (byteLength > NET_FLAGS_MAX_FILE_BYTES) return { ok: false, reason: 'size' }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'json' }
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: 'shape' }
  if (parsed.v !== 1) return { ok: false, reason: 'version' }
  if (!isPlainObject(parsed.flags)) return { ok: false, reason: 'shape' }
  const entries = Object.entries(parsed.flags)
  if (entries.length > NET_FLAGS_MAX_COUNT) return { ok: false, reason: 'count' }

  const flags: Record<string, number> = {}
  let issue: NetFlagsInvalidReason | null = null
  for (const [name, value] of entries) {
    if (!NET_FLAGS_NAME_PATTERN.test(name) || typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
      issue = 'entry'
      continue
    }
    if (value > 0) flags[name] = value
  }
  return { ok: true, flags, issue }
}

/** Нормализиран ключ на ефективните флагове — за сравнение (не за mtime/брой събития). */
export function netFlagsKey(flags: NetFlagsValues): string {
  return Object.keys(flags).sort().map((name) => `${name}=${flags[name]}`).join(',')
}

export type NetFlagsSnapshot =
  | { status: 'missing' }
  | { status: 'ok'; text: string; size: number; mtimeMs: number }

export type NetFlagsWatcher = { close: () => void }

export type NetFlagsServiceDeps = {
  dir: string
  fileName?: string
  /** Чете файла; `missing` при ENOENT; хвърля при друга грешка. Над лимита не чете съдържанието. */
  readSnapshot?: (path: string) => Promise<NetFlagsSnapshot>
  /** Отваря наблюдение на директорията; хвърля, ако не е налично. */
  watchDir?: (dir: string, onEvent: (filename: string | null) => void, onError: (error: unknown) => void) => NetFlagsWatcher
  setTimeout?: (callback: () => void, delayMs: number) => unknown
  clearTimeout?: (handle: unknown) => void
  now?: () => number
  write: (line: string) => void
  /** Вика се синхронно при реална промяна на ефективните флагове. Грешките му не нарушават услугата. */
  onChange: (state: NetFlagsState) => void
  debounceMs?: number
  lazyRereadMs?: number
}

export type NetFlagsService = {
  start: () => Promise<void>
  stop: () => void
  getState: () => NetFlagsState
  /** Процент cohort за флага (0 = изключен). */
  getFlag: (name: string) => number
  /**
   * Предпазно препрочитане при нова връзка (най-много веднъж на lazyRereadMs, без таймер): лекува липсващо
   * наблюдение и ЗАСИЧА промяна, която „мълчаливо умрял“ watcher не е доставил (напр. изтрита и създадена
   * наново директория); при такава промяна наблюдението се отваря наново.
   */
  noteConnected: () => void
  getStats: () => { reads: number; watching: boolean; reopens: number }
}

async function defaultReadSnapshot(path: string): Promise<NetFlagsSnapshot> {
  let info
  try {
    info = await stat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' }
    throw error
  }
  if (info.size > NET_FLAGS_MAX_FILE_BYTES) return { status: 'ok', text: '', size: info.size, mtimeMs: info.mtimeMs }
  try {
    const text = await readFile(path, 'utf8')
    return { status: 'ok', text, size: Buffer.byteLength(text, 'utf8'), mtimeMs: info.mtimeMs }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' }
    throw error
  }
}

function defaultWatchDir(dir: string, onEvent: (filename: string | null) => void, onError: (error: unknown) => void): NetFlagsWatcher {
  const watcher = fsWatch(dir, { persistent: false }, (_event, filename) => onEvent(filename === undefined || filename === null ? null : String(filename)))
  watcher.on('error', onError)
  // 'close' без наше затваряне (напр. изтрита директория) се третира като грешка.
  watcher.on('close', () => onError(new Error('watcher closed')))
  return {
    close: () => {
      watcher.removeAllListeners('close')
      watcher.removeAllListeners('error')
      watcher.on('error', () => {})
      try { watcher.close() } catch { /* вече е затворено */ }
    },
  }
}

type ReadOutcome =
  | { kind: 'parsed'; result: NetFlagsParseResult; mtimeMs: number | null }
  | { kind: 'missing' }

export function createNetFlagsService(deps: NetFlagsServiceDeps): NetFlagsService {
  const fileName = deps.fileName ?? NET_FLAGS_FILE_NAME
  const filePath = join(deps.dir, fileName)
  const now = deps.now ?? Date.now
  const debounceMs = deps.debounceMs ?? NET_FLAGS_DEBOUNCE_MS
  const lazyRereadMs = deps.lazyRereadMs ?? NET_FLAGS_LAZY_REREAD_MS
  const readSnapshot = deps.readSnapshot ?? defaultReadSnapshot
  const watchDir = deps.watchDir ?? defaultWatchDir
  const setTimer = deps.setTimeout ?? ((callback: () => void, delayMs: number) => {
    const handle = setTimeout(callback, delayMs)
    handle.unref?.()
    return handle
  })
  const clearTimer = deps.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout))
  const writeLine = createRateLimitedLogWriter({ tag: '[net-flags]', maxPerWindow: NET_FLAGS_LOG_LINES_PER_MINUTE, windowMs: 60_000, write: deps.write, now })

  let state: NetFlagsState = { rev: 0, flags: {} }
  let stateKey = ''
  let started = false
  let stopped = false
  let reading = false
  let again = false
  let debounceTimer: unknown = null
  let retryTimer: unknown = null
  let releaseRetryWait: (() => void) | null = null
  let watcher: NetFlagsWatcher | null = null
  let watching = false
  let reopens = 0
  let lastLazyAt = Number.NEGATIVE_INFINITY
  let reads = 0
  let lastLoggedIssue: string | null = null
  let watchProblemLogged = false

  function log(payload: Record<string, unknown>): void {
    writeLine(`[net-flags] ${JSON.stringify({ at: new Date(now()).toISOString(), ...payload })}`)
  }

  function logWatchProblemOnce(kind: string): void {
    if (watchProblemLogged) return
    watchProblemLogged = true
    log({ rev: state.rev, on: Object.keys(state.flags).sort(), watch: kind })
  }

  function apply(flags: NetFlagsValues, mtimeMs: number | null, issue: NetFlagsInvalidReason | null): void {
    const key = netFlagsKey(flags)
    if (key !== stateKey) {
      const changedAt = mtimeMs !== null && Number.isFinite(mtimeMs) ? Math.floor(mtimeMs) : now()
      state = { rev: Math.max(state.rev + 1, changedAt), flags: { ...flags } }
      stateKey = key
      lastLoggedIssue = issue
      log({ rev: state.rev, on: Object.keys(state.flags).sort(), ...(issue !== null ? { invalid: issue } : {}) })
      try {
        deps.onChange(state)
      } catch {
        // Получателят (broadcast) не бива да спира услугата.
      }
      return
    }
    // Ефективните флагове са същите (напр. все още „всичко 0“): само нов проблем с файла се отбелязва веднъж.
    if (issue !== null && issue !== lastLoggedIssue) {
      lastLoggedIssue = issue
      log({ rev: state.rev, on: Object.keys(state.flags).sort(), invalid: issue })
    } else if (issue === null) {
      lastLoggedIssue = null
    }
  }

  async function readOnce(): Promise<ReadOutcome> {
    reads += 1
    let snapshot: NetFlagsSnapshot
    try {
      snapshot = await readSnapshot(filePath)
    } catch {
      return { kind: 'parsed', result: { ok: false, reason: 'read' }, mtimeMs: null }
    }
    if (snapshot.status === 'missing') return { kind: 'missing' }
    return { kind: 'parsed', result: parseNetFlagsFile(snapshot.text, snapshot.size), mtimeMs: snapshot.mtimeMs }
  }

  function isUnstable(outcome: ReadOutcome, fromEvent: boolean): boolean {
    if (outcome.kind === 'missing') return fromEvent // ENOENT в миг на подмяна; при boot липсата е нормална
    return !outcome.result.ok
  }

  function waitForRetry(): Promise<void> {
    return new Promise((done) => {
      releaseRetryWait = () => { releaseRetryWait = null; done() }
      retryTimer = setTimer(() => { retryTimer = null; const release = releaseRetryWait; releaseRetryWait = null; release?.() }, debounceMs)
    })
  }

  async function runCycle(fromEvent: boolean): Promise<void> {
    reading = true
    try {
      let outcome = await readOnce()
      // Не-атомарен писател / пресечено съдържание / ENOENT при подмяна: ЕДНО повторно четене
      // след debounce преди fail-closed — без мигане „стойност → 0 → стойност“.
      if (!stopped && isUnstable(outcome, fromEvent)) {
        await waitForRetry()
        if (!stopped) outcome = await readOnce()
      }
      if (stopped) return
      if (outcome.kind === 'missing') apply({}, null, null)
      else if (outcome.result.ok) apply(outcome.result.flags, outcome.mtimeMs, outcome.result.issue)
      else apply({}, outcome.mtimeMs, outcome.result.reason)
    } finally {
      reading = false
      if (again && !stopped) {
        // Събития по време на четенето → точно едно допълнително четене (с debounce).
        again = false
        scheduleEventRead()
      }
    }
  }

  function scheduleEventRead(): void {
    if (stopped) return
    if (reading) {
      again = true
      return
    }
    if (debounceTimer !== null) clearTimer(debounceTimer)
    debounceTimer = setTimer(() => {
      debounceTimer = null
      if (stopped) return
      if (reading) { again = true; return }
      void runCycle(true)
    }, debounceMs)
  }

  function onWatchEvent(filename: string | null): void {
    // Временните файлове (*.tmp) и чуждите файлове в директорията не са интересни.
    if (filename !== null && filename !== fileName) return
    scheduleEventRead()
  }

  function closeWatcher(): void {
    const current = watcher
    watcher = null
    watching = false
    try { current?.close() } catch { /* без значение */ }
  }

  function openWatcher(): boolean {
    if (stopped) return false
    closeWatcher()
    try {
      watcher = watchDir(deps.dir, onWatchEvent, onWatchError)
      watching = true
      return true
    } catch {
      watching = false
      logWatchProblemOnce('unavailable')
      return false
    }
  }

  function onWatchError(): void {
    if (stopped) return
    closeWatcher()
    if (reopens < NET_FLAGS_MAX_WATCH_REOPENS) {
      reopens += 1
      if (openWatcher()) scheduleEventRead() // подмяната може да е останала незабелязана
      return
    }
    logWatchProblemOnce('failed')
  }

  return {
    async start() {
      if (started) return
      started = true
      stopped = false
      openWatcher()
      await runCycle(false)
    },
    stop() {
      stopped = true
      if (debounceTimer !== null) clearTimer(debounceTimer)
      if (retryTimer !== null) clearTimer(retryTimer)
      debounceTimer = null
      retryTimer = null
      releaseRetryWait?.()
      closeWatcher()
    },
    getState: () => state,
    getFlag: (name) => (Object.hasOwn(state.flags, name) ? state.flags[name]! : 0),
    noteConnected() {
      if (stopped) return
      const current = now()
      if (current - lastLazyAt < lazyRereadMs) return
      lastLazyAt = current
      const wasWatching = watching
      // Самолечение: ако директорията вече съществува, наблюдението се опитва отново.
      if (!wasWatching) openWatcher()
      if (reading) { again = true; return }
      const keyBefore = stateKey
      // ENOENT се препрочита веднъж само ако флаговете са включени (възможна подмяна в ход); иначе един прочит, без таймер.
      void runCycle(Object.keys(state.flags).length > 0).then(() => {
        // Промяна, намерена от предпазното четене, макар наблюдението да е „активно“ → то не е доставило
        // събитие: отваря се наново (иначе следващата промяна пак би била пропусната).
        if (wasWatching && !stopped && stateKey !== keyBefore) openWatcher()
      }) // и ENOENT в миг на подмяна се препрочита веднъж (без мигане)
    },
    getStats: () => ({ reads, watching, reopens }),
  }
}
