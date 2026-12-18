/**
 * checkNetFlagsService.ts — S1Φ (net-recovery): сървърно ядро на netFlags и на телеметрията.
 * Чисти проверки с виртуален часовник/файлова система + реална файлова система (fs.watch, rename).
 *
 *  [N1]  T-NF1  разбор: липсващ/повреден/невалиден файл → всички 0; отделен невалиден запис → само той е 0
 *  [N2]  T-NF3  първо четене: липсващ файл → rev 0, без ред, без onChange; валиден → rev ≥ 1, един ред [net-flags]
 *  [N3]         rev е монотонен: max(предишен + 1, mtimeMs), и при подмяна със стар mtime
 *  [N4]  T-NF11 пресечено/невалидно съдържание → ЕДНО повторно четене преди fail-closed (без мигане стойност → 0 → стойност)
 *  [N5]  T-NF12 дублирани събития и същото съдържание → най-много един broadcast; събитие по време на четене → точно едно допълнително четене
 *  [N6]  T-NF4  наблюдението не е налично → лениво препрочитане при connected (≤1/30 s), без таймер
 *  [N7]  T-NF5  нула таймери в покой
 *  [N8]         грешка на наблюдението → ограничено повторно отваряне, после лениво; един ред за проблема
 *  [N9]         stop(): отложеното четене не се изпълнява; нищо след stop
 *  [N10]        филтър по име: *.tmp и чужди файлове се игнорират; null име → четене
 *  [N11] T-NF11 реална ФС: атомарна подмяна (rename, нов inode) — всички промени се засичат; наблюдението оцелява
 *  [N12] T-NF11 реална ФС: не-атомарен писател (пресечен файл, после пълен) → без междинно „всичко 0“
 *  [N13] T-NF9  реална ФС: буря от промени → монотонен rev, дебаунс (четения << събития)
 *  [D1]  T-TL3/8 whitelist на резюмето: валидно; всяко отклонение → отхвърляне; размер
 *  [D2]  T-TL4/5/8 HTTP: ред на защитите, лимити по IP/общ, обобщаващ ред, карта ≤2000, без ред при невалидно
 *  [D3]  T-TL6  изключвател: файл net-diag.off + флаг telemetry; проверка най-много веднъж на 30 s; fail-closed
 *  [K1-K3] ключ по клиент (X-Forwarded-For само от loopback, валиден IP, иначе адресът на връзката), реален HTTP срещу подправяне, карта ограничена и в байтове
 *  [W1-W2] мълчаливо умрял watcher; нормалното състояние „няма файл“ не харчи таймери
 *  [R1]  рестарт на бекенда: rev, изтрит файл, продължаване след рестарта
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs server/scripts/checkNetFlagsService.ts
 */
import assert from 'node:assert/strict'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  NET_FLAGS_FILE_NAME,
  createNetFlagsService,
  netFlagsKey,
  parseNetFlagsFile,
  type NetFlagsSnapshot,
  type NetFlagsState,
  type NetFlagsWatcher,
} from '../src/diagnostics/netFlags.js'
import {
  NET_DIAG_COUNTER_NAMES,
  NET_DIAG_FLAG_NAMES,
  NET_DIAG_MAX_CLIENT_KEY_LENGTH,
  NET_DIAG_MAX_TRACKED_IPS,
  createNetDiagHttpHandler,
  createNetDiagSwitch,
  getNetDiagClientKey,
  parseNetDiagSummary,
} from '../src/diagnostics/netDiagSummary.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}:`, error instanceof Error ? error.message.slice(0, 600) : error) }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
async function until(label: string, predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`)
    await sleep(10)
  }
}
const file = (flags: Record<string, unknown>) => JSON.stringify({ v: 1, flags })

console.log('\ncheckNetFlagsService\n')

// ─── виртуална среда ────────────────────────────────────────────────────────
type FakeTimer = { id: number; at: number; callback: () => void; cancelled: boolean }
function createVirtualClock() {
  let now = 1_000_000
  let nextId = 1
  const timers: FakeTimer[] = []
  return {
    now: () => now,
    setTimeout: (callback: () => void, delayMs: number): unknown => { const t: FakeTimer = { id: nextId++, at: now + delayMs, callback, cancelled: false }; timers.push(t); return t },
    clearTimeout: (handle: unknown) => { (handle as FakeTimer).cancelled = true },
    pending: () => timers.filter((t) => !t.cancelled && t.at >= 0).length,
    created: () => timers.length,
    async advance(ms: number): Promise<void> {
      const target = now + ms
      for (;;) {
        const due = timers.filter((t) => !t.cancelled && t.at <= target).sort((a, b) => a.at - b.at)[0]
        if (due === undefined) break
        now = due.at
        due.cancelled = true
        due.callback()
        for (let i = 0; i < 20; i++) await Promise.resolve() // асинхронните четения довършват
      }
      now = target
      for (let i = 0; i < 20; i++) await Promise.resolve()
    },
  }
}

function createFakeFs(initial: NetFlagsSnapshot) {
  let snapshot: NetFlagsSnapshot = initial
  const queue: NetFlagsSnapshot[] = []
  let reads = 0
  return {
    set: (next: NetFlagsSnapshot) => { snapshot = next },
    /** Следващите четения връщат това по ред (после — последното зададено). */
    enqueue: (...items: NetFlagsSnapshot[]) => { queue.push(...items) },
    reads: () => reads,
    readSnapshot: async (): Promise<NetFlagsSnapshot> => { reads++; return queue.length > 0 ? queue.shift()! : snapshot },
  }
}
const ok = (flags: Record<string, unknown>, mtimeMs = 5_000_000): NetFlagsSnapshot => { const text = file(flags); return { status: 'ok', text, size: Buffer.byteLength(text), mtimeMs } }
const raw = (text: string, mtimeMs = 5_000_000): NetFlagsSnapshot => ({ status: 'ok', text, size: Buffer.byteLength(text), mtimeMs })
const MISSING: NetFlagsSnapshot = { status: 'missing' }

function createHarness(options: { fs?: ReturnType<typeof createFakeFs>; failWatch?: boolean; initial?: NetFlagsSnapshot } = {}) {
  const clock = createVirtualClock()
  const fs = options.fs ?? createFakeFs(options.initial ?? MISSING)
  const changes: NetFlagsState[] = []
  const lines: string[] = []
  let emit: ((filename: string | null) => void) | null = null
  let fail: ((error: unknown) => void) | null = null
  let watchOpens = 0
  let watchCloses = 0
  let failWatch = options.failWatch === true
  const service = createNetFlagsService({
    dir: 'virtual-dir',
    readSnapshot: fs.readSnapshot,
    watchDir: (_dir, onEvent, onError): NetFlagsWatcher => {
      watchOpens++
      if (failWatch) throw new Error('watch unavailable')
      emit = onEvent
      fail = onError
      return { close: () => { watchCloses++ } }
    },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    write: (line) => lines.push(line),
    onChange: (state) => changes.push(state),
  })
  return {
    clock, fs, service, changes, lines,
    event: (filename: string | null = NET_FLAGS_FILE_NAME) => emit?.(filename),
    breakWatch: () => fail?.(new Error('watch error')),
    setFailWatch: (value: boolean) => { failWatch = value },
    opens: () => watchOpens,
    closes: () => watchCloses,
  }
}

// ─── [N1] разбор ────────────────────────────────────────────────────────────
await check('[N1] T-NF1 разбор: повреден/невалиден файл → всички 0; отделен невалиден запис → само той е 0', () => {
  const bad = (text: string, reason: string) => { const r = parseNetFlagsFile(text); assert.equal(r.ok, false, text); if (!r.ok) assert.equal(r.reason, reason, text) }
  bad('', 'json'); bad('{', 'json'); bad('not json', 'json'); bad('null', 'shape'); bad('[]', 'shape'); bad('"x"', 'shape')
  bad('{"v":2,"flags":{}}', 'version'); bad('{"flags":{"a":1}}', 'version'); bad('{"v":1}', 'shape'); bad('{"v":1,"flags":[]}', 'shape'); bad('{"v":1,"flags":null}', 'shape')
  bad(file(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`f${i}`, 1]))), 'count')
  bad(`{"v":1,"flags":{"a":1},"pad":"${'x'.repeat(2100)}"}`, 'size')
  const good = parseNetFlagsFile(file({ ludoCtx: 5, supervisor: 0, wakeAct: 100 }))
  assert.deepEqual(good.ok && good.flags, { ludoCtx: 5, wakeAct: 100 }) // нулите не се пазят
  assert.equal(good.ok && good.issue, null)
  for (const value of [101, -1, 1.5, '5', null, true, [], {}]) {
    const r = parseNetFlagsFile(file({ a: value, ok: 7 }))
    assert.deepEqual(r.ok && r.flags, { ok: 7 }, `стойност ${JSON.stringify(value)} → 0`)
    assert.equal(r.ok && r.issue, 'entry')
  }
  for (const name of ['1bad', '_x', 'a-b', 'a'.repeat(33), '', 'a b']) {
    const r = parseNetFlagsFile(`{"v":1,"flags":{${JSON.stringify(name)}:5,"good":3}}`)
    assert.deepEqual(r.ok && r.flags, { good: 3 }, `име ${JSON.stringify(name)} → отхвърлено`)
  }
  // прототипно замърсяване: името __proto__ е невалидно по шаблон и не стига до обекта
  const proto = parseNetFlagsFile('{"v":1,"flags":{"__proto__":{"polluted":50},"good":3}}')
  assert.deepEqual(proto.ok && proto.flags, { good: 3 })
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.equal(netFlagsKey({ b: 2, a: 1 }), 'a=1,b=2')
})

// ─── [N2] първо четене ──────────────────────────────────────────────────────
await check('[N2] T-NF3 липсващ файл → rev 0, без ред и без onChange; валиден → rev ≥ 1, един ред [net-flags]', async () => {
  const none = createHarness({ initial: MISSING })
  await none.service.start()
  assert.deepEqual(none.service.getState(), { rev: 0, flags: {} })
  assert.equal(none.changes.length, 0); assert.equal(none.lines.length, 0)
  assert.equal(none.service.getFlag('ludoCtx'), 0); assert.equal(none.service.getFlag('__proto__'), 0)
  assert.equal(none.fs.reads(), 1, 'липсата при boot не се чете повторно')

  const on = createHarness({ initial: ok({ ludoCtx: 5, telemetry: 25 }, 7_000_000) })
  await on.service.start()
  assert.equal(on.service.getState().rev, 7_000_000)
  assert.deepEqual(on.service.getState().flags, { ludoCtx: 5, telemetry: 25 })
  assert.equal(on.service.getFlag('telemetry'), 25)
  assert.equal(on.changes.length, 1); assert.equal(on.lines.length, 1)
  assert.match(on.lines[0]!, /^\[net-flags\] \{"at":"[^"]+","rev":7000000,"on":\["ludoCtx","telemetry"\]\}$/)

  const empty = createHarness({ initial: ok({}, 1_000) })
  await empty.service.start()
  assert.equal(empty.service.getState().rev, 0, 'файл без включени флагове = липсващ')
  assert.equal(empty.changes.length, 0)
})

// ─── [N3] монотонен rev ─────────────────────────────────────────────────────
await check('[N3] rev е монотонен: max(предишен + 1, mtimeMs), и при подмяна с по-стар mtime', async () => {
  const h = createHarness({ initial: ok({ a: 1 }, 9_000_000) })
  await h.service.start()
  assert.equal(h.service.getState().rev, 9_000_000)
  h.fs.set(ok({ a: 2 }, 8_000_000)) // по-стар mtime
  h.event(); await h.clock.advance(400)
  assert.equal(h.service.getState().rev, 9_000_001, 'не се връща назад')
  h.fs.set(ok({ a: 3 }, 9_500_000))
  h.event(); await h.clock.advance(400)
  assert.equal(h.service.getState().rev, 9_500_000)
  h.fs.set(MISSING) // изтрит файл → всичко 0; rev продължава напред
  h.event(); await h.clock.advance(1_000)
  assert.deepEqual(h.service.getState().flags, {})
  assert.ok(h.service.getState().rev > 9_500_000)
  const revs = h.changes.map((s) => s.rev)
  assert.deepEqual(revs, [...revs].sort((a, b) => a - b)); assert.equal(new Set(revs).size, revs.length)
})

// ─── [N4] пресечено съдържание ──────────────────────────────────────────────
await check('[N4] T-NF11 пресечен/невалиден → ЕДНО повторно четене преди fail-closed; без мигане стойност → 0 → стойност', async () => {
  const h = createHarness({ initial: ok({ ludoCtx: 5 }, 10_000_000) })
  await h.service.start()
  assert.equal(h.changes.length, 1)
  const before = h.fs.reads()
  // не-атомарен писател: първо пресечено, после пълно ново съдържание
  h.fs.enqueue(raw('{"v":1,"flags":{"lud'), ok({ ludoCtx: 9 }, 10_000_500))
  h.event(); await h.clock.advance(300) // debounce → 1-во четене (пресечено) → изчакване
  assert.equal(h.fs.reads() - before, 1)
  assert.equal(h.changes.length, 1, 'междинното „всичко 0“ не се прилага')
  await h.clock.advance(300) // повторно четене
  assert.equal(h.fs.reads() - before, 2)
  assert.deepEqual(h.service.getState().flags, { ludoCtx: 9 })
  assert.equal(h.changes.length, 2); assert.ok(h.changes.every((s) => Object.keys(s.flags).length > 0), 'нито един кадър с празни флагове')

  // устойчиво невалидно → fail-closed (всичко 0) и ред с invalid
  h.fs.set(raw('{"v":1,"flags":{"lud'))
  h.event(); await h.clock.advance(300); await h.clock.advance(300)
  assert.deepEqual(h.service.getState().flags, {})
  assert.match(h.lines.at(-1)!, /"invalid":"json"/)
  const linesBefore = h.lines.length
  h.event(); await h.clock.advance(700) // същият проблем → без нов ред
  assert.equal(h.lines.length, linesBefore, 'същият невалиден файл не логва повторно')

  // ENOENT в миг на подмяна: повторно четене при събитие; при boot липсата не се чете повторно
  const gap = createHarness({ initial: ok({ a: 1 }, 11_000_000) })
  await gap.service.start()
  gap.fs.enqueue(MISSING, ok({ a: 2 }, 11_000_100))
  gap.event(); await gap.clock.advance(300); await gap.clock.advance(300)
  assert.deepEqual(gap.service.getState().flags, { a: 2 })
  assert.equal(gap.changes.length, 2); assert.ok(gap.changes.every((s) => Object.keys(s.flags).length === 1))
})

// ─── [N5] дублирани събития ─────────────────────────────────────────────────
await check('[N5] T-NF12 дублирани събития и същото съдържание → най-много един broadcast; събитие по време на четене → точно едно допълнително четене', async () => {
  const h = createHarness({ initial: ok({ a: 1 }, 12_000_000) })
  await h.service.start()
  const reads0 = h.fs.reads()
  for (let i = 0; i < 8; i++) h.event() // 8 събития за една подмяна
  h.event(null)
  await h.clock.advance(400)
  assert.equal(h.fs.reads() - reads0, 1, 'едно четене за буря от събития')
  assert.equal(h.changes.length, 1, 'същото съдържание → няма broadcast')
  assert.equal(h.service.getState().rev, 12_000_000, 'rev не расте при непроменени флагове')

  h.fs.set(ok({ a: 1 }, 12_500_000)) // само mtime е различен
  h.event(); await h.clock.advance(400)
  assert.equal(h.changes.length, 1, 'нов mtime при същите флагове не е промяна')

  h.fs.set(ok({ a: 2 }, 13_000_000))
  h.event(); await h.clock.advance(400)
  assert.equal(h.changes.length, 2); assert.deepEqual(h.changes[1]!.flags, { a: 2 })
})
await check('[N5б] T-NF12 събитие по време на четене → едно допълнително четене (не по едно за всяко събитие)', async () => {
  let releaseRead: (() => void) | null = null
  let readsStarted = 0
  const clock = createVirtualClock()
  let current = ok({ a: 1 }, 14_000_000)
  let emit: ((filename: string | null) => void) | null = null
  const changes: NetFlagsState[] = []
  let block = false
  const service = createNetFlagsService({
    dir: 'virtual-dir',
    readSnapshot: async () => {
      readsStarted++
      if (block) { block = false; await new Promise<void>((done) => { releaseRead = done }) }
      return current
    },
    watchDir: (_dir, onEvent) => { emit = onEvent; return { close: () => {} } },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now,
    write: () => {}, onChange: (s) => changes.push(s),
  })
  await service.start()
  const base = readsStarted
  current = ok({ a: 2 }, 14_100_000)
  emit!(NET_FLAGS_FILE_NAME)
  block = true
  await clock.advance(300) // стартира четене, което виси
  assert.equal(readsStarted - base, 1)
  for (let i = 0; i < 6; i++) emit!(NET_FLAGS_FILE_NAME) // събития по време на четенето
  current = ok({ a: 3 }, 14_200_000)
  releaseRead!()
  for (let i = 0; i < 20; i++) await Promise.resolve()
  await clock.advance(400)
  assert.equal(readsStarted - base, 2, 'точно едно допълнително четене')
  assert.deepEqual(service.getState().flags, { a: 3 })
})

// ─── [N6]/[N7] ленив режим и покой ──────────────────────────────────────────
await check('[N6] T-NF4 без наблюдение: лениво препрочитане при connected най-много веднъж на 30 s; без таймер', async () => {
  const h = createHarness({ initial: ok({ a: 1 }, 15_000_000), failWatch: true })
  await h.service.start()
  assert.equal(h.service.getStats().watching, false)
  const timersAfterBoot = h.clock.created()
  const reads0 = h.fs.reads()
  h.fs.set(ok({ a: 2 }, 15_100_000))
  h.service.noteConnected()
  await h.clock.advance(0)
  assert.equal(h.fs.reads() - reads0, 1); assert.deepEqual(h.service.getState().flags, { a: 2 })
  for (let i = 0; i < 50; i++) h.service.noteConnected() // още връзки в същия прозорец
  await h.clock.advance(10_000)
  assert.equal(h.fs.reads() - reads0, 1, 'не по-често от веднъж на 30 s')
  h.fs.set(ok({ a: 3 }, 15_200_000))
  await h.clock.advance(25_000)
  h.service.noteConnected(); await h.clock.advance(0)
  assert.equal(h.fs.reads() - reads0, 2); assert.deepEqual(h.service.getState().flags, { a: 3 })
  assert.equal(h.clock.created(), timersAfterBoot, 'лениво четене не създава таймери')
  // самолечение: директорията се появява → наблюдението се отваря наново
  h.setFailWatch(false)
  await h.clock.advance(31_000)
  h.service.noteConnected(); await h.clock.advance(0)
  assert.equal(h.service.getStats().watching, true)
})
await check('[N7] T-NF5 нула таймери в покой (след boot и след обработена промяна)', async () => {
  const h = createHarness({ initial: ok({ a: 1 }, 16_000_000) })
  await h.service.start()
  assert.equal(h.clock.created(), 0, 'boot без таймери')
  h.fs.set(ok({ a: 2 }, 16_100_000)); h.event(); await h.clock.advance(400)
  assert.equal(h.clock.pending(), 0, 'след обработката няма чакащи таймери')
})

// ─── [N8]/[N9]/[N10] наблюдение ─────────────────────────────────────────────
await check('[N8] грешка на наблюдението → ограничено повторно отваряне; после лениво; един ред за проблема', async () => {
  const h = createHarness({ initial: ok({ a: 1 }, 17_000_000) })
  await h.service.start()
  assert.equal(h.opens(), 1)
  h.breakWatch(); await h.clock.advance(400)
  assert.equal(h.opens(), 2, 'повторно отваряне'); assert.equal(h.service.getStats().watching, true)
  h.breakWatch(); h.breakWatch(); await h.clock.advance(400) // 2-ра и 3-та грешка
  h.setFailWatch(true)
  h.breakWatch(); await h.clock.advance(400)
  assert.equal(h.service.getStats().watching, false)
  assert.equal(h.service.getStats().reopens, 3)
  const watchLines = h.lines.filter((l) => /"watch":/.test(l))
  assert.ok(watchLines.length <= 1, `проблемът с наблюдението се логва веднъж (${watchLines.length})`)
  // при недостъпно наблюдение — ленивият път работи
  h.fs.set(ok({ a: 5 }, 17_500_000)); h.service.noteConnected(); await h.clock.advance(0)
  assert.deepEqual(h.service.getState().flags, { a: 5 })
})
await check('[N9] stop(): отложеното четене не се изпълнява; нищо след stop', async () => {
  const h = createHarness({ initial: ok({ a: 1 }, 18_000_000) })
  await h.service.start()
  h.fs.set(ok({ a: 2 }, 18_100_000))
  h.event()
  h.service.stop()
  await h.clock.advance(1_000)
  assert.deepEqual(h.service.getState().flags, { a: 1 }); assert.equal(h.changes.length, 1)
  assert.equal(h.closes() >= 1, true)
  h.event(); h.service.noteConnected(); await h.clock.advance(60_000)
  assert.equal(h.changes.length, 1)
  // stop по време на повторното четене (чакане) → няма прилагане
  const g = createHarness({ initial: ok({ a: 1 }, 19_000_000) })
  await g.service.start()
  g.fs.enqueue(raw('{"broken'))
  g.event(); await g.clock.advance(300)
  g.service.stop(); await g.clock.advance(1_000)
  assert.equal(g.changes.length, 1)
})
await check('[N10] филтър по име: *.tmp и чужди файлове се игнорират; null име → четене', async () => {
  const h = createHarness({ initial: ok({ a: 1 }, 20_000_000) })
  await h.service.start()
  const reads0 = h.fs.reads()
  h.event('net-flags.json.tmp'); h.event('belot-lag.off'); h.event('other.json'); h.event('net-flags.json.tmp')
  await h.clock.advance(1_000)
  assert.equal(h.fs.reads(), reads0)
  h.event(null); await h.clock.advance(400)
  assert.equal(h.fs.reads() - reads0, 1)
})

// ─── реална файлова система ─────────────────────────────────────────────────
async function withRealDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'pika-net-flags-'))
  try { return await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}
/** Атомарна подмяна както в RUNBOOK §4: временен файл в същата директория → rename върху целта. */
async function atomicWrite(dir: string, flags: Record<string, unknown>): Promise<void> {
  const tmp = join(dir, `${NET_FLAGS_FILE_NAME}.${Math.random().toString(36).slice(2)}.tmp`)
  await writeFile(tmp, file(flags))
  await rename(tmp, join(dir, NET_FLAGS_FILE_NAME))
}
function realService(dir: string, changes: NetFlagsState[], lines: string[]) {
  return createNetFlagsService({ dir, write: (line) => lines.push(line), onChange: (state) => changes.push(state), debounceMs: 60 })
}

await check('[N11] T-NF11 реална ФС: атомарна подмяна (rename, нов inode) — всяка промяна се засича; наблюдението оцелява', async () => {
  await withRealDir(async (dir) => {
    const changes: NetFlagsState[] = [], lines: string[] = []
    const service = realService(dir, changes, lines)
    await service.start()
    assert.equal(service.getStats().watching, true)
    assert.equal(changes.length, 0, 'без файл — без промяна')
    for (let step = 1; step <= 12; step++) {
      await atomicWrite(dir, { ludoCtx: step })
      await until(`промяна ${step}`, () => service.getFlag('ludoCtx') === step)
      assert.equal(changes.at(-1)!.flags.ludoCtx, step)
      await sleep(30)
    }
    assert.equal(changes.length, 12)
    await atomicWrite(dir, {}) // аварийно изключване
    await until('всичко 0', () => service.getFlag('ludoCtx') === 0)
    assert.deepEqual(changes.at(-1)!.flags, {})
    const revs = changes.map((s) => s.rev)
    assert.deepEqual(revs, [...revs].sort((a, b) => a - b)); assert.equal(new Set(revs).size, revs.length)
    assert.equal(service.getStats().watching, true)
    assert.ok(lines.length >= 13 && lines.every((l) => l.startsWith('[net-flags] ')))
    service.stop()
  })
})

await check('[N12] T-NF11 реална ФС: не-атомарен писател (пресечен файл, после пълен) → без междинно „всичко 0“', async () => {
  await withRealDir(async (dir) => {
    const changes: NetFlagsState[] = [], lines: string[] = []
    const service = realService(dir, changes, lines)
    await atomicWrite(dir, { ludoCtx: 5 })
    await service.start()
    assert.equal(service.getFlag('ludoCtx'), 5)
    const baseline = changes.length
    for (let round = 0; round < 5; round++) {
      await writeFile(join(dir, NET_FLAGS_FILE_NAME), '{"v":1,"flags":{"ludo') // пресечено (директен запис)
      await sleep(25)
      await writeFile(join(dir, NET_FLAGS_FILE_NAME), file({ ludoCtx: 10 + round }))
      await until(`пълно съдържание ${round}`, () => service.getFlag('ludoCtx') === 10 + round)
    }
    assert.ok(changes.slice(baseline).every((s) => (s.flags.ludoCtx ?? 0) >= 10), 'нито един кадър със 0/празно между стойностите')
    service.stop()
  })
})

await check('[N13] T-NF9 реална ФС: буря от промени (≈10/s) → монотонен rev, дебаунс, последната стойност печели', async () => {
  await withRealDir(async (dir) => {
    const changes: NetFlagsState[] = [], lines: string[] = []
    const service = realService(dir, changes, lines)
    await service.start()
    const writes = 40
    for (let i = 1; i <= writes; i++) { await atomicWrite(dir, { ludoCtx: (i % 99) + 1 }); await sleep(20) }
    const last = ((writes) % 99) + 1
    await until('последната стойност', () => service.getFlag('ludoCtx') === last, 4000)
    const revs = changes.map((s) => s.rev)
    assert.deepEqual(revs, [...revs].sort((a, b) => a - b)); assert.equal(new Set(revs).size, revs.length)
    assert.ok(service.getStats().reads < writes, `четенията (${service.getStats().reads}) са по-малко от записите (${writes})`)
    assert.ok(changes.length < writes, `broadcast-ите (${changes.length}) са по-малко от записите`)
    service.stop()
  })
})

// ─── телеметрия: whitelist ──────────────────────────────────────────────────
const validSummary = () => ({
  v: 1, at: 1_800_000_000, build: 'abc12345', layout: 'm', standalone: 1,
  vis: { lb: 3600, lu: 120, ot: 30 }, f: ['telemetry', 'ludoCtx'],
  c: { lb_outage: 2, lb_softOk: 2, lb_reloadAuto: 1, watchdog: 3 }, h: [1, 1, 0, 0, 0, 0],
})
await check('[D1] T-TL3/8 whitelist: валидно се приема (нормализирано); всяко отклонение → null; размер ≤1 KB дори при най-лошия случай', () => {
  const parsed = parseNetDiagSummary(validSummary())!
  assert.ok(parsed !== null)
  assert.deepEqual(Object.keys(parsed), ['v', 'build', 'layout', 'standalone', 'vis', 'f', 'c', 'h'], 'без клиентския at')
  assert.deepEqual(parsed.f, ['ludoCtx', 'telemetry'])
  const reject = (mutate: (s: any) => void, label: string) => { const s: any = validSummary(); mutate(s); assert.equal(parseNetDiagSummary(s), null, label) }
  reject((s) => { s.extra = 1 }, 'непознато поле'); reject((s) => { s.v = 2 }, 'версия'); reject((s) => { delete s.v }, 'без v')
  reject((s) => { s.build = 'bad build!' }, 'build шаблон'); reject((s) => { s.build = 'x'.repeat(49) }, 'build дължина'); reject((s) => { s.build = 5 }, 'build тип')
  reject((s) => { s.layout = 'x' }, 'layout'); reject((s) => { s.standalone = 2 }, 'standalone'); reject((s) => { s.at = -1 }, 'at')
  reject((s) => { s.vis = { lb: 1, lu: 1 } }, 'vis липсва ключ'); reject((s) => { s.vis.lb = -1 }, 'vis отрицателно'); reject((s) => { s.vis.lb = 1.5 }, 'vis дробно')
  reject((s) => { s.vis.x = 1 }, 'vis непознат ключ'); reject((s) => { s.vis.lb = 700_000 }, 'vis над границата')
  reject((s) => { s.f = ['nope'] }, 'непознат флаг'); reject((s) => { s.f = NET_DIAG_FLAG_NAMES.slice(0, 9) }, 'повече от 8 флага'); reject((s) => { s.f = 'x' }, 'f тип')
  reject((s) => { s.c = { nope: 1 } }, 'непознат брояч'); reject((s) => { s.c = { lb_outage: 1000 } }, 'брояч над 999'); reject((s) => { s.c = { lb_outage: -1 } }, 'брояч <0')
  reject((s) => { s.c = { lb_outage: '1' } }, 'брояч низ'); reject((s) => { s.c = [] }, 'c масив')
  reject((s) => { s.h = [1, 2, 3] }, 'h дължина'); reject((s) => { s.h = [1, 1, 1, 1, 1, 1000] }, 'h над 999'); reject((s) => { s.h = 'x' }, 'h тип')
  for (const body of [null, undefined, 5, 'x', [], true]) assert.equal(parseNetDiagSummary(body), null)
  // най-лошият размер на нормализираното тяло остава под лимита на сървъра (1024 B)
  const worst = { v: 1, at: 9_999_999_999, build: 'a'.repeat(48), layout: 'm', standalone: 1, vis: { lb: 604800, lu: 604800, ot: 604800 },
    f: NET_DIAG_FLAG_NAMES.slice(0, 8), c: Object.fromEntries(NET_DIAG_COUNTER_NAMES.map((n) => [n, 999])), h: [999, 999, 999, 999, 999, 999] }
  assert.ok(parseNetDiagSummary(worst) !== null)
  assert.ok(Buffer.byteLength(JSON.stringify(worst)) <= 1_024, `най-лошият размер ${Buffer.byteLength(JSON.stringify(worst))} B`)
  assert.ok(NET_DIAG_COUNTER_NAMES.length <= 20)
})

// ─── телеметрия: HTTP ───────────────────────────────────────────────────────
type FakeReq = { method: string; headers: Record<string, string>; resume: () => void; ip: string; body: unknown; bodyError?: boolean }
function fakeRequest(options: { method?: string; ip?: string; headers?: Record<string, string>; body?: unknown; bodyError?: boolean } = {}): FakeReq {
  return { method: options.method ?? 'POST', headers: options.headers ?? {}, resume: () => {}, ip: options.ip ?? '1.1.1.1', body: options.body ?? validSummary(), bodyError: options.bodyError }
}
function fakeResponse() {
  const res = { status: 0, ended: false, headersSent: false, writableEnded: false, writeHead(status: number) { res.status = status; res.headersSent = true }, end() { res.ended = true; res.writableEnded = true } }
  return res
}
function createHttp(overrides: { enabled?: () => boolean; originOk?: () => boolean; clock?: ReturnType<typeof createVirtualClock>; limits?: { requestsPerMinute?: number } } = {}) {
  const clock = overrides.clock ?? createVirtualClock()
  const lines: string[] = []
  let bodyReads = 0
  const handler = createNetDiagHttpHandler({
    isEnabled: overrides.enabled ?? (() => true),
    isAllowedOrigin: overrides.originOk ?? (() => true),
    readJsonBody: async (req) => { bodyReads++; const r = req as unknown as FakeReq; if (r.bodyError) throw new Error('too large'); return r.body },
    getClientKey: (req) => (req as unknown as FakeReq).ip,
    write: (line) => lines.push(line),
    now: clock.now,
    limits: overrides.limits,
  })
  const call = async (req: FakeReq, path = '/api/net-diag/summary') => {
    const res = fakeResponse()
    const handled = await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse, path)
    return { handled, status: res.status }
  }
  return { clock, lines, call, bodyReads: () => bodyReads, tracked: () => handler.trackedClients() }
}

await check('[D2] T-TL4/8 HTTP: ред на защитите; невалидно → 4xx без ред в лога; валидно → 204 и един ред [net-diag]', async () => {
  const t = createHttp()
  assert.deepEqual(await t.call(fakeRequest(), '/api/other'), { handled: false, status: 0 }, 'чужд път не е обработен')
  assert.equal((await t.call(fakeRequest(), '/api/net-diag/nope')).status, 404)
  assert.equal((await t.call(fakeRequest({ method: 'GET' }))).status, 405)
  assert.equal((await t.call(fakeRequest({ headers: { 'content-length': '5000' } }))).status, 413)
  assert.equal((await t.call(fakeRequest({ bodyError: true }))).status, 400)
  assert.equal((await t.call(fakeRequest({ body: { ...validSummary(), extra: 1 } }))).status, 400)
  assert.equal((await t.call(fakeRequest({ body: {} }))).status, 400)
  assert.equal(t.lines.length, 0, 'отхвърлените не оставят ред')
  const ok = await t.call(fakeRequest({ ip: '2.2.2.2' }))
  assert.deepEqual(ok, { handled: true, status: 204 })
  assert.equal(t.lines.length, 1)
  assert.match(t.lines[0]!, /^\[net-diag\] \{"at":"[^"]+","v":1,"build":"abc12345","layout":"m","standalone":1,"vis":\{/)
  assert.ok(!/1\.1\.1\.1|2\.2\.2\.2|"at":1800000000/.test(t.lines[0]!), 'без IP и без клиентското време')
  const off = createHttp({ enabled: () => false })
  assert.equal((await off.call(fakeRequest())).status, 403); assert.equal(off.bodyReads(), 0, 'изключено → тялото не се чете')
  const origin = createHttp({ originOk: () => false })
  assert.equal((await origin.call(fakeRequest())).status, 400); assert.equal(origin.bodyReads(), 0)
})

await check('[D2б] T-TL4/5 лимити: ≤10/мин по IP (преди четене на тялото); общ лимит на заявките; ≤30 реда/мин с обобщаващ ред; карта ≤2000', async () => {
  const t = createHttp()
  let accepted = 0
  for (let i = 0; i < 14; i++) { const r = await t.call(fakeRequest({ ip: '9.9.9.9' })); if (r.status === 204) accepted++; else assert.equal(r.status, 429) }
  assert.equal(accepted, 10, '10 приети от един IP за минута')
  const readsBefore = t.bodyReads()
  assert.equal((await t.call(fakeRequest({ ip: '9.9.9.9' }))).status, 429); assert.equal(t.bodyReads(), readsBefore, '429 без четене на тялото')
  await t.clock.advance(60_000)
  assert.equal((await t.call(fakeRequest({ ip: '9.9.9.9' }))).status, 204, 'нов прозорец')

  // общ лимит на редовете: 30/мин, останалите — 204, но без ред; после един обобщаващ ред
  const g = createHttp()
  for (let i = 0; i < 45; i++) assert.equal((await g.call(fakeRequest({ ip: `10.0.${Math.floor(i / 250)}.${i % 250}` }))).status, 204)
  assert.equal(g.lines.length, 30)
  await g.clock.advance(61_000)
  await g.call(fakeRequest({ ip: '10.9.9.9' }))
  assert.equal(g.lines.length, 32); assert.match(g.lines[30]!, /"suppressed":15,"windowMs":60000/)

  // общ лимит на заявките (120/мин) → 429 без четене
  const r = createHttp()
  const statuses: number[] = []
  for (let i = 0; i < 130; i++) statuses.push((await r.call(fakeRequest({ ip: `11.${Math.floor(i / 250)}.${i % 250}.1` }))).status)
  assert.equal(statuses.filter((s) => s === 429).length, 10)

  // картата по IP е ограничена: много различни IP-та (общият лимит е вдигнат, за да се стигне до нея) → ≤2000 записа
  const m = createHttp({ limits: { requestsPerMinute: 1_000_000 } })
  for (let i = 0; i < NET_DIAG_MAX_TRACKED_IPS + 500; i++) {
    await m.call(fakeRequest({ ip: `12.${Math.floor(i / 65000)}.${Math.floor(i / 250) % 256}.${i % 250}` }))
    assert.ok(m.tracked() <= NET_DIAG_MAX_TRACKED_IPS, `картата надхвърли лимита: ${m.tracked()}`)
  }
  assert.equal(m.tracked(), NET_DIAG_MAX_TRACKED_IPS)
  // изтеклите записи се чистят при достъп (без таймер)
  await m.clock.advance(61_000)
  assert.equal((await m.call(fakeRequest({ ip: '13.13.13.13' }))).status, 204)
  assert.equal(m.tracked(), 1, 'всички стари записи са изтекли и са изчистени при достъпа')
})

await check('[D3] T-TL6 изключвател: net-diag.off + флаг telemetry; проверка най-много веднъж на 30 s; fail-closed', () => {
  const clock = createVirtualClock()
  let offExists = false, percent = 50, existsCalls = 0, throwing = false
  const enabled = createNetDiagSwitch({
    offFile: 'x/net-diag.off', getTelemetryPercent: () => percent, now: clock.now,
    exists: () => { existsCalls++; if (throwing) throw new Error('fs'); return offExists },
  })
  assert.equal(enabled(), true)
  for (let i = 0; i < 100; i++) enabled()
  assert.equal(existsCalls, 1, 'файлът се проверява най-много веднъж на 30 s')
  offExists = true
  assert.equal(enabled(), true, 'в рамките на 30 s промяната още не е видяна (по замисъл)')
  void clock.advance(31_000)
  return clock.advance(0).then(() => {
    assert.equal(enabled(), false, 'net-diag.off изключва')
    offExists = false
    percent = 0
    assert.equal(enabled(), false, 'флаг telemetry = 0 изключва веднага')
    percent = 50
    return clock.advance(31_000).then(() => {
      assert.equal(enabled(), true)
      throwing = true
      return clock.advance(31_000).then(() => { assert.equal(enabled(), false, 'грешка при проверката → изключено') })
    })
  })
})

// ─── S1Φ преди commit: надежен ключ по клиент, мълчалив watcher, рестарт/rev ─────────────────────────
const reqOf = (peer: string | undefined, xff?: string | string[]) => ({ socket: { remoteAddress: peer }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } }) as unknown as IncomingMessage

await check('[K1] ключ по клиент на телеметрията: препратено се вярва само от loopback, само последният запис и само валиден IP; иначе адресът на връзката; дължина ≤64', () => {
  assert.equal(getNetDiagClientKey(reqOf('127.0.0.1', 'подправен-1.2.3.4, 203.0.113.7')), '203.0.113.7', 'Nginx добавя реалния адрес най-отзад; първият е на клиента')
  assert.equal(getNetDiagClientKey(reqOf('127.0.0.1', '203.0.113.7')), '203.0.113.7', 'Nginx презаписва → един запис')
  assert.equal(getNetDiagClientKey(reqOf('::1', '9.9.9.9, 2001:DB8::1')), '2001:db8::1')
  assert.equal(getNetDiagClientKey(reqOf('::ffff:127.0.0.1', '9.9.9.9, 203.0.113.8')), '203.0.113.8')
  assert.equal(getNetDiagClientKey(reqOf('127.0.0.1', ['9.9.9.9', '203.0.113.9'])), '203.0.113.9', 'масив от заглавия')
  assert.equal(getNetDiagClientKey(reqOf('198.51.100.4', '1.2.3.4')), '198.51.100.4', 'директна връзка: заглавието се игнорира')
  assert.equal(getNetDiagClientKey(reqOf('::ffff:198.51.100.4', '1.2.3.4')), '::ffff:198.51.100.4')
  assert.equal(getNetDiagClientKey(reqOf('198.51.100.4')), '198.51.100.4')
  // липсващ или невалиден последен запис → адресът на самата връзка (общ ключ зад Nginx), НЕ getRequestIp
  assert.equal(getNetDiagClientKey(reqOf('127.0.0.1')), '127.0.0.1', 'без заглавие')
  for (const bad of ['1.2.3.4, <script>', '1.2.3.4,', '', ' ', '1.2.3.4:5678', '999.1.1.1', '1.2.3', '::g', '2001:db8::1::2', '[::1]', 'unknown', `1.1.1.1, ${'9'.repeat(200)}`, '0x7f.1', '1.2.3.4 5.6.7.8']) {
    assert.equal(getNetDiagClientKey(reqOf('127.0.0.1', bad)), '127.0.0.1', `невалиден запис ${JSON.stringify(bad)}`)
  }
  assert.equal(getNetDiagClientKey(reqOf('::1', 'x')), '::1')
  // неизвестен/невалиден адрес на връзката → общ ключ 'unknown' (заглавието не се вярва)
  assert.equal(getNetDiagClientKey(reqOf(undefined, '203.0.113.5')), 'unknown')
  assert.equal(getNetDiagClientKey(reqOf('not-an-ip', '203.0.113.5')), 'unknown')
  assert.ok(getNetDiagClientKey(reqOf('9'.repeat(300))).length <= NET_DIAG_MAX_CLIENT_KEY_LENGTH)
  assert.ok(getNetDiagClientKey(reqOf('127.0.0.1', `1.1.1.1, ${'a'.repeat(300)}`)).length <= NET_DIAG_MAX_CLIENT_KEY_LENGTH)
})

await check('[K2] реален HTTP: подправен/липсващ/невалиден X-Forwarded-For не заобикаля лимита по IP (контрола: досегашният ключ го заобикаля); другите клиенти не са засегнати', async () => {
  async function run(getClientKey: (req: IncomingMessage) => string, headersOf: (i: number) => Record<string, string>, count: number) {
    const handler = createNetDiagHttpHandler({
      isEnabled: () => true,
      isAllowedOrigin: () => true,
      readJsonBody: (req) => new Promise((resolve, reject) => { let body = ''; req.setEncoding('utf8'); req.on('data', (c) => { body += c }); req.on('end', () => { try { resolve(JSON.parse(body)) } catch (e) { reject(e) } }); req.on('error', reject) }),
      getClientKey,
      write: () => {},
    })
    const server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? '/', 'http://x').pathname).then((handled) => { if (!handled) { res.writeHead(404); res.end() } }) })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const port = (server.address() as { port: number }).port
    const statuses: number[] = []
    try {
      for (let i = 0; i < count; i++) {
        const response = await fetch(`http://127.0.0.1:${port}/api/net-diag/summary`, { method: 'POST', body: JSON.stringify(validSummary()), headers: { 'Content-Type': 'text/plain;charset=UTF-8', ...headersOf(i) } })
        await response.arrayBuffer()
        statuses.push(response.status)
      }
    } finally { server.close() }
    return statuses
  }
  const firstEntry = (req: IncomingMessage) => String(req.headers['x-forwarded-for'] ?? '').split(',')[0]!.trim() // досегашният getRequestIp (първият запис)
  const limited = [...Array(10).fill(204), ...Array(4).fill(429)]
  // Nginx с $proxy_add_x_forwarded_for: клиентът подава произволен първи запис, Nginx добавя реалния си адрес отзад.
  const spoofed = (i: number) => ({ 'X-Forwarded-For': `10.99.${i}.1, 203.0.113.7` })
  const control = await run(firstEntry, spoofed, 14)
  assert.ok(control.every((s) => s === 204), `контрола (досегашният ключ): подправянето заобикаля лимита: ${control.join()}`)
  assert.deepEqual(await run(getNetDiagClientKey, spoofed, 14), limited, 'подправен първи запис')
  // липсващо заглавие и невалидни стойности: един общ ключ (адресът на връзката), не може да се заобиколи
  assert.deepEqual(await run(getNetDiagClientKey, () => ({}), 14), limited, 'без X-Forwarded-For')
  assert.deepEqual(await run(getNetDiagClientKey, (i) => ({ 'X-Forwarded-For': `not-an-ip-${i}` }), 14), limited, 'невалиден запис')
  assert.deepEqual(await run(getNetDiagClientKey, (i) => ({ 'X-Forwarded-For': `203.0.113.7:${1000 + i}` }), 14), limited, 'запис с порт')
  // реален друг клиент (друг валиден последен запис) не е засегнат от изчерпания лимит на първия
  const mixed = await run(getNetDiagClientKey, (i) => ({ 'X-Forwarded-For': `10.99.${i}.1, ${i < 10 ? '203.0.113.7' : '203.0.113.8'}` }), 12)
  assert.deepEqual(mixed, [...Array(12).fill(204)], `друг клиент: ${mixed.join()}`)
})

await check('[K3] картата за лимита е ограничена и в БАЙТОВЕ: ключове с общ префикс от 64 знака са един клиент; най-много 2000 записа', async () => {
  const t = createHttp()
  const prefix = 'x'.repeat(NET_DIAG_MAX_CLIENT_KEY_LENGTH)
  const statuses: number[] = []
  for (let i = 0; i < 12; i++) statuses.push((await t.call(fakeRequest({ ip: `${prefix}${'y'.repeat(16_000)}${i}` }))).status)
  assert.deepEqual(statuses, [...Array(10).fill(204), 429, 429], statuses.join())
  assert.equal(t.tracked(), 1, 'един запис, не по един на 16 KB ключ')
  const many = createHttp({ limits: { requestsPerMinute: 1_000_000 } })
  for (let i = 0; i < NET_DIAG_MAX_TRACKED_IPS + 500; i++) await many.call(fakeRequest({ ip: `k${i}-${'z'.repeat(5_000)}` }))
  assert.equal(many.tracked(), NET_DIAG_MAX_TRACKED_IPS, 'най-много 2000 записа')
})

await check('[W1] мълчаливо умрял watcher (без събитие и без грешка): променен файл се засича при нова връзка (≤1/30 s), наблюдението се отваря наново; без промяна — без повторно отваряне; без нови таймери', async () => {
  const h = createHarness({ initial: ok({ a: 1 }, 15_000_000) })
  await h.service.start()
  assert.equal(h.service.getStats().watching, true); assert.equal(h.opens(), 1)
  h.fs.set(ok({ a: 2 }, 15_100_000)) // промяната НЕ е доставена от watcher-а
  const timers = h.clock.created()
  h.service.noteConnected(); await h.clock.advance(0)
  assert.deepEqual(h.service.getState().flags, { a: 2 }, 'пропуснатата промяна е засечена')
  assert.equal(h.changes.length, 2, 'един broadcast за промяната (+ началното състояние)')
  assert.equal(h.opens(), 2, 'наблюдението е отворено наново след доказателство, че не доставя')
  assert.equal(h.clock.created(), timers, 'без таймери')
  // още връзки в същия прозорец: нищо
  const reads = h.fs.reads()
  for (let i = 0; i < 30; i++) h.service.noteConnected()
  await h.clock.advance(5_000); assert.equal(h.fs.reads(), reads, 'най-много веднъж на 30 s')
  // без промяна: един предпазен прочит, но без повторно отваряне и без broadcast
  await h.clock.advance(30_000); h.service.noteConnected(); await h.clock.advance(0)
  assert.equal(h.fs.reads(), reads + 1); assert.equal(h.opens(), 2); assert.equal(h.changes.length, 2)
  // аварийното изключване (файлът изчезва) при мълчалив watcher: засича се и излъчва празни флагове
  h.fs.set(MISSING)
  await h.clock.advance(31_000); h.service.noteConnected(); await h.clock.advance(0); await h.clock.advance(1_000) // първо прочитът, после повторното четене след debounce
  assert.deepEqual(h.service.getState().flags, {}); assert.equal(h.changes.at(-1)!.flags && Object.keys(h.changes.at(-1)!.flags).length, 0)
  assert.ok(h.changes.at(-1)!.rev > h.changes.at(-2)!.rev, 'rev расте')
})

await check('[W2] файлът липсва и всичко е 0 (нормалното състояние в продукция): предпазният прочит е един, без таймер и без broadcast', async () => {
  const h = createHarness({ initial: MISSING })
  await h.service.start()
  const timers = h.clock.created(); const reads = h.fs.reads()
  h.service.noteConnected(); await h.clock.advance(0)
  assert.equal(h.fs.reads(), reads + 1, 'точно един прочит (без повторно четене при ENOENT)')
  assert.equal(h.clock.created(), timers); assert.equal(h.changes.length, 0); assert.equal(h.service.getState().rev, 0)
})

await check('[R1] рестарт на бекенда (реална ФС): същото съдържание → същото състояние; следваща промяна → по-голям rev; изтрит файл + рестарт → rev 0, флагове {}', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'netflags-restart-'))
  try {
    const path = join(dir, NET_FLAGS_FILE_NAME)
    await writeFile(path, file({ telemetry: 40 }), 'utf8')
    const boot = async () => {
      const changes: NetFlagsState[] = []
      const service = createNetFlagsService({ dir, write: () => {}, onChange: (state) => changes.push(state) })
      await service.start()
      return { service, changes }
    }
    const first = await boot()
    const rev1 = first.service.getState().rev
    assert.ok(rev1 > 0 && first.service.getState().flags.telemetry === 40)
    first.service.stop()
    const second = await boot() // рестарт
    assert.equal(second.service.getState().rev, rev1, 'същият файл → същият rev (от mtime), не нулиране')
    assert.deepEqual(second.service.getState().flags, { telemetry: 40 })
    await sleep(30)
    await writeFile(path, file({ telemetry: 0 }), 'utf8') // аварийно изключване след рестарта
    await until('промяната след рестарта', () => second.changes.length === 2)
    assert.ok(second.service.getState().rev > rev1, 'rev продължава да расте след рестарта'); assert.deepEqual(second.service.getState().flags, {})
    second.service.stop()
    await rm(path)
    const third = await boot() // рестарт без файл (напр. връщане на стара версия/изчистване)
    assert.deepEqual(third.service.getState(), { rev: 0, flags: {} }); assert.equal(third.changes.length, 0, 'без broadcast и без ред')
    third.service.stop()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
