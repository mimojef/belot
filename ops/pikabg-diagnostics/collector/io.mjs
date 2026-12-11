// Реалните файлови адаптери. Тестовете подават фалшиви със същия интерфейс.
//
// virtualFs - синхронно четене САМО от /proc и /sys (в паметта на ядрото, не чакат диск).
// diskFs    - всичко по истинска файлова система е асинхронно, за да не спира семплирането.

import fs from 'node:fs'

// Изричен списък на позволеното. /proc съдържа и врати към целия диск и паметта
// на процесите (root/, cwd/, fd/, mem), затова префикс "/proc/" не стига.
const READABLE = [
  /^\/proc\/(\d+|self)\/(stat|comm|wchan|stack|io|cgroup)$/,
  /^\/proc\/\d+\/task\/\d+\/(stat|wchan|stack)$/,
  /^\/proc\/(stat|meminfo|vmstat|diskstats)$/,
  /^\/proc\/pressure\/(io|cpu|memory)$/,
  /^\/proc\/1\/(mounts|net\/snmp|net\/netstat)$/,
  /^\/proc\/self\/(status|mountinfo|net\/dev)$/,
  /^\/proc\/sys\/(kernel\/osrelease|vm\/[a-z_]+)$/,
  /^\/sys\/block\/[^/]+\/queue\/scheduler$/,
  /^\/sys\/fs\/cgroup\/([^/]+\/)*(io\.pressure|io\.stat|io\.max|cpu\.stat|memory\.stat|cgroup\.procs)$/,
]
const LISTABLE = [/^\/proc$/, /^\/proc\/\d+\/task$/, /^\/sys\/block$/]
const LINKS = [/^\/proc\/\d+\/(exe|cwd)$/]

export function isAllowed(path, rules = READABLE) {
  return !path.split('/').includes('..') && rules.some((rule) => rule.test(path))
}

function guard(path, rules) {
  if (!isAllowed(path, rules)) throw new Error(`virtualFs: отказан път: ${path}`)
  return path
}

export const virtualFs = Object.freeze({
  read: (path) => fs.readFileSync(guard(path, READABLE), 'utf8'),
  list: (path) => fs.readdirSync(guard(path, LISTABLE)),
  link: (path) => fs.readlinkSync(guard(path, LINKS)),
})

export const diskFs = Object.freeze({
  stat: (path) => fs.promises.stat(path),
  statfs: (path) => fs.promises.statfs(path),
  readdir: (path) => fs.promises.readdir(path),
  mkdir: (path) => fs.promises.mkdir(path, { recursive: true, mode: 0o700 }),
  appendFile: (path, data) => fs.promises.appendFile(path, data, { mode: 0o600 }),
  writeFile: (path, data) => fs.promises.writeFile(path, data, { mode: 0o600 }),
  rename: (from, to) => fs.promises.rename(from, to),
  unlink: (path) => fs.promises.unlink(path),
})
