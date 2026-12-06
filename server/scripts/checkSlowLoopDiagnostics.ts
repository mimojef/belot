// [slow-loop] — откриване и запазване на пикове (eventLoopHealth опашка),
// ограничени буфери, explained= оценка, изключване, формат на реда.
//   npx tsx scripts/checkSlowLoopDiagnostics.ts
import { createEventLoopMonitor } from '../src/monitoring/eventLoopHealth.js'
import {
  SLOW_LOOP_MAX_EVENTS_PER_REPORT,
  createSlowLoopCollector,
  resolveSlowLoopConfig,
  type SlowLoopSecondInput,
} from '../src/monitoring/slowLoopDiagnostics.js'
import { createMainThreadTimingMetrics, type MainThreadTimingGroup } from '../src/monitoring/mainThreadTimingMetrics.js'
import { createBackgroundJobMetrics, type BackgroundJobName } from '../src/monitoring/backgroundJobMetrics.js'
import type { EventLoopSlowSample } from '../src/monitoring/eventLoopHealth.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, details = ''): void {
  if (condition) { passed += 1; console.log(`  ok ${label}`) } else { failed += 1; console.error(`  FAIL ${label}${details ? `: ${details}` : ''}`) }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
function block(ms: number): void {
  const until = performance.now() + ms
  while (performance.now() < until) { /* блокира event loop-а */ }
}
// Блок + изчакване histogram таймерът да отчете закъснението. Преди блока —
// 30 ms: след histogram.reset() (в sample()) Node не записва първия интервал
// (prev_ = 0), т.е. блок в първите ≤20 ms след reset() не се вижда — свойство
// на monitorEventLoopDelay, засяга и съществуващите elMax/p99 (виж доклада).
async function blockAndSettle(ms: number): Promise<void> {
  await sleep(30)
  block(ms)
  await sleep(40)
}

// Безопасният набор символи, който VPS скриптът приема за [slow-loop] реда.
const VPS_SAFE_LINE = /^\[slow-loop\] [A-Za-z0-9=.\/ _:,~+-]*$/

console.log('\n[1] Конфигурация и изключване')
{
  const def = resolveSlowLoopConfig({})
  check('по подразбиране: включено, 150 ms, SQLite включено', def.enabled && def.thresholdMs === 150 && def.sqliteTiming)
  const off = resolveSlowLoopConfig({ SLOW_LOOP_DIAG: '0', SLOW_LOOP_MS: '300' })
  check('SLOW_LOOP_DIAG=0 → изключено изцяло (и SQLite)', !off.enabled && !off.sqliteTiming)
  check('SLOW_LOOP_SQLITE=0 → само без SQLite', (() => { const c = resolveSlowLoopConfig({ SLOW_LOOP_SQLITE: '0' }); return c.enabled && !c.sqliteTiming })())
  check('SLOW_LOOP_MS=200 → 200', resolveSlowLoopConfig({ SLOW_LOOP_MS: '200' }).thresholdMs === 200)
  check('SLOW_LOOP_MS=5 → долна граница 50', resolveSlowLoopConfig({ SLOW_LOOP_MS: '5' }).thresholdMs === 50)
  check('SLOW_LOOP_MS=999999 → горна граница 5000', resolveSlowLoopConfig({ SLOW_LOOP_MS: '999999' }).thresholdMs === 5000)
  check('SLOW_LOOP_MS=abc → 150', resolveSlowLoopConfig({ SLOW_LOOP_MS: 'abc' }).thresholdMs === 150)
}

console.log('\n[2] eventLoopHealth: секунден максимум + опашка на пиковете')
{
  const monitor = createEventLoopMonitor({ slowSampleThresholdMs: 100 })
  await sleep(30)
  monitor.sample()
  check('тиха секунда → празна опашка', monitor.drainSlowSamples().samples.length === 0)
  await blockAndSettle(180)
  const before = Date.now()
  const snap = monitor.sample()
  check('delayMaxMs на прозореца >= 150', (snap.delayMaxMs ?? 0) >= 150, String(snap.delayMaxMs))
  const drained = monitor.drainSlowSamples()
  check('пикът е в опашката', drained.samples.length === 1 && drained.dropped === 0, JSON.stringify(drained))
  const sample = drained.samples[0]
  check('време (Date.now) и прозорец', sample !== undefined && Math.abs(sample.atMs - before) < 50 && (sample.windowMs ?? 0) >= 180, JSON.stringify(sample))
  check('max на събитието = delayMaxMs', sample !== undefined && sample.maxMs === snap.delayMaxMs)
  check('след изтегляне опашката е празна', monitor.drainSlowSamples().samples.length === 0)
  check('[perf-minute] drainMaxDelayMs не е засегнат', (monitor.drainMaxDelayMs() ?? 0) >= 150)

  // Пиковете се пазят между sample() и изтеглянето (два sample() преди drain).
  await blockAndSettle(160)
  monitor.sample()
  await blockAndSettle(170)
  monitor.sample()
  const both = monitor.drainSlowSamples()
  check('два пика преди изтегляне → и двата запазени', both.samples.length === 2, String(both.samples.length))
  monitor.stop()
}

console.log('\n[3] Ограничена опашка: над лимита се броят, не се губят безследно')
{
  const monitor = createEventLoopMonitor({ slowSampleThresholdMs: 100, maxPendingSlowSamples: 2 })
  await sleep(30)
  monitor.sample()
  for (const ms of [150, 160, 230]) { await blockAndSettle(ms); monitor.sample() }
  const drained = monitor.drainSlowSamples()
  check('опашката е ограничена до 2', drained.samples.length === 2)
  check('третият е преброен (dropped=1) с максимума си', drained.dropped === 1 && (drained.droppedMaxMs ?? 0) >= 200, JSON.stringify({ d: drained.dropped, m: drained.droppedMaxMs }))
  const next = monitor.drainSlowSamples()
  check('броячът се нулира след изтегляне', next.dropped === 0 && next.droppedMaxMs === null)
  monitor.stop()
}

console.log('\n[4] Изключено (праг null) → нищо не се пази')
{
  const monitor = createEventLoopMonitor({ slowSampleThresholdMs: null })
  await sleep(30)
  monitor.sample()
  await blockAndSettle(180)
  const snap = monitor.sample()
  const drained = monitor.drainSlowSamples()
  check('без опашка при изключена диагностика', drained.samples.length === 0 && drained.dropped === 0)
  check('секундният максимум се отчита и без нея', (snap.delayMaxMs ?? 0) >= 150)
  monitor.stop()
  const defaults = createEventLoopMonitor()
  await sleep(30)
  defaults.sample()
  await blockAndSettle(180)
  defaults.sample()
  check('createEventLoopMonitor() без опции = изключено (старо поведение)', defaults.drainSlowSamples().samples.length === 0)
  defaults.stop()
}

// ─── Синтетични 1 s прозорци за колектора ───
type WindowSpec = {
  ops?: Array<[MainThreadTimingGroup, string, number]>
  sqlite?: Array<[string, number]>
  jobs?: Array<[BackgroundJobName, number]>
  gc?: number[]
  ws?: Record<string, number>
  httpCat?: Record<string, number>
  act?: Record<string, number>
  slow?: EventLoopSlowSample[]
  dropped?: number
  droppedMax?: number | null
}
function makeInput(spec: WindowSpec): SlowLoopSecondInput {
  const main = createMainThreadTimingMetrics()
  for (const [group, label, ms] of spec.ops ?? []) main.record(group, label, ms)
  const sqlite = createMainThreadTimingMetrics(undefined, { nestedGroups: true })
  for (const [label, ms] of spec.sqlite ?? []) sqlite.record('sqlite', label, ms)
  const jobs = createBackgroundJobMetrics()
  for (const [name, ms] of spec.jobs ?? []) jobs.record(name, ms)
  const gc = spec.gc ?? []
  return {
    slowSamples: spec.slow ?? [],
    droppedSlowSamples: spec.dropped ?? 0,
    droppedSlowMaxMs: spec.droppedMax ?? null,
    mainThread: main.snapshotOneSecondAndReset(),
    sqlite: spec.sqlite ? sqlite.snapshotOneSecondAndReset() : null,
    gc: { available: true, count: gc.length, totalDurationMs: gc.reduce((a, b) => a + b, 0), maxDurationMs: gc.length ? Math.max(...gc) : 0 },
    backgroundJobs: jobs.snapshotOneSecondAndReset(),
    activity: { wsInboundByType: spec.ws ?? {}, httpRequestsByCategory: spec.httpCat ?? {}, ...(spec.act ?? {}) },
  }
}
const T0 = Date.UTC(2026, 11, 6, 18, 41, 7, 212)
const slowAt = (offsetSec: number, maxMs: number, p99Ms: number | null = maxMs - 20): EventLoopSlowSample => ({ atMs: T0 + offsetSec * 1000, windowMs: 1001, maxMs, p99Ms })
function tokens(line: string, key: string): string[] {
  return line.split(' ').filter((t) => t.startsWith(`${key}=`)).map((t) => t.slice(key.length + 1))
}

console.log('\n[5] Колектор: без бавен прозорец → без ред')
{
  const c = createSlowLoopCollector({ thresholdMs: 150, sqliteTiming: true })
  for (let i = 0; i < 10; i += 1) c.observeSecond(makeInput({ ops: [['ws', 'submit_play_card', 3]] }))
  check('flush → null', c.flush(T0) === null)
  check('пръстенът е ограничен до 2 прозореца', c.debugSizes().ring === 2)
}

console.log('\n[6] explained= оценка (диагностична, не доказателство)')
{
  const c = createSlowLoopCollector({ thresholdMs: 150, sqliteTiming: true })
  c.observeSecond(makeInput({}))
  c.observeSecond(makeInput({
    ops: [['ws', 'submit_play_card', 305], ['ws', 'submit_play_card', 4], ['commit', 'persist', 295], ['job', 'topicPoll', 12]],
    sqlite: [['exec.commit', 290], ['run.insert.topic_messages', 2]],
    ws: { submit_play_card: 2 }, httpCat: { topics: 3 }, act: { gameplayPlayAccepted: 2, topicMessagesRequests: 3 },
    slow: [slowAt(0, 312)],
  }))
  const line = c.flush(T0 + 3000)!
  check('ред има', line !== null)
  const ev = tokens(line, 'ev')
  check('едно събитие с време/max/p99/прозорец', ev.length === 1 && ev[0]!.startsWith('18:41:07.212Z,max=312,p99=292,win=1001,'), ev.join(' | '))
  check('explained = най-дългата съвпадаща синхронна операция', ev[0]!.includes('explained=ws:submit_play_card~305'), ev[0])
  check('inner = вложената SQLite заявка (без събиране)', ev[0]!.includes('inner=sqlite:exec.commit~290'), ev[0])
  check('top= съдържа ws/commit с max/count/total', line.includes('top=ws:submit_play_card=305/2/309') && line.includes('commit:persist=295/1/295'), line)
  check('sql= е отделно поле', tokens(line, 'sql')[0]?.startsWith('exec.commit=290/1/290') === true, line)
  check('wsin/httpcat/act', line.includes('wsin=submit_play_card:2') && line.includes('httpcat=topics:3') && line.includes('act=topicMessagesRequests:3,gameplayPlayAccepted:2'), line)
  check('безопасен формат за VPS скрипта', VPS_SAFE_LINE.test(line), line)
  check('след flush → нулирано', c.flush(T0 + 13000) === null)

  // Операцията е в ПРЕДИШНИЯ прозорец (пикът е изтеглен на следващия tick).
  const c2 = createSlowLoopCollector({ thresholdMs: 150, sqliteTiming: false })
  c2.observeSecond(makeInput({ ops: [['timer', 'svaraDeadline', 210]] }))
  c2.observeSecond(makeInput({ slow: [slowAt(1, 200)] }))
  check('операция от предходния прозорец (±1 s)', c2.flush(T0)!.includes('explained=timer:svaraDeadline~210'))

  // Много по-дълга операция (> max + 25) не може да е причината за ТОВА забавяне.
  const c3 = createSlowLoopCollector({ thresholdMs: 150, sqliteTiming: false })
  c3.observeSecond(makeInput({ ops: [['ws', 'svara_action', 600], ['ws', 'ping', 20]], slow: [slowAt(0, 180)] }))
  const l3 = c3.flush(T0)!
  check('несъвместима продължителност → explained=none', l3.includes('explained=none'), l3)
  check('sqliteTiming=off се вижда', l3.includes('sqliteTiming=off'))

  const c4 = createSlowLoopCollector({ thresholdMs: 150, sqliteTiming: true })
  c4.observeSecond(makeInput({ ops: [['ws', 'ping', 30]], gc: [5, 170], slow: [slowAt(0, 180)] }))
  check('GC пауза → explained=gc', c4.flush(T0)!.includes('explained=gc~170'))

  const c5 = createSlowLoopCollector({ thresholdMs: 150, sqliteTiming: true })
  c5.observeSecond(makeInput({ sqlite: [['exec.commit', 240]], slow: [slowAt(0, 250)] }))
  check('SQLite извън измерена операция → explained=sqlite:…', c5.flush(T0)!.includes('explained=sqlite:exec.commit~240'))

  const c6 = createSlowLoopCollector({ thresholdMs: 150, sqliteTiming: true })
  c6.observeSecond(makeInput({ ops: [['http', 'GET.topics._.messages', 900]], slow: [slowAt(0, 250)] }))
  const l6 = c6.flush(T0)!
  check('само HTTP active → explained=http:… (косвено)', l6.includes('explained=http:GET.topics._.messages~900') && l6.includes('http=GET.topics._.messages=900/1/900'), l6)

  const c7 = createSlowLoopCollector({ thresholdMs: 150, sqliteTiming: true })
  c7.observeSecond(makeInput({ jobs: [['roomSnapshotWrite', 190]], slow: [slowAt(0, 200)] }))
  const l7 = c7.flush(T0)!
  check('фонова задача → explained=bg:…', l7.includes('explained=bg:roomSnapshotWrite~190') && l7.includes('bg=roomSnapshotWrite=190/1/190'), l7)
}

console.log('\n[7] Пикове не се губят между секундите и 10 s отчета; лимит на събитията')
{
  const c = createSlowLoopCollector({ thresholdMs: 150, sqliteTiming: true })
  for (let i = 0; i < 10; i += 1) c.observeSecond(makeInput({ ops: [['ws', 'ping', 1]], slow: [slowAt(i, 160 + i)] }))
  const line = c.flush(T0)!
  check('10 бавни секунди → 10 събития в един ред', tokens(line, 'ev').length === 10 && line.includes(' n=10 ') && line.includes(' drop=0 '), line.slice(0, 200))
  check('max= е най-големият', line.includes(' max=169 '))
  check('прозорците се сливат без повторение (10 tick-а → 10 прозореца)', line.includes(' win=10 '))
  check('сумите не се броят двойно (ping: 10 записа, не 19)', line.includes('top=ws:ping=1/10/10'), line)

  const c2 = createSlowLoopCollector({ thresholdMs: 150, sqliteTiming: true })
  const many: EventLoopSlowSample[] = []
  for (let i = 0; i < 15; i += 1) many.push(slowAt(i * 0.05, i === 14 ? 480 : 155))
  c2.observeSecond(makeInput({ slow: many, dropped: 3, droppedMax: 900 }))
  const l2 = c2.flush(T0)!
  check(`над ${SLOW_LOOP_MAX_EVENTS_PER_REPORT} събития → показани ${SLOW_LOOP_MAX_EVENTS_PER_REPORT}`, tokens(l2, 'ev').length === SLOW_LOOP_MAX_EVENTS_PER_REPORT)
  check('n= брои всички (15 + 3 от опашката), drop= непоказаните (3 + 3)', l2.includes(' n=18 ') && l2.includes(' drop=6 '), l2.slice(0, 160))
  check('max= пази и непоказаните (900 от опашката)', l2.includes(' max=900 '))

  const c3 = createSlowLoopCollector({ thresholdMs: 150, sqliteTiming: true })
  c3.observeSecond(makeInput({ dropped: 2, droppedMax: 400 }))
  const l3 = c3.flush(T0)
  check('само препълване на опашката → пак има ред', l3 !== null && l3.includes(' n=2 ') && l3.includes(' drop=2 ') && l3.includes(' max=400 '), String(l3))
}

console.log('\n[8] Ограничени буфери и дължина на реда')
{
  const c = createSlowLoopCollector({ thresholdMs: 150, sqliteTiming: true })
  for (let w = 0; w < 40; w += 1) {
    const ops: Array<[MainThreadTimingGroup, string, number]> = []
    for (const group of ['ws', 'gameplay', 'commit', 'job', 'timer'] as const) for (let i = 0; i < 130; i += 1) ops.push([group, `${group}_${w}_${i}`, (i % 50) + 1])
    for (let i = 0; i < 130; i += 1) ops.push(['http', `GET.route_${w}_${i}`, 5])
    const sqlite: Array<[string, number]> = []
    for (let i = 0; i < 130; i += 1) sqlite.push([`run.insert.t_${w}_${i}`, 1])
    const ws: Record<string, number> = {}
    const act: Record<string, number> = {}
    for (let i = 0; i < 200; i += 1) { ws[`type_${w}_${i}`] = 1; act[`counter_${w}_${i}`] = 1 }
    ws['bad key with spaces <script>'] = 1
    c.observeSecond(makeInput({ ops, sqlite, ws, act, httpCat: { [`cat_${w}`]: 1 }, slow: [slowAt(w, 200)] }))
  }
  const sizes = c.debugSizes()
  check('събития ≤ лимита', sizes.events <= SLOW_LOOP_MAX_EVENTS_PER_REPORT, JSON.stringify(sizes))
  check('слети прозорци ≤ 32', sizes.merged <= 32, JSON.stringify(sizes))
  check('sync ≤ 512, sqlite ≤ 256, http ≤ 128', sizes.sync <= 512 && sizes.sqlite <= 256 && sizes.http <= 128, JSON.stringify(sizes))
  check('wsin/httpcat/act ≤ 128', sizes.ws <= 128 && sizes.httpCat <= 128 && sizes.act <= 128, JSON.stringify(sizes))
  check('пръстен = 2', sizes.ring === 2)
  const line = c.flush(T0)!
  check('ред ≤ 3000 знака при максимално натоварване', line.length <= 3000, String(line.length))
  check('невалиден ключ → invalid_label (без суров текст)', !line.includes('<script>') && !line.includes('bad key'), line.slice(-300))
  check('безопасен формат за VPS скрипта', VPS_SAFE_LINE.test(line))
}

console.log('\n[9] Групата sqlite не стига до CPU incident контекста')
{
  const main = createMainThreadTimingMetrics()
  main.record('sqlite', 'exec.commit', 300)
  check('основният екземпляр отхвърля sqlite', Object.keys(main.snapshotOneSecondAndReset()).length === 0)
  const nested = createMainThreadTimingMetrics(undefined, { nestedGroups: true })
  nested.record('sqlite', 'exec.commit', 300)
  check('отделният екземпляр я приема', nested.snapshotOneSecondAndReset().sqlite?.['exec.commit']?.maxDurationMs === 300)
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
