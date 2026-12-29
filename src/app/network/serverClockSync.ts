/**
 * serverClockSync.ts
 *
 * Калибриране на общия сървърен часовник (serverClock.ts) за екрани, чиито сървърни съобщения НЕ носят сървърно време — „Домино“.
 *
 * Проблемът: срокът на хода е абсолютно СЪРВЪРНО време (`deadlineAt`), а клиентът го сравнява с `sharedServerClock.getServerNow()`. Часовникът се попълва само от съобщения на Белот
 * (room/spectator snapshot) и Свара (svara_match_timing). В сесия, в която се играе само Домино, отместването остава 0 → клиентът сравнява срока със СОБСТВЕНИЯ си Date.now(). На компютър с неточен
 * часовник (напр. без синхронизация на времето) броячът започва с толкова повече/по-малко от времето за ход, колкото е грешката: часовник, изостанал с 2,7 s, показва ход от 5 s като 7–8 s.
 *
 * Решението е само на клиента: сървърът вече отговаря на `ping` с `pong { timestamp: Date.now() }`. Тук се пращат няколко пинга (на куп при отварянето — най-точната оценка е на най-бързия отговор — и на
 * всеки `periodMs`, докато екранът е отворен), а `createGameServerClient` записва `pong.timestamp` като обикновена проба на `sharedServerClock` (същата семантика като останалите проби).
 * Нищо в сроковете на сървъра не се променя и клиентският таймер не се „нулира“ изкуствено — просто сравнява срока с вярно сървърно време.
 */

/** Пингове на куп при стартиране (ms след старта): три отговора дават най-малката латентност, която определя точността. */
export const CLOCK_SYNC_BURST_DELAYS_MS: readonly number[] = [0, 300, 900]
/** Периодично опресняване, докато екранът е отворен (ms): премества оценката при дрейф на часовника на устройството. */
export const CLOCK_SYNC_PERIOD_MS = 30_000

export type ServerClockSyncOptions = {
  /** Праща `ping` към сървъра. Без връзка просто не прави нищо (следващият пинг е при следващото време). */
  sendPing: () => void
  burstDelaysMs?: readonly number[]
  periodMs?: number
  setTimeout?: (handler: () => void, ms: number) => number
  clearTimeout?: (id: number) => void
  setInterval?: (handler: () => void, ms: number) => number
  clearInterval?: (id: number) => void
}

export type ServerClockSync = {
  /** Пуска калибрирането (куп пингове веднага + периодично). Повторно извикване е без ефект. */
  start: () => void
  /** Спира планираните пингове. Вече получените проби остават в общия часовник. */
  stop: () => void
  isRunning: () => boolean
}

export function createServerClockSync(options: ServerClockSyncOptions): ServerClockSync {
  const burstDelays = options.burstDelaysMs ?? CLOCK_SYNC_BURST_DELAYS_MS
  const periodMs = options.periodMs ?? CLOCK_SYNC_PERIOD_MS
  const setTimeoutFn = options.setTimeout ?? ((handler, ms) => window.setTimeout(handler, ms))
  const clearTimeoutFn = options.clearTimeout ?? ((id) => window.clearTimeout(id))
  const setIntervalFn = options.setInterval ?? ((handler, ms) => window.setInterval(handler, ms))
  const clearIntervalFn = options.clearInterval ?? ((id) => window.clearInterval(id))
  let running = false
  let burstTimers: number[] = []
  let intervalId: number | null = null

  function ping(): void {
    try { options.sendPing() } catch { /* без връзка — часовникът просто остава с последната оценка */ }
  }

  function start(): void {
    if (running) return
    running = true
    for (const delay of burstDelays) {
      if (delay <= 0) ping()
      else burstTimers.push(setTimeoutFn(() => { if (running) ping() }, delay))
    }
    intervalId = setIntervalFn(() => { if (running) ping() }, periodMs)
  }

  function stop(): void {
    running = false
    for (const id of burstTimers) clearTimeoutFn(id)
    burstTimers = []
    if (intervalId !== null) { clearIntervalFn(intervalId); intervalId = null }
  }

  return { start, stop, isRunning: () => running }
}
