import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { run, parseArgs } from '../collector/main.mjs'
import { runPreflight, mountOptions } from '../collector/preflight.mjs'
import { LIMITS } from '../collector/config.mjs'
import { loadRun } from '../analyze.mjs'
import { createFakeHost, createFakeMonitoredFs, startBackup, sandboxStatus, LOOPBACK_ONLY } from './fakeHost.mjs'

const tempState = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pikabg-state-'))
// Под sandbox сигналите са забранени и записът извън диагностичната папка отказан.
const isolated = { platform: 'linux', signalProbe: () => 'EPERM', canWrite: () => false }
const linux = () => ({ platform: 'linux', vfs: createFakeHost(), monitoredFs: createFakeMonitoredFs(), log: () => {} })

test('run: реален график, файлове, присъда и маркер за gate', async () => {
  const stateDir = tempState()
  const marker = path.join(stateDir, 'passed-test-abc')
  fs.writeFileSync(marker, 'стар')
  const lines = []
  const summary = await run(
    { mode: 'test', stateDir, release: 'abc' },
    { ...linux(), durationMs: 2500, log: (line) => lines.push(line) },
  )
  assert.equal(summary.reason, 'completed')
  const [runName] = fs.readdirSync(path.join(stateDir, 'runs'))
  assert.match(runName, /^\d{8}T\d{6}Z-test$/)
  const data = loadRun(path.join(stateDir, 'runs', runName))
  assert.equal(data.header.release, 'abc')
  assert.ok(data.records.filter((r) => r.t === 's').length >= 2)
  assert.equal(fs.existsSync(marker), summary.verdict === 'pass')
  assert.match(lines.join('\n'), /присъда=/)
  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('run: SIGTERM приключва чисто със записано обобщение и без маркер', async () => {
  const stateDir = tempState()
  setTimeout(() => process.emit('SIGTERM'), 700)
  const summary = await run({ mode: 'test', stateDir }, { ...linux(), durationMs: 60_000 })
  assert.equal(summary.reason, 'signal SIGTERM')
  assert.equal(summary.verdict, 'fail')
  assert.equal(fs.existsSync(path.join(stateDir, 'passed-test-unreleased')), false)
  process.removeAllListeners('SIGTERM')
  process.removeAllListeners('SIGINT')
  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('run: отказва при пълно хранилище с данни, извън Linux и без режим', async () => {
  const stateDir = tempState()
  fs.mkdirSync(path.join(stateDir, 'runs/old'), { recursive: true })
  const big = path.join(stateDir, 'runs/old/data')
  fs.writeFileSync(big, '')
  fs.truncateSync(big, LIMITS.globalMaxBytes)
  await assert.rejects(run({ mode: 'test', stateDir }, linux()), /clear-data/)
  await assert.rejects(run({ mode: 'test', stateDir }, { ...linux(), platform: 'win32' }), /Linux/)
  await assert.rejects(run({ stateDir }, linux()), /--mode/)
  assert.throws(() => parseArgs(['run', '--bogus']), /Непознат/)
  assert.deepEqual(parseArgs(['run', '--mode', 'monitor', '--hours', '48', '--extended-approved']),
    { command: 'run', mode: 'monitor', hours: 48, extendedApproved: true })
  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('preflight: успешен на здрав хост, не оставя файлове', async () => {
  const stateDir = tempState()
  const vfs = createFakeHost()
  startBackup(vfs)
  const lines = []
  const ok = await runPreflight({ vfs, monitoredFs: createFakeMonitoredFs(), stateDir, ...isolated, out: (l) => lines.push(l) })
  const text = lines.join('\n')
  assert.equal(ok, true, text)
  assert.match(text, /игров Node процес - pid=1000 \(pm2\)/)
  assert.match(text, /тече backup/)
  assert.deepEqual(fs.readdirSync(stateDir), [])
  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('preflight: пада, ако игровият процес липсва', async () => {
  const vfs = createFakeHost()
  vfs.remove('/proc/1000')
  const lines = []
  const ok = await runPreflight({ vfs, monitoredFs: createFakeMonitoredFs(), stateDir: os.tmpdir(), ...isolated, out: (l) => lines.push(l) })
  assert.equal(ok, false)
  assert.match(lines.join('\n'), /FAIL игров Node процес/)
})

test('preflight: всяко нарушение на изолацията е критично', async () => {
  const stateDir = tempState()
  const vfs = createFakeHost()
  vfs.set('/proc/self/status', sandboxStatus({ uid: 0, caps: '000001ffffffffff', noNewPrivs: 0, seccomp: 0 }))
  vfs.set('/proc/self/mountinfo', '20 1 253:0 / / rw,relatime - ext4 /dev/x rw')
  vfs.set('/proc/self/net/dev', `${LOOPBACK_ONLY}  eth0: 1 1\n`)
  const lines = []
  const ok = await runPreflight({
    vfs, monitoredFs: createFakeMonitoredFs(), stateDir, platform: 'linux',
    signalProbe: () => 'allowed', canWrite: () => true, out: (l) => lines.push(l),
    writeProbe: () => { throw Object.assign(new Error('ro'), { code: 'EROFS' }) },
  })
  const text = lines.join('\n')
  assert.equal(ok, false)
  for (const label of [
    'не върви като root', 'capabilities', 'NoNewPrivileges', 'seccomp', 'сигналите', 'read-only: /proc/sys',
    'read-only: /sys/fs/cgroup', 'запис върху базата', '/proc/1/root', 'няма мрежа', 'запис в диагностичната',
  ]) assert.ok(lines.some((l) => l.startsWith('FAIL') && l.includes(label)), `липсва FAIL за ${label}\n${text}`)
  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('preflight: недостъпен stack е предупреждение, не провал', async () => {
  const stateDir = tempState()
  const vfs = createFakeHost()
  vfs.deny('/proc/1000/task/1000/stack')
  const lines = []
  const ok = await runPreflight({ vfs, monitoredFs: createFakeMonitoredFs(), stateDir, ...isolated, out: (l) => lines.push(l) })
  assert.equal(ok, true, lines.join('\n'))
  assert.ok(lines.some((l) => l.startsWith('WARN kernel stack') && l.includes('EACCES')))
  fs.rmSync(stateDir, { recursive: true, force: true })
})

test('mountOptions избира най-конкретния и най-горния mount', () => {
  const info = '1 0 8:1 / / rw - ext4 x rw\n2 1 8:1 / /var ro - ext4 x rw\n3 1 8:1 / /var rw - ext4 x rw'
  assert.deepEqual(mountOptions(info, '/var/lib/x'), ['rw'])
  assert.deepEqual(mountOptions(info, '/variable'), ['rw'])
  assert.deepEqual(mountOptions('1 0 8:1 / / ro,relatime - ext4 x rw', '/var'), ['ro', 'relatime'])
})
