// Клиент (главна нишка) към siteVisitStatsWorkerThread — статистиката за
// посещенията на GET /api/admin/stats се изчислява извън главната игрова нишка.
//
// Управление:
// - Най-много ЕДНА жива нишка във всеки момент. Lazy: стартира при първа
//   заявка, спира се gracefully след idleShutdownMs без задачи.
// - Спиращ се worker (idle, timeout на изпълнение/старт, error, отказ) се пази
//   като `retiring`, докато не излъчи реално 'exit'. Нов worker се стартира
//   САМО когато няма нито активен, нито спиращ се (terminate() не прекъсва
//   SQLite заявка, която вече тече в нативния код — изчакваме я).
// - Заявки, дошли докато предишният worker спира, чакат в същата ограничена
//   опашка със същия timeout за чакане; при shutdown нов worker не стартира.
// - Ограничения: maxPendingJobs различни задачи (изпълнявана + чакащи) И
//   maxPendingRequests чакащи отговора общо — вкл. обединените към вече
//   съществуваща задача; над лимита заявката се отказва веднага ('busy').
// - Еквивалентни едновременни заявки се обединяват: ключ = ниво на достъп +
//   точните времеви граници (до секунда). Различни нива на достъп никога не
//   споделят резултат. Без постоянен кеш.
// - Съобщения от стар (спиращ/спрял) worker се игнорират: приемат се само от
//   текущия handle и само за изпълняваната в момента задача (уникален jobId).
// - error / неочакван exit → всички текущи задачи се отказват; след поредица
//   откази — cooldown преди нов worker.
// - НИКОГА не се връща към синхронното изчисление в главната нишка при отказ:
//   извикващият получава SiteVisitStatsUnavailableError.
import { Worker } from 'node:worker_threads'
import {
  computeSiteVisitStatsBounds,
  type SiteVisitAdminStats,
  type SiteVisitStatsBounds,
} from './siteVisitStatsQueries.js'
import {
  isSiteVisitAdminStats,
  type SiteVisitStatsMainToWorkerMessage,
  type SiteVisitStatsWorkerData,
} from './siteVisitStatsWorkerProtocol.js'

export type SiteVisitStatsFailureReason = 'busy' | 'timeout' | 'worker_failed' | 'query_failed' | 'cooldown' | 'shutting_down'

export class SiteVisitStatsUnavailableError extends Error {
  readonly reason: SiteVisitStatsFailureReason

  constructor(reason: SiteVisitStatsFailureReason, message: string) {
    super(message)
    this.name = 'SiteVisitStatsUnavailableError'
    this.reason = reason
  }
}

export type SiteVisitStatsWorkerClientConfig = {
  databaseFilePath: string
  workerEntryUrl?: URL
  /** Различни задачи едновременно (изпълнявана + чакащи). Default 4. */
  maxPendingJobs?: number
  /** Чакащи отговора общо, вкл. обединените заявки. Default 16. */
  maxPendingRequests?: number
  /** Максимално изпълнение на една задача във worker-а. Default 15 000 ms. */
  jobTimeoutMs?: number
  /** Стартиране на worker-а до 'ready' (отваряне на връзката). Default 10 000 ms. */
  readyTimeoutMs?: number
  /** Максимално чакане в опашката преди старт. Default 30 000 ms. */
  queueWaitTimeoutMs?: number
  /** Спиране на worker-а без задачи. Default 60 000 ms; 0 = не спира. */
  idleShutdownMs?: number
  /** V8 heap лимит на worker-а (SQLite паметта е извън него). Default 64. */
  maxOldGenerationSizeMb?: number
  /** Поредни откази, след които следва cooldown. Default 3. */
  failureThreshold?: number
  /** Default 10 000 ms. */
  failureCooldownMs?: number
  /** Изчакване на graceful exit при спиране преди terminate. Default 2 000 ms. */
  closeGraceMs?: number
  log?: (line: string) => void
}

export type SiteVisitStatsWorkerDiagnostics = {
  workerAlive: boolean
  workerThreadId: number | null
  /** Има worker, който е помолен да спре, но още не е излъчил 'exit'. */
  retiringWorker: boolean
  /** Стартирани нишки, които още не са излезли (вкл. спиращи се). */
  liveThreads: number
  /** Максимум едновременно живи нишки за целия живот на клиента. */
  maxLiveThreads: number
  runningJob: boolean
  queuedJobs: number
  pendingRequests: number
  spawned: number
  completed: number
  failed: number
  timeouts: number
  deduplicated: number
  rejectedBusy: number
  ignoredStaleMessages: number
  lastDurationMs: number | null
  lastCpuMicros: number | null
  stopped: boolean
}

export type SiteVisitStatsWorkerClient = {
  compute(input: { now: Date; accessScope: string }): Promise<SiteVisitAdminStats>
  shutdown(): Promise<void>
  getDiagnostics(): SiteVisitStatsWorkerDiagnostics
}

// .ts при изпълнение от src (tsx / тестове), .js от dist — входът на worker-а
// винаги е от същата компилация като клиента (без риск от остарял dist).
export function resolveSiteVisitStatsWorkerEntryUrl(): URL {
  const ownUrl = import.meta.url
  const extension = ownUrl.endsWith('.ts') ? '.ts' : '.js'
  return new URL(`./siteVisitStatsWorkerThread${extension}`, ownUrl)
}

type Waiter = {
  resolve: (stats: SiteVisitAdminStats) => void
  reject: (error: SiteVisitStatsUnavailableError) => void
}

type Job = {
  id: number
  key: string
  bounds: SiteVisitStatsBounds
  waiters: Waiter[]
  waitTimer: ReturnType<typeof setTimeout> | null
  runTimer: ReturnType<typeof setTimeout> | null
}

type WorkerHandle = {
  worker: Worker
  // Задачи се изпращат едва след 'ready' — timeout-ът на задачата мери само
  // самото изчисление; стартирането има отделен readyTimeoutMs.
  ready: boolean
  readyTimer: ReturnType<typeof setTimeout> | null
  // retire() е извикан (очакван изход) — от този момент handle-ът не приема
  // съобщения и не получава задачи.
  retired: boolean
  exited: boolean
  forceTimer: ReturnType<typeof setTimeout> | null
  exitPromise: Promise<void>
}

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

export function createSiteVisitStatsWorkerClient(config: SiteVisitStatsWorkerClientConfig): SiteVisitStatsWorkerClient {
  if (typeof config.databaseFilePath !== 'string' || config.databaseFilePath.trim() === '') {
    throw new Error('[site-visit-stats] databaseFilePath is required.')
  }
  const workerEntryUrl = config.workerEntryUrl ?? resolveSiteVisitStatsWorkerEntryUrl()
  const maxPendingJobs = Math.floor(positiveOr(config.maxPendingJobs, 4))
  const maxPendingRequests = Math.max(maxPendingJobs, Math.floor(positiveOr(config.maxPendingRequests, 16)))
  const jobTimeoutMs = positiveOr(config.jobTimeoutMs, 15_000)
  const readyTimeoutMs = positiveOr(config.readyTimeoutMs, 10_000)
  const queueWaitTimeoutMs = positiveOr(config.queueWaitTimeoutMs, 30_000)
  const idleShutdownMs = typeof config.idleShutdownMs === 'number' && config.idleShutdownMs >= 0 ? config.idleShutdownMs : 60_000
  const maxOldGenerationSizeMb = positiveOr(config.maxOldGenerationSizeMb, 64)
  const failureThreshold = Math.floor(positiveOr(config.failureThreshold, 3))
  const failureCooldownMs = positiveOr(config.failureCooldownMs, 10_000)
  const closeGraceMs = positiveOr(config.closeGraceMs, 2_000)
  const log = config.log ?? ((line: string) => console.warn(line))

  // Инвариант: current и retiring никога не са едновременно ненулеви и нов
  // worker се стартира само при current === null && retiring === null.
  let current: WorkerHandle | null = null
  let retiring: WorkerHandle | null = null
  let running: Job | null = null
  const queue: Job[] = []
  let nextJobId = 0
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let consecutiveFailures = 0
  let cooldownUntil = 0
  let shutdownPromise: Promise<void> | null = null

  const counters = {
    spawned: 0,
    exited: 0,
    maxLiveThreads: 0,
    completed: 0,
    failed: 0,
    timeouts: 0,
    deduplicated: 0,
    rejectedBusy: 0,
    ignoredStaleMessages: 0,
    lastDurationMs: null as number | null,
    lastCpuMicros: null as number | null,
  }

  function pendingRequests(): number {
    let total = running !== null ? running.waiters.length : 0
    for (const job of queue) total += job.waiters.length
    return total
  }

  function clearJobTimers(job: Job): void {
    if (job.waitTimer !== null) clearTimeout(job.waitTimer)
    if (job.runTimer !== null) clearTimeout(job.runTimer)
    job.waitTimer = null
    job.runTimer = null
  }

  function rejectJob(job: Job, reason: SiteVisitStatsFailureReason, message: string): void {
    clearJobTimers(job)
    const error = new SiteVisitStatsUnavailableError(reason, message)
    for (const waiter of job.waiters) waiter.reject(error)
    job.waiters = []
  }

  function failAllPending(reason: SiteVisitStatsFailureReason, message: string): void {
    if (running !== null) {
      rejectJob(running, reason, message)
      running = null
    }
    while (queue.length > 0) rejectJob(queue.shift()!, reason, message)
  }

  function noteFailure(): void {
    counters.failed += 1
    consecutiveFailures += 1
    if (consecutiveFailures >= failureThreshold) {
      cooldownUntil = Date.now() + failureCooldownMs
    }
  }

  function clearIdleTimer(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  // Единственият път за спиране на worker. graceful: 'close' → worker-ът
  // затваря връзката и излиза; иначе (или след closeGraceMs) — terminate().
  // Handle-ът остава `retiring` до реалното 'exit' (виж exit listener-а).
  function retire(handle: WorkerHandle, graceful: boolean): void {
    if (handle.retired) return
    handle.retired = true
    if (handle.readyTimer !== null) {
      clearTimeout(handle.readyTimer)
      handle.readyTimer = null
    }
    if (current === handle) current = null
    if (handle.exited) return
    retiring = handle
    // До изхода нишката и force таймерът държат процеса жив — изходът винаги
    // настъпва (exit или terminate), включително при shutdown.
    handle.worker.ref()
    const terminate = () => {
      void handle.worker.terminate().catch(() => undefined)
    }
    if (graceful) {
      handle.forceTimer = setTimeout(terminate, closeGraceMs)
      try {
        handle.worker.postMessage({ type: 'close' } satisfies SiteVisitStatsMainToWorkerMessage)
      } catch {
        terminate()
      }
    } else {
      terminate()
    }
  }

  // error / неочакван exit / ready timeout / postMessage грешка на ТЕКУЩИЯ worker.
  function onWorkerFailure(handle: WorkerHandle, message: string): void {
    if (handle !== current) return
    log(`[site-visit-stats] worker failed: ${message}`)
    noteFailure()
    failAllPending('worker_failed', 'Site visit stats worker failed.')
    retire(handle, false)
  }

  function spawnWorker(): WorkerHandle {
    const workerData: SiteVisitStatsWorkerData = { databaseFilePath: config.databaseFilePath }
    const worker = new Worker(workerEntryUrl, {
      workerData,
      resourceLimits: { maxOldGenerationSizeMb },
    })
    // Не държи процеса жив, докато работи нормално (retire() го ref-ва).
    worker.unref()
    let resolveExit!: () => void
    const handle: WorkerHandle = {
      worker,
      ready: false,
      readyTimer: null,
      retired: false,
      exited: false,
      forceTimer: null,
      exitPromise: new Promise<void>((resolve) => { resolveExit = resolve }),
    }
    counters.spawned += 1
    counters.maxLiveThreads = Math.max(counters.maxLiveThreads, counters.spawned - counters.exited)
    handle.readyTimer = setTimeout(() => {
      handle.readyTimer = null
      onWorkerFailure(handle, `not ready within ${readyTimeoutMs}ms`)
      pump()
    }, readyTimeoutMs)

    worker.on('message', (raw: unknown) => {
      if (handle !== current || handle.retired) {
        counters.ignoredStaleMessages += 1
        return
      }
      if (raw === null || typeof raw !== 'object') return
      const msg = raw as Record<string, unknown>
      if (msg['type'] === 'ready') {
        if (handle.readyTimer !== null) {
          clearTimeout(handle.readyTimer)
          handle.readyTimer = null
        }
        handle.ready = true
        pump()
        return
      }
      const job = running
      if (job === null || msg['jobId'] !== job.id) {
        counters.ignoredStaleMessages += 1
        return
      }
      if (msg['type'] === 'result' && isSiteVisitAdminStats(msg['stats'])) {
        clearJobTimers(job)
        running = null
        consecutiveFailures = 0
        counters.completed += 1
        counters.lastDurationMs = typeof msg['durationMs'] === 'number' ? msg['durationMs'] : null
        counters.lastCpuMicros = typeof msg['cpuMicros'] === 'number' ? msg['cpuMicros'] : null
        const stats = msg['stats']
        for (const waiter of job.waiters) waiter.resolve(stats)
        job.waiters = []
        pump()
        return
      }
      // job_error или невалиден резултат — само тази задача; worker-ът остава.
      running = null
      noteFailure()
      log(`[site-visit-stats] query failed: ${typeof msg['message'] === 'string' ? msg['message'] : 'invalid result'}`)
      rejectJob(job, 'query_failed', 'Site visit stats query failed.')
      pump()
    })
    worker.on('error', (error) => {
      onWorkerFailure(handle, error instanceof Error ? error.message : String(error))
    })
    worker.on('exit', (code) => {
      handle.exited = true
      counters.exited += 1
      if (handle.readyTimer !== null) {
        clearTimeout(handle.readyTimer)
        handle.readyTimer = null
      }
      if (handle.forceTimer !== null) {
        clearTimeout(handle.forceTimer)
        handle.forceTimer = null
      }
      if (current === handle) {
        // Неочакван изход на текущия worker (без retire()).
        onWorkerFailure(handle, `unexpected exit code=${code}`)
      }
      if (retiring === handle) retiring = null
      resolveExit()
      // Едва сега (нишката реално е приключила) може да стартира следващ worker.
      pump()
    })
    return handle
  }

  function onRunTimeout(job: Job): void {
    if (running !== job) return
    running = null
    counters.timeouts += 1
    noteFailure()
    log(`[site-visit-stats] job timed out after ${jobTimeoutMs}ms — terminating worker`)
    rejectJob(job, 'timeout', 'Site visit stats timed out.')
    // Чакащите задачи остават в опашката; нов worker — след 'exit' на този.
    if (current !== null) retire(current, false)
  }

  function armIdleTimer(): void {
    clearIdleTimer()
    if (idleShutdownMs <= 0 || current === null || stopped) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (running === null && queue.length === 0 && current !== null) retire(current, true)
    }, idleShutdownMs)
    idleTimer.unref?.()
  }

  function pump(): void {
    clearIdleTimer()
    if (stopped || running !== null) return
    if (queue.length === 0) {
      armIdleTimer()
      return
    }
    if (current === null) {
      // Предишната нишка още не е излязла → чакаме нейния 'exit' (той вика
      // pump()); задачите остават с таймерите си за чакане.
      if (retiring !== null) return
      if (Date.now() < cooldownUntil) {
        while (queue.length > 0) rejectJob(queue.shift()!, 'cooldown', 'Site visit stats temporarily unavailable.')
        return
      }
      try {
        current = spawnWorker()
      } catch (error) {
        log(`[site-visit-stats] failed to start worker: ${error instanceof Error ? error.message : String(error)}`)
        noteFailure()
        rejectJob(queue.shift()!, 'worker_failed', 'Site visit stats worker failed to start.')
        pump()
        return
      }
    }
    // Чака 'ready' (тогава pump() се вика отново).
    if (!current.ready) return
    const job = queue.shift()!
    running = job
    if (job.waitTimer !== null) {
      clearTimeout(job.waitTimer)
      job.waitTimer = null
    }
    job.runTimer = setTimeout(() => onRunTimeout(job), jobTimeoutMs)
    try {
      current.worker.postMessage({ type: 'compute', jobId: job.id, bounds: job.bounds } satisfies SiteVisitStatsMainToWorkerMessage)
    } catch (error) {
      onWorkerFailure(current, error instanceof Error ? error.message : String(error))
    }
  }

  function compute(input: { now: Date; accessScope: string }): Promise<SiteVisitAdminStats> {
    if (stopped) {
      return Promise.reject(new SiteVisitStatsUnavailableError('shutting_down', 'Server is shutting down.'))
    }
    if (current === null && Date.now() < cooldownUntil) {
      return Promise.reject(new SiteVisitStatsUnavailableError('cooldown', 'Site visit stats temporarily unavailable.'))
    }
    const bounds = computeSiteVisitStatsBounds(input.now)
    const key = `${input.accessScope}\n${JSON.stringify(bounds)}`

    return new Promise<SiteVisitAdminStats>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject }
      // Общият лимит важи и за обединените заявки — броят на чакащите HTTP
      // отговори е ограничен независимо от обединяването.
      if (pendingRequests() >= maxPendingRequests) {
        counters.rejectedBusy += 1
        reject(new SiteVisitStatsUnavailableError('busy', 'Site visit stats are busy.'))
        return
      }
      const existing = running?.key === key ? running : queue.find((job) => job.key === key)
      if (existing !== undefined) {
        counters.deduplicated += 1
        existing.waiters.push(waiter)
        return
      }
      if ((running !== null ? 1 : 0) + queue.length >= maxPendingJobs) {
        counters.rejectedBusy += 1
        reject(new SiteVisitStatsUnavailableError('busy', 'Site visit stats are busy.'))
        return
      }
      nextJobId += 1
      const job: Job = { id: nextJobId, key, bounds, waiters: [waiter], waitTimer: null, runTimer: null }
      job.waitTimer = setTimeout(() => {
        job.waitTimer = null
        const index = queue.indexOf(job)
        if (index === -1) return
        queue.splice(index, 1)
        counters.timeouts += 1
        rejectJob(job, 'timeout', 'Site visit stats queue wait timed out.')
      }, queueWaitTimeoutMs)
      queue.push(job)
      pump()
    })
  }

  function shutdown(): Promise<void> {
    if (shutdownPromise !== null) return shutdownPromise
    stopped = true
    clearIdleTimer()
    failAllPending('shutting_down', 'Server is shutting down.')
    if (current !== null) retire(current, true)
    // Изчаква и вече спиращия се worker (напр. след timeout) — нов не стартира,
    // защото pump() не прави нищо след stopped.
    shutdownPromise = retiring !== null ? retiring.exitPromise : Promise.resolve()
    return shutdownPromise
  }

  function getDiagnostics(): SiteVisitStatsWorkerDiagnostics {
    return {
      workerAlive: current !== null,
      workerThreadId: current?.worker.threadId ?? null,
      retiringWorker: retiring !== null,
      liveThreads: counters.spawned - counters.exited,
      runningJob: running !== null,
      queuedJobs: queue.length,
      pendingRequests: pendingRequests(),
      ...counters,
      stopped,
    }
  }

  return { compute, shutdown, getDiagnostics }
}
