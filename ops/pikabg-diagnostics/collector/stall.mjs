// Откриване на блокиране на главната нишка отвън.
//
// Здравият Node event loop в покой чака в epoll. Поредица от проби, в които
// нишката НЕ е в epoll, значи че цикълът не се е върнал за нови събития.

import { STALL, QUOTA } from './config.mjs'

const IDLE_WCHANS = new Set(['ep_poll', 'do_epoll_wait', 'do_epoll_pwait'])
const MAX_ATTRIBUTED_GAP_MS = 1_000
// wchan=0 може да е и състезание (нишката се е събудила между двете четения).
const TOLERATED_UNKNOWN_SAMPLES = 2

// Компилаторът добавя суфикси към символите (ep_poll.constprop.0).
const COMPILER_SUFFIX = /\.(constprop|isra|part|cold|llvm)(\..*)?$/

export function classify(state, wchan) {
  if (state === 'R') return 'run'
  if (state === 'D') return 'disk'
  // Нечетим wchan: не можем да различим покой от чакане -> не вдигаме тревога.
  if (!wchan || wchan === '0') return 'unknown'
  return IDLE_WCHANS.has(wchan.replace(COMPILER_SUFFIX, '')) ? 'idle' : 'sleep'
}

export function createStallDetector({ intervalMs, thresholds = STALL }) {
  let episode = null
  let lastAt = null
  let unknownStreak = 0
  // Докато не сме видели покой в epoll, не знаем как се казва на това ядро:
  // тогава "сън" не може да се брои за блокиране.
  let sawIdle = false

  function summarize(current) {
    const wchans = Object.entries(current.wchans).sort((a, b) => b[1] - a[1]).slice(0, 6)
    const kinds = { run: current.run, disk: current.disk, sleep: current.sleep }
    const dominant = Object.entries(kinds).sort((a, b) => b[1] - a[1])[0][0]
    return {
      startMono: current.start,
      startWall: current.startWall,
      durMs: Math.round(current.total),
      diskMs: Math.round(current.disk),
      sleepMs: Math.round(current.sleep),
      runMs: Math.round(current.run),
      gapMs: Math.round(current.gap),
      dominant,
      cpuOnly: current.disk + current.sleep < thresholds.recordBlockedMs,
      wchans: Object.fromEntries(wchans),
      captures: current.captures,
    }
  }

  return {
    // -> { capture: null | 'stall' | 'severe', ended: епизод | null }
    update({ kind: observed, wchan, now, wall }) {
      if (observed === 'idle') sawIdle = true
      const kind = observed === 'sleep' && !sawIdle ? 'unknown' : observed
      unknownStreak = kind === 'unknown' ? unknownStreak + 1 : 0
      // Толерирана проба не мести lastAt: времето ѝ отива към следващата известна.
      if (kind === 'unknown' && unknownStreak <= TOLERATED_UNKNOWN_SAMPLES) return { capture: null, ended: null }

      const sinceLast = lastAt === null ? intervalMs : now - lastAt
      lastAt = now

      if (kind === 'idle' || kind === 'unknown') {
        const finished = episode
        episode = null
        const worthRecording = finished && finished.total >= thresholds.recordMinMs &&
          (finished.disk + finished.sleep >= thresholds.recordBlockedMs || finished.total >= thresholds.recordCpuOnlyMs)
        const ended = worthRecording ? summarize(finished) : null
        return { capture: null, ended }
      }

      if (!episode) {
        episode = { start: now, startWall: wall, total: 0, run: 0, disk: 0, sleep: 0, gap: 0, wchans: {}, captures: [] }
      }
      // Дълга пауза между две проби = самият колектор е бил забавен: брои се отделно.
      const step = episode.total === 0 ? intervalMs : Math.min(sinceLast, MAX_ATTRIBUTED_GAP_MS)
      if (sinceLast > MAX_ATTRIBUTED_GAP_MS) episode.gap += sinceLast - MAX_ATTRIBUTED_GAP_MS
      episode.total += step
      episode[kind] += step
      if (wchan && wchan !== '0') episode.wchans[wchan] = (episode.wchans[wchan] ?? 0) + 1

      let capture = null
      const first = episode.captures.length === 0
      if (first && (episode.disk >= thresholds.diskMs || episode.sleep >= thresholds.sleepMs || episode.total >= thresholds.cpuOnlyMs)) {
        capture = 'stall'
      }
      if (episode.total >= thresholds.severeMs && episode.disk + episode.sleep >= thresholds.severeBlockedMs && !episode.captures.includes('severe')) {
        capture = 'severe'
      }
      if (capture) episode.captures.push(capture)
      return { capture, ended: null }
    },
    current: () => (episode ? summarize(episode) : null),
    reset() {
      episode = null
      lastAt = null
      unknownStreak = 0
      sawIdle = false
    },
  }
}

export function createIncidentQuota(quota = QUOTA) {
  const history = { stall: [], severe: [] }
  let total = 0
  let suppressed = 0
  return {
    allow(cls, now) {
      const rule = quota[cls]
      const list = history[cls]
      while (list.length && now - list[0] > 3_600_000) list.shift()
      const last = list[list.length - 1]
      if (total >= quota.perRun || list.length >= rule.perHour || (last !== undefined && now - last < rule.minGapMs)) {
        suppressed += 1
        return false
      }
      list.push(now)
      total += 1
      return true
    },
    stats: () => ({ taken: total, suppressed }),
  }
}
