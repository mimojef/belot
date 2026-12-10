// [perf-minute] (лаг диагностика на Белот, Етап 5) — целеви проверки:
// агрегиране, нулиране, null/невалидни стойности, формат без лични данни,
// histogram.max drain, свързване в index.ts (без нов таймер/SQLite/двойно
// нулиране) и цена на извикване.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  createPerfMinuteAggregator,
  isPerfMinuteLogEnabled,
  PERF_MINUTE_BUCKETS_PER_REPORT,
  type PerfMinuteBucketInput,
} from '../src/monitoring/perfMinuteAggregator.js'
import { createEventLoopMonitor } from '../src/monitoring/eventLoopHealth.js'

let passed = 0
let failed = 0

function assert(condition: boolean, label: string): void {
  if (condition) {
    console.log(`  ✓ ${label}`)
    passed++
  } else {
    console.error(`  ✗ FAIL: ${label}`)
    failed++
  }
}

function bucket(
  monotonicNowMs: number,
  write: [number, number, number],
  p99: number | null,
  max: number | null,
  skips: [number, number, number, number, number] = [0, 0, 0, 0, 0],
): PerfMinuteBucketInput {
  return {
    monotonicNowMs,
    roomSnapshotWrite: { count: write[0], totalDurationMs: write[1], maxDurationMs: write[2] },
    eventLoopDelayP99Ms: p99,
    eventLoopDelayMaxMs: max,
    roomSnapshotSkips: { left: skips[0], offline: skips[1], socket: skips[2], mismatch: skips[3], sendFailed: skips[4] },
  }
}

const LINE_RE = /^\[perf-minute\] sec=\d+ snapW=\d+\/\d+(\.\d)?\/\d+(\.\d)? elP99=(na|\d+(\.\d)?) elMax=(na|\d+(\.\d)?) snapOff=\d+\/\d+ snapBad=\d+\/\d+\/\d+$/

console.log('\n[P1] първият tick само задава началото (покрива време преди старта)')
{
  const agg = createPerfMinuteAggregator()
  assert(agg.observeBucket(bucket(0, [999, 9999, 999], 999, 9999)) === null, 'priming tick → null')
  const lines: (string | null)[] = []
  for (let i = 1; i <= 6; i++) lines.push(agg.observeBucket(bucket(i * 10_000, [0, 0, 0], 20, 21)))
  assert(lines.slice(0, 5).every((l) => l === null), 'buckets 1..5 → null')
  assert(lines[5] === '[perf-minute] sec=60 snapW=0/0/0 elP99=20 elMax=21 snapOff=0/0 snapBad=0/0/0', `данните от priming tick-а не влизат (got ${lines[5]})`)
}

console.log('\n[P2] 6 bucket-а → сума на count/total, максимум на max/p99/elMax')
{
  const agg = createPerfMinuteAggregator()
  agg.observeBucket(bucket(1_000, [0, 0, 0], null, null))
  const inputs: PerfMinuteBucketInput[] = [
    bucket(11_000, [120, 30.04, 1.2], 21.1, 22),
    bucket(21_000, [80, 20, 0.9], 20.5, 20.9),
    bucket(31_000, [200, 61.37, 14.66], 185.2, 312.4),
    bucket(41_000, [0, 0, 0], 20.3, 20.7),
    bucket(51_000, [50, 10, 2], 20.2, 21),
    bucket(61_000, [10, 2, 0.5], 20.1, 20.4),
  ]
  const out = inputs.map((b) => agg.observeBucket(b))
  const line = out[5]
  assert(out.slice(0, 5).every((l) => l === null), 'точно един ред на 6 bucket-а')
  assert(line === '[perf-minute] sec=60 snapW=460/123.4/14.7 elP99=185.2 elMax=312.4 snapOff=0/0 snapBad=0/0/0', `агрегатът е точен (got ${line})`)
  assert(line !== null && LINE_RE.test(line), 'форматът съвпада с документирания')
}

console.log('\n[P3] нулиране след отчет: следващият прозорец не носи стари стойности')
{
  const agg = createPerfMinuteAggregator()
  agg.observeBucket(bucket(0, [0, 0, 0], null, null))
  for (let i = 1; i <= 6; i++) agg.observeBucket(bucket(i * 10_000, [100, 500, 400], 900, 2500))
  const second: (string | null)[] = []
  for (let i = 7; i <= 12; i++) second.push(agg.observeBucket(bucket(i * 10_000, [3, 1.5, 0.7], 20.4, 20.8)))
  assert(second[5] === '[perf-minute] sec=60 snapW=18/9/0.7 elP99=20.4 elMax=20.8 snapOff=0/0 snapBad=0/0/0', `вторият прозорец е само собствените данни (got ${second[5]})`)
  const third: (string | null)[] = []
  for (let i = 13; i <= 18; i++) third.push(agg.observeBucket(bucket(i * 10_000, [0, 0, 0], null, null)))
  assert(third[5] === '[perf-minute] sec=60 snapW=0/0/0 elP99=na elMax=na snapOff=0/0 snapBad=0/0/0', `празен прозорец → нули и na (got ${third[5]})`)
}

console.log('\n[P4] null и невалидни стойности не замърсяват агрегата')
{
  const agg = createPerfMinuteAggregator()
  agg.observeBucket(bucket(0, [0, 0, 0], null, null))
  agg.observeBucket(bucket(10_000, [Number.NaN, 5, 5], Number.NaN, Number.POSITIVE_INFINITY))
  agg.observeBucket(bucket(20_000, [2, Number.NaN, Number.POSITIVE_INFINITY], null, 30))
  agg.observeBucket(bucket(30_000, [1, 1, 1], 22, null))
  agg.observeBucket(bucket(40_000, [-4, -4, -4], null, null))
  agg.observeBucket(bucket(50_000, [0, 0, 0], null, null))
  const line = agg.observeBucket(bucket(60_000, [0, 0, 0], null, null))
  assert(line === '[perf-minute] sec=60 snapW=3/1/1 elP99=22 elMax=30 snapOff=0/0 snapBad=0/0/0', `NaN/Infinity/отрицателни се пропускат (got ${line})`)
}

console.log('\n[P4b] броячите на пропуснатите snapshot-и се сумират и нулират')
{
  const agg = createPerfMinuteAggregator()
  agg.observeBucket(bucket(0, [0, 0, 0], null, null, [9, 9, 9, 9, 9]))
  let line: string | null = null
  for (let i = 1; i <= 6; i++) line = agg.observeBucket(bucket(i * 10_000, [0, 0, 0], null, null, [3, 10, 2, 1, i === 6 ? 4 : 0]))
  assert(line === '[perf-minute] sec=60 snapW=0/0/0 elP99=na elMax=na snapOff=18/60 snapBad=12/6/4', `нормални и проблемни пропуски отделно (got ${line})`)
  for (let i = 7; i <= 12; i++) line = agg.observeBucket(bucket(i * 10_000, [0, 0, 0], null, null))
  assert(line !== null && line.endsWith('snapOff=0/0 snapBad=0/0/0'), `нулиране след отчет (got ${line})`)
}

console.log('\n[P5] sec= отразява реалния монотонен прозорец (напр. забавени тикове)')
{
  const agg = createPerfMinuteAggregator()
  agg.observeBucket(bucket(5_000, [0, 0, 0], null, null))
  let line: string | null = null
  const ticks = [15_000, 25_000, 38_000, 48_000, 58_000, 68_400]
  for (const t of ticks) line = agg.observeBucket(bucket(t, [1, 1, 1], 20, 4_000))
  assert(line !== null && line.startsWith('[perf-minute] sec=63 '), `забавен tick → sec=63 (got ${line})`)
}

console.log('\n[P6] редът е компактен и без идентификатори')
{
  const agg = createPerfMinuteAggregator()
  agg.observeBucket(bucket(0, [0, 0, 0], null, null))
  let line = ''
  for (let i = 1; i <= 6; i++) line = agg.observeBucket(bucket(i * 10_000, [999_999, 123_456.78, 9_999.9], 99_999.9, 99_999.9, [99_999, 99_999, 99_999, 99_999, 99_999])) ?? line
  assert(line.length <= 160, `дължина ≤ 160 символа дори при екстремни стойности (got ${line.length})`)
  assert(!/room|player|user|ip=|[0-9a-f]{8}-/i.test(line), 'няма room/player/IP/UUID')
  assert(PERF_MINUTE_BUCKETS_PER_REPORT * 10_000 === 60_000, '6 × 10 s bucket = 60 s')
}

console.log('\n[P7] авариен изключвател')
{
  assert(isPerfMinuteLogEnabled(undefined) === true, 'по подразбиране включено')
  assert(isPerfMinuteLogEnabled('1') === true, "PERF_MINUTE_LOG='1' → включено")
  assert(isPerfMinuteLogEnabled('0') === false, "PERF_MINUTE_LOG='0' → изключено")
}

console.log('\n[P8] цена на observeBucket и липса на растеж на паметта')
{
  const agg = createPerfMinuteAggregator()
  const input = bucket(0, [10, 2, 1], 20, 21)
  for (let i = 0; i < 10_000; i++) { input.monotonicNowMs = i * 10_000; agg.observeBucket(input) }
  const globalWithGc = globalThis as { gc?: () => void }
  globalWithGc.gc?.()
  const heapBefore = process.memoryUsage().heapUsed
  const N = 1_000_000
  const started = performance.now()
  let lines = 0
  for (let i = 0; i < N; i++) {
    input.monotonicNowMs = (10_000 + i) * 10_000
    if (agg.observeBucket(input) !== null) lines++
  }
  const nsPerCall = ((performance.now() - started) * 1e6) / N
  globalWithGc.gc?.()
  const heapGrowthMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024)
  console.log(`    ${nsPerCall.toFixed(0)} ns/извикване, редове=${lines}, heap Δ=${heapGrowthMb.toFixed(2)} MB`)
  assert(Math.abs(lines - N / 6) <= 1, 'точно един ред на 6 извиквания')
  assert(nsPerCall < 5_000, 'под 5 µs на извикване (6 извиквания в минута в production)')
  assert(globalWithGc.gc === undefined || heapGrowthMb < 2, 'няма натрупване в паметта (при --expose-gc)')
}

console.log('\n[P9] eventLoopMonitor.drainMaxDelayMs — native histogram.max, нулира се при четене')
{
  const monitor = createEventLoopMonitor()
  await new Promise((resolve) => setTimeout(resolve, 60))
  monitor.sample()
  const idle = monitor.drainMaxDelayMs()
  assert(idle === null || (idle >= 0 && idle < 150), `спокоен цикъл → малко забавяне (got ${idle?.toFixed(1)})`)
  assert(monitor.drainMaxDelayMs() === null, 'второ четене без нов sample() → null (нулирано)')

  // Реален сценарий: блокът е в отделна итерация след нулирането. Node
  // reset() нулира и предишния таймстамп — блок в СЪЩАТА итерация веднага
  // след reset() не се записва (заварено ограничение, документирано).
  await new Promise((resolve) => setTimeout(resolve, 30))
  const blockStarted = Date.now()
  while (Date.now() - blockStarted < 250) { /* синтетично блокиране */ }
  await new Promise((resolve) => setTimeout(resolve, 60))
  monitor.sample()
  await new Promise((resolve) => setTimeout(resolve, 60))
  monitor.sample() // max се натрупва между sample() нулиранията
  const blocked = monitor.drainMaxDelayMs()
  assert(blocked !== null && blocked >= 200, `блок 250 ms → elMax ≥ 200 ms (got ${blocked?.toFixed(1)})`)
  const snapAfter = monitor.sample()
  assert(snapAfter.delayP99Ms === null || snapAfter.delayP99Ms < 200, 'sample() след drain не носи стария блок (histogram нулиран)')
  const afterDrain = monitor.drainMaxDelayMs()
  assert(afterDrain === null || afterDrain < 200, `след drain стойността не се пренася (got ${afterDrain?.toFixed(1)})`)
  monitor.stop()
}

console.log('\n[P10] свързване в index.ts — само в 10 s bucket tick-а')
{
  const here = dirname(fileURLToPath(import.meta.url))
  const source = readFileSync(join(here, '../src/index.ts'), 'utf8')
  const bucketStart = source.indexOf("timedSetInterval('cpuForensicBucket'")
  const bucketEnd = source.indexOf('CPU_INCIDENT_SAMPLING.bucketMs)', bucketStart)
  const bucketBody = source.slice(bucketStart, bucketEnd)
  assert(bucketStart > 0 && bucketEnd > bucketStart, 'cpuForensicBucket tick е намерен')
  assert((source.match(/perfMinuteAggregator\.observeBucket\(/g) ?? []).length === 1, 'observeBucket се вика на едно място')
  assert(bucketBody.includes('perfMinuteAggregator.observeBucket('), '… и то вътре в 10 s bucket tick-а')
  assert((source.match(/drainMaxDelayMs\(\)/g) ?? []).length === 1 && bucketBody.includes('drainMaxDelayMs()'), 'drainMaxDelayMs се чете само там')
  assert(bucketBody.includes('roomSnapshotSkips: drainRoomSnapshotSkipCounts()') && (source.match(/drainRoomSnapshotSkipCounts\(\)/g) ?? []).length === 1, 'броячите на пропуските се четат само там')
  assert(bucketBody.includes('roomSnapshotWrite: bucket.backgroundJobs.roomSnapshotWrite'),'roomSnapshotWrite идва от вече снетия bucket (без второ snapshotAndReset)')
  assert((bucketBody.match(/backgroundJobMetrics\.snapshot\w*\(/g) ?? []).length === 1, 'backgroundJobMetrics се нулира само веднъж на tick (както преди)')
  const aggregatorSource = readFileSync(join(here, '../src/monitoring/perfMinuteAggregator.ts'), 'utf8')
  assert(!/setInterval\(|setTimeout\(|\.prepare\(|\.run\(|better-sqlite3|\.push\(|new Map|new Array/.test(aggregatorSource), 'агрегаторът: без таймери, SQLite и масиви')
}

console.log(`\nРезултат: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
