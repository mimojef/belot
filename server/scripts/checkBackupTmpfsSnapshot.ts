/**
 * checkBackupTmpfsSnapshot.ts — Етап 1: DB snapshot на почасовия backup в tmpfs.
 *
 * Пуска ИСТИНСКИЯ ops/pikabg-backup/scripts/pikabg-db-backup (и pikabg-restore)
 * срещу временна „жива“ база. Само най-важните сценарии:
 *
 *   [1] Успешен backup в tmpfs режим + възстановяване от него
 *   [2] Fallback към дисков режим при недостатъчни ресурси / принудителен disk
 *   [3] Безопасно поведение при неуспешен backup (нищо не остава, стари backup-и
 *       непокътнати) + останка от убит процес се чисти
 *
 * Инструменти: zstd/sqlite3/flock/ionice липсват на Windows dev машината
 * (виж ops/pikabg-backup/README.md „Test methodology“) — ползват се временни
 * stub-ове САМО за този тест. Bash логиката на скрипта е истинската.
 * Реален tmpfs не може да се провери локално: `stat -f -c %T` се подменя със stub
 * (PIKABG_TEST_FSTYPE), а meminfo/cgroup се подават като файлове. Реалният tmpfs
 * (/dev/shm) се проверява контролирано на VPS — виж README.
 *
 * Пускане: cd server && npx tsx scripts/checkBackupTmpfsSnapshot.ts
 */

import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'

const SERVER_ROOT = join(import.meta.dirname, '..')
const OPS_SCRIPTS = join(SERVER_ROOT, '..', 'ops', 'pikabg-backup', 'scripts')

let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed++
    console.log(`  PASS  ${label}`)
  } else {
    failed++
    console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2500)}`}`)
  }
}

/** Път за bash (Git Bash на Windows приема /c/... форма). */
function sh(p: string): string {
  if (process.platform !== 'win32') return p
  return p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`)
}
/** Нормализиран вид за сравнение на пътища от различен произход. */
function norm(p: string): string {
  return p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, d: string) => `/${d}`).toLowerCase()
}

/** Като norm(), но за низ с пътища навсякъде (напр. ред от лога). */
function normAll(p: string): string {
  return p.split(String.fromCharCode(92)).join('/').replace(/\b([A-Za-z]):\//g, (_m, d: string) => `/${d}/`).toLowerCase()
}

function bashExecutable(): string {
  if (process.platform !== 'win32') return 'bash'
  for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']) {
    if (existsSync(candidate)) return candidate
  }
  return 'bash'
}

function writeStubs(binDir: string): void {
  mkdirSync(binDir, { recursive: true })
  const zstdStub = join(binDir, 'zstd-stub.cjs')
  writeFileSync(zstdStub, `
const fs = require('fs')
const args = process.argv.slice(2)
if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, 'ZSTD ' + args.join(' ') + '\\n')
let out = null
const positional = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-o') { out = args[++i]; continue }
  if (args[i].startsWith('-')) continue
  positional.push(args[i])
}
const flags = args.filter((a) => a.startsWith('-'))
if (flags.includes('-t')) { for (const p of positional) fs.accessSync(p, fs.constants.R_OK); process.exit(0) }
if (flags.includes('-dc') || (flags.includes('-d') && flags.includes('-c'))) { process.stdout.write(fs.readFileSync(positional[0])); process.exit(0) }
const data = positional.length > 0 ? fs.readFileSync(positional[0]) : fs.readFileSync(0)
fs.writeFileSync(out, data)
`)
  const sqliteStub = join(binDir, 'sqlite3-stub.cjs')
  writeFileSync(sqliteStub, `
const fs = require('fs')
const { DatabaseSync } = require('node:sqlite')
const args = process.argv.slice(2)
const readOnly = args.includes('-readonly')
const positional = args.filter((a) => !a.startsWith('-'))
let sql = positional[1] ?? fs.readFileSync(0, 'utf8')
if (process.platform === 'win32') sql = sql.replace(/'\\/([a-zA-Z])\\//g, (_m, d) => "'" + d.toUpperCase() + ':/')
const log = (line) => { if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, line + '\\n') }
const vacuum = /VACUUM INTO '([^']+)'/.exec(sql)
if (vacuum) {
  log('VACUUM ' + vacuum[1] + ' SQLITE_TMPDIR=' + (process.env.SQLITE_TMPDIR || ''))
  const target = vacuum[1]
  const failAll = process.env.STUB_SQLITE_FAIL_ALL === '1'
  const failPath = process.env.STUB_SQLITE_FAIL_PATH_CONTAINS
  if (failAll || (failPath && target.includes(failPath))) {
    fs.writeFileSync(target, 'partial') // както при ENOSPC/прекъсване: остава частичен файл
    process.stderr.write('Error: simulated snapshot failure\\n')
    process.exit(1)
  }
}
const db = new DatabaseSync(positional[0], { readOnly })
if (/^\\s*PRAGMA\\s+(integrity_check|foreign_key_check)/i.test(sql)) {
  if (process.env.STUB_INTEGRITY_BAD === '1' && /integrity_check/i.test(sql)) {
    process.stdout.write('*** in database main ***\\n')
  } else {
    for (const row of db.prepare(sql).all()) process.stdout.write(Object.values(row).join('|') + '\\n')
  }
} else {
  db.exec(sql)
}
db.close()
`)
  const nodeWin = process.execPath
  const wrap = (name: string, stub: string) => {
    writeFileSync(join(binDir, name), `#!/usr/bin/env bash\nexec "${sh(nodeWin)}" "${sh(stub)}" "$@"\n`)
    chmodSync(join(binDir, name), 0o755)
    writeFileSync(join(binDir, `${name}.cmd`), `@"${nodeWin}" "${stub}" %*\r\n`)
  }
  wrap('zstd', zstdStub)
  wrap('sqlite3', sqliteStub)
  writeFileSync(join(binDir, 'flock'), '#!/usr/bin/env bash\nexit 0\n')
  writeFileSync(join(binDir, 'ionice'), '#!/usr/bin/env bash\nwhile [[ "$1" == -* ]]; do shift; done\nexec "$@"\n')
  // `stat -f -c %T <dir>` (тип на файловата система) се подава от теста; всичко друго — истинският stat.
  writeFileSync(join(binDir, 'stat'), '#!/usr/bin/env bash\nif [ "$1" = "-f" ]; then echo "${PIKABG_TEST_FSTYPE:-tmpfs}"; exit 0; fi\nif [ "$1" = "-c" ] && [ "$2" = "%u" ] && [ -n "${PIKABG_TEST_FOREIGN_UID:-}" ]; then echo "$PIKABG_TEST_FOREIGN_UID"; exit 0; fi\nexec /usr/bin/stat "$@"\n')
  for (const n of ['flock', 'ionice', 'stat']) chmodSync(join(binDir, n), 0o755)
}

function copyScriptLf(name: string, destDir: string): string {
  const dest = join(destDir, name)
  writeFileSync(dest, readFileSync(join(OPS_SCRIPTS, name), 'utf8').replace(/\r\n/g, '\n'))
  chmodSync(dest, 0o755)
  return dest
}

function runBash(script: string, args: string[], env: Record<string, string>, binDir: string): { code: number | null; out: string } {
  const pathSep = process.platform === 'win32' ? ';' : ':'
  const r = spawnSync(bashExecutable(), [sh(script), ...args], {
    env: { ...process.env, ...env, PATH: `${binDir}${pathSep}${process.env.PATH ?? ''}` },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

function sha(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** Съдържание на директория: име → sha256 (за „нищо не е пипано“). */
function snapshotDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of readdirSync(dir)) out[name] = sha(join(dir, name))
  return out
}

function readRows(dbFile: string): { profiles: number; coins: number } {
  const db = new DatabaseSync(dbFile, { readOnly: true })
  const profiles = (db.prepare('SELECT COUNT(*) AS n FROM profiles').get() as { n: number }).n
  const coins = (db.prepare('SELECT SUM(yellow_coins_balance) AS s FROM profile_wallets').get() as { s: number }).s
  db.close()
  return { profiles, coins }
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'backup-tmpfs-'))
  try {
    const binDir = join(root, 'bin')
    writeStubs(binDir)
    const opsDir = join(root, 'ops')
    mkdirSync(opsDir)
    const backupScript = copyScriptLf('pikabg-db-backup', opsDir)
    const restoreScript = copyScriptLf('pikabg-restore', opsDir)
    copyScriptLf('pikabg-backup-verify-consistency.mjs', opsDir)

    // ── „Жива“ база + uploads ───────────────────────────────────────────────
    const live = join(root, 'live')
    mkdirSync(join(live, 'uploads', 'avatars'), { recursive: true })
    writeFileSync(join(live, 'uploads', 'avatars', 'keep.txt'), 'avatar')
    const liveDb = join(live, 'belot-v2.sqlite')
    {
      const db = new DatabaseSync(liveDb)
      db.exec('PRAGMA journal_mode = WAL;')
      db.exec(`CREATE TABLE profiles (profile_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, avatar_url TEXT, filler TEXT);
               CREATE TABLE profile_wallets (profile_id TEXT PRIMARY KEY, yellow_coins_balance INTEGER NOT NULL);`)
      const insP = db.prepare('INSERT INTO profiles VALUES (?, ?, ?, ?)')
      const insW = db.prepare('INSERT INTO profile_wallets VALUES (?, ?)')
      for (let i = 0; i < 1500; i++) {
        insP.run(`p-${i}`, `Играч ${i}`, i === 0 ? '/uploads/avatars/keep.txt' : null, 'x'.repeat(600))
        insW.run(`p-${i}`, 1000 + i)
      }
      db.close()
    }
    const liveRows = readRows(liveDb)

    // ── Фалшиви meminfo / cgroup (на Windows няма /proc и /sys) ────────────────
    const meminfo = (kb: number) => {
      const f = join(root, `meminfo-${kb}`)
      writeFileSync(f, `MemTotal:       8000000 kB\nMemAvailable:   ${kb} kB\n`)
      return f
    }
    const cgRoot = join(root, 'cg')
    const cgParent = join(cgRoot, 'system.slice')
    const cgChild = join(cgParent, 'pikabg-db-backup.service')
    mkdirSync(cgChild, { recursive: true })
    const setCg = (dir: string, max: string, current: string) => {
      writeFileSync(join(dir, 'memory.max'), `${max}\n`)
      writeFileSync(join(dir, 'memory.high'), 'max\n')
      writeFileSync(join(dir, 'memory.current'), `${current}\n`)
    }
    const resetCg = () => { setCg(cgParent, 'max', '1000'); setCg(cgChild, 'max', '123456') }

    let scenarioNo = 0
    interface Scenario { code: number | null; out: string; backupRoot: string; tmpfsRoot: string; log: string[]; before: Record<string, string> }
    function runScenario(env: Record<string, string>, opts: { precreate?: (backupRoot: string, tmpfsRoot: string) => void; setup?: () => void } = {}): Scenario {
      scenarioNo++
      const dir = join(root, `s${scenarioNo}`)
      const backupRoot = join(dir, 'backups')
      const tmpfsParent = join(dir, 'shm')
      const tmpfsRoot = join(tmpfsParent, 'pikabg-backup')
      mkdirSync(backupRoot, { recursive: true })
      mkdirSync(tmpfsParent, { recursive: true })
      opts.precreate?.(backupRoot, tmpfsRoot)
      const before = snapshotDir(backupRoot)
      const logFile = join(dir, 'stub.log')
      writeFileSync(logFile, '')
      resetCg()
      opts.setup?.()
      const r = runBash(backupScript, [], {
        PIKABG_DB_PATH: sh(liveDb),
        PIKABG_UPLOADS_DIR: sh(join(live, 'uploads')),
        PIKABG_HELD_PAYOUT_JOURNAL_DIR: sh(join(live, 'journal-none')),
        PIKABG_LOCAL_ROOT: sh(backupRoot),
        PIKABG_LOCK_FILE: sh(join(dir, 'backup.lock')),
        PIKABG_BACKUP_LOCAL_ONLY: '1',
        PIKABG_BACKUP_TMPFS_ROOT: sh(tmpfsRoot),
        PIKABG_BACKUP_MEMINFO_FILE: sh(meminfo(8_000_000)),
        PIKABG_BACKUP_CGROUP_ROOT: sh(cgRoot),
        PIKABG_BACKUP_CGROUP_DIR: sh(cgChild),
        STUB_LOG: logFile,
        ...env,
      }, binDir)
      const log = readFileSync(logFile, 'utf8').split('\n').filter(Boolean)
      return { ...r, backupRoot, tmpfsRoot, log, before }
    }

    const vacuumTargets = (s: Scenario) => s.log.filter((l) => l.startsWith('VACUUM ')).map((l) => norm(l.slice(7).split(' SQLITE_TMPDIR=')[0]!))
    const runDirs = (s: Scenario) => (existsSync(s.tmpfsRoot) ? readdirSync(s.tmpfsRoot).filter((n) => n.startsWith('run.')) : [])
    const newFiles = (s: Scenario) => readdirSync(s.backupRoot).filter((n) => !(n in s.before))
    const finalFile = (s: Scenario, re: RegExp) => readdirSync(s.backupRoot).find((n) => !(n in s.before) && re.test(n))
    const DB_ARCHIVE_RE = /^belot-v2-\d{8}T\d{6}Z\.sqlite\.zst$/
    const noResidue = (s: Scenario) => readdirSync(s.backupRoot).every((n) => !n.includes('.attempt.') && !/\.sqlite$/.test(n))

    // ═══════════════════════════════════════════════════════════════════════
    console.log('\n[1] Успешен backup в tmpfs режим + възстановяване')
    const ok = runScenario({})
    check('backup: SUCCESS (local-only), код 0', ok.code === 0 && ok.out.includes('[backup] SUCCESS (local-only)'), ok.out.slice(-2500))
    check('избран режим tmpfs + метрики в лога', /\[backup\] snapshot_mode=tmpfs dir=\S+run\.\S+ db_bytes=\d+ wal_bytes=\d+ tmpfs_required_bytes=\d+ fstype=tmpfs tmpfs_avail_bytes=\d+ mem_available_bytes=8192000000 mem_reserve_bytes=1610612736 cgroup_headroom=max$/m.test(ok.out), ok.out.slice(0, 2500))
    const okTargets = vacuumTargets(ok)
    check('VACUUM INTO е САМО в tmpfs директорията (не на „диска“)', okTargets.length === 1 && okTargets[0]!.startsWith(norm(ok.tmpfsRoot) + '/run.'), okTargets)
    check('SQLITE_TMPDIR сочи към tmpfs run директорията', ok.log.some((l) => l.startsWith('VACUUM ') && /SQLITE_TMPDIR=\S*run\./.test(l)), ok.log)
    const dbCompress = ok.log.find((l) => l.startsWith('ZSTD ') && /\.sqlite -o \S+\.sqlite\.zst/.test(l.replace(/\\/g, '/')))
    check('компресията чете snapshot-а от tmpfs и пише .zst на диска', !!dbCompress && normAll(dbCompress).includes(norm(ok.tmpfsRoot)), dbCompress)
    check('логове: snapshot_created (секунди/байтове/памет преди-след) + snapshot_released + duration', /snapshot_created mode=tmpfs vacuum_seconds=\d+ snapshot_bytes=\d+ mem_available_before_bytes=\d+ mem_available_after_bytes=\d+/.test(ok.out)
      && /snapshot_released mode=tmpfs mem_available_bytes=\d+/.test(ok.out) && /snapshot_mode=tmpfs duration_seconds=\d+/.test(ok.out), ok.out.slice(-2500))
    check('RAM освободен: няма run.* в tmpfs; на диска няма .sqlite/.attempt остатъци', runDirs(ok).length === 0 && noResidue(ok), { runDirs: runDirs(ok), files: readdirSync(ok.backupRoot) })
    const dbArchive = finalFile(ok, DB_ARCHIVE_RE)
    const uploadsArchive = finalFile(ok, /-uploads\.tar\.zst$/)
    const journalArchive = finalFile(ok, /-held-payout-journal\.tar\.zst$/)
    const manifestFile = finalFile(ok, /\.manifest\.json$/)
    check('всички архиви + .sha256 + манифест са създадени', !!dbArchive && !!uploadsArchive && !!journalArchive && !!manifestFile
      && readdirSync(ok.backupRoot).includes(`${dbArchive}.sha256`) && readdirSync(ok.backupRoot).includes(`${uploadsArchive}.sha256`))
    if (dbArchive) {
      const archived = readRows(join(ok.backupRoot, dbArchive))
      check('архивираната база съвпада с живата (редове + сума на портфейлите)', archived.profiles === liveRows.profiles && archived.coins === liveRows.coins, { archived, liveRows })
    }

    const target = join(root, 'restore-target')
    const restore = runBash(restoreScript, [
      '--db-archive', sh(join(ok.backupRoot, dbArchive ?? 'missing')),
      '--uploads-archive', sh(join(ok.backupRoot, uploadsArchive ?? 'missing')),
      '--journal-archive', sh(join(ok.backupRoot, journalArchive ?? 'missing')),
      '--target-dir', sh(target),
    ], {}, binDir)
    check('restore от tmpfs-backup: SUCCESS, integrity + consistency ok', restore.code === 0 && restore.out.includes('[restore] SUCCESS')
      && restore.out.includes('db_integrity_check=ok') && restore.out.includes('consistency=ok'), restore.out.slice(-2500))
    if (restore.code === 0) {
      const restored = readRows(join(target, 'belot-v2.sqlite'))
      check('възстановената база съвпада с живата; uploads файлът е върнат', restored.profiles === liveRows.profiles && restored.coins === liveRows.coins
        && readFileSync(join(target, 'uploads', 'avatars', 'keep.txt'), 'utf8') === 'avatar', { restored, liveRows })
    }

    // ═══════════════════════════════════════════════════════════════════════
    console.log('\n[2] Fallback към дисковия режим (backup пак успява, със същите архиви)')
    const fallbacks: Array<{ name: string; reason: string; env: Record<string, string>; setup?: () => void }> = [
      { name: 'принудителен disk (връщане към стария режим)', reason: 'forced_disk', env: { PIKABG_BACKUP_SNAPSHOT_MODE: 'disk' } },
      { name: 'директорията не е tmpfs', reason: 'not_tmpfs', env: { PIKABG_TEST_FSTYPE: 'ext4' } },
      { name: 'малко налична RAM', reason: 'mem_available', env: { PIKABG_BACKUP_MEMINFO_FILE: sh(meminfo(1_000)) } },
      { name: 'малко място в tmpfs', reason: 'tmpfs_space', env: { PIKABG_BACKUP_TMPFS_MARGIN_MB: '1000000000' } },
      { name: 'memory limit на cgroup (на родителя)', reason: 'cgroup_limit', env: {}, setup: () => setCg(cgParent, '5000000', '1000') },
      { name: 'липсва родителят на tmpfs директорията', reason: 'tmpfs_parent_missing', env: { PIKABG_BACKUP_TMPFS_ROOT: sh(join(root, 'no-such-parent', 'pikabg-backup')) } },
    ]
    for (const fb of fallbacks) {
      const s = runScenario(fb.env, { setup: fb.setup })
      const targets = vacuumTargets(s)
      const arch = finalFile(s, DB_ARCHIVE_RE)
      const rows = arch ? readRows(join(s.backupRoot, arch)) : null
      check(`${fb.name}: SUCCESS, snapshot_mode=disk reason=${fb.reason}`, s.code === 0 && s.out.includes('[backup] SUCCESS (local-only)')
        && s.out.includes(`snapshot_mode=disk reason=${fb.reason}`) && /snapshot_mode=disk duration_seconds=\d+/.test(s.out), s.out.slice(0, 1800))
      check(`${fb.name}: snapshot само на диска (LOCAL_ROOT), без tmpfs run директория`, targets.length === 1 && targets[0]!.startsWith(norm(s.backupRoot) + '/')
        && runDirs(s).length === 0 && !s.out.includes('snapshot_released') && noResidue(s), { targets, runDirs: runDirs(s) })
      check(`${fb.name}: архивът е валиден и съвпада с живата база`, rows !== null && rows.profiles === liveRows.profiles && rows.coins === liveRows.coins, rows)
    }

    // ═══════════════════════════════════════════════════════════════════════
    console.log('\n[3] Безопасно поведение при неуспешен backup')
    const seedPrevious = (backupRoot: string) => {
      // „Предишен успешен backup“ — не трябва да бъде пипнат при неуспех.
      for (const n of ['belot-v2-20200101T000000Z.sqlite.zst', 'belot-v2-20200101T000000Z-uploads.tar.zst', 'belot-v2-20200101T000000Z.manifest.json']) {
        writeFileSync(join(backupRoot, n), `previous-backup:${n}`)
      }
    }

    const failAll = runScenario({ STUB_SQLITE_FAIL_ALL: '1' }, { precreate: seedPrevious })
    check('snapshot неуспешен и в tmpfs, и на диска → ненулев код + ясна грешка', failAll.code !== 0 && failAll.out.includes('snapshot_mode=tmpfs')
      && failAll.out.includes('reason=tmpfs_snapshot_failed') && failAll.out.includes('ERROR: SQLite snapshot failed (tmpfs, then disk)')
      && !failAll.out.includes('[backup] SUCCESS'), failAll.out.slice(-2000))
    check('опитите: първо в tmpfs, после на диска (точно 2)', vacuumTargets(failAll).length === 2, vacuumTargets(failAll))
    check('нищо не остава: няма run.*, .attempt, .sqlite; новите файлове = 0', runDirs(failAll).length === 0 && noResidue(failAll) && newFiles(failAll).length === 0, { runDirs: runDirs(failAll), files: readdirSync(failAll.backupRoot) })
    check('предишният backup е непокътнат (име + sha256)', JSON.stringify(snapshotDir(failAll.backupRoot)) === JSON.stringify(failAll.before))

    const badIntegrity = runScenario({ STUB_INTEGRITY_BAD: '1' }, { precreate: seedPrevious })
    check('integrity_check на tmpfs snapshot-а ≠ ok → backup се отказва', badIntegrity.code !== 0 && badIntegrity.out.includes('ERROR: integrity_check=') && !badIntegrity.out.includes('[backup] SUCCESS'), badIntegrity.out.slice(-1500))
    check('при integrity грешка: RAM освободен, предишният backup непокътнат', runDirs(badIntegrity).length === 0 && noResidue(badIntegrity)
      && JSON.stringify(snapshotDir(badIntegrity.backupRoot)) === JSON.stringify(badIntegrity.before))

    const tmpfsOnlyFail = runScenario({ STUB_SQLITE_FAIL_PATH_CONTAINS: 'run.' }, { precreate: seedPrevious })
    const tfTargets = vacuumTargets(tmpfsOnlyFail)
    check('грешка само в tmpfs (напр. ENOSPC) → един опит на диска и SUCCESS', tmpfsOnlyFail.code === 0 && tmpfsOnlyFail.out.includes('reason=tmpfs_snapshot_failed')
      && tmpfsOnlyFail.out.includes('[backup] SUCCESS (local-only)') && /snapshot_mode=disk duration_seconds=\d+/.test(tmpfsOnlyFail.out), tmpfsOnlyFail.out.slice(-2000))
    check('опитите: tmpfs (неуспешен) → LOCAL_ROOT; tmpfs run директорията е освободена', tfTargets.length === 2 && tfTargets[0]!.includes('/run.')
      && tfTargets[1]!.startsWith(norm(tmpfsOnlyFail.backupRoot) + '/') && runDirs(tmpfsOnlyFail).length === 0 && noResidue(tmpfsOnlyFail), { tfTargets })
    const tfArchive = finalFile(tmpfsOnlyFail, DB_ARCHIVE_RE)
    check('архивът след fallback е валиден; предишният backup е непокътнат', !!tfArchive && readRows(join(tmpfsOnlyFail.backupRoot, tfArchive)).coins === liveRows.coins
      && Object.entries(tmpfsOnlyFail.before).every(([n, h]) => sha(join(tmpfsOnlyFail.backupRoot, n)) === h))

    const stale = runScenario({}, {
      precreate: (_backupRoot, tmpfsRoot) => {
        // Останка от убит (SIGKILL/OOM) backup + чужд файл, който не бива да се пипа.
        mkdirSync(join(tmpfsRoot, 'run.stale1'), { recursive: true })
        writeFileSync(join(tmpfsRoot, 'run.stale1', 'old.sqlite.attempt.1'), 'x'.repeat(1000))
        writeFileSync(join(tmpfsRoot, 'keep.txt'), 'not-ours')
      },
    })
    check('останка от убит процес (run.*) се чисти при следващия старт; чужд файл остава', stale.code === 0 && !existsSync(join(stale.tmpfsRoot, 'run.stale1'))
      && readFileSync(join(stale.tmpfsRoot, 'keep.txt'), 'utf8') === 'not-ours' && runDirs(stale).length === 0 && stale.out.includes('snapshot_mode=tmpfs'), stale.out.slice(0, 1200))

    // ── tmpfs_dir_insecure: symlink и чужда собственост на родителската директория ──
    console.log('\n[4] tmpfs_dir_insecure — незащитена родителска директория → дисков режим, нищо не се пипа')
    const seedForeign = (dir: string) => {
      mkdirSync(join(dir, 'run.victim'), { recursive: true })
      writeFileSync(join(dir, 'run.victim', 'x'), 'victim')
      writeFileSync(join(dir, 'keep.txt'), 'not-ours')
    }
    const insecureCases: Array<{ name: string; env: Record<string, string>; precreate: (backupRoot: string, tmpfsRoot: string) => void; foreignDir: (s: Scenario) => string }> = [
      {
        name: 'symlink към друга директория',
        env: {},
        precreate: (_b, tmpfsRoot) => {
          const foreign = join(tmpfsRoot + '-foreign-target')
          seedForeign(foreign)
          symlinkSync(foreign, tmpfsRoot, process.platform === 'win32' ? 'junction' : 'dir')
        },
        foreignDir: (s) => s.tmpfsRoot + '-foreign-target',
      },
      {
        name: 'директория с чужда собственост',
        env: { PIKABG_TEST_FOREIGN_UID: '999999' },
        precreate: (_b, tmpfsRoot) => seedForeign(tmpfsRoot),
        foreignDir: (s) => s.tmpfsRoot,
      },
    ]
    for (const c of insecureCases) {
      const s = runScenario(c.env, { precreate: c.precreate })
      const foreign = c.foreignDir(s)
      const targets = vacuumTargets(s)
      check(`${c.name}: backup SUCCESS на диска с reason=tmpfs_dir_insecure`, s.code === 0 && s.out.includes('[backup] SUCCESS (local-only)')
        && s.out.includes('snapshot_mode=disk reason=tmpfs_dir_insecure') && targets.length === 1 && targets[0]!.startsWith(norm(s.backupRoot) + '/') && noResidue(s), s.out.slice(0, 1500))
      check(`${c.name}: чуждата директория е непокътната (без изтриване, без нови run.*)`, readFileSync(join(foreign, 'run.victim', 'x'), 'utf8') === 'victim'
        && readFileSync(join(foreign, 'keep.txt'), 'utf8') === 'not-ours' && readdirSync(foreign).sort().join(',') === 'keep.txt,run.victim', readdirSync(foreign))
    }
    {
      const link = join(root, `s${scenarioNo - 1}`, 'shm', 'pikabg-backup')
      check('symlink-ът остава symlink (не е заменен/изтрит)', lstatSync(link).isSymbolicLink())
    }

    console.log(`\nРезултат: ${passed} PASS, ${failed} FAIL`)
    if (failed > 0) process.exitCode = 1
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

await main()
