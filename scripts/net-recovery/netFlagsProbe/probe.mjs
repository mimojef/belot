// net-recovery (G2, предпоставка 2): проба на fs.watch/inotify върху ИСТИНСКИЯ модул `netFlags` (server/src/diagnostics/netFlags.ts, компилиран).
// ПИШЕ САМО във временна директория (по подразбиране в os.tmpdir()). Не чете и не пише production файлове, не рестартира нищо, не слуша на портове.
// Пуска се с node-а на сървъра:  node probe.mjs [--base=<директория за пробата>] [--prod-dir=<път на database/diagnostics — само за сравнение на файловата система>]
import * as fsAll from 'node:fs'
import { mkdtempSync, writeFileSync, renameSync, rmSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
const statfsSync = fsAll.statfsSync // липсва в стар node — пробата не бива да се провали заради информативния ред
import { tmpdir, release, platform, arch } from 'node:os'
import { join } from 'node:path'
import { createNetFlagsService } from './diagnostics/netFlags.js'

const arg = (name) => { const found = process.argv.find((value) => value.startsWith(`--${name}=`)); return found === undefined ? null : found.slice(name.length + 3) }
const FS_NAMES = new Map([[0xef53, 'ext2/3/4'], [0x58465342, 'xfs'], [0x01021994, 'tmpfs'], [0x794c7630, 'overlayfs'], [0x9123683e, 'btrfs'], [0x6969, 'nfs'], [0x65735546, 'fuse'], [0x2fc12fc1, 'zfs']])
const fsOf = (path) => { if (typeof statfsSync !== 'function') return 'n/a (node без statfsSync)'; try { const stats = statfsSync(path); return `${FS_NAMES.get(stats.type) ?? 'type=0x' + stats.type.toString(16)}` } catch (error) { return `недостъпна (${error.code ?? error.message})` } }
const readNumber = (path) => { try { return readFileSync(path, 'utf8').trim() } catch { return 'n/a' } }

const base = mkdtempSync(join(arg('base') ?? tmpdir(), 'nf-probe-'))
const dir = join(base, 'diagnostics')
mkdirSync(dir)
console.log(`node ${process.version} · ${platform()} ${arch()} · ядро ${release()}`)
console.log(`inotify: max_user_instances=${readNumber('/proc/sys/fs/inotify/max_user_instances')} max_user_watches=${readNumber('/proc/sys/fs/inotify/max_user_watches')} max_queued_events=${readNumber('/proc/sys/fs/inotify/max_queued_events')}`)
console.log(`файлова система на пробата: ${fsOf(base)}   (${base})`)
const prod = arg('prod-dir')
if (prod !== null) console.log(`файлова система на production директорията: ${fsOf(prod)}   (съществува: ${existsSync(prod)})   — ако е различна от горната, пусни пробата и с --base=<директория на същата файлова система>`)

const now = () => Number(process.hrtime.bigint() / 1_000_000n)
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const lines = []
const changes = []
const service = createNetFlagsService({ dir, write: (line) => lines.push(line), onChange: (state) => changes.push({ at: now(), rev: state.rev, flags: state.flags }) })
const atomic = (flags) => { const tmp = join(dir, 'net-flags.json.tmp'); writeFileSync(tmp, JSON.stringify({ v: 1, flags })); renameSync(tmp, join(dir, 'net-flags.json')) }
const report = (label, startedAt, before) => {
  const hit = changes.length > before ? changes[changes.length - 1] : null
  console.log(`${label}: ${hit === null ? 'НЯМА СЪБИТИЕ' : `${hit.at - startedAt} ms, flags=${JSON.stringify(hit.flags)}`}`)
  return hit === null ? null : hit.at - startedAt
}
let verdict = []
try {
  await service.start()
  console.log(`start: наблюдение отворено = ${service.getStats().watching}`)
  let t = now(), n = changes.length; atomic({ ludoCtx: 5 }); await wait(1500)
  const a1 = report('(а) атомична замяна (mv) #1', t, n)
  t = now(); n = changes.length; atomic({ ludoCtx: 5, telemetry: 100 }); await wait(1500)
  const a2 = report('(а) атомична замяна (mv) #2', t, n)
  t = now(); n = changes.length; atomic({ ludoCtx: 5, telemetry: 100 }); await wait(1500)
  console.log(`(а) същото съдържание: ${changes.length === n ? 'няма нов rev (очаквано)' : 'НЕОЧАКВАН нов rev'}`)
  rmSync(dir, { recursive: true, force: true }); await wait(800)
  mkdirSync(dir); t = now(); n = changes.length; atomic({ ludoCtx: 25 }); await wait(1500)
  const c1 = report('(в) директорията е изтрита и създадена наново', t, n)
  let c2 = null
  if (c1 === null) { // мълчалив watcher → предпазното препрочитане при нова връзка (най-много веднъж на 30 s)
    await wait(30_500); t = now(); n = changes.length; service.noteConnected(); await wait(800)
    c2 = report('(в) резервен път: noteConnected() след 30 s', t, n)
  }
  console.log(`stats: ${JSON.stringify(service.getStats())}`)
  console.log('[net-flags] редове:\n  ' + (lines.join('\n  ') || '(няма)'))
  verdict = [
    ['(а) атомична замяна #1 < 1000 ms', a1 !== null && a1 < 1000],
    ['(а) атомична замяна #2 < 1000 ms', a2 !== null && a2 < 1000],
    ['(в) след изтрита/създадена директория промяната се засича (директно или през noteConnected)', c1 !== null || c2 !== null],
  ]
} finally {
  service.stop()
  rmSync(base, { recursive: true, force: true })
}
console.log('\nРЕЗУЛТАТ:')
for (const [label, ok] of verdict) console.log(`  ${ok ? 'OK ' : 'ВНИМАНИЕ'}  ${label}`)
console.log(`  (почистено: ${base} е изтрита)`)
process.exit(verdict.every(([, ok]) => ok) ? 0 : 1)
