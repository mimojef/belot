// Разпознаване на действителния игрови Node.js процес (не npm обвивката, не PM2).
//
// Не се чете cmdline/environ: (1) там може да има тайни; (2) четенето им взима
// mmap_lock на наблюдавания процес. Използват се само exe, cwd, comm и ppid.

import { parsePidStat } from './parse.mjs'

const MAX_ANCESTORS = 8

export function listPids(vfs) {
  return vfs.list('/proc').filter((name) => /^\d+$/.test(name)).map(Number)
}

function readStat(vfs, pid) {
  try {
    return parsePidStat(vfs.read(`/proc/${pid}/stat`))
  } catch {
    return null
  }
}

function safeLink(vfs, path) {
  try {
    return vfs.link(path).replace(/ \(deleted\)$/, '')
  } catch {
    return null
  }
}

function ancestorsOf(vfs, stat) {
  const chain = []
  let current = stat
  for (let i = 0; i < MAX_ANCESTORS && current && current.ppid > 1; i += 1) {
    current = readStat(vfs, current.ppid)
    if (current) chain.push({ pid: current.pid, comm: current.comm })
  }
  return chain
}

export function findCandidates(vfs, { targetCwd, selfPid }) {
  const candidates = []
  for (const pid of listPids(vfs)) {
    if (pid === selfPid) continue
    const exe = safeLink(vfs, `/proc/${pid}/exe`)
    if (!exe || !/(^|\/)node(js)?$/.test(exe)) continue
    if (safeLink(vfs, `/proc/${pid}/cwd`) !== targetCwd) continue
    const stat = readStat(vfs, pid)
    if (!stat || /^(npm|PM2)/.test(stat.comm)) continue
    const ancestors = ancestorsOf(vfs, stat)
    candidates.push({
      pid,
      comm: stat.comm,
      starttime: stat.starttime,
      threads: stat.numThreads,
      ancestors,
      underPm2: ancestors.some((a) => a.comm.startsWith('PM2')),
    })
  }
  return candidates
}

export function selectTarget(candidates) {
  const underPm2 = candidates.filter((c) => c.underPm2)
  if (underPm2.length === 0) {
    return candidates.length === 1 ? { ...candidates[0], match: 'fallback-single' } : null
  }
  // Дъщерен node процес на самия сървър не е целта: взима се най-горният.
  const ids = new Set(underPm2.map((c) => c.pid))
  const top = underPm2.filter((c) => !c.ancestors.some((a) => ids.has(a.pid)))
  top.sort((a, b) => b.starttime - a.starttime)
  return { ...top[0], match: top.length === 1 ? 'pm2' : 'pm2-ambiguous-newest' }
}

export function discoverTarget(vfs, options) {
  return selectTarget(findCandidates(vfs, options))
}

// Същият PID със същия starttime = същият процес (защита при преизползван PID).
export function isSameProcess(vfs, target) {
  const stat = readStat(vfs, target.pid)
  return stat !== null && stat.starttime === target.starttime && stat.state !== 'Z' && stat.state !== 'X'
}
