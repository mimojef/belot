import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { virtualFs } from '../collector/io.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const posix = (p) => p.replaceAll('\\', '/')
const sources = fs.readdirSync(path.join(root, 'collector')).map((name) => ({
  name,
  code: fs.readFileSync(path.join(root, 'collector', name), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''),
}))

test('колекторът внася само файлови, компресиращи и времеви модули', () => {
  const allowed = new Set(['node:fs', 'node:path', 'node:zlib', 'node:perf_hooks'])
  for (const { name, code } of sources) {
    for (const [, specifier] of code.matchAll(/(?:from|import\()\s*['"]([^'"]+)['"]/g)) {
      assert.ok(allowed.has(specifier) || specifier.startsWith('./'), `${name}: ${specifier}`)
    }
    assert.doesNotMatch(code, /\bfetch\(|WebSocket|node:sqlite|child_process|DatabaseSync/, name)
    assert.doesNotMatch(code, /['"`/](cmdline|environ|smaps|maps)\b/, name)
  }
})

test('virtualFs чете само изрично разрешени пътища', () => {
  for (const forbidden of [
    '/var/www/belot-v2/server/database/data/belot-v2.sqlite',
    '/proc/1/root/var/www/belot-v2/server/database/data/belot-v2.sqlite',
    '/proc/1000/cwd/.env', '/proc/1000/mem', '/proc/1000/environ', '/proc/1000/cmdline', '/proc/1000/fd/3',
    '/proc/self/../1/root/etc/shadow', '/sys/fs/cgroup/../../etc/passwd',
  ]) assert.throws(() => virtualFs.read(forbidden), /отказан път/, forbidden)
  assert.throws(() => virtualFs.list('/proc/1/root'), /отказан път/)
  assert.throws(() => virtualFs.link('/proc/1000/root'), /отказан път/)
})

test('единственото process.kill е пробата със сигнал 0 към самия preflight', () => {
  for (const { name, code } of sources) {
    const calls = code.match(/process\.kill\([^)]*\)/g) ?? []
    assert.deepEqual(calls, name === 'preflight.mjs' ? ['process.kill(process.pid, 0)'] : [], name)
    assert.doesNotMatch(code, /_debugProcess|node:inspector/, name)
  }
})

const bash = spawnSync('bash', ['--version']).status === 0

function sh(args, env = {}) {
  return spawnSync('bash', args, { env: { ...process.env, ...env }, encoding: 'utf8' })
}

test('shell скриптовете са синтактично валидни и с LF', { skip: !bash }, () => {
  for (const file of ['bin/pikabg-diag', 'install.sh']) {
    assert.equal(sh(['-n', posix(path.join(root, file))]).status, 0, file)
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8').includes('\r'), false, `${file} има CRLF`)
  }
})

test('обвивка: лимити, sandbox, gate и одобрение за удължаване (dry run)', { skip: !bash }, () => {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'pikabg-wrap-'))
  const env = { PIKABG_DIAG_DRY_RUN: '1', PIKABG_DIAG_PREFIX: posix(prefix) }
  const diag = (...args) => sh([posix(path.join(root, 'bin/pikabg-diag')), ...args], env)

  const started = diag('start', 'test')
  assert.equal(started.status, 0, started.stderr)
  for (const expected of [
    'CPUQuota=5%', 'MemoryMax=128M', 'MemorySwapMax=0', 'Nice=19', 'OOMScoreAdjust=1000',
    'ProtectSystem=strict', 'StateDirectory=pikabg-diag', 'IPAddressDeny=any', 'RuntimeMaxSec=420',
    'ProtectKernelTunables=yes', 'ProtectControlGroups=yes', 'NoNewPrivileges=yes', 'PrivateNetwork=yes',
    'DynamicUser=yes', 'SystemCallErrorNumber=EPERM',
    'AmbientCapabilities=CAP_DAC_READ_SEARCH CAP_SYS_PTRACE CAP_SYS_ADMIN',
    'CapabilityBoundingSet=CAP_DAC_READ_SEARCH CAP_SYS_PTRACE CAP_SYS_ADMIN',
  ]) assert.ok(started.stdout.split('\n').includes(expected), `липсва ${expected}`)
  assert.doesNotMatch(started.stdout, /enable|IOWriteBandwidthMax|pikabg-db-backup|ReadWritePaths/)
  const filter = started.stdout.split('\n').find((line) => line.startsWith('SystemCallFilter=~'))
  for (const call of ['@mount', 'ptrace', 'kill', 'tgkill', 'process_vm_writev', 'bpf']) {
    assert.ok(filter.split(/[~ ]/).includes(call), `не е забранено: ${call}`)
  }
  // preflight проверява точно същите ограничения, с които върви колекторът.
  const sandboxOf = (stdout) => {
    const lines = stdout.split('\n')
    return lines.filter((line, i) => (lines[i - 1] === '-p' || line.startsWith('--setenv')) && !line.startsWith('RuntimeMaxSec'))
  }
  assert.deepEqual(sandboxOf(diag('preflight').stdout), sandboxOf(started.stdout))
  assert.ok(sandboxOf(started.stdout).length > 25)

  assert.notEqual(diag('start', 'pilot').status, 0, 'пилот без успешен тест');
  assert.notEqual(diag('start', 'monitor').status, 0, 'monitor без успешен пилот');
  fs.mkdirSync(path.join(prefix, 'var/lib/pikabg-diag'), { recursive: true })
  for (const mode of ['test', 'pilot']) fs.writeFileSync(path.join(prefix, `var/lib/pikabg-diag/passed-${mode}-unreleased`), '')
  assert.equal(diag('start', 'pilot').status, 0)
  assert.match(diag('start', 'monitor').stdout, /RuntimeMaxSec=86520/)
  assert.notEqual(diag('start', 'monitor', '--hours', '48').status, 0)
  assert.match(diag('start', 'monitor', '--hours', '48', '--extended-approved').stdout, /RuntimeMaxSec=172920/)
  assert.notEqual(diag('start', 'monitor', '--hours', '200', '--extended-approved').status, 0)
  assert.notEqual(diag('start', 'pilot', '--hours', '3').status, 0)
  assert.match(diag('preflight').stdout, /preflight/)
  assert.notEqual(diag('clear-data').status, 0, 'без --yes')
  fs.rmSync(prefix, { recursive: true, force: true })
})

test('инсталиране от точен commit без промяна на checkout-а', { skip: !bash }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pikabg-install-'))
  const repo = path.join(base, 'repo')
  const prefix = path.join(base, 'prefix')
  fs.cpSync(root, path.join(repo, 'ops/pikabg-diagnostics'), { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  git('init', '-q')
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'tool')
  const sha = git('rev-parse', 'HEAD')
  // Checkout-ът после се разминава с commit-а: инсталира се commit-ът.
  fs.rmSync(path.join(repo, 'ops'), { recursive: true })
  const before = git('status', '--porcelain')

  const env = { PIKABG_DIAG_PREFIX: posix(prefix) }
  const install = (...args) => sh([posix(path.join(root, 'install.sh')), ...args], env)
  assert.notEqual(install(sha.slice(0, 8), posix(repo)).status, 0, 'къс SHA')
  const done = install(sha, posix(repo))
  assert.equal(done.status, 0, done.stderr)

  const release = path.join(prefix, 'usr/local/lib/pikabg-diagnostics/releases', sha)
  assert.ok(fs.existsSync(path.join(release, 'collector/main.mjs')))
  assert.equal(fs.existsSync(path.join(release, 'test')), false)
  assert.match(fs.readFileSync(path.join(release, 'VERSION'), 'utf8'), new RegExp(`^commit ${sha}\\n[0-9a-f]{64}`))
  assert.equal(git('rev-parse', 'HEAD'), sha)
  assert.equal(git('status', '--porcelain'), before)

  const shim = path.join(prefix, 'usr/local/sbin/pikabg-diag')
  const dry = sh([posix(shim), 'start', 'test'], { ...env, PIKABG_DIAG_DRY_RUN: '1' })
  assert.equal(dry.status, 0, dry.stderr)
  assert.ok(dry.stdout.includes(sha), 'версията се подава на колектора')

  const data = path.join(prefix, 'var/lib/private/pikabg-diag')
  fs.mkdirSync(data, { recursive: true })
  assert.equal(sh([posix(shim), 'uninstall', '--yes'], { ...env, PIKABG_DIAG_DRY_RUN: '1' }).status, 0)
  assert.equal(fs.existsSync(data), false)
  assert.equal(fs.existsSync(shim), false)
  assert.equal(fs.existsSync(release), false)
  fs.rmSync(base, { recursive: true, force: true })
})
