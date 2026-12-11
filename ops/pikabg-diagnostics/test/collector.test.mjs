import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createCollector } from '../collector/collector.mjs'
import { createWriter } from '../collector/writer.mjs'
import { diskFs, isAllowed } from '../collector/io.mjs'
import { LIMITS } from '../collector/config.mjs'
import { loadRun, report, readRecords } from '../analyze.mjs'
import {
  createFakeHost, createFakeClock, createFakeMonitoredFs, refreshCounters, setMainThread, addProcess,
  startBackup, endBackup, SERVER_CWD,
} from './fakeHost.mjs'

const settle = () => new Promise((resolve) => setImmediate(resolve))

async function simulate({
  seconds, mode = 'test', onTick, prepare, cpuPct = 0.5, writerFs = diskFs, writerLimits = LIMITS,
  monitoredFs = createFakeMonitoredFs(), finish = true, samplesCapBytes = 20 * 1024 * 1024, log,
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pikabg-diag-'))
  const vfs = createFakeHost()
  prepare?.(vfs)
  const clock = createFakeClock()
  const writer = createWriter({ dir, fs: writerFs, clock, samplesCapBytes, limits: writerLimits })
  const selfStats = { cpuUs: () => clock.now() * cpuPct * 10, rssBytes: () => 48 * 1024 * 1024 }
  const collector = createCollector({
    vfs, monitoredFs, writer, clock, selfStats, mode, durationMs: seconds * 1000, release: 'testsha', selfPid: 1, log,
  })
  collector.start()
  let reason = null
  for (let tick = 1; !reason && tick <= seconds * 10 + 100; tick += 1) {
    clock.advance(100)
    if (tick % 10 === 0) refreshCounters(vfs, tick / 10)
    onTick?.(tick, vfs)
    reason = collector.tick({ stateDir: dir })
    await settle()
    if (finish && tick % 50 === 1) await writer.drain()
  }
  const summary = finish ? await collector.finish(reason) : null
  return { dir, vfs, summary, writer, reason, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

// tick = 100 ms: backup 30-90 s, диск 60-62 s, рестарт 120 s, CPU 150 s.
function incidentScenario(tick, vfs) {
  if (tick === 300) startBackup(vfs)
  if (tick === 600) setMainThread(vfs, 1000, 'D', 'jbd2_log_wait_commit')
  if (tick === 620) setMainThread(vfs, 1000, 'S', 'ep_poll')
  if (tick === 900) endBackup(vfs)
  if (tick === 1200) {
    vfs.remove('/proc/1000')
    addProcess(vfs, { pid: 1001, comm: 'node', ppid: 950, cwd: SERVER_CWD, starttime: 7000 })
  }
  if (tick === 1500) setMainThread(vfs, 1001, 'R', '')
  if (tick === 1512) setMainThread(vfs, 1001, 'S', 'ep_poll')
}

test('пълен сценарий: backup, блокиране, снимки, рестарт, анализ', async () => {
  const run = await simulate({ seconds: 300, onTick: incidentScenario })
  const { summary } = run
  assert.equal(summary.reason, 'completed')
  assert.equal(summary.verdict, 'pass', summary.failures.join('; '))
  assert.equal(summary.counters.backupsComplete, 1)
  assert.equal(summary.counters.episodes, 2)
  assert.equal(summary.counters.targetRestarts, 1)
  assert.equal(summary.counters.maxEpisodeMs, 2000)
  assert.equal(summary.counters.missedSamples, 0)

  const data = loadRun(run.dir)
  assert.ok(data.records.filter((r) => r.t === 's').length >= 299)
  assert.equal(data.records.filter((r) => r.t === 's').at(-1).node.pid, 1001)
  assert.ok(data.records.some((r) => r.t === 'net'))
  assert.ok(data.records.some((r) => r.t === 'top'))

  const disk = data.incidents.filter((i) => i.snapshot.main?.wchan === 'jbd2_log_wait_commit')
  assert.deepEqual(disk.map((i) => i.cls), ['stall', 'severe'])
  assert.ok(disk[0].snapshot.main.stack.some((line) => line.includes('ext4_sync_file')))
  assert.equal(disk[0].snapshot.journalThreads[0].comm, 'jbd2/dm-0-8')
  assert.ok(disk[0].snapshot.backupTasks.some((t) => t.comm === 'sqlite3' && t.state === 'D'))
  assert.deepEqual(disk[0].backup.comms, ['sqlite3'])

  const text = report(data)
  assert.match(text, /Backup прозорци: 1/)
  assert.match(text, /jbd2_log_wait_commit/)
  assert.match(report(data, { around: disk[0].ts, seconds: 5 }), /sqlite3/)

  // Нито аргументи, нито environment не са четени или записани.
  const all = fs.readdirSync(run.dir).map((name) => {
    const raw = fs.readFileSync(path.join(run.dir, name))
    return name.endsWith('.gz') ? zlib.gunzipSync(raw).toString() : raw.toString()
  }).join('\n')
  assert.equal(all.includes('TOPSECRET'), false)
  assert.deepEqual(run.vfs.reads.filter((p) => !isAllowed(p)), [], 'четене извън разрешения списък')
  run.cleanup()
})

test('пилот без пълен backup е "incomplete", не "pass"', async () => {
  const run = await simulate({ seconds: 120, mode: 'pilot' })
  assert.equal(run.summary.verdict, 'incomplete')
  run.cleanup()
})

test('backup, който вече върви при старта, не се брои за пълен', async () => {
  const run = await simulate({
    seconds: 60, mode: 'pilot', prepare: startBackup, onTick: (tick, vfs) => { if (tick === 200) endBackup(vfs) },
  })
  assert.equal(run.summary.counters.backupsStarted, 1)
  assert.equal(run.summary.counters.backupsComplete, 0)
  run.cleanup()
})

test('без игров процес -> присъда fail', async () => {
  const run = await simulate({ seconds: 60, prepare: (vfs) => vfs.remove('/proc/1000') })
  // остава npm обвивката, която НЕ трябва да се приеме за цел
  assert.equal(run.summary.counters.targetSamples, 0)
  assert.equal(run.summary.verdict, 'fail')
  run.cleanup()
})

test('по време на deploy билд процес не се приема за сървъра', async () => {
  const run = await simulate({
    seconds: 60,
    onTick: (tick, vfs) => {
      if (tick === 100) {
        vfs.remove('/proc/1000')
        addProcess(vfs, { pid: 3000, comm: 'node', ppid: 1, cwd: SERVER_CWD, starttime: 8000 })
      }
      if (tick === 300) addProcess(vfs, { pid: 1002, comm: 'node', ppid: 950, cwd: SERVER_CWD, starttime: 9000 })
    },
  })
  const pids = new Set(loadRun(run.dir).records.filter((r) => r.t === 's' && r.node).map((r) => r.node.pid))
  assert.deepEqual([...pids], [1000, 1002])
  run.cleanup()
})

for (const [name, code, prepare] of [
  ['отказан', 'EACCES', (vfs) => vfs.deny('/proc/1000/task/1000/stack')],
  ['липсващ в ядрото', 'ENOENT', (vfs) => vfs.remove('/proc/1000/task/1000/stack')],
]) {
  test(`kernel stack ${name}: останалото се събира и ограничението е отбелязано`, async () => {
    const lines = []
    const run = await simulate({
      seconds: 90, prepare, log: (line) => lines.push(line),
      onTick: (tick, vfs) => {
        if (tick === 100) {
          setMainThread(vfs, 1000, 'D', 'folio_wait_bit_common')
          if (code === 'ENOENT') vfs.remove('/proc/1000/task/1000/stack')
        }
        if (tick === 110) setMainThread(vfs, 1000, 'S', 'ep_poll')
        if (tick === 110 && code === 'ENOENT') vfs.remove('/proc/1000/task/1000/stack')
      },
    })
    assert.deepEqual(run.summary.limitations, [`kernel stack не е достъпен (${code})`])
    assert.match(lines.join(' '), /ОГРАНИЧЕНИЕ/)
    const data = loadRun(run.dir)
    const [incident] = data.incidents
    assert.equal(incident.snapshot.main.stack, null)
    assert.equal(incident.snapshot.main.wchan, 'folio_wait_bit_common')
    assert.equal(incident.snapshot.stackUnavailable, code)
    assert.equal(incident.snapshot.journalThreads.length, 1)
    assert.ok(data.records.some((r) => r.t === 'ev' && r.ev === 'stack-unavailable'))
    assert.match(report(data), /ОГРАНИЧЕНИЕ: kernel stack/)
    assert.equal(run.summary.verdict, 'pass', run.summary.failures.join('; '))
    run.cleanup()
  })
}

test('здрав event loop в epoll не прави епизоди и снимки', async () => {
  const run = await simulate({
    seconds: 300,
    prepare: (vfs) => setMainThread(vfs, 1000, 'S', 'ep_poll.constprop.0'),
    onTick: (tick, vfs) => {
      // кратки, нормални изблици: 400 ms работа и 200 ms futex, без застъпване
      if (tick % 40 === 0) setMainThread(vfs, 1000, 'R', '')
      if (tick % 40 === 4) setMainThread(vfs, 1000, 'S', 'do_epoll_wait')
      if (tick % 40 === 20) setMainThread(vfs, 1000, 'S', 'futex_wait_queue')
      if (tick % 40 === 22) setMainThread(vfs, 1000, 'S', 'ep_poll')
    },
  })
  assert.equal(run.summary.counters.episodes, 0)
  assert.equal(run.summary.incidents.taken, 0)
  assert.equal(run.summary.verdict, 'pass', run.summary.failures.join('; '))
  run.cleanup()
})

test('непознато име на покоя: без фалшиви инциденти, но присъда fail', async () => {
  const run = await simulate({ seconds: 60, prepare: (vfs) => setMainThread(vfs, 1000, 'S', 'some_new_wait') })
  assert.equal(run.summary.incidents.taken, 0)
  assert.equal(run.summary.counters.episodes, 0)
  assert.equal(run.summary.verdict, 'fail')
  assert.match(run.summary.failures.join(' '), /epoll/)
  run.cleanup()
})

test('превишен CPU бюджет спира колектора сам', async () => {
  const run = await simulate({ seconds: 600, cpuPct: 4 })
  assert.match(run.reason, /^budget: cpu/)
  assert.equal(run.summary.verdict, 'fail')
  assert.ok(run.summary.elapsedMs < 200_000)
  run.cleanup()
})

test('увиснал запис не спира семплирането и буферът е ограничен', async () => {
  const hung = { ...diskFs, appendFile: () => new Promise(() => {}) }
  const run = await simulate({
    seconds: 120, writerFs: hung, finish: false,
    writerLimits: { ...LIMITS, queueMaxBytes: 64 * 1024, incidentReserveBytes: 16 * 1024 },
  })
  const stats = run.writer.stats()
  assert.equal(run.reason, 'completed')
  assert.ok(stats.dropped > 0, 'трябва да има отчетени изпуснати записи')
  assert.ok(stats.bufferedBytes <= 80 * 1024, `буфер ${stats.bufferedBytes}`)
  run.cleanup()
})

test('увиснал stat на дисков файл се пропуска и отчита', async () => {
  const stuck = { ...createFakeMonitoredFs(), stat: () => new Promise(() => {}) }
  const run = await simulate({ seconds: 30, monitoredFs: stuck })
  assert.ok(run.summary.counters.samples >= 30)
  assert.ok(run.summary.counters.statSkipped >= 28)
  run.cleanup()
})

test('запис: ротация по общ таван и четим файл след прекъсване', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pikabg-writer-'))
  const clock = createFakeClock()
  const writer = createWriter({ dir, fs: diskFs, clock, samplesCapBytes: 6000, limits: { ...LIMITS, segmentMaxBytes: 2000 } })
  for (let i = 0; i < 60; i += 1) {
    writer.push({ i, noise: Array.from({ length: 40 }, () => Math.random()) })
    await writer.drain()
  }
  const files = fs.readdirSync(dir).filter((n) => n.startsWith('samples-'))
  const total = files.reduce((sum, n) => sum + fs.statSync(path.join(dir, n)).size, 0)
  assert.ok(total <= 6000, `общо ${total}`)
  assert.ok(writer.stats().rotated > 0)

  const file = path.join(dir, 'cut.jsonl.gz')
  const member = (i) => zlib.gzipSync(`${JSON.stringify({ i })}\n`)
  fs.writeFileSync(file, Buffer.concat([member(1), member(2), member(3).subarray(0, 12)]))
  assert.deepEqual(readRecords(file).map((r) => r.i), [1, 2])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('грешка при запис се отчита и не хвърля', async () => {
  const failing = { ...diskFs, appendFile: async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }) } }
  const run = await simulate({ seconds: 20, writerFs: failing })
  assert.equal(run.writer.stats().lastError, 'ENOSPC')
  assert.equal(run.summary.verdict, 'fail')
  run.cleanup()
})
