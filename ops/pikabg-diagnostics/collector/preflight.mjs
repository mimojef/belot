// Еднократна проверка в СЪЩИЯ sandbox като колектора: изолацията реално ли е в
// сила и чете ли се всичко нужно. Единственият запис е пробен файл в
// диагностичната директория, изтрит веднага.

import fs from 'node:fs'
import path from 'node:path'
import { DEFAULTS, LIMITS } from './config.mjs'
import { findCandidates, selectTarget } from './target.mjs'
import { readThreadState, createSystemSampler, sampleBackup } from './sources.mjs'
import { parseKeyValues } from './parse.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Loopback и неактивните тунелни устройства, които ядрото слага във всеки нов
// мрежов namespace при заредени модули. Нито едно не води извън машината.
const ISOLATED_INTERFACES = /^(lo|tunl0|sit0|ip6tnl0|gre0|gretap0|erspan0|ip_vti0|ip6_vti0|ip6gre0)$/

// CAP_DAC_READ_SEARCH (2), CAP_SYS_PTRACE (19), CAP_SYS_ADMIN (21) - нищо друго.
export const EXPECTED_CAPS = (1n << 2n) | (1n << 19n) | (1n << 21n)

export function mountOptions(mountinfo, target) {
  let best = null
  for (const line of mountinfo.split('\n')) {
    const fields = line.split(' ')
    const mount = fields[4]
    if (!mount) continue
    const covers = mount === target || target.startsWith(mount === '/' ? '/' : `${mount}/`)
    // При еднаква дължина печели по-късният (монтиран отгоре).
    if (covers && (!best || mount.length >= best.mount.length)) best = { mount, options: fields[5].split(',') }
  }
  return best?.options ?? null
}

function statusField(text, name) {
  return text.split('\n').find((line) => line.startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? ''
}

// Сигнал 0 не изпраща нищо и е към самия preflight; под seccomp връща EPERM.
function defaultSignalProbe() {
  try {
    process.kill(process.pid, 0)
    return 'allowed'
  } catch (error) {
    return error.code
  }
}

function defaultCanWrite(target) {
  try {
    fs.accessSync(target, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

function defaultWriteProbe(dir) {
  const probe = path.join(dir, '.preflight-probe')
  fs.writeFileSync(probe, '')
  fs.unlinkSync(probe)
}

export async function runPreflight({
  vfs, monitoredFs, stateDir, settings = DEFAULTS, out = console.log, platform = process.platform,
  signalProbe = defaultSignalProbe, canWrite = defaultCanWrite, writeProbe = defaultWriteProbe,
}) {
  let critical = 0
  const report = (ok, label, detail = '', isCritical = true) => {
    const mark = ok ? 'OK  ' : isCritical ? 'FAIL' : 'WARN'
    if (!ok && isCritical) critical += 1
    out(`${mark} ${label}${detail ? ` - ${detail}` : ''}`)
  }
  const attempt = async (label, fn, isCritical = true) => {
    try {
      report(true, label, (await fn()) ?? '', isCritical)
    } catch (error) {
      report(false, label, error.code ?? error.message, isCritical)
    }
  }

  report(platform === 'linux', 'Linux', `node ${process.version}`)

  out('--- изолация')
  const status = vfs.read('/proc/self/status')
  const uid = Number(statusField(status, 'Uid').split(/\s+/)[0])
  report(uid > 0, 'не върви като root', `uid=${uid}`)
  const effective = BigInt(`0x${statusField(status, 'CapEff') || '0'}`)
  const bounding = BigInt(`0x${statusField(status, 'CapBnd') || '0'}`)
  report(effective === EXPECTED_CAPS && bounding === EXPECTED_CAPS, 'точно трите capabilities за четене', `eff=${effective.toString(16)} bnd=${bounding.toString(16)}`)
  const flags = parseKeyValues(status)
  report(flags.NoNewPrivs === 1, 'NoNewPrivileges')
  report(flags.Seccomp === 2, 'seccomp филтър')
  const signal = signalProbe()
  report(signal === 'EPERM', 'сигналите са забранени', signal)

  const mountinfo = vfs.read('/proc/self/mountinfo')
  const dataDir = path.posix.dirname(settings.watchedFiles.db)
  for (const target of ['/', dataDir, settings.backupDir, '/proc/sys', '/sys/fs/cgroup']) {
    report(mountOptions(mountinfo, target)?.includes('ro') ?? false, `read-only: ${target}`)
  }
  report(!canWrite(dataDir) && !canWrite(settings.watchedFiles.db), 'няма право на запис върху базата')
  report(!canWrite(`/proc/1/root${dataDir}`), 'няма заобикаляне през /proc/1/root')

  const interfaces = vfs.read('/proc/self/net/dev').split('\n').slice(2).map((line) => line.split(':')[0].trim()).filter(Boolean)
  report(interfaces.includes('lo') && interfaces.every((name) => ISOLATED_INTERFACES.test(name)), 'няма мрежа', `интерфейси: ${interfaces.join(', ')}`)
  await attempt('запис в диагностичната директория', () => {
    writeProbe(stateDir)
    return stateDir
  })

  out('--- достъп за четене')
  const candidates = findCandidates(vfs, { targetCwd: settings.targetCwd, selfPid: process.pid })
  for (const c of candidates) {
    out(`     кандидат pid=${c.pid} comm="${c.comm}" threads=${c.threads} родители=${c.ancestors.map((a) => `${a.comm}(${a.pid})`).join(' <- ')}`)
  }
  const target = selectTarget(candidates)
  report(Boolean(target), 'игров Node процес', target ? `pid=${target.pid} (${target.match})` : `няма в ${settings.targetCwd}`)

  if (target) {
    const kinds = {}
    const wchans = {}
    for (let i = 0; i < 50; i += 1) {
      const main = readThreadState(vfs, target.pid, target.pid)
      kinds[main.kind] = (kinds[main.kind] ?? 0) + 1
      if (main.wchan) wchans[main.wchan] = (wchans[main.wchan] ?? 0) + 1
      await sleep(100)
    }
    out(`     главна нишка, 50 проби: ${JSON.stringify(kinds)} wchan=${JSON.stringify(wchans)}`)
    report((kinds.idle ?? 0) > 0, 'разпознава се покой в epoll', 'без това праговете не са надеждни')
    report((kinds.unknown ?? 0) <= 2, 'wchan е четим', `${kinds.unknown ?? 0} неизвестни от 50`)
    // Не е критично: без stack колекторът събира всичко останало.
    await attempt('kernel stack (при WARN снимките са без stack)', () => {
      vfs.read(`/proc/${target.pid}/task/${target.pid}/stack`)
    }, false)
    await attempt('/proc/<pid>/io', () => {
      vfs.read(`/proc/${target.pid}/io`)
    }, false)
  }

  const sample = createSystemSampler(vfs)()
  report(Boolean(sample.psi.io), 'PSI (/proc/pressure/io)', '', false)
  report(Object.keys(sample.disk).length > 0, 'дискове', Object.keys(sample.disk).join(', '))
  await attempt('TCP броячи на хоста', () => {
    vfs.read('/proc/1/net/snmp')
  }, false)
  report(true, 'backup cgroup', sampleBackup(vfs, settings.backupCgroup).active ? 'в момента тече backup' : 'в момента няма backup')
  await attempt('списък на backup директорията', async () => {
    await monitoredFs.readdir(settings.backupDir)
  }, false)
  for (const [key, file] of Object.entries(settings.watchedFiles)) {
    await attempt(`stat ${key}`, async () => `${(await monitoredFs.stat(file)).size} B`, false)
  }
  await attempt('свободно място', async () => {
    const s = await monitoredFs.statfs(stateDir)
    const free = Number(s.bavail) * Number(s.bsize)
    if (free <= LIMITS.minFreeDiskBytes) throw new Error(`само ${(free / 1024 ** 3).toFixed(1)} GiB`)
    return `${(free / 1024 ** 3).toFixed(1)} GiB`
  })

  out(critical ? `Preflight: ${critical} критични проблема. НЕ стартирайте колектора.` : 'Preflight: успешен.')
  return critical === 0
}
