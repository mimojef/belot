/**
 * checkAdminGamesPlayedStage5 — Етап 5: административна статистика „Изиграни игри“ (днес/вчера)
 * за Белот, Свара и Не се сърди човече върху реалния store и реалните миграции.
 *
 *   [1] Правилно общо и по игри (без гост-пробни; Свара само 'finished'; Човече само 'finished')
 *   [2] Повторни мачове без дублиране (room:v1 / room:v2 = 2 мача; 4 реда на мач = 1 мач)
 *   [3] Граници на днес/вчера (Europe/Sofia, зима и лято, миноване на полунощ)
 *   [P] Query plans: SEARCH по индекс, без пълно сканиране
 */
import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createPlayerProgressStore, GAMES_PLAYED_SQL } from '../src/db/playerProgressStore.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const migrationsDir = resolve(__dirname, '../database/migrations')

let failed = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); console.log(`  PASS  ${label}`) } catch (err) {
    failed++
    console.error(`  FAIL  ${label}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const workDir = await mkdtemp(join(tmpdir(), 'admin-games-stage5-'))
const dbPath = join(workDir, 'test.db')
{
  const db = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
  db.exec('PRAGMA foreign_keys = ON;')
  for (const file of (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(await readFile(join(migrationsDir, file), 'utf8'))
  }
  db.close()
}
const store = await createPlayerProgressStore(dbPath)
const db = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
db.exec('PRAGMA foreign_keys = ON;')

const P = ['p1', 'p2', 'p3', 'p4']
for (const id of P) {
  db.prepare(
    `INSERT INTO profiles (profile_id, account_id, profile_kind, username, normalized_username, display_name, normalized_display_name, avatar_url, level, rank_title, skill_rating, status)
     VALUES (?, NULL, 'human', NULL, NULL, ?, ?, NULL, 1, 'Ранг 1', 1000, 'active')`,
  ).run(id, id, id)
}

// Белот: един мач = 4 реда (по един на участник); ended_at е ISO както го пише сървърът.
function belot(scope: string, endedAt: string, guest = 0): void {
  for (const [i, id] of P.entries()) {
    db.prepare(
      `INSERT INTO belot_match_completion_ledger (match_scope, profile_id, room_id, team, did_win, stake_amount, ended_at, is_guest_trial)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(scope, id, scope.split(':')[0]!, i % 2 === 0 ? 'A' : 'B', i % 2 === 0 ? 1 : 0, endedAt, guest)
  }
}
function svara(id: string, status: string, finishedAt: string | null): void {
  db.prepare(
    `INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, finished_at)
     VALUES (?, 1, 0, ?, '{}', ?)`,
  ).run(id, status, finishedAt)
}
function ludo(id: string, status: string, finishedAt: string | null): void {
  db.prepare(
    `INSERT INTO ludo_room_matches (match_id, ludo_room_id, status, stake, player_count, players_json, finished_at)
     VALUES (?, 'lr', ?, 0, 4, '[]', ?)`,
  ).run(id, status, finishedAt)
}

// ── Зима (EET, UTC+2): „днес“ = 2026-12-14 Sofia = [12-13 22:00Z, 12-14 22:00Z) ──
// ДНЕС
belot('rA:v1', '2026-12-14T08:00:00.000Z')               // нов мач
belot('rA:v2', '2026-12-14T09:00:00.000Z')               // „Играй пак“ в СЪЩАТА стая → нов scope
belot('tourn-r1:v1', '2026-12-14T10:00:00.000Z')         // турнирен мач (обикновен scope) → брои се
belot('edge-start:v1', '2026-12-13T22:00:00.000Z')       // точно началото на деня → днес
belot('edge-end:v1', '2026-12-14T21:59:59.999Z')         // последната милисекунда → днес
belot('legacy-fmt:v1', '2026-12-13T22:00:00Z')           // ISO без милисекунди → днес
belot('guest-today:v1', '2026-12-14T11:00:00.000Z', 1)   // гост-пробен → НЕ
svara('s-today-1', 'finished', '2026-12-14 08:00:00')
svara('s-today-2', 'finished', '2026-12-14 12:00:00')
svara('s-edge-start', 'finished', '2026-12-13 22:00:00')
svara('s-edge-end', 'finished', '2026-12-14 21:59:59')
svara('s-closed', 'closed', '2026-12-14 08:00:00')       // закрита чакаща маса → НЕ
svara('s-running', 'in-progress', null)                  // тече → НЕ
ludo('l-today-1', 'finished', '2026-12-14 08:00:00')
ludo('l-today-2', 'finished', '2026-12-14 09:00:00')
ludo('l-edge-start', 'finished', '2026-12-13 22:00:00')
ludo('l-playing', 'playing', null)                       // тече → НЕ
// ВЧЕРА
belot('b-y1:v1', '2026-12-13T10:00:00.000Z')
belot('b-y-edge-end:v1', '2026-12-13T21:59:59.999Z')     // миг преди днес → вчера
belot('b-y-edge-start:v1', '2026-12-12T22:00:00.000Z')   // начало на вчера
belot('guest-y:v1', '2026-12-13T10:00:00.000Z', 1)       // гост-пробен → НЕ
svara('s-y1', 'finished', '2026-12-13 10:00:00')
svara('s-y-edge-end', 'finished', '2026-12-13 21:59:59')
svara('s-y-edge-start', 'finished', '2026-12-12 22:00:00')
ludo('l-y1', 'finished', '2026-12-13 10:00:00')
ludo('l-y-edge-start', 'finished', '2026-12-12 22:00:00')
// ИЗВЪН (преди вчера / утре)
belot('old:v1', '2026-12-12T21:59:59.999Z')
belot('tomorrow:v1', '2026-12-14T22:00:00.000Z')
svara('s-old', 'finished', '2026-12-12 21:59:59')
svara('s-tomorrow', 'finished', '2026-12-14 22:00:00')
ludo('l-old', 'finished', '2026-12-12 21:59:59')
ludo('l-tomorrow', 'finished', '2026-12-14 22:00:00')

const WINTER = new Date('2026-12-14T10:00:00Z')

console.log('\ncheckAdminGamesPlayedStage5\n')

await check('[1] Общо и по игри: днес Белот 6 / Свара 4 / Човече 3 = 13; вчера 3 / 3 / 2 = 8', () => {
  const s = store.getUserGamesPlayedStats(WINTER)
  assert.deepEqual(s.today, { total: 13, belot: 6, svara: 4, ludo: 3, domino: 0 })
  assert.deepEqual(s.yesterday, { total: 8, belot: 3, svara: 3, ludo: 2, domino: 0 })
})

await check('[2] Повторни мачове: rA:v1 + rA:v2 = 2 мача (не 1 и не 8); 4 реда на мач = 1 мач', () => {
  const rows = db.prepare(`SELECT COUNT(*) n, COUNT(DISTINCT room_id) rooms, COUNT(DISTINCT match_scope) scopes FROM belot_match_completion_ledger WHERE match_scope LIKE 'rA:%'`).get() as { n: number; rooms: number; scopes: number }
  assert.deepEqual({ ...rows }, { n: 8, rooms: 1, scopes: 2 })
  const sql = GAMES_PLAYED_SQL.belot
  const c = (sql: string) => (db.prepare(sql).get('2026-12-14T08:00:00', '2026-12-14T09:30:00') as { count: number }).count
  assert.equal(c(sql), 2, 'само двата scope-а в прозореца')
  // повторно извикване не променя резултата (без кеш/натрупване)
  assert.deepEqual(store.getUserGamesPlayedStats(WINTER), store.getUserGamesPlayedStats(WINTER))
})

await check('[3a] Граници (зима): точно в 22:00Z е днес, 21:59:59.999Z — вчера; 12-14T22:00Z вече е утре', () => {
  const s = store.getUserGamesPlayedStats(WINTER)
  assert.equal(s.today.belot, 6)
  assert.equal(s.yesterday.belot, 3)
  // миноване на софийската полунощ: 22:30Z на 12-14 = 00:30 на 12-15 в София
  const after = store.getUserGamesPlayedStats(new Date('2026-12-14T22:30:00Z'))
  assert.deepEqual(after.today, { total: 3, belot: 1, svara: 1, ludo: 1, domino: 0 }, 'само редовете от 22:00Z нататък')
  assert.deepEqual(after.yesterday, { total: 13, belot: 6, svara: 4, ludo: 3, domino: 0 }, 'предишното „днес“ става „вчера“')
  // 21:30Z на 12-14 = 23:30 София — още 14-ти
  assert.deepEqual(store.getUserGamesPlayedStats(new Date('2026-12-14T21:30:00Z')).today, s.today)
})

await check('[3b] Граници (лято, EEST UTC+3): днес започва в 21:00Z предния ден', () => {
  belot('sum-y:v1', '2026-07-14T20:59:59.999Z')
  belot('sum-t:v1', '2026-07-14T21:00:00.000Z')
  svara('sum-s-y', 'finished', '2026-07-14 20:59:59')
  svara('sum-s-t', 'finished', '2026-07-14 21:00:00')
  ludo('sum-l-y', 'finished', '2026-07-14 20:59:59')
  ludo('sum-l-t', 'finished', '2026-07-14 21:00:00')
  const s = store.getUserGamesPlayedStats(new Date('2026-07-15T10:00:00Z'))
  assert.deepEqual(s.today, { total: 3, belot: 1, svara: 1, ludo: 1, domino: 0 })
  assert.deepEqual(s.yesterday, { total: 3, belot: 1, svara: 1, ludo: 1, domino: 0 })
})

// ── Query plans ──
console.log('\n[P] Query plans')
const planBounds: Record<keyof typeof GAMES_PLAYED_SQL, [string, string]> = {
  belot: ['2026-12-13T22:00:00', '2026-12-14T22:00:00'],
  svara: ['2026-12-13 22:00:00', '2026-12-14 22:00:00'],
  ludo: ['2026-12-13 22:00:00', '2026-12-14 22:00:00'],
  // Етап 9Б: Домино пази момента в Unix ms (целочислено).
  domino: [1_797_199_200_000, 1_797_285_600_000] as unknown as [string, string],
}
for (const key of Object.keys(GAMES_PLAYED_SQL) as Array<keyof typeof GAMES_PLAYED_SQL>) {
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${GAMES_PLAYED_SQL[key]}`).all(...planBounds[key]) as Array<{ detail: string }>).map((r) => r.detail)
  console.log(`  ${key}: ${plan.join(' | ')}`)
  await check(`[P] ${key}: SEARCH по индекс, без пълно сканиране`, () => {
    assert.ok(plan.some((d) => /SEARCH .* USING (COVERING )?INDEX/.test(d)), plan.join(' | '))
    assert.ok(!plan.some((d) => /^SCAN (belot_match_completion_ledger|svara_match_snapshots|ludo_room_matches|domino_match_snapshots)\s*$/.test(d)), plan.join(' | '))
  })
}

db.close()
await rm(workDir, { recursive: true, force: true }).catch(() => {})
console.log(failed === 0 ? '\nВсички проверки минаха.\n' : `\n${failed} проверки се провалиха.\n`)
process.exit(failed === 0 ? 0 : 1)
