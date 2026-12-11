import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePidStat, parseDiskstats, parsePsi, parseKeyValues, parseNetPairs, parseCgroupPath, parseIoStat } from '../collector/parse.mjs'
import { findCandidates, selectTarget, discoverTarget, isSameProcess } from '../collector/target.mjs'
import { classify, createStallDetector, createIncidentQuota } from '../collector/stall.mjs'
import { createBudget } from '../collector/budget.mjs'
import { resolveDurationHours, BUDGET, LIMITS } from '../collector/config.mjs'
import { runSchedule } from '../collector/main.mjs'
import { createFakeHost, addProcess, statLine, SERVER_CWD } from './fakeHost.mjs'

test('stat: comm с интервали и скоби', () => {
  const stat = parsePidStat(statLine({ pid: 42, comm: 'PM2 v5 (a) b', state: 'D', ppid: 7, threads: 3, starttime: 99 }))
  assert.equal(stat.comm, 'PM2 v5 (a) b')
  assert.deepEqual([stat.pid, stat.state, stat.ppid, stat.numThreads, stat.starttime], [42, 'D', 7, 3, 99])
})

test('diskstats: flush колони, стар формат и филтър на loop', () => {
  const parsed = parseDiskstats('8 0 sda 1 0 2 3 4 0 5 6 7 8 9 0 0 0 0 10 11\n253 0 dm-0 1 0 2 3 4 0 5 6 7 8 9\n7 0 loop0 1 0 2 3 4 0 5 6 7 8 9')
  assert.deepEqual(parsed.sda, [1, 2, 3, 4, 5, 6, 7, 8, 10, 11])
  assert.deepEqual(parsed['dm-0'].slice(8), [0, 0])
  assert.equal(parsed.loop0, undefined)
})

test('psi, key/value, net, cgroup, io.stat', () => {
  assert.equal(parsePsi('some avg10=1.50 avg60=0 avg300=0 total=12\nfull avg10=0 avg60=0 avg300=0 total=3').full.total, 3)
  assert.deepEqual(parseKeyValues('Dirty:  12 kB\nnr_dirtied 5'), { Dirty: 12, nr_dirtied: 5 })
  assert.equal(parseNetPairs('Tcp: A B\nTcp: 1 2').Tcp.B, 2)
  assert.equal(parseCgroupPath('0::/system.slice/x.service\n'), '/system.slice/x.service')
  assert.deepEqual(parseIoStat('8:0 rbytes=1 wbytes=2 rios=3 wios=4')['8:0'], [1, 2, 3, 4])
})

test('цел: node под PM2, не npm обвивката; без четене на cmdline', () => {
  const vfs = createFakeHost()
  addProcess(vfs, { pid: 2000, comm: 'node', ppid: 1, cwd: '/', exe: '/usr/bin/node' }) // backup verify
  const target = discoverTarget(vfs, { targetCwd: SERVER_CWD, selfPid: 1 })
  assert.equal(target.pid, 1000)
  assert.equal(target.match, 'pm2')
  assert.equal(vfs.reads.some((path) => /\/(cmdline|environ|maps)$/.test(path)), false)
})

test('цел: дъщерен node на сървъра и ръчен скрипт не изместват сървъра', () => {
  const vfs = createFakeHost()
  addProcess(vfs, { pid: 1500, comm: 'node', ppid: 1000, cwd: SERVER_CWD, starttime: 9000 })
  addProcess(vfs, { pid: 1600, comm: 'node', ppid: 1, cwd: SERVER_CWD, starttime: 9500 })
  assert.equal(discoverTarget(vfs, { targetCwd: SERVER_CWD, selfPid: 1 }).pid, 1000)
})

test('цел: нов PID след рестарт; преизползван PID не е същият процес', () => {
  const vfs = createFakeHost()
  const first = discoverTarget(vfs, { targetCwd: SERVER_CWD, selfPid: 1 })
  vfs.remove('/proc/1000')
  assert.equal(isSameProcess(vfs, first), false)
  addProcess(vfs, { pid: 1000, comm: 'bash', exe: '/usr/bin/bash', starttime: 12345 })
  assert.equal(isSameProcess(vfs, first), false)
  addProcess(vfs, { pid: 1001, comm: 'MainThread', ppid: 950, cwd: SERVER_CWD, starttime: 13000, exe: '/usr/bin/node (deleted)' })
  assert.equal(discoverTarget(vfs, { targetCwd: SERVER_CWD, selfPid: 1 }).pid, 1001)
})

test('цел: без PM2 родител - само ако е единствен кандидат', () => {
  const candidate = (pid) => ({ pid, ancestors: [], underPm2: false, starttime: pid })
  assert.equal(selectTarget([candidate(1)]).match, 'fallback-single')
  assert.equal(selectTarget([candidate(1), candidate(2)]), null)
  assert.deepEqual(findCandidates(createFakeHost(), { targetCwd: '/nowhere', selfPid: 1 }), [])
})

test('класификация на главната нишка', () => {
  assert.equal(classify('R', ''), 'run')
  assert.equal(classify('D', 'jbd2_log_wait_commit'), 'disk')
  assert.equal(classify('S', 'ep_poll'), 'idle')
  assert.equal(classify('S', 'ep_poll.constprop.0'), 'idle')
  assert.equal(classify('S', 'do_epoll_wait'), 'idle')
  assert.equal(classify('S', 'hrtimer_nanosleep'), 'sleep')
  assert.equal(classify('S', '0'), 'unknown')
})

function feed(detector, kinds, start = 0, interval = 100) {
  const captures = []
  let ended = null
  kinds.forEach((kind, i) => {
    const result = detector.update({ kind, wchan: kind === 'disk' ? 'jbd2_log_wait_commit' : 'x', now: start + i * interval, wall: 'w' })
    if (result.capture) captures.push([result.capture, i])
    if (result.ended) ended = result.ended
  })
  return { captures, ended }
}

test('детектор: праг за диск, втора снимка при тежко блокиране', () => {
  const { captures, ended } = feed(createStallDetector({ intervalMs: 100 }), [...Array(20).fill('disk'), 'idle'])
  assert.deepEqual(captures, [['stall', 2], ['severe', 14]])
  assert.equal(ended.durMs, 2000)
  assert.equal(ended.dominant, 'disk')
})

test('детектор: кратки чакания не правят епизод', () => {
  const short = feed(createStallDetector({ intervalMs: 100 }), ['disk', 'disk', 'idle', 'run', 'run', 'idle'])
  assert.deepEqual(short.captures, [])
  assert.equal(short.ended, null)
})

test('детектор: само CPU не доказва забавяне - снимка едва след 3 s и без severe', () => {
  const brief = feed(createStallDetector({ intervalMs: 100 }), [...Array(12).fill('run'), 'idle'])
  assert.deepEqual(brief.captures, [])
  assert.equal(brief.ended.cpuOnly, true)
  const long = feed(createStallDetector({ intervalMs: 100 }), [...Array(45).fill('run'), 'idle'])
  assert.deepEqual(long.captures, [['stall', 29]])
})

test('детектор: сън извън epoll се брои само след видян покой', () => {
  const blind = feed(createStallDetector({ intervalMs: 100 }), Array(30).fill('sleep'))
  assert.deepEqual(blind.captures, [])
  const known = feed(createStallDetector({ intervalMs: 100 }), ['idle', ...Array(8).fill('sleep'), 'idle'])
  assert.deepEqual(known.captures, [['stall', 5]])
  assert.equal(known.ended.cpuOnly, false)
})

test('детектор: единична нечетима проба не прекъсва епизода', () => {
  const { ended } = feed(createStallDetector({ intervalMs: 100 }), ['disk', 'disk', 'unknown', 'disk', 'disk', 'idle'])
  assert.equal(ended.diskMs, 500)
  const denied = feed(createStallDetector({ intervalMs: 100 }), Array(20).fill('unknown'))
  assert.deepEqual(denied.captures, [])
})

test('квота за снимки: минимален интервал и таван на час', () => {
  const quota = createIncidentQuota()
  assert.equal(quota.allow('stall', 0), true)
  assert.equal(quota.allow('stall', 30_000), false)
  assert.equal(quota.allow('severe', 30_000), true)
  let allowed = 1
  for (let i = 1; i <= 30; i += 1) if (quota.allow('stall', i * 61_000)) allowed += 1
  assert.equal(allowed, 12)
  assert.ok(quota.stats().suppressed > 0)
})

const healthy = (now, extra = {}) => ({ now, cpuUs: now * 5, rssBytes: 45e6, anonBytes: 30e6, writeBytes: now / 2, freeBytes: 30e9, ...extra })

test('бюджет: здрави стойности не спират', () => {
  const budget = createBudget()
  for (let now = 0; now <= 3_600_000; now += 10_000) assert.equal(budget.check(healthy(now), LIMITS.minFreeDiskBytes), null)
  assert.ok(Math.abs(budget.totals().cpuAvgPct - 0.5) < 0.01)
})

test('бюджет: CPU спира едва след три лоши минути', () => {
  const budget = createBudget()
  let stoppedAt = null
  for (let now = 0; now <= 600_000 && stoppedAt === null; now += 10_000) {
    if (budget.check(healthy(now, { cpuUs: now * 40 }), 0)) stoppedAt = now
  }
  assert.equal(stoppedAt, 180_000)
})

test('бюджет: RSS, anon памет, запис и свободно място', () => {
  const rss = createBudget()
  const big = { rssBytes: BUDGET.rssMaxBytes + 1 }
  assert.equal(rss.check(healthy(0, big), 0), null)
  assert.equal(rss.check(healthy(10_000, big), 0), null)
  assert.match(rss.check(healthy(20_000, big), 0), /rss/)
  assert.match(createBudget().check(healthy(0, { anonBytes: BUDGET.anonMaxBytes + 1 }), 0), /anon/)
  assert.match(createBudget().check(healthy(0, { freeBytes: 1e9 }), LIMITS.minFreeDiskBytes), /free disk/)
  const writes = createBudget()
  let reason = null
  for (let now = 0; now <= 400_000 && !reason; now += 10_000) reason = writes.check(healthy(now, { writeBytes: now * 500 }), 0)
  assert.match(reason, /disk write/)
})

test('продължителност: над 24 часа само с одобрение, максимум 7 дни', () => {
  assert.equal(resolveDurationHours('monitor', undefined, false), 24)
  assert.throws(() => resolveDurationHours('monitor', 48, false), /extended-approved/)
  assert.equal(resolveDurationHours('monitor', 168, true), 168)
  assert.throws(() => resolveDurationHours('monitor', 169, true))
  assert.throws(() => resolveDurationHours('pilot', 5, true))
})

test('график: пропуснатите тикове се отчитат, а не се наваксват накуп', async () => {
  let now = 0
  const delays = []
  const missed = []
  const clock = { now: () => now }
  const setTimer = (fn, delay) => {
    delays.push(delay)
    queueMicrotask(() => {
      now += delays.length === 3 ? delay + 450 : delay
      fn()
    })
  }
  let ticks = 0
  await runSchedule((info) => {
    missed.push(info.missed)
    ticks += 1
    return ticks === 5 ? 'done' : null
  }, { intervalMs: 100, clock, setTimer })
  assert.deepEqual(missed, [0, 0, 4, 0, 0])
  assert.ok(delays.every((d) => d >= 0 && d <= 100))
})
