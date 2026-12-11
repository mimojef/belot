// Събиране на показатели. Всяка функция пази само предишните броячи за делти.

import {
  parsePidStat, parseSystemStat, parsePsi, parseKeyValues, parseDiskstats, parseNetPairs, parseCgroupPath, parseIoStat,
} from './parse.mjs'
import { listPids } from './target.mjs'
import { classify } from './stall.mjs'

const delta = (now, before) => (before === undefined ? 0 : now - before)
const deltaArray = (now, before) => now.map((value, i) => (before ? value - before[i] : 0))

// Липсващ файл е нормално (изчезнал процес, изключен контролер) - не е грешка.
export function readOptional(vfs, path) {
  try {
    return vfs.read(path)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null
    throw error
  }
}

export function createSystemSampler(vfs) {
  let prev = {}
  const psi = (name) => {
    const text = readOptional(vfs, `/proc/pressure/${name}`)
    if (text === null) return null
    const now = parsePsi(text)
    const before = prev[`psi_${name}`]
    prev[`psi_${name}`] = now
    // [some µs за интервала, full µs за интервала, some avg10]
    return [
      delta(now.some?.total ?? 0, before?.some?.total),
      delta(now.full?.total ?? 0, before?.full?.total),
      now.some?.avg10 ?? 0,
    ]
  }

  return function sample() {
    const stat = parseSystemStat(vfs.read('/proc/stat'))
    const meminfo = parseKeyValues(vfs.read('/proc/meminfo'))
    const vmstat = parseKeyValues(vfs.read('/proc/vmstat'))
    const disks = parseDiskstats(vfs.read('/proc/diskstats'))

    const out = {
      cpu: deltaArray(stat.cpu, prev.cpu),
      // по ядро: [заетост, iowait, steal] в тикове
      cores: stat.cores.map((core, i) => {
        const d = deltaArray(core, prev.cores?.[i])
        return [d[0] + d[1] + d[2] + d[5] + d[6], d[4], d[7]]
      }),
      ctxt: delta(stat.ctxt, prev.ctxt),
      running: stat.running,
      blocked: stat.blocked,
      psi: { io: psi('io'), cpu: psi('cpu'), mem: psi('memory') },
      // kB
      mem: [meminfo.MemAvailable, meminfo.Cached, meminfo.Dirty, meminfo.Writeback, (meminfo.SwapTotal ?? 0) - (meminfo.SwapFree ?? 0)],
      vm: ['pswpin', 'pswpout', 'pgmajfault', 'nr_dirtied', 'nr_written'].map((k) => delta(vmstat[k] ?? 0, prev.vm?.[k])),
      disk: {},
    }
    for (const [name, values] of Object.entries(disks)) {
      const d = deltaArray(values, prev.disks?.[name])
      d[6] = values[6] // in-flight е моментна стойност, не брояч
      out.disk[name] = d
    }
    prev = { ...prev, cpu: stat.cpu, cores: stat.cores, ctxt: stat.ctxt, vm: vmstat, disks }
    return out
  }
}

export function readThreadState(vfs, pid, tid) {
  const stat = parsePidStat(vfs.read(`/proc/${pid}/task/${tid}/stat`))
  let wchan = ''
  if (stat.state !== 'R') {
    try {
      wchan = vfs.read(`/proc/${pid}/task/${tid}/wchan`).trim()
    } catch (error) {
      if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error
    }
  }
  return { state: stat.state, wchan, comm: stat.comm, kind: classify(stat.state, wchan) }
}

export function createTargetSampler(vfs) {
  let prev = null
  return function sample(target) {
    const stat = parsePidStat(vfs.read(`/proc/${target.pid}/stat`))
    const io = parseKeyValues(readOptional(vfs, `/proc/${target.pid}/io`) ?? '')
    const same = prev && prev.pid === target.pid && prev.starttime === target.starttime
    const before = same ? prev : null

    const blockedThreads = []
    for (const tid of vfs.list(`/proc/${target.pid}/task`)) {
      let thread
      try {
        thread = parsePidStat(vfs.read(`/proc/${target.pid}/task/${tid}/stat`))
      } catch {
        continue // нишка, приключила между list и read
      }
      if (thread.state !== 'D') continue
      let wchan = ''
      try { wchan = vfs.read(`/proc/${target.pid}/task/${tid}/wchan`).trim() } catch { /* без wchan */ }
      blockedThreads.push([Number(tid), thread.comm, wchan])
    }

    const cgroupFile = readOptional(vfs, `/proc/${target.pid}/cgroup`)
    const cgroupPath = cgroupFile ? parseCgroupPath(cgroupFile) : null

    const out = {
      pid: target.pid,
      cpuTicks: [delta(stat.utime, before?.utime), delta(stat.stime, before?.stime)],
      rssPages: stat.rssPages,
      threads: stat.numThreads,
      io: [delta(io.read_bytes ?? 0, before?.io.read_bytes), delta(io.write_bytes ?? 0, before?.io.write_bytes), delta(io.syscw ?? 0, before?.io.syscw)],
      dThreads: blockedThreads,
      cgroup: cgroupPath ? sampleCgroup(vfs, `/sys/fs/cgroup${cgroupPath}`) : null,
    }
    prev = { pid: target.pid, starttime: target.starttime, utime: stat.utime, stime: stat.stime, io }
    return out
  }
}

// Кумулативни стойности - делтите се смятат при анализа.
export function sampleCgroup(vfs, dir) {
  const io = readOptional(vfs, `${dir}/io.pressure`)
  const cpu = readOptional(vfs, `${dir}/cpu.stat`)
  const ioStat = readOptional(vfs, `${dir}/io.stat`)
  const psi = io ? parsePsi(io) : null
  const cpuValues = cpu ? parseKeyValues(cpu) : null
  return {
    ioPsiUs: psi ? [psi.some?.total ?? 0, psi.full?.total ?? 0] : null,
    throttled: cpuValues ? [cpuValues.nr_throttled ?? 0, cpuValues.throttled_usec ?? 0] : null,
    ioStat: ioStat ? parseIoStat(ioStat) : null,
  }
}

// Cgroup-ът на oneshot услугата съществува само докато backup-ът работи.
export function sampleBackup(vfs, dir) {
  const procsText = readOptional(vfs, `${dir}/cgroup.procs`)
  const pids = procsText ? procsText.split('\n').filter(Boolean).map(Number) : []
  if (pids.length === 0) return { active: false }
  const comms = []
  for (const pid of pids.slice(0, 20)) {
    const comm = readOptional(vfs, `/proc/${pid}/comm`)
    if (comm) comms.push(comm.trim())
  }
  return {
    active: true,
    pids: pids.slice(0, 20),
    comms,
    ioMax: readOptional(vfs, `${dir}/io.max`)?.trim() ?? null,
    ...sampleCgroup(vfs, dir),
  }
}

export function createNetSampler(vfs) {
  let prev = {}
  return function sample() {
    // Колекторът е в собствен мрежов namespace; броячите на хоста са през PID 1.
    const snmp = parseNetPairs(vfs.read('/proc/1/net/snmp')).Tcp ?? {}
    const ext = parseNetPairs(readOptional(vfs, '/proc/1/net/netstat') ?? '').TcpExt ?? {}
    const counters = {
      outSegs: snmp.OutSegs, retrans: snmp.RetransSegs, estabResets: snmp.EstabResets, outRsts: snmp.OutRsts,
      listenOverflows: ext.ListenOverflows, listenDrops: ext.ListenDrops, timeouts: ext.TCPTimeouts,
    }
    const out = { established: snmp.CurrEstab }
    for (const [key, value] of Object.entries(counters)) out[key] = delta(value ?? 0, prev[key])
    prev = Object.fromEntries(Object.entries(counters).map(([k, v]) => [k, v ?? 0]))
    return out
  }
}

// Кой процес колко CPU и запис е направил. Само comm - без аргументи.
export function createProcScanner(vfs, chunk) {
  let queue = []
  let current = new Map()
  let previous = new Map()
  let latest = null
  let scanning = false

  return {
    begin() {
      if (scanning) return
      queue = listPids(vfs)
      current = new Map()
      scanning = true
    },
    // -> резултат, когато обхождането приключи; иначе null
    step() {
      if (!scanning) return null
      for (let i = 0; i < chunk && queue.length; i += 1) {
        const pid = queue.pop()
        try {
          const stat = parsePidStat(vfs.read(`/proc/${pid}/stat`))
          let write = 0
          let read = 0
          try {
            const io = parseKeyValues(vfs.read(`/proc/${pid}/io`))
            write = io.write_bytes ?? 0
            read = io.read_bytes ?? 0
          } catch { /* без права или изчезнал */ }
          current.set(`${pid}:${stat.starttime}`, { pid, comm: stat.comm, cpu: stat.utime + stat.stime, write, read })
        } catch { /* процесът е приключил */ }
      }
      if (queue.length) return null
      scanning = false
      const rows = []
      for (const [key, row] of current) {
        const before = previous.get(key)
        if (before) rows.push([row.pid, row.comm, row.cpu - before.cpu, row.write - before.write, row.read - before.read])
      }
      const top = (index) => rows.filter((r) => r[index] > 0).sort((a, b) => b[index] - a[index]).slice(0, 6)
      previous = current
      latest = { byCpu: top(2), byWrite: top(3), byRead: top(4) }
      return latest
    },
    latest: () => latest,
  }
}

export function collectHostInfo(vfs) {
  const optional = (path) => {
    try { return vfs.read(path).trim() } catch { return null }
  }
  let devices = []
  try { devices = vfs.list('/sys/block') } catch { /* без /sys/block */ }
  const schedulers = {}
  for (const device of devices) {
    const value = optional(`/sys/block/${device}/queue/scheduler`)
    if (value) schedulers[device] = value
  }
  const dirty = {}
  for (const key of ['dirty_ratio', 'dirty_background_ratio', 'dirty_bytes', 'dirty_background_bytes', 'dirty_expire_centisecs', 'dirty_writeback_centisecs']) {
    dirty[key] = optional(`/proc/sys/vm/${key}`)
  }
  // /proc/1/mounts = изгледът на хоста, не read-only изгледът на sandbox-а.
  const mounts = (optional('/proc/1/mounts') ?? '').split('\n')
    .filter((line) => / (ext4|xfs|btrfs) /.test(line))
    .map((line) => line.split(' ').slice(0, 4).join(' '))
  return {
    kernel: optional('/proc/sys/kernel/osrelease'),
    cpus: parseSystemStat(vfs.read('/proc/stat')).cores.length,
    schedulers,
    dirty,
    mounts,
  }
}
