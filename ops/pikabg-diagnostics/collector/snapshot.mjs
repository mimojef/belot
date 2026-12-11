// Еднократна подробна снимка по време на блокиране. Ограничена по време, брой и размер.
// Редът е по важност: ако времето свърши, главната нишка вече е записана.

import { parsePidStat } from './parse.mjs'
import { listPids } from './target.mjs'
import { LIMITS } from './config.mjs'

export function createSnapshotter({ vfs, clock, limits = LIMITS }) {
  // null = stack се чете; иначе кодът на грешката от проверката.
  let stackError = null

  function readStack(path) {
    if (stackError) return null
    try {
      return vfs.read(path).split('\n').filter(Boolean).slice(0, limits.stackMaxLines)
        .map((line) => line.replace(/^\[<[^>]*>\]\s*/, ''))
    } catch {
      return null
    }
  }

  function describe(base, { withStack }) {
    let stat
    try {
      stat = parsePidStat(vfs.read(`${base}/stat`))
    } catch {
      return null
    }
    let wchan = ''
    try { wchan = vfs.read(`${base}/wchan`).trim() } catch { /* без wchan */ }
    const task = { tid: stat.pid, comm: stat.comm, state: stat.state, wchan }
    // Работеща нишка не се обхожда: стекът ѝ се мени под ръцете на unwinder-а.
    if (withStack) task.stack = stat.state === 'R' ? null : readStack(`${base}/stack`)
    return task
  }

  return {
    stackError: () => stackError,
    // Проверява веднъж дали ядрото дава stack. Останалите показатели не зависят от това.
    probe(target) {
      try {
        vfs.read(`/proc/${target.pid}/task/${target.pid}/stack`)
        stackError = null
      } catch (error) {
        stackError = error.code ?? 'UNKNOWN'
      }
      return stackError
    },
    take({ target, backup }) {
      const started = clock.now()
      const result = { main: null, nodeThreads: [], backupTasks: [], journalThreads: [], blockedTasks: [], truncated: false }
      let tasks = 0
      const room = () => {
        if (tasks >= limits.snapshotMaxTasks || clock.now() - started > limits.snapshotTimeBudgetMs) {
          result.truncated = true
          return false
        }
        return true
      }
      const add = (list, task) => {
        if (task) {
          list.push(task)
          tasks += 1
        }
      }

      if (target) {
        result.main = describe(`/proc/${target.pid}/task/${target.pid}`, { withStack: true })
        let tids = []
        try { tids = vfs.list(`/proc/${target.pid}/task`) } catch { /* процесът е приключил */ }
        for (const tid of tids) {
          if (Number(tid) === target.pid || !room()) continue
          const base = `/proc/${target.pid}/task/${tid}`
          const brief = describe(base, { withStack: false })
          if (brief && brief.state === 'D') add(result.nodeThreads, describe(base, { withStack: true }))
        }
      }

      for (const pid of backup?.pids ?? []) {
        if (!room()) break
        add(result.backupTasks, describe(`/proc/${pid}`, { withStack: true }))
      }

      const seen = new Set([target?.pid, ...(backup?.pids ?? [])])
      let pids = []
      try { pids = listPids(vfs) } catch { /* няма /proc */ }
      for (const pid of pids) {
        if (seen.has(pid)) continue
        if (!room()) break
        let stat
        try { stat = parsePidStat(vfs.read(`/proc/${pid}/stat`)) } catch { continue }
        const journal = stat.comm.startsWith('jbd2/')
        if (!journal && stat.state !== 'D') continue
        add(journal ? result.journalThreads : result.blockedTasks, describe(`/proc/${pid}`, { withStack: true }))
      }

      if (stackError) result.stackUnavailable = stackError
      result.tookMs = Math.round(clock.now() - started)
      return result
    },
  }
}

export function fitToSize(record, maxBytes) {
  const lists = ['blockedTasks', 'nodeThreads', 'backupTasks', 'journalThreads']
  let size = JSON.stringify(record).length
  for (const key of lists) {
    while (size > maxBytes && record.snapshot[key].length) {
      record.snapshot[key].pop()
      record.snapshot.truncated = true
      size = JSON.stringify(record).length
    }
  }
  return record
}
