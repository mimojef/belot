/**
 * checkFrontendReleaseRetention.ts
 *
 * Целеви тестове за retention на frontend releases
 * (scripts/lib/frontendReleaseRetention.sh, стъпка 9b в
 * scripts/deploy-frontend-production.sh и scripts/frontend-release-retention.sh)
 * върху СИМУЛИРАНА deploy структура във временна директория — никога върху
 * реална production система.
 *
 * Symlink-овете за директории се създават с fs.symlink(..., 'junction'):
 * на Linux това е обикновен symlink, на Windows (Git Bash/MSYS) — junction,
 * който bash третира като symlink (-L, readlink -f) без нужда от права.
 *
 * Употреба (от корена; на Windows — от Git Bash, за да е наличен bash):
 *   node server/node_modules/tsx/dist/cli.mjs scripts/checkFrontendReleaseRetention.ts
 *   ... scripts/checkFrontendReleaseRetention.ts --only=default-mode       (само режима на стъпка 9b; default = apply)
 *   ... scripts/checkFrontendReleaseRetention.ts --only=default-mode+cli   (+ ръчния CLI; default = dry-run)
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PROJECT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const LIB = path.join(PROJECT_ROOT, 'scripts', 'lib', 'frontendReleaseRetention.sh')
const CLI = path.join(PROJECT_ROOT, 'scripts', 'frontend-release-retention.sh')
const WORKER = path.join(PROJECT_ROOT, 'scripts', 'deploy-frontend-production.sh')
const SMART = path.join(PROJECT_ROOT, 'scripts', 'deploy-production.sh')
const BACKEND_WORKER = path.join(PROJECT_ROOT, 'scripts', 'deploy-backend-production.sh')
const IS_WIN = process.platform === 'win32'

let passed = 0
let failed = 0
function check(label: string, fn: () => void): void {
  try {
    fn()
    passed += 1
    console.log(`  PASS  ${label}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
const assert = (condition: unknown, message: string): asserts condition => { if (!condition) throw new Error(message) }

// ─── Пътища към bash формата (MSYS на Windows) ─────────────────────────────
function toBash(p: string): string {
  if (!IS_WIN) return p
  const r = spawnSync('cygpath', ['-u', p], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`cygpath се провали за ${p}: ${r.stderr}`)
  return r.stdout.trim()
}
function linkDir(target: string, linkPath: string): void {
  fs.symlinkSync(target, linkPath, 'junction')
}
function bash(script: string, args: string[], env: Record<string, string> = {}): { code: number; out: string } {
  const r = spawnSync('bash', ['-c', script, ...args], { encoding: 'utf8', env: { ...process.env, ...env } })
  if (r.error) throw r.error
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` }
}

// ─── Фикстура ──────────────────────────────────────────────────────────────
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'frr-check-'))

type Fixture = {
  dir: string
  project: string
  releases: string
  current: string
  stateDir: string
  marker: string
  protectedList: string
  outside: string
  names: string[]
}

function releaseName(i: number): string {
  const d = new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + i * 3_600_000)
  const ts = d.toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return `${ts}-${createHash('sha1').update(String(i)).digest('hex').slice(0, 7)}`
}
const SHA = 'a'.repeat(40)

function writeMarker(f: Fixture, releasePathFs: string | null, opts: { sha?: string; raw?: string } = {}): void {
  if (opts.raw !== undefined) { fs.writeFileSync(f.marker, opts.raw); return }
  fs.writeFileSync(f.marker, `{\n  "gitSha": "${opts.sha ?? SHA}",\n  "deployedAtUtc": "2026-12-04T10:00:00Z",\n  "releasePath": "${releasePathFs === null ? '' : toBash(releasePathFs)}"\n}\n`)
}

function makeFixture(count: number, activeIndex = count - 1): Fixture {
  const dir = fs.mkdtempSync(path.join(BASE, 'fx-'))
  const project = path.join(dir, 'project')
  const releases = path.join(project, 'releases')
  fs.mkdirSync(releases, { recursive: true })
  // Shared assets — вкл. Свара и гласа (не са в sw.js) — никога не се пипат.
  const assets = path.join(project, 'assets')
  fs.mkdirSync(assets)
  for (const a of ['index-AAAAAAAA.js', 'svara-createSvaraLobbyController-BBBBBBBB.js', 'voice-voiceRuntime-CCCCCCCC.js', 'voice-renderVoicePanel-DDDDDDDD.js', 'index-EEEEEEEE.css']) {
    fs.writeFileSync(path.join(assets, a), `/* ${a} */`)
  }
  // Други директории, които НИКОГА не се пипат.
  fs.mkdirSync(path.join(project, 'server', 'database'), { recursive: true })
  fs.writeFileSync(path.join(project, 'server', 'database', 'belot.db'), 'db')
  fs.mkdirSync(path.join(project, 'backups'))
  fs.writeFileSync(path.join(project, 'backups', 'db-2026-12-01.sqlite.zst'), 'backup')
  fs.mkdirSync(path.join(project, 'protected-releases', releaseName(-5)), { recursive: true })
  fs.writeFileSync(path.join(project, 'protected-releases', releaseName(-5), 'index.html'), '<html>protected copy</html>')
  const outside = path.join(dir, 'outside')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'precious.txt'), 'must survive')

  const names: string[] = []
  for (let i = 0; i < count; i++) {
    const name = releaseName(i)
    names.push(name)
    const r = path.join(releases, name)
    fs.mkdirSync(path.join(r, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(r, 'index.html'), `<html>${name}</html>`)
    fs.writeFileSync(path.join(r, 'sw.js'), `self.__WB_MANIFEST=["assets/index-AAAAAAAA.js"]`)
    fs.writeFileSync(path.join(r, 'assets', 'avatar.png'), Buffer.alloc(2048, i % 256))
  }
  const current = path.join(project, 'current')
  linkDir(path.join(releases, names[activeIndex]), current)
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir)
  const f: Fixture = { dir, project, releases, current, stateDir, marker: path.join(stateDir, 'frontend.json'), protectedList: path.join(stateDir, 'frontend-protected-releases'), outside, names }
  writeMarker(f, path.join(releases, names[activeIndex]))
  return f
}

const RUN_LIB = 'set -euo pipefail; rc=0; ( set +e; . "$0"; frr_run "$@" ) || rc=$?; exit $rc'
function runLib(f: Fixture, mode: 'apply' | 'dry-run', extra: string[] = [], over: Partial<Record<'releases' | 'current' | 'marker' | 'project', string>> = {}): { code: number; out: string } {
  return bash(RUN_LIB, [
    toBash(LIB), '--mode', mode,
    '--project-root', toBash(over.project ?? f.project),
    '--releases-dir', toBash(over.releases ?? f.releases),
    '--current-link', toBash(over.current ?? f.current),
    '--marker-file', toBash(over.marker ?? f.marker),
    '--protected-list', toBash(f.protectedList),
    ...extra,
  ])
}
function plan(out: string, kind: 'KEEP' | 'DELETE' | 'PROTECTED' | 'SKIP'): string[] {
  return [...out.matchAll(new RegExp(`\\] ${kind}: (\\S+)`, 'g'))].map((m) => m[1])
}
function releaseEntries(f: Fixture): string[] {
  return fs.readdirSync(f.releases).sort()
}
// Хеш на всичко ИЗВЪН releases/ (assets, server, backups, protected-releases, outside, state).
function snapshotOutside(f: Fixture): string {
  const h = createHash('sha256')
  const walk = (p: string): void => {
    const st = fs.lstatSync(p)
    h.update(`${path.relative(f.dir, p)}|${st.isSymbolicLink() ? 'L' : st.isDirectory() ? 'D' : 'F'}\n`)
    if (st.isSymbolicLink()) return
    if (st.isDirectory()) { for (const c of fs.readdirSync(p).sort()) { if (path.join(p, c) !== f.releases) walk(path.join(p, c)) } }
    else h.update(fs.readFileSync(p))
  }
  walk(f.dir)
  return h.digest('hex')
}
function expectSkipped(label: string, f: Fixture, run: () => { code: number; out: string }, reason: RegExp): void {
  check(label, () => {
    const before = releaseEntries(f)
    const snap = snapshotOutside(f)
    const r = run()
    assert(r.code === 2, `очаквах rc=2 (SKIPPED), получих ${r.code}\n${r.out}`)
    assert(reason.test(r.out), `причината не съвпада с ${reason}:\n${r.out}`)
    assert(JSON.stringify(releaseEntries(f)) === JSON.stringify(before), 'releases/ е променена при SKIPPED')
    assert(snapshotOutside(f) === snap, 'нещо извън releases/ е променено')
  })
}

// ─── Проверка на средата: каноничните пътища съвпадат ──────────────────────
{
  const f = makeFixture(2)
  const r = bash('readlink -f -- "$0"; readlink -f -- "$1"', [toBash(f.current), toBash(path.join(f.releases, f.names[1]))])
  const [a, b] = r.out.trim().split('\n')
  if (a !== b) {
    console.error(`Средата не канонизира еднакво пътищата (${a} != ${b}) — тестът не може да се изпълни тук.`)
    process.exit(2)
  }
}

// ─── Режим на стъпка 9b в worker-а (default = apply) ───────────────────────
// Изпълнява РЕАЛНИЯ блок "Release retention" от deploy-frontend-production.sh
// (извлечен от source-а) върху симулирана структура — без build/switch/HTTP.
const ONLY = process.argv.find((a) => a.startsWith('--only='))?.slice('--only='.length) ?? null

function finish(): never {
  fs.rmSync(BASE, { recursive: true, force: true })
  console.log(`\nPassed: ${passed}  Failed: ${failed}`)
  process.exit(failed === 0 ? 0 : 1)
}

function workerRetentionBlock(): string {
  const src = fs.readFileSync(WORKER, 'utf8').replace(/\r\n/g, '\n')
  const start = src.indexOf('section "Release retention"')
  const endMarker = 'log "Release retention: $RETENTION_STATUS"'
  const end = src.indexOf(endMarker, start)
  if (start < 0 || end < 0) throw new Error('блокът "Release retention" не е намерен в worker-а')
  return src.slice(start, end + endMarker.length)
}

// Production checkout-ът съдържа библиотеката в scripts/lib — същото тук (идемпотентно).
function installWorkerLib(f: Fixture): void {
  fs.mkdirSync(path.join(f.project, 'scripts', 'lib'), { recursive: true })
  fs.copyFileSync(LIB, path.join(f.project, 'scripts', 'lib', 'frontendReleaseRetention.sh'))
}

function runWorkerBlock(f: Fixture, envValue: string | undefined): { code: number; out: string } {
  installWorkerLib(f)
  const harness = [
    'set -euo pipefail',
    "log() { printf '[deploy-frontend] %s\\n' \"$1\"; }",
    'section() { printf \'\\n[deploy-frontend] ── %s ──\\n\' "$1"; }',
    workerRetentionBlock(),
    'echo "WORKER_BLOCK_EXIT_OK"',
  ].join('\n')
  const env: Record<string, string> = {
    PROJECT_ROOT: toBash(f.project),
    RELEASES_DIR: toBash(f.releases),
    CURRENT_LINK: toBash(f.current),
    FRONTEND_STATE_FILE: toBash(f.marker),
    FRONTEND_PROTECTED_RELEASES_FILE: toBash(f.protectedList),
    NEW_RELEASE: toBash(path.join(f.releases, f.names[f.names.length - 1])),
    GIT_SHA: SHA,
    OLD_RELEASE: toBash(path.join(f.releases, f.names[f.names.length - 2])),
  }
  const r = spawnSync('bash', ['-c', harness], {
    encoding: 'utf8',
    env: Object.fromEntries(Object.entries({ ...process.env, ...env, FRONTEND_RELEASE_RETENTION: envValue }).filter(([, v]) => v !== undefined)) as Record<string, string>,
  })
  if (r.error) throw r.error
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` }
}

function defaultModeTests(): void {
  console.log('\n── Режим на retention в worker-а (default = apply) ──')

  check('[12a] worker без FRONTEND_RELEASE_RETENTION -> apply по подразбиране, остават активната + 2 предишни', () => {
    const f = makeFixture(12)
    installWorkerLib(f)
    const snap = snapshotOutside(f)
    const r = runWorkerBlock(f, undefined)
    assert(r.code === 0 && /WORKER_BLOCK_EXIT_OK/.test(r.out), `rc=${r.code}\n${r.out}`)
    assert(/Release retention режим: apply \(по подразбиране\)/.test(r.out), `режимът не е показан ясно:\n${r.out}`)
    assert(/\[release-retention\] Режим: apply/.test(r.out), 'библиотеката не е извикана в apply')
    assert(/Release retention: OK \(apply — по подразбиране\)/.test(r.out), `статус:\n${r.out}`)
    assert(JSON.stringify(releaseEntries(f)) === JSON.stringify(f.names.slice(9)), `остават: ${releaseEntries(f)}`)
    assert(snapshotOutside(f) === snap, 'shared assets/ или друго извън releases/ е засегнато')
    assert(fs.realpathSync(f.current) === fs.realpathSync(path.join(f.releases, f.names[11])), 'current е променен')
  })
  check('[12b] FRONTEND_RELEASE_RETENTION="" (празно) -> също apply по подразбиране', () => {
    const f = makeFixture(8)
    const r = runWorkerBlock(f, '')
    assert(r.code === 0 && /режим: apply \(по подразбиране\)/.test(r.out), r.out)
    assert(JSON.stringify(releaseEntries(f)) === JSON.stringify(f.names.slice(5)), `остават: ${releaseEntries(f)}`)
  })
  check('[12c] FRONTEND_RELEASE_RETENTION=dry-run (изрично) -> само план, нищо не е изтрито', () => {
    const f = makeFixture(8)
    const r = runWorkerBlock(f, 'dry-run')
    assert(r.code === 0 && /режим: dry-run \(FRONTEND_RELEASE_RETENTION=dry-run\)/.test(r.out), r.out)
    assert(plan(r.out, 'DELETE').length === 5 && plan(r.out, 'KEEP').length === 3, `планът не е показан:\n${r.out}`)
    assert(/Release retention: DRY-RUN — само план, нищо не е изтрито/.test(r.out), r.out)
    assert(releaseEntries(f).length === 8, 'изтрито при dry-run')
  })
  check('[12d] FRONTEND_RELEASE_RETENTION=apply (изрично) -> реално изтриване до 3', () => {
    const f = makeFixture(12)
    const r = runWorkerBlock(f, 'apply')
    assert(r.code === 0 && /WORKER_BLOCK_EXIT_OK/.test(r.out), `rc=${r.code}\n${r.out}`)
    assert(/Release retention режим: apply \(FRONTEND_RELEASE_RETENTION=apply\)/.test(r.out), r.out)
    assert(/Release retention: OK \(apply — FRONTEND_RELEASE_RETENTION=apply\)/.test(r.out), r.out)
    assert(JSON.stringify(releaseEntries(f)) === JSON.stringify(f.names.slice(9)), `остават: ${releaseEntries(f)}`)
  })
  check('[12e] FRONTEND_RELEASE_RETENTION=off -> механизмът е изключен (библиотеката не се вика)', () => {
    const f = makeFixture(8)
    const r = runWorkerBlock(f, 'off')
    assert(r.code === 0 && /режим: off/.test(r.out) && /Release retention: OFF/.test(r.out), r.out)
    assert(!/\[release-retention\]/.test(r.out), 'библиотеката е извикана при off')
    assert(releaseEntries(f).length === 8, 'изтрито при off')
  })
  check('[12f] непозната стойност (напр. APPLY, yes) -> SKIPPED, нищо не е изтрито, deploy-ът не пада', () => {
    for (const v of ['APPLY', 'yes', '1']) {
      const f = makeFixture(6)
      const r = runWorkerBlock(f, v)
      assert(r.code === 0 && /WORKER_BLOCK_EXIT_OK/.test(r.out), `${v}: rc=${r.code}\n${r.out}`)
      assert(new RegExp(`SKIPPED — непозната стойност FRONTEND_RELEASE_RETENTION=${v}`).test(r.out), `${v}:\n${r.out}`)
      assert(releaseEntries(f).length === 6, `${v}: изтрито`)
    }
  })
  check('[12g] apply запазва проверките: при marker != current -> SKIPPED и нищо не е изтрито', () => {
    const f = makeFixture(8)
    writeMarker(f, path.join(f.releases, f.names[6]))
    const r = runWorkerBlock(f, 'apply')
    assert(r.code === 0 && /Release retention: SKIPPED — нищо не е изтрито/.test(r.out), r.out)
    assert(releaseEntries(f).length === 8, 'изтрито при несъответствие')
  })
  check('[12h] source: default на worker-а е apply; заглавието казва apply; CLI-то остава dry-run по подразбиране', () => {
    const src = fs.readFileSync(WORKER, 'utf8').replace(/\r\n/g, '\n')
    assert(/RETENTION_MODE="apply"\n\s+RETENTION_MODE_SOURCE="по подразбиране"/.test(src), 'липсва default apply')
    assert(!/RETENTION_MODE="dry-run"\n\s+RETENTION_MODE_SOURCE="по подразбиране"/.test(src), 'остава default dry-run')
    assert(/FRONTEND_RELEASE_RETENTION=apply \(по подразбиране/.test(src), 'заглавният коментар не е обновен')
    const cli = fs.readFileSync(CLI, 'utf8').replace(/\r\n/g, '\n')
    assert(/^MODE="dry-run"$/m.test(cli), 'CLI-то вече не е dry-run по подразбиране')
    assert(/--apply\) MODE="apply"/.test(cli) && (cli.match(/MODE="apply"/g) ?? []).length === 1, 'apply в CLI-то не е само чрез изричен --apply')
  })
  check('[12i] default apply + marker != current (невалидно състояние) -> SKIPPED, нищо не е изтрито', () => {
    const f = makeFixture(8)
    writeMarker(f, path.join(f.releases, f.names[6]))
    const r = runWorkerBlock(f, undefined)
    assert(r.code === 0 && /режим: apply \(по подразбиране\)/.test(r.out), r.out)
    assert(/Release retention: SKIPPED — нищо не е изтрито/.test(r.out), r.out)
    assert(releaseEntries(f).length === 8, 'изтрито при несъответствие')
  })
  check('[12j] default apply + current.new (недовършен switch) -> SKIPPED, нищо не е изтрито', () => {
    const f = makeFixture(8)
    linkDir(path.join(f.releases, f.names[7]), `${f.current}.new`)
    const r = runWorkerBlock(f, undefined)
    assert(r.code === 0 && /Release retention: SKIPPED — нищо не е изтрито/.test(r.out), r.out)
    assert(releaseEntries(f).length === 8, 'изтрито при current.new')
  })
  check('[12k] default apply + невалиден списък със защитени -> SKIPPED, нищо не е изтрито', () => {
    const f = makeFixture(8)
    fs.writeFileSync(f.protectedList, '../outside\n')
    const r = runWorkerBlock(f, undefined)
    assert(r.code === 0 && /Release retention: SKIPPED — нищо не е изтрито/.test(r.out), r.out)
    assert(releaseEntries(f).length === 8, 'изтрито при невалиден списък')
  })
  check('[12l] default apply пази изрично защитен и rollback reference -> активна + 2 + защитен', () => {
    const f = makeFixture(10)
    fs.writeFileSync(f.protectedList, `${f.names[1]}\n`)
    const r = runWorkerBlock(f, undefined)
    assert(r.code === 0 && /Release retention: OK \(apply — по подразбиране\)/.test(r.out), r.out)
    // OLD_RELEASE в harness-а = предпоследният (вече в KEEP) -> остават 1 + 7,8,9.
    assert(JSON.stringify(releaseEntries(f)) === JSON.stringify([f.names[1], f.names[7], f.names[8], f.names[9]]), `остават: ${releaseEntries(f)}`)
    assert(/PROTECTED: \S+ \(изрично защитен/.test(r.out), r.out)
  })
  check('[12m] default apply + провал преди switch (current = стар, а не новият release) -> SKIPPED, нищо не е изтрито', () => {
    const f = makeFixture(10, 8)
    writeMarker(f, path.join(f.releases, f.names[8]))
    // Harness-ът подава NEW_RELEASE = последния (names[9]) != current -> SKIPPED.
    const r = runWorkerBlock(f, undefined)
    assert(r.code === 0 && /Release retention: SKIPPED — нищо не е изтрито/.test(r.out), r.out)
    assert(releaseEntries(f).length === 10, 'изтрито при current != новия release')
  })
}

if (ONLY === 'default-mode') {
  defaultModeTests()
  finish()
}
if (ONLY === 'default-mode+cli') {
  defaultModeTests()
  cliTests()
  finish()
}

console.log('\n── Основен сценарий ──')

check('[1] 169 releases, apply -> остават точно 3 (активна + 2 предишни), 166 изтрити, всичко извън releases/ непокътнато', () => {
  const f = makeFixture(169)
  const snap = snapshotOutside(f)
  const t0 = Date.now()
  const r = runLib(f, 'apply', ['--expected-release', toBash(path.join(f.releases, f.names[168])), '--expected-git-sha', SHA, '--rollback-ref', toBash(path.join(f.releases, f.names[167]))])
  assert(r.code === 0, `rc=${r.code}\n${r.out}`)
  assert(JSON.stringify(releaseEntries(f)) === JSON.stringify(f.names.slice(166)), `остават: ${releaseEntries(f).join(', ')}`)
  assert(plan(r.out, 'DELETE').length === 166, `DELETE редове: ${plan(r.out, 'DELETE').length}`)
  assert(plan(r.out, 'PROTECTED').length === 0, 'неочаквани PROTECTED')
  assert(snapshotOutside(f) === snap, 'нещо извън releases/ е променено (assets/server/backups/protected-releases/state)')
  for (const a of ['svara-createSvaraLobbyController-BBBBBBBB.js', 'voice-voiceRuntime-CCCCCCCC.js', 'voice-renderVoicePanel-DDDDDDDD.js']) {
    assert(fs.existsSync(path.join(f.project, 'assets', a)), `${a} липсва`)
  }
  assert(fs.realpathSync(f.current) === fs.realpathSync(path.join(f.releases, f.names[168])), 'current е променен')
  console.log(`        (169 -> 3 за ${Date.now() - t0} ms)`)
})

check('[2] dry-run: показва KEEP/DELETE (и PROTECTED при изключения), нищо не трие', () => {
  const f = makeFixture(169)
  fs.writeFileSync(f.protectedList, `${f.names[10]}\n`)
  const r = runLib(f, 'dry-run')
  assert(r.code === 0, `rc=${r.code}\n${r.out}`)
  assert(JSON.stringify(plan(r.out, 'KEEP')) === JSON.stringify(f.names.slice(166)), `KEEP: ${plan(r.out, 'KEEP').join(', ')}`)
  assert(JSON.stringify(plan(r.out, 'PROTECTED')) === JSON.stringify([f.names[10]]), `PROTECTED: ${plan(r.out, 'PROTECTED')}`)
  assert(plan(r.out, 'DELETE').length === 165, `DELETE: ${plan(r.out, 'DELETE').length}`)
  assert(/DRY-RUN: нищо не е изтрито/.test(r.out), 'липсва DRY-RUN ред')
  assert(releaseEntries(f).length === 169, 'dry-run изтри нещо')
})

check('[3] активният release НЕ е най-новият по име -> пази го + 2 по-стари; по-новите са PROTECTED', () => {
  const f = makeFixture(10, 5)
  writeMarker(f, path.join(f.releases, f.names[5]))
  const r = runLib(f, 'apply')
  assert(r.code === 0, `rc=${r.code}\n${r.out}`)
  assert(JSON.stringify(plan(r.out, 'KEEP')) === JSON.stringify([f.names[3], f.names[4], f.names[5]]), `KEEP: ${plan(r.out, 'KEEP')}`)
  assert(JSON.stringify(plan(r.out, 'PROTECTED')) === JSON.stringify(f.names.slice(6)), `PROTECTED: ${plan(r.out, 'PROTECTED')}`)
  assert(JSON.stringify(releaseEntries(f)) === JSON.stringify(f.names.slice(3)), `остават: ${releaseEntries(f)}`)
})

check('[4] невалиден предишен release (без index.html) се прескача за rollback и се трие; взима се следващият валиден', () => {
  const f = makeFixture(6)
  fs.rmSync(path.join(f.releases, f.names[4], 'index.html'))
  const r = runLib(f, 'apply')
  assert(r.code === 0, r.out)
  assert(JSON.stringify(releaseEntries(f)) === JSON.stringify([f.names[2], f.names[3], f.names[5]]), `остават: ${releaseEntries(f)}`)
  assert(/DELETE: \S+ \(невалидна/.test(r.out), 'липсва причина за невалидния')
})

console.log('\n── Невалиден current / marker ──')
{
  const f = makeFixture(5)
  fs.unlinkSync(f.current)
  expectSkipped('[5a] current липсва -> SKIPPED', f, () => runLib(f, 'apply'), /current не е symlink/)
  fs.mkdirSync(f.current)
  fs.writeFileSync(path.join(f.current, 'index.html'), 'x')
  expectSkipped('[5b] current е обикновена директория, не symlink -> SKIPPED', f, () => runLib(f, 'apply'), /current не е symlink/)
}
{
  const f = makeFixture(5)
  fs.unlinkSync(f.current)
  linkDir(f.outside, f.current)
  writeMarker(f, f.outside)
  expectSkipped('[5c] current сочи извън releases/ -> SKIPPED', f, () => runLib(f, 'apply'), /current сочи извън releases/)
}
{
  const f = makeFixture(5)
  const ghost = path.join(f.releases, releaseName(99))
  fs.mkdirSync(ghost)
  fs.unlinkSync(f.current)
  linkDir(ghost, f.current)
  fs.rmdirSync(ghost)
  expectSkipped('[5d] current сочи към несъществуваща цел -> SKIPPED', f, () => runLib(f, 'apply'), /несъществуваща цел|current сочи извън/)
}
{
  const f = makeFixture(5)
  fs.rmSync(path.join(f.releases, f.names[4], 'index.html'))
  expectSkipped('[5e] активният release е невалиден (без index.html) -> SKIPPED', f, () => runLib(f, 'apply'), /активният release не е валиден/)
}
{
  const f = makeFixture(5)
  fs.unlinkSync(f.marker)
  expectSkipped('[6a] marker липсва -> SKIPPED', f, () => runLib(f, 'apply'), /marker липсва/)
  fs.writeFileSync(f.marker, '{ "gitSha": "' + SHA + '" }')
  expectSkipped('[6b] marker без releasePath -> SKIPPED', f, () => runLib(f, 'apply'), /releasePath липсва/)
  writeMarker(f, path.join(f.releases, f.names[3]))
  expectSkipped('[6c] marker сочи към друг release от current -> SKIPPED', f, () => runLib(f, 'apply'), /marker releasePath .* != current/)
  writeMarker(f, path.join(f.releases, f.names[4]), { sha: 'abc1234' })
  expectSkipped('[6d] marker gitSha не е пълен SHA -> SKIPPED', f, () => runLib(f, 'apply'), /gitSha не е пълен SHA/)
  writeMarker(f, null, { raw: `{\n  "gitSha": "${SHA}",\n  "releasePath": "${toBash(path.join(f.releases, f.names[4]))}",\n  "releasePath": "${toBash(path.join(f.releases, f.names[0]))}"\n}\n` })
  expectSkipped('[6e] marker с повторен releasePath -> SKIPPED', f, () => runLib(f, 'apply'), /releasePath липсва\/повторен/)
  writeMarker(f, path.join(f.releases, f.names[4]))
  expectSkipped('[6f] marker gitSha != SHA на deploy-а -> SKIPPED', f, () => runLib(f, 'apply', ['--expected-git-sha', 'b'.repeat(40)]), /marker gitSha .* != deploy SHA/)
  expectSkipped('[6g] current != току-що публикувания release -> SKIPPED', f, () => runLib(f, 'apply', ['--expected-release', toBash(path.join(f.releases, f.names[3]))]), /току-що публикувания release/)
  writeMarker(f, f.outside)
  expectSkipped('[6h] marker releasePath извън releases/ -> SKIPPED', f, () => runLib(f, 'apply'), /marker releasePath .* != current/)
}

console.log('\n── Изключения: защитени, rollback, symlink references ──')

check('[7a] изрично защитен стар release остава (PROTECTED) -> 4 директории', () => {
  const f = makeFixture(10)
  fs.writeFileSync(f.protectedList, `# коментар\n\n  ${f.names[1]}  \r\n`)
  const r = runLib(f, 'apply')
  assert(r.code === 0, r.out)
  assert(JSON.stringify(releaseEntries(f)) === JSON.stringify([f.names[1], f.names[7], f.names[8], f.names[9]]), `остават: ${releaseEntries(f)}`)
  assert(/PROTECTED: \S+ \(изрично защитен/.test(r.out), r.out)
})
{
  const f = makeFixture(6)
  fs.writeFileSync(f.protectedList, `${f.names[1]}\n../outside\n`)
  expectSkipped('[7b] невалиден ред в списъка със защитени (опит за път извън releases/) -> SKIPPED', f, () => runLib(f, 'apply'), /невалиден ред в списъка/)
  fs.writeFileSync(f.protectedList, `${toBash(path.join(f.releases, f.names[1]))}\n`)
  expectSkipped('[7c] абсолютен път в списъка със защитени -> SKIPPED', f, () => runLib(f, 'apply'), /невалиден ред в списъка/)
  fs.unlinkSync(f.protectedList)
  fs.mkdirSync(f.protectedList)
  expectSkipped('[7d] списъкът със защитени е директория, не файл -> SKIPPED', f, () => runLib(f, 'apply'), /не е обикновен четим файл/)
}
check('[7e] rollback reference по-стар от двете предишни (след по-ранен ръчен rollback) -> PROTECTED, 4 директории', () => {
  const f = makeFixture(10)
  const r = runLib(f, 'apply', ['--rollback-ref', toBash(path.join(f.releases, f.names[2]))])
  assert(r.code === 0, r.out)
  assert(JSON.stringify(releaseEntries(f)) === JSON.stringify([f.names[2], f.names[7], f.names[8], f.names[9]]), `остават: ${releaseEntries(f)}`)
  assert(/PROTECTED: \S+ \(rollback reference/.test(r.out), r.out)
})
check('[7f] symlink в project root (напр. "previous"), сочещ към стар release -> PROTECTED', () => {
  const f = makeFixture(8)
  linkDir(path.join(f.releases, f.names[0]), path.join(f.project, 'previous'))
  const r = runLib(f, 'apply')
  assert(r.code === 0, r.out)
  assert(releaseEntries(f).includes(f.names[0]), 'защитеният чрез symlink release е изтрит')
  assert(/PROTECTED: \S+ \(symlink reference \(previous\)\)/.test(r.out), r.out)
  assert(releaseEntries(f).length === 4, `остават: ${releaseEntries(f)}`)
})
check('[7g] непознат формат в releases/ -> SKIP, никога не се трие', () => {
  const f = makeFixture(6)
  for (const n of ['backup-old', '20260101-abcdef0', '.tmp-build', 'protected-releases', '20260101000000-XYZ']) fs.mkdirSync(path.join(f.releases, n))
  fs.writeFileSync(path.join(f.releases, 'notes.txt'), 'x')
  const r = runLib(f, 'apply')
  assert(r.code === 0, r.out)
  for (const n of ['backup-old', '20260101-abcdef0', '.tmp-build', 'protected-releases', '20260101000000-XYZ', 'notes.txt']) {
    assert(releaseEntries(f).includes(n), `${n} е изтрит`)
    assert(new RegExp(`SKIP: ${n.replace(/\./g, '\\.')} `).test(r.out), `${n} не е отчетен като SKIP`)
  }
  assert(plan(r.out, 'KEEP').length === 3, 'KEEP != 3')
})

console.log('\n── Неуспешен deploy / backend-only ──')
{
  const f = makeFixture(10)
  writeMarker(f, path.join(f.releases, f.names[8]))
  expectSkipped('[8a] провал след switch (current = нов, marker = стар) -> SKIPPED', f, () => runLib(f, 'apply', ['--expected-release', toBash(path.join(f.releases, f.names[9]))]), /marker releasePath .* != current/)
}
check('[8b] провал преди switch (нов release създаден, current/marker = стар) -> новият е PROTECTED, нищо ново не се трие', () => {
  const f = makeFixture(10, 8)
  writeMarker(f, path.join(f.releases, f.names[8]))
  const r = runLib(f, 'apply')
  assert(r.code === 0, r.out)
  assert(JSON.stringify(releaseEntries(f)) === JSON.stringify(f.names.slice(6)), `остават: ${releaseEntries(f)}`)
  assert(new RegExp(`PROTECTED: ${f.names[9]} \\(по-нова от активната`).test(r.out), r.out)
})
{
  const f = makeFixture(6)
  linkDir(path.join(f.releases, f.names[5]), `${f.current}.new`)
  expectSkipped('[8c] current.new съществува (switch в ход/недовършен) -> SKIPPED', f, () => runLib(f, 'apply'), /current\.new съществува/)
}
check('[8d] worker: retention е САМО след записания marker; след нея няма fail/post_switch_fail/state_write_failed', () => {
  const src = fs.readFileSync(WORKER, 'utf8').replace(/\r\n/g, '\n')
  const markerWrite = src.indexOf('mv -f "$FRONTEND_STATE_TMP" "$FRONTEND_STATE_FILE"')
  const section = src.indexOf('section "Release retention"')
  const call = src.indexOf('frr_run --mode')
  assert(markerWrite > 0 && section > markerWrite && call > section, `ред: marker=${markerWrite} section=${section} call=${call}`)
  assert(src.split('frr_run --mode').length === 2, 'frr_run се вика повече от веднъж')
  const tail = src.slice(section)
  assert(!/^\s*(fail|post_switch_fail|state_write_failed) ["$]/m.test(tail), 'има fail/post_switch_fail след retention секцията')
  assert(/--expected-release "\$NEW_RELEASE"/.test(tail) && /--expected-git-sha "\$GIT_SHA"/.test(tail) && /--rollback-ref "\$OLD_RELEASE"/.test(tail), 'липсват аргументите на deploy-а')
  assert(/\) \|\| RETENTION_RC=\$\?/.test(tail), 'retention грешка би спряла deploy-а (липсва || RETENTION_RC)')
  assert(!/gc-assets/.test(src.slice(src.indexOf('set -euo pipefail'))), 'worker-ът споменава gc-assets в кода')
})
check('[8e] bash -n на worker-а, CLI-то и библиотеката', () => {
  for (const file of [WORKER, CLI, LIB]) {
    const r = bash('tr -d "\\r" < "$0" | bash -n', [toBash(file)])
    assert(r.code === 0, `${path.basename(file)}: ${r.out}`)
  }
})
check('[9] backend-only: Smart Deploy не вика frontend worker-а в BACKEND ONLY/NO RUNTIME DEPLOY; retention не е в backend пътя', () => {
  const smart = fs.readFileSync(SMART, 'utf8').replace(/\r\n/g, '\n')
  const block = (label: string): string => {
    const start = smart.indexOf(`  "${label}")`)
    assert(start > 0, `липсва case ${label}`)
    return smart.slice(start, smart.indexOf(';;', start))
  }
  assert(!block('BACKEND ONLY').includes('FRONTEND_WORKER'), 'BACKEND ONLY вика frontend worker-а')
  assert(!block('NO RUNTIME DEPLOY').includes('FRONTEND_WORKER'), 'NO RUNTIME DEPLOY вика frontend worker-а')
  assert(/if ! bash "\$BACKEND_WORKER"; then\s+fail/.test(block('FULL')), 'FULL: frontend би вървял след неуспешен backend')
  for (const file of [SMART, BACKEND_WORKER]) {
    const s = fs.readFileSync(file, 'utf8')
    assert(!/frontendReleaseRetention|frontend-release-retention|frr_run/.test(s), `${path.basename(file)} реферира retention`)
  }
})

console.log('\n── Symlink атаки / излизане извън releases/ ──')

check('[10a] symlink запис в releases/ с име на стар release, сочещ навън -> SKIP, целта непокътната', () => {
  const f = makeFixture(6)
  const evilName = releaseName(-100)
  linkDir(f.outside, path.join(f.releases, evilName))
  const r = runLib(f, 'apply')
  assert(r.code === 0, r.out)
  assert(new RegExp(`SKIP: ${evilName} \\(symlink`).test(r.out), r.out)
  assert(fs.lstatSync(path.join(f.releases, evilName)).isSymbolicLink(), 'symlink записът е изтрит')
  assert(fs.readFileSync(path.join(f.outside, 'precious.txt'), 'utf8') === 'must survive', 'целта извън releases/ е засегната')
})
check('[10b] стар release съдържа symlink навън -> release-ът се изтрива, без да се следва symlink-ът', () => {
  const f = makeFixture(6)
  linkDir(f.outside, path.join(f.releases, f.names[0], 'evil'))
  linkDir(path.join(f.project, 'assets'), path.join(f.releases, f.names[1], 'assets-link'))
  const snap = snapshotOutside(f)
  const r = runLib(f, 'apply')
  assert(r.code === 0, r.out)
  assert(!releaseEntries(f).includes(f.names[0]) && !releaseEntries(f).includes(f.names[1]), 'старите releases не са изтрити')
  assert(fs.readFileSync(path.join(f.outside, 'precious.txt'), 'utf8') === 'must survive', 'outside е засегнат')
  assert(snapshotOutside(f) === snap, 'shared assets/ или друго извън releases/ е засегнато')
})
{
  const f = makeFixture(5)
  const realReleases = path.join(f.project, 'releases-real')
  fs.renameSync(f.releases, realReleases)
  linkDir(realReleases, f.releases)
  fs.unlinkSync(f.current)
  linkDir(path.join(realReleases, f.names[4]), f.current)
  writeMarker(f, path.join(realReleases, f.names[4]))
  expectSkipped('[10c] releases/ е symlink -> SKIPPED', f, () => runLib(f, 'apply'), /releases\/ не е истинска директория/)
}
{
  const f = makeFixture(5)
  const evil = path.join(f.releases, releaseName(50))
  linkDir(f.outside, evil)
  fs.writeFileSync(path.join(f.outside, 'index.html'), 'x')
  fs.unlinkSync(f.current)
  linkDir(evil, f.current)
  writeMarker(f, evil)
  expectSkipped('[10d] current -> symlink в releases/, който води навън -> SKIPPED', f, () => runLib(f, 'apply'), /current сочи извън releases/)
}
{
  const f = makeFixture(5)
  const otherReleases = path.join(f.outside, 'releases')
  fs.mkdirSync(otherReleases)
  expectSkipped('[10e] releases-dir извън project root -> SKIPPED', f, () => runLib(f, 'apply', [], { releases: otherReleases }), /не е директно в project root/)
  expectSkipped('[10f] невалиден режим -> SKIPPED', f, () => bash(RUN_LIB, [toBash(LIB), '--mode', 'yes', '--project-root', toBash(f.project), '--releases-dir', toBash(f.releases), '--current-link', toBash(f.current), '--marker-file', toBash(f.marker)]), /невалиден режим/)
}

function cliTests(): void {
  console.log('\n── CLI (dry-run по подразбиране, lock) ──')
  const stubDir = fs.mkdtempSync(path.join(BASE, 'stub-'))
  // TEST-ONLY flock stub: на Linux production flock е истински; тук проверяваме
  // само реакцията на CLI-то при свободен/зает lock.
  fs.writeFileSync(path.join(stubDir, 'flock'), '#!/usr/bin/env bash\n[ "${FRR_TEST_LOCK_BUSY:-0}" = "1" ] && exit 1\nexit 0\n', { mode: 0o755 })
  const runCli = (f: Fixture, args: string[], busy = false) => bash('PATH="$0:$PATH" bash "$@"', [toBash(stubDir), toBash(CLI), ...args], {
    FRR_PROJECT_ROOT: toBash(f.project),
    FRR_LOCK_FILE: toBash(path.join(f.dir, 'deploy.lock')),
    FRR_DEPLOY_STATE_DIR: toBash(f.stateDir),
    FRR_TEST_LOCK_BUSY: busy ? '1' : '0',
  })
  check('[11a] CLI без аргументи = dry-run, нищо не трие', () => {
    const f = makeFixture(20)
    const r = runCli(f, [])
    assert(r.code === 0, r.out)
    assert(/Режим: dry-run/.test(r.out) && /DRY-RUN: нищо не е изтрито/.test(r.out), r.out)
    assert(releaseEntries(f).length === 20, 'dry-run изтри нещо')
  })
  check('[11b] CLI --apply -> остават 3', () => {
    const f = makeFixture(20)
    const r = runCli(f, ['--apply'])
    assert(r.code === 0, r.out)
    assert(JSON.stringify(releaseEntries(f)) === JSON.stringify(f.names.slice(17)), `остават: ${releaseEntries(f)}`)
  })
  check('[11c] CLI при зает lock -> STOP, нищо не е изтрито', () => {
    const f = makeFixture(20)
    const r = runCli(f, ['--apply'], true)
    assert(r.code === 1 && /държи lock-а/.test(r.out), `rc=${r.code}\n${r.out}`)
    assert(releaseEntries(f).length === 20, 'изтрито при зает lock')
  })
  check('[11d] CLI с непознат аргумент -> STOP', () => {
    const f = makeFixture(5)
    const r = runCli(f, ['--force'])
    assert(r.code === 1 && /Непознат аргумент/.test(r.out), r.out)
    assert(releaseEntries(f).length === 5, 'изтрито при грешен аргумент')
  })
  check('[11e] CLI при marker != current (напр. след ръчен rollback) -> SKIPPED (rc 2)', () => {
    const f = makeFixture(8)
    writeMarker(f, path.join(f.releases, f.names[6]))
    const r = runCli(f, ['--apply'])
    assert(r.code === 2 && /SKIPPED/.test(r.out), `rc=${r.code}\n${r.out}`)
    assert(releaseEntries(f).length === 8, 'изтрито при несъответствие')
  })
}

cliTests()
defaultModeTests()
finish()
