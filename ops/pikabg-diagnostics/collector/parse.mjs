// Чисти парсери за /proc и /sys. Без достъп до файлове.

export function parsePidStat(text) {
  const open = text.indexOf('(')
  const close = text.lastIndexOf(')')
  if (open < 0 || close < open) throw new Error('bad stat line')
  const rest = text.slice(close + 2).split(' ')
  return {
    pid: Number(text.slice(0, open).trim()),
    comm: text.slice(open + 1, close),
    state: rest[0],
    ppid: Number(rest[1]),
    utime: Number(rest[11]),
    stime: Number(rest[12]),
    numThreads: Number(rest[17]),
    starttime: Number(rest[19]),
    rssPages: Number(rest[21]),
  }
}

export function parseSystemStat(text) {
  const out = { cpu: null, cores: [], ctxt: 0, running: 0, blocked: 0 }
  for (const line of text.split('\n')) {
    const parts = line.split(/\s+/)
    if (parts[0] === 'cpu') out.cpu = parts.slice(1, 9).map(Number)
    else if (/^cpu\d+$/.test(parts[0])) out.cores.push(parts.slice(1, 9).map(Number))
    else if (parts[0] === 'ctxt') out.ctxt = Number(parts[1])
    else if (parts[0] === 'procs_running') out.running = Number(parts[1])
    else if (parts[0] === 'procs_blocked') out.blocked = Number(parts[1])
  }
  return out
}

export function parsePsi(text) {
  const out = {}
  for (const line of text.split('\n')) {
    const match = /^(some|full) avg10=([\d.]+) .*total=(\d+)/.exec(line)
    if (match) out[match[1]] = { avg10: Number(match[2]), total: Number(match[3]) }
  }
  return out
}

// "Key: 12 kB" (meminfo, status, io) и "key 12" (vmstat, cpu.stat, memory.stat)
export function parseKeyValues(text) {
  const out = {}
  for (const line of text.split('\n')) {
    const match = /^([^\s:]+):?\s+(\d+)/.exec(line)
    if (match) out[match[1]] = Number(match[2])
  }
  return out
}

const DISK_NAME = /^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|dm-\d+)$/

export const DISK_COLUMNS = Object.freeze([
  'reads', 'sectorsRead', 'msRead', 'writes', 'sectorsWritten', 'msWrite', 'inFlight', 'msIo', 'flushes', 'msFlush',
])

export function parseDiskstats(text) {
  const out = {}
  for (const line of text.split('\n')) {
    const p = line.trim().split(/\s+/)
    if (p.length < 14 || !DISK_NAME.test(p[2])) continue
    out[p[2]] = [p[3], p[5], p[6], p[7], p[9], p[10], p[11], p[12], p[18] ?? 0, p[19] ?? 0].map(Number)
  }
  return out
}

// /proc/net/snmp и /proc/net/netstat: двойки ред с имена + ред със стойности.
export function parseNetPairs(text) {
  const out = {}
  const lines = text.split('\n').filter(Boolean)
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const names = lines[i].split(/\s+/)
    const values = lines[i + 1].split(/\s+/)
    if (names[0] !== values[0]) continue
    const group = names[0].replace(':', '')
    out[group] = {}
    for (let k = 1; k < names.length; k += 1) out[group][names[k]] = Number(values[k])
  }
  return out
}

export function parseCgroupPath(text) {
  const line = text.split('\n').find((l) => l.startsWith('0::'))
  return line ? line.slice(3).trim() : null
}

export function parseIoStat(text) {
  const out = {}
  for (const line of text.split('\n')) {
    const [device, ...pairs] = line.trim().split(/\s+/)
    if (!device) continue
    const values = Object.fromEntries(pairs.map((pair) => pair.split('=')))
    out[device] = [Number(values.rbytes ?? 0), Number(values.wbytes ?? 0), Number(values.rios ?? 0), Number(values.wios ?? 0)]
  }
  return out
}
