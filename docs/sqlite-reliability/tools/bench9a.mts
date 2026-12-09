// Етап 9А — локален benchmark на записите на игровите snapshot-и.
// Реалната схема (всички миграции), точните SQL заявки и PRAGMA настройки на
// трите store-а (Белот/Човече: по подразбиране → synchronous=FULL; Свара: FULL +
// BEGIN IMMEDIATE/UPDATE/COMMIT). Синтетична голяма база (~1.66 GiB) само тук.
// Употреба (от server/): npx tsx D:/tmp/sqlite-bench-9a/bench9a.mts --phase=setup|sizes|load

import { fork } from 'node:child_process'
import { existsSync, openSync, readSync, statSync, closeSync, rmSync, mkdirSync } from 'node:fs'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { ensureServerDatabaseReady } from '../../Project/belot-v2/server/src/db/ensureServerDatabaseReady.js'
import { UPSERT_LUDO_MATCH_SNAPSHOT_SQL } from '../../Project/belot-v2/server/src/db/activeLudoMatchSnapshotStore.js'

const arg = (n: string, f: string) => process.argv.find((x) => x.startsWith(`--${n}=`))?.slice(n.length + 3) ?? f
const PHASE = arg('phase', 'all')
const DIR = 'D:/tmp/sqlite-bench-9a/data'
const DB = `${DIR}/main.sqlite`
const FILL_MB = Number(arg('fillMb', '1700'))
const SCENARIOS = arg('scenarios', 'idle,diskwrite,vacuum,compress,longread').split(',')
const SECONDS = Number(arg('seconds', '15'))
const sqlite = await import('node:sqlite')
type Db = InstanceType<typeof sqlite.DatabaseSync>
const r2 = (x: number) => Math.round(x * 100) / 100
const pct = (a: number[], p: number) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]! }
const stats = (a: number[]) => ({ n: a.length, p50: r2(pct(a, 50)), p95: r2(pct(a, 95)), p99: r2(pct(a, 99)), max: r2(a.length ? Math.max(...a) : 0) })
const fsize = (p: string) => { try { return statSync(p).size } catch { return 0 } }

// ── Синтетични payload-и, близки по форма до реалните ────────────────────────
function svaraLike(targetBytes: number, revision: number): Record<string, unknown> {
  // ~53% processedCommands, ~27% ledger, ~18% history (както в локалните записи).
  const per = targetBytes / 940
  const processedCommands = Array.from({ length: Math.max(1, Math.round(per * 1.0)) }, (_, i) => ({ commandId: `cmd-${revision}-${i}-${'x'.repeat(8)}`, playerId: `profile-${i % 4}-abcdef`, type: ['ante', 'raise', 'call', 'look', 'fold'][i % 5], amount: (i * 37) % 5000, at: 1765000000000 + i * 1000, result: { ok: true, rev: i } }))
  const ledger = Array.from({ length: Math.max(1, Math.round(per * 0.9)) }, (_, i) => ({ seq: i, playerId: `profile-${i % 4}-abcdef`, kind: i % 3 ? 'bet' : 'pot', amount: (i * 53) % 9000, balanceAfter: 100000 - i }))
  const history = Array.from({ length: Math.max(1, Math.round(per * 0.6)) }, (_, i) => ({ round: i >> 3, event: ['deal', 'bet', 'show', 'win'][i % 4], seat: i % 4, chips: i * 11 }))
  return { formatVersion: 1, matchId: 'm', revision, state: { phase: 'in-progress', seats: ['a', 'b', 'c', 'd'], config: { capacity: 4, entryFee: 5000 }, processedCommands, ledger, history }, deadlines: [], deadlineSequence: revision }
}
function fitTo(build: (n: number) => Record<string, unknown>, target: number): Record<string, unknown> {
  let scale = target, obj = build(scale)
  for (let k = 0; k < 6; k += 1) { const len = JSON.stringify(obj).length; scale = scale * (target / len); obj = build(scale) }
  return obj
}
const belotLike = (target: number) => fitTo((s) => ({ id: 'room', status: 'playing', game: { phase: 'playing', stateVersion: 1, authoritativeState: { hands: Array.from({ length: Math.max(1, Math.round(s / 180)) }, (_, i) => ({ seat: i % 4, cards: ['7C', '8C', 'JH', 'AS', 'KD', 'QS', '9H', 'TC'], trick: i, score: { a: i * 3, b: i * 2 } })) } } }), target)
const ludoLike = (target: number) => fitTo((s) => ({ matchId: 'l', revision: 1, players: Array.from({ length: Math.max(1, Math.round(s / 120)) }, (_, i) => ({ color: ['r', 'g', 'b', 'y'][i % 4], pawns: [i, i + 1, i + 2, i + 3], moves: i })) }), target)

// ── WAL index (-shm): mxFrame / nBackfill / salt → дали записът е направил checkpoint ──
function walReader(dbPath: string) {
  let fd = -1
  const buf = Buffer.alloc(100)
  return () => {
    try { if (fd < 0) fd = openSync(`${dbPath}-shm`, 'r'); readSync(fd, buf, 0, 100, 0); return { mx: buf.readUInt32LE(16), salt: buf.readUInt32LE(32), backfill: buf.readUInt32LE(96) } } catch { return { mx: 0, salt: 0, backfill: 0 } }
  }
}

// ── Setup: реална схема + голяма синтетична таблица ─────────────────────────
async function setup(): Promise<void> {
  if (existsSync(DB)) { console.log(`exists: ${DB} ${(fsize(DB) / 1073741824).toFixed(2)} GiB`); return }
  mkdirSync(DIR, { recursive: true })
  await ensureServerDatabaseReady({ databaseFilePathOverride: DB })
  const db = new sqlite.DatabaseSync(DB)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; CREATE TABLE IF NOT EXISTS bench_filler (id INTEGER PRIMARY KEY, body TEXT NOT NULL)')
  const ins = db.prepare('INSERT INTO bench_filler (body) VALUES (?)')
  const row = JSON.stringify(Array.from({ length: 60 }, (_, i) => ({ k: i, v: `value-${i}-${'abcdefghij'.repeat(4)}` })))
  const rows = Math.round((FILL_MB * 1048576) / (row.length + 40))
  const t = performance.now()
  db.exec('BEGIN')
  for (let i = 0; i < rows; i += 1) { ins.run(row.replace('value-0', `value-${i}`)); if (i % 50000 === 49999) { db.exec('COMMIT'); db.exec('BEGIN') } }
  db.exec('COMMIT')
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  db.close()
  console.log(`setup: ${(fsize(DB) / 1073741824).toFixed(2)} GiB in ${Math.round((performance.now() - t) / 1000)} s`)
}

// ── Писачи с точните SQL/PRAGMA на store-овете ───────────────────────────────
function openWriters() {
  const belot = new sqlite.DatabaseSync(DB, { enableForeignKeyConstraints: true })
  belot.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;') // като activeRoomSnapshotStore (без synchronous/busy_timeout)
  const belotUpsert = belot.prepare(`INSERT INTO active_room_snapshots (room_id, snapshot_version, room_status, game_phase, state_version, snapshot_json, is_active, finished_at, removed_at)
    VALUES (?, 1, 'playing', 'playing', ?, ?, CASE WHEN 'playing' = 'finished' THEN 0 ELSE 1 END, NULL, NULL)
    ON CONFLICT(room_id) DO UPDATE SET snapshot_version = excluded.snapshot_version, room_status = excluded.room_status, game_phase = excluded.game_phase, state_version = excluded.state_version,
      snapshot_json = excluded.snapshot_json, is_active = CASE WHEN excluded.room_status = 'finished' THEN 0 ELSE 1 END, updated_at = CURRENT_TIMESTAMP,
      finished_at = CASE WHEN excluded.room_status = 'finished' THEN COALESCE(active_room_snapshots.finished_at, CURRENT_TIMESTAMP) ELSE NULL END, removed_at = NULL`)
  const svara = new sqlite.DatabaseSync(DB, { enableForeignKeyConstraints: true })
  svara.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;') // като svaraMatchSnapshotStore
  const svaraInsert = svara.prepare(`INSERT OR IGNORE INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, finished_at) VALUES (?, 1, ?, 'in-progress', ?, NULL)`)
  const svaraUpdate = svara.prepare(`UPDATE svara_match_snapshots SET format_version = ?, revision = ?, match_status = ?, snapshot_json = ?, updated_at = CURRENT_TIMESTAMP,
      finished_at = CASE WHEN ? IN ('finished', 'closed') THEN COALESCE(finished_at, CURRENT_TIMESTAMP) ELSE NULL END
      WHERE match_id = ? AND revision = ? AND format_version = 1 AND match_status NOT IN ('finished', 'closed')`)
  const ludo = new sqlite.DatabaseSync(DB, { enableForeignKeyConstraints: true })
  ludo.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;')
  const ludoUpsert = ludo.prepare(UPSERT_LUDO_MATCH_SNAPSHOT_SQL)
  return { belot, belotUpsert, svara, svaraInsert, svaraUpdate, ludo, ludoUpsert, close: () => { belot.close(); svara.close(); ludo.close() } }
}

type Sample = { game: string; stringify: number; exec: number; commit: number; total: number; checkpoint: boolean; busy: boolean; frames: number }

function makeWriteFns(w: ReturnType<typeof openWriters>, sizes: { belot: number; svara: number; ludo: number }) {
  const shm = walReader(DB)
  const svaraRev = new Map<string, number>()
  const runPrefix = Math.random().toString(36).slice(2, 8)
  const belotObj = belotLike(sizes.belot), ludoObj = ludoLike(sizes.ludo)
  let svaraObj = fitTo((s) => svaraLike(s, 1), sizes.svara)
  const timed = (game: string, fn: () => { stringify: number; exec: number; commit: number }): Sample => {
    const before = shm(); const t = performance.now(); let busy = false; let parts = { stringify: 0, exec: 0, commit: 0 }
    try { parts = fn() } catch (e) { busy = /busy|locked/i.test(String((e as Error).message)); if (!busy) throw e }
    const total = performance.now() - t; const after = shm()
    return { game, ...parts, total, checkpoint: after.salt !== before.salt || after.backfill > before.backfill, busy, frames: after.salt === before.salt ? after.mx - before.mx : after.mx }
  }
  return {
    belot: (roomNo: number, version: number) => timed('belot', () => {
      (belotObj.game as { stateVersion: number }).stateVersion = version; { const h = (belotObj.game as { authoritativeState: { hands: unknown[] } }).authoritativeState.hands; h.push(h.shift()!) ; (h[0] as { trick: number }).trick = version }
      let t = performance.now(); const json = JSON.stringify(belotObj); const s = performance.now() - t
      t = performance.now(); w.belotUpsert.run(`room-${roomNo}`, version, json); return { stringify: s, exec: performance.now() - t, commit: 0 }
    }),
    ludo: (matchNo: number, rev: number) => timed('ludo', () => {
      { const p = (ludoObj as { players: unknown[] }).players; p.push(p.shift()!) } let t = performance.now(); const json = JSON.stringify(ludoObj); const s = performance.now() - t
      t = performance.now(); w.ludoUpsert.run(`ludo-${matchNo}`, 1, `lr-${matchNo}`, 'in_progress', rev, json, 'in_progress'); return { stringify: s, exec: performance.now() - t, commit: 0 }
    }),
    svara: (matchNo: number) => timed('svara', () => {
      const id = `svara-${runPrefix}-${matchNo}`
      const rev = svaraRev.get(id) ?? 0
      ;(svaraObj as { revision: number }).revision = rev + 1; { const pc = (svaraObj as { state: { processedCommands: { commandId: string }[] } }).state.processedCommands; const c = pc.shift()!; c.commandId = `cmd-${rev + 1}-${matchNo}`; pc.push(c) }
      let t = performance.now(); const json = JSON.stringify(svaraObj); const s = performance.now() - t
      if (rev === 0) { w.svaraInsert.run(id, 0, JSON.stringify(fitTo((k) => svaraLike(k, 0), 1000))) }
      t = performance.now()
      w.svara.exec('BEGIN IMMEDIATE')
      const r = w.svaraUpdate.run(1, rev + 1, 'in-progress', json, 'in-progress', id, rev)
      const e = performance.now() - t
      if (r.changes !== 1) { w.svara.exec('ROLLBACK'); throw new Error('revision-conflict') }
      t = performance.now(); w.svara.exec('COMMIT'); const c = performance.now() - t
      svaraRev.set(id, rev + 1)
      return { stringify: s, exec: e, commit: c }
    }),
    resize: (svaraBytes: number) => { svaraObj = fitTo((s) => svaraLike(s, 1), svaraBytes) },
  }
}

function summarize(label: string, samples: Sample[], extra: Record<string, unknown>): void {
  const by = new Map<string, Sample[]>()
  for (const s of samples) { const k = s.game; by.set(k, [...(by.get(k) ?? []), s]) }
  for (const [game, list] of by) {
    const ck = list.filter((s) => s.checkpoint), nock = list.filter((s) => !s.checkpoint)
    console.log(JSON.stringify({ scenario: label, game, total: stats(list.map((s) => s.total)), stringify: stats(list.map((s) => s.stringify)), exec: stats(list.map((s) => s.exec)),
      ...(game === 'svara' ? { commit: stats(list.map((s) => s.commit)) } : {}), withCheckpoint: stats(ck.map((s) => s.total)), withoutCheckpoint: stats(nock.map((s) => s.total)), walPagesPerWrite: r2(list.reduce((a, s) => a + s.frames, 0) / list.length), busy: list.filter((s) => s.busy).length }))
  }
  console.log(JSON.stringify({ scenario: label, ...extra }))
}

// ── Сценарий Б/А/В: размери (последователни записи, без фоново натоварване) ──
async function sizes(): Promise<void> {
  const w = openWriters()
  const f = makeWriteFns(w, { belot: 32_000, svara: 200_000, ludo: 10_000 })
  for (const bytes of [10_000, 50_000, 100_000, 250_000, 500_000, 1_000_000]) {
    f.resize(bytes)
    const samples: Sample[] = []
    const wal0 = fsize(`${DB}-wal`)
    for (let i = 0; i < 120; i += 1) { samples.push(f.svara(1000 + (i % 4))); await new Promise((r) => setTimeout(r, 5)) }
    summarize(`svara-size-${bytes / 1000}KB`, samples, {})
  }
  for (const bytes of [8_000, 32_000, 64_000]) {
    const g = makeWriteFns(w, { belot: bytes, svara: 10_000, ludo: 10_000 })
    const samples: Sample[] = []
    for (let i = 0; i < 200; i += 1) { samples.push(g.belot(i % 10, i)); await new Promise((r) => setTimeout(r, 5)) }
    summarize(`belot-size-${bytes / 1000}KB`, samples, {})
  }
  const h = makeWriteFns(w, { belot: 8000, svara: 10_000, ludo: 10_000 })
  const ls: Sample[] = []
  for (let i = 0; i < 200; i += 1) { ls.push(h.ludo(i % 6, i)); await new Promise((r) => setTimeout(r, 5)) }
  summarize('ludo-size-10KB', ls, {})
  w.close()
}

// ── Сценарии Г/Д/Е/Ж/З: смесени записи при фоново натоварване ───────────────
function startBackground(mode: string): Promise<{ ms: number }> | null {
  const script = 'D:/tmp/sqlite-bench-9a/bg9a.mjs'
  const args: Record<string, string[]> = {
    diskwrite: [`${DIR}/bg-diskwrite.bin`, '3000'],
    vacuum: [DB, `${DIR}/bg-vacuum-copy.sqlite`],
    compress: [DB, `${DIR}/bg-compress.zst`],
    longread: [DB, String(SECONDS)],
  }
  if (!args[mode]) return null
  for (const p of [`${DIR}/bg-diskwrite.bin`, `${DIR}/bg-vacuum-copy.sqlite`, `${DIR}/bg-compress.zst`]) rmSync(p, { force: true })
  return new Promise((resolve) => { const child = fork(script, [mode, ...args[mode]!], { stdio: 'ignore' }); child.on('message', (m) => resolve(m as { ms: number })); child.on('exit', () => resolve({ ms: -1 })) })
}

async function load(): Promise<void> {
  for (const scenario of SCENARIOS) {
    const w = openWriters()
    const f = makeWriteFns(w, { belot: 32_000, svara: 200_000, ludo: 10_000 })
    const shm = walReader(DB)
    const samples: Sample[] = []
    const walSamples: number[] = []
    const eld = monitorEventLoopDelay({ resolution: 1 }); eld.enable()
    const cpu0 = process.cpuUsage(); let rssMax = process.memoryUsage().rss
    const bg = startBackground(scenario)
    let bgResult: { ms: number } | null = null
    void bg?.then((r) => { bgResult = r })
    const t0 = performance.now(); let tick = 0; let lateMax = 0; let expected = performance.now() + 20
    const walStart = shm()
    while (performance.now() - t0 < SECONDS * 1000) {
      await new Promise((r) => setTimeout(r, 20))
      const now = performance.now(); lateMax = Math.max(lateMax, now - expected); expected = now + 20
      tick += 1
      samples.push(f.belot(tick % 12, tick))                      // ~50/s Белот (12 стаи)
      if (tick % 5 === 0) samples.push(f.svara(tick % 6))       // ~10/s Свара (6 мача, 200 KB)
      if (tick % 10 === 0) samples.push(f.ludo(tick % 4, tick))  // ~5/s Човече
      if (tick % 12 === 0) { walSamples.push(fsize(`${DB}-wal`)); rssMax = Math.max(rssMax, process.memoryUsage().rss) }
    }
    eld.disable()
    const cpu = process.cpuUsage(cpu0)
    const walEnd = shm()
    w.close()
    if (bg && !bgResult) bgResult = await bg
    summarize(scenario, samples, {
      seconds: SECONDS, writes: samples.length, eldMaxMs: r2(eld.max / 1e6), eldP99Ms: r2(eld.percentile(99) / 1e6), timerLateMaxMs: r2(lateMax),
      walMaxMB: r2(Math.max(0, ...walSamples) / 1048576), walFramesWritten: walEnd.salt === walStart.salt ? walEnd.mx - walStart.mx : 'reset', checkpointWrites: samples.filter((s) => s.checkpoint).length,
      writerCpuMs: Math.round((cpu.user + cpu.system) / 1000), writerRssMaxMB: Math.round(rssMax / 1048576), background: scenario, backgroundMs: bgResult?.ms ?? null,
    })
    // WAL обратно към нормално преди следващия сценарий.
    const c = new sqlite.DatabaseSync(DB); c.exec('PRAGMA wal_checkpoint(TRUNCATE)'); c.close()
    await new Promise((r) => setTimeout(r, 1500))
  }
}

if (PHASE === 'setup' || PHASE === 'all') await setup()
if (PHASE === 'sizes' || PHASE === 'all') await sizes()
if (PHASE === 'load' || PHASE === 'all') await load()
