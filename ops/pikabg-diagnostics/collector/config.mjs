// Всички прагове и лимити на едно място. Стойностите са описани в README.md.

const KIB = 1024
const MIB = 1024 * KIB
const GIB = 1024 * MIB

export const TOOL_VERSION = '1.0.0'

export const DEFAULTS = Object.freeze({
  targetCwd: '/var/www/belot-v2/server',
  backupCgroup: '/sys/fs/cgroup/system.slice/pikabg-db-backup.service',
  backupDir: '/var/backups/pikabg-db',
  // Само stat() - колекторът НИКОГА не отваря тези файлове.
  watchedFiles: Object.freeze({
    db: '/var/www/belot-v2/server/database/data/belot-v2.sqlite',
    wal: '/var/www/belot-v2/server/database/data/belot-v2.sqlite-wal',
    shm: '/var/www/belot-v2/server/database/data/belot-v2.sqlite-shm',
    journal: '/var/www/belot-v2/server/database/diagnostics/belot-hand-journal.sqlite',
    journalWal: '/var/www/belot-v2/server/database/diagnostics/belot-hand-journal.sqlite-wal',
  }),
})

export const TIMING = Object.freeze({
  fastIntervalMs: 100,
  sampleIntervalMs: 1_000,
  slowIntervalMs: 10_000,
  flushIntervalMs: 5_000,
  filesIntervalMs: 1_000,
  backupDirIntervalMs: 5_000,
  // Обхождането на всички процеси се разпределя по тикове, за да няма CPU пик.
  procScanChunk: 20,
})

export const LIMITS = Object.freeze({
  queueMaxBytes: 8 * MIB,
  incidentReserveBytes: 1 * MIB,
  segmentMaxBytes: 8 * MIB,
  segmentMaxAgeMs: 60 * 60 * 1_000,
  incidentMaxRawBytes: 256 * KIB,
  incidentsTotalMaxBytes: 40 * MIB,
  globalMaxBytes: 600 * MIB,
  minFreeDiskBytes: 5 * GIB,
  snapshotTimeBudgetMs: 200,
  snapshotMaxTasks: 30,
  stackMaxLines: 32,
})

// Пробите са отвън: епизодът е ПОДОЗРЕНИЕ за блокиран event loop, не измерване.
export const STALL = Object.freeze({
  diskMs: 300, // главната нишка чака диск (D)
  sleepMs: 500, // спи извън epoll (заключване, busy handler, синхронно изчакване)
  // Само "R" не доказва забавяне: натоварен, но здрав цикъл също може да не бъде
  // хванат в epoll. Затова чисто CPU поредица прави снимка едва след 3 s.
  cpuOnlyMs: 3_000,
  severeMs: 1_500, // втора снимка, само ако има и реално чакане
  severeBlockedMs: 300,
  recordMinMs: 300,
  recordBlockedMs: 200, // под това чакане епизодът е "само CPU"
  recordCpuOnlyMs: 1_000,
})

export const QUOTA = Object.freeze({
  stall: Object.freeze({ minGapMs: 60_000, perHour: 12 }),
  severe: Object.freeze({ minGapMs: 15_000, perHour: 20 }),
  perRun: 300,
})

// Превишаване -> колекторът спира сам. CPUQuota/MemoryMax в systemd са външната защита.
export const BUDGET = Object.freeze({
  cpuWindowMs: 60_000,
  cpuPctMax: 3, // % от ЕДНО ядро
  cpuStrikes: 3,
  rssMaxBytes: 96 * MIB,
  rssStrikes: 3,
  anonMaxBytes: 100 * MIB, // cgroup anon памет (без page cache)
  writeWindowMs: 5 * 60_000,
  writeBytesPerSecMax: 100 * KIB,
  internalErrorsMax: 50,
})

// Критерии за преминаване към следващия режим (по-строги от аварийните).
export const PASS = Object.freeze({
  cpuAvgPct: 1.5,
  rssMaxBytes: 80 * MIB,
  writeBytesPerSec: 20 * KIB,
  missedFastPct: 1,
  targetSeenPct: 90,
  unknownWchanPct: 5,
})

export const MODES = Object.freeze({
  test: Object.freeze({ hours: 5 / 60, samplesCapBytes: 20 * MIB, requires: null }),
  pilot: Object.freeze({ hours: 2, samplesCapBytes: 60 * MIB, requires: 'test' }),
  monitor: Object.freeze({ hours: 24, maxHours: 168, samplesCapBytes: 400 * MIB, requires: 'pilot' }),
})

export function resolveDurationHours(mode, requestedHours, extendedApproved) {
  const spec = MODES[mode]
  if (!spec) throw new Error(`Непознат режим: ${mode}`)
  if (requestedHours === undefined) return spec.hours
  if (mode !== 'monitor') throw new Error('--hours е позволено само в режим monitor.')
  if (!Number.isFinite(requestedHours) || requestedHours <= 0) throw new Error('--hours трябва да е положително число.')
  if (requestedHours > spec.maxHours) throw new Error(`Максимумът е ${spec.maxHours} часа (7 дни).`)
  if (requestedHours > spec.hours && !extendedApproved) {
    throw new Error('Над 24 часа се изисква --extended-approved (изрично одобрение).')
  }
  return requestedHours
}
