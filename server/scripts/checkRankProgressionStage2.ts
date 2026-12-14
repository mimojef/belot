/**
 * Етап 2 — нова система за нивата (само необходимите проверки).
 *
 *  [R1] Прагове и стъпки до ниво 99: 50–60 = 100, 60–70 = 125, 70–80 = 150, 80–90 = 175, 90–99 = 200;
 *       общ праг 9100; таван 99; нивата са строго нарастващи и границите са точни.
 *  [R2] Нива 1–50 непроменени спрямо копие на старата формула (прагове, ниво за всяка стойност 0..1799,
 *       звания за всички нива).
 *  [R3] Миграцията през реалния runner: за ВСЯКА стойност 0..9300 игри (хора и ботове) нивото се запазва,
 *       прогресът е запазеният процент, закръглен нагоре, без преминаване към следващо ниво; реалните
 *       броячи (общи, победи, по игри) и записаното ниво са непроменени; пример 3618 → offset 462,
 *       30/150, остават 120; старт със стари логически несъответствия не хвърля; повторен старт — no-op.
 *  [R4] Нормално преминаване към следващо ниво през реалния store (вкл. мигриран профил) и поведение
 *       при таван 99: игрите и победите продължават да растат, прогресът е 100%.
 *  [R5] Профилът показва прогреса спрямо текущото ниво (30/150, остават 120), без ефективните игри.
 */
import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  RANK_MAX_LEVEL,
  createRankProgressSnapshot,
  getCompletedGamesRequiredForRank,
  getRankLevelForCompletedGames,
  getRankTitleForLevel,
} from '../src/progression/rankProgression.js'
import { createPlayerProgressStore } from '../src/db/playerProgressStore.js'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { renderPlayerProfilePopup } from '../../src/ui/overlays/renderPlayerProfilePopup.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const migrationsDir = resolve(__dirname, '../database/migrations')
const RANK_MIGRATION = '20261214_002_add_rank_games_offset.sql'

let passed = 0
let failed = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) } catch (err) {
    failed++
    console.error(`  FAIL  ${label}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
  }
}

// ─── Референтен модел на СТАРАТА скала (копие на предишния код; за сравнение) ───
const OLD_ANCHORS: [number, number][] = [[1, 0], [5, 15], [10, 40], [20, 150], [30, 400], [40, 900], [50, 1800]]
function oldRequired(level: number): number {
  const rank = Math.max(1, Math.trunc(level))
  for (let i = 0; i < OLD_ANCHORS.length - 1; i++) {
    const [r1, g1] = OLD_ANCHORS[i]!
    const [r2, g2] = OLD_ANCHORS[i + 1]!
    if (rank >= r1 && rank <= r2) return Math.round(g1 + ((rank - r1) / (r2 - r1)) * (g2 - g1))
  }
  const [r1, g1] = OLD_ANCHORS[OLD_ANCHORS.length - 2]!
  const [r2, g2] = OLD_ANCHORS[OLD_ANCHORS.length - 1]!
  return Math.round(g2 + (rank - r2) * ((g2 - g1) / (r2 - r1)))
}
function oldLevel(games: number): number {
  let level = 1
  while (games >= oldRequired(level + 1)) level += 1
  return level
}
const OLD_TIERS: [number, string][] = [[50, 'Легенда'], [40, 'Гросмайстор'], [30, 'Майстор'], [20, 'Напреднал'], [10, 'Любител'], [5, 'Новак'], [1, 'Начинаещ']]
const oldTitle = (level: number): string => OLD_TIERS.find(([min]) => level >= min)?.[1] ?? 'Начинаещ'

// ─── Независим модел на НОВИТЕ стъпки (по зададението) ───
/** Игри за стъпката ОТ нивото level КЪМ level+1 (50–60: 100 … 90–99: 200). */
const newStepFrom = (level: number): number => (level < 60 ? 100 : level < 70 ? 125 : level < 80 ? 150 : level < 90 ? 175 : 200)
function newThreshold(level: number): number {
  let games = 1800
  for (let l = 50; l < level; l++) games += newStepFrom(l)
  return games
}

console.log('\ncheckRankProgressionStage2\n')

await check('[R1] Прагове и стъпки до ниво 99: 100/125/150/175/200 игри за ниво, общ праг 9100, таван 99', () => {
  assert.equal(RANK_MAX_LEVEL, 99)
  assert.equal(getCompletedGamesRequiredForRank(50), 1800)
  assert.equal(getCompletedGamesRequiredForRank(60), 2800)
  assert.equal(getCompletedGamesRequiredForRank(70), 4050)
  assert.equal(getCompletedGamesRequiredForRank(80), 5550)
  assert.equal(getCompletedGamesRequiredForRank(90), 7300)
  assert.equal(getCompletedGamesRequiredForRank(99), 9100, 'общ праг за нов профил')
  for (let level = 51; level <= 99; level++) {
    const step = getCompletedGamesRequiredForRank(level) - getCompletedGamesRequiredForRank(level - 1)
    const expected = level <= 60 ? 100 : level <= 70 ? 125 : level <= 80 ? 150 : level <= 90 ? 175 : 200
    assert.equal(step, expected, `стъпка към ниво ${level}`)
    assert.equal(getCompletedGamesRequiredForRank(level), newThreshold(level), `праг на ниво ${level}`)
  }
  // Точни граници за всяко ниво 2..99 и таван.
  for (let level = 2; level <= 99; level++) {
    const threshold = getCompletedGamesRequiredForRank(level)
    assert.equal(getRankLevelForCompletedGames(threshold - 1), level - 1, `${threshold - 1} игри`)
    assert.equal(getRankLevelForCompletedGames(threshold), level, `${threshold} игри`)
  }
  assert.equal(getRankLevelForCompletedGames(9099), 98)
  assert.equal(getRankLevelForCompletedGames(9100), 99)
  assert.equal(getRankLevelForCompletedGames(1_000_000), 99, 'няма ниво над 99')
  assert.equal(getCompletedGamesRequiredForRank(100), 9100, 'ниво над 99 не съществува (ограничава се)')
  assert.equal(getCompletedGamesRequiredForRank(0), 0)
})

await check('[R2] Нива 1–50 непроменени: праг, ниво за всяка стойност 0..1799, прогрес и звания', () => {
  for (let level = 1; level <= 50; level++) {
    assert.equal(getCompletedGamesRequiredForRank(level), oldRequired(level), `праг на ниво ${level}`)
  }
  for (let games = 0; games < 1800; games++) {
    const snap = createRankProgressSnapshot(games)
    const level = oldLevel(games)
    assert.equal(snap.rankLevel, level, `${games} игри`)
    const start = oldRequired(level)
    const end = oldRequired(level + 1)
    assert.equal(snap.currentRankGames, start)
    assert.equal(snap.nextRankGames, end)
    assert.equal(snap.gamesUntilNextRank, end - games)
    assert.equal(snap.progressRatio, (games - start) / (end - start))
    assert.equal(snap.completedGamesCount, games)
  }
  for (let level = 1; level <= 99; level++) assert.equal(getRankTitleForLevel(level), oldTitle(level), `звание на ниво ${level}`)
  assert.equal(getRankTitleForLevel(99), 'Легенда')
})

// ═══════════════════════════════════════════════════════════════════════
// R3: миграцията през реалния runner
// ═══════════════════════════════════════════════════════════════════════
const workDir = await mkdtemp(join(tmpdir(), 'belot-rank-v2-'))
const runnerRoot = join(workDir, 'runner-root')
await mkdir(join(runnerRoot, 'database', 'migrations'), { recursive: true })
for (const f of (await readdir(migrationsDir)).filter((x) => x.endsWith('.sql') && x !== RANK_MIGRATION)) {
  await copyFile(join(migrationsDir, f), join(runnerRoot, 'database', 'migrations', f))
}
const before = await ensureServerDatabaseReady({ serverRootOverride: runnerRoot })
const dbPath = before.databaseFilePath
assert.ok(!before.appliedMigrations.some((m) => m.filename === RANK_MIGRATION), 'базата е във „стария“ вид (без Етап 2)')

const MAX_GAMES = 9300
const COUNTER_COLUMNS = `completed_games_count c, won_games_count w, belot_completed_games_count bc, belot_won_games_count bw,
  svara_completed_games_count sc, svara_won_games_count sw, ludo_completed_games_count lc, ludo_won_games_count lw, rank_level rl`
type Counters = { c: number; w: number; bc: number; bw: number; sc: number; sw: number; lc: number; lw: number; rl: number }

const seed = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
seed.exec('PRAGMA foreign_keys = ON;')
const insertProfile = seed.prepare(
  `INSERT INTO profiles (profile_id, account_id, profile_kind, username, normalized_username, display_name, normalized_display_name, avatar_url, level, rank_title, skill_rating, status)
   VALUES (?, NULL, ?, NULL, NULL, ?, ?, NULL, ?, ?, 1000, 'active')`,
)
const insertProgress = seed.prepare(
  `INSERT INTO profile_progress (profile_id, completed_games_count, won_games_count, rank_level,
     belot_completed_games_count, belot_won_games_count, svara_completed_games_count, svara_won_games_count, ludo_completed_games_count, ludo_won_games_count)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
)
seed.exec('BEGIN;')
for (let games = 0; games <= MAX_GAMES; games++) {
  // Всяка 25-а е бот; ботовете минават през същата миграция като хората.
  const kind = games % 25 === 7 ? 'bot' : 'human'
  const id = `lv-${games}`
  const level = oldLevel(games)
  insertProfile.run(id, kind, id, id, level, oldTitle(level))
  // Разбивка по игри (сборът е равен на общия брояч): белот 2/3, свара 1/6, ludo остатъкът.
  const won = games % 3 === 0 ? Math.floor(games / 3) : Math.floor(games / 4)
  const bc = Math.floor((games * 2) / 3); const sc = Math.floor(games / 6); const lc = games - bc - sc
  const bw = Math.min(bc, won); const sw = Math.min(sc, won - bw); const lw = won - bw - sw
  insertProgress.run(id, games, won, level, bc, bw, sc, sw, lc, lw)
}
// Стари логически несъответствия, които НЕ бива да спират backend-а при старт:
//  - записано ниво 3 при 5000 игри; ботове с показно ниво 7 при 3000 игри; профил със 100% победи.
const anomalies: Array<[string, string, number, number, number]> = [
  ['anom-low-level', 'human', 5000, 3, 5000], ['anom-bot-level', 'bot', 3000, 7, 0], ['anom-all-wins', 'human', 40, 1, 40],
]
for (const [id, kind, games, level, won] of anomalies) {
  insertProfile.run(id, kind, id, id, level, 'Новак')
  insertProgress.run(id, games, won, level, games, won, 0, 0, 0, 0)
}
seed.exec('COMMIT;')
const readCounters = (db: DatabaseSync): Map<string, Counters> =>
  new Map((db.prepare(`SELECT profile_id id, ${COUNTER_COLUMNS} FROM profile_progress`).all() as Array<Counters & { id: string }>).map((r) => [r.id, { c: r.c, w: r.w, bc: r.bc, bw: r.bw, sc: r.sc, sw: r.sw, lc: r.lc, lw: r.lw, rl: r.rl }]))
const countersBefore = readCounters(seed)
assert.equal(countersBefore.size, MAX_GAMES + 1 + anomalies.length)
seed.close()

const logs: string[] = []
const errors: string[] = []
const origLog = console.log
const origError = console.error
console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')) }
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')) }
await copyFile(join(migrationsDir, RANK_MIGRATION), join(runnerRoot, 'database', 'migrations', RANK_MIGRATION))
let migrated
let migrationError: unknown = null
try {
  migrated = await ensureServerDatabaseReady({ serverRootOverride: runnerRoot })
} catch (error) {
  migrationError = error
} finally {
  console.log = origLog
  console.error = origError
}

const after = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
type OffsetRow = { id: string; c: number; o: number }
const offsetRows = (): OffsetRow[] => after.prepare(`SELECT profile_id id, completed_games_count c, rank_games_offset o FROM profile_progress WHERE profile_id LIKE 'lv-%'`).all() as OffsetRow[]

await check('[R3a] Старт с миграцията и стари логически несъответствия не хвърля; приложена е точно една миграция; логът я описва', () => {
  assert.equal(migrationError, null, `старт: ${migrationError instanceof Error ? migrationError.message : String(migrationError)}`)
  assert.equal(migrated!.appliedCount, 1)
  assert.ok(migrated!.appliedMigrations.some((m) => m.filename === RANK_MIGRATION))
  assert.ok(logs.some((l) => l.includes('[rank-v2] rank_games_offset:')), `очаквах [rank-v2] лог; логове: ${logs.slice(-3).join(' | ')}`)
  assert.ok(errors.some((l) => l.includes('[rank-v2] ВНИМАНИЕ')), 'несъответствията (аномалии/ниво над 99) са показани, не скрити')
})

await check('[R3b] За всяка стойност 0..9300 игри (хора и ботове): нивото се запазва, прогресът е закръглен нагоре, без преминаване към следващо ниво', () => {
  const rows = offsetRows()
  assert.equal(rows.length, MAX_GAMES + 1)
  let migratedProfiles = 0
  for (const { id, c, o } of rows) {
    const snap = createRankProgressSnapshot(c, o)
    const level = oldLevel(c)
    assert.ok(o >= 0 && Number.isInteger(o), `${id}: offset`)
    if (c < 1800) {
      assert.equal(o, 0, `${id}: под 1800 игри няма offset`)
      assert.equal(snap.rankLevel, level, id)
      assert.equal(snap.progressRatio, (c - oldRequired(level)) / (oldRequired(level + 1) - oldRequired(level)), `${id}: прогресът е непроменен`)
      continue
    }
    if (o > 0) migratedProfiles++
    if (level >= RANK_MAX_LEVEL) {
      // Старо ниво >= 99 -> таван 99, прогрес 100%.
      assert.equal(snap.rankLevel, RANK_MAX_LEVEL, `${id}: таван`)
      assert.equal(snap.progressRatio, 1, id)
      assert.equal(snap.gamesUntilNextRank, 0, id)
      assert.equal(o, Math.max(0, 9100 - c), `${id}: offset до прага 9100`)
      continue
    }
    const oldInto = c - oldRequired(level)
    const oldSpan = oldRequired(level + 1) - oldRequired(level)
    const newSpan = newStepFrom(level)
    const expectedInto = Math.floor((oldInto * newSpan + oldSpan - 1) / oldSpan) // ceil без float
    assert.equal(snap.rankLevel, level, `${id}: нивото се запазва`)
    assert.equal(c - snap.currentRankGames, expectedInto, `${id}: прогрес в нивото = процентът, закръглен нагоре`)
    assert.equal(snap.nextRankGames - snap.currentRankGames, newSpan, `${id}: дължина на нивото`)
    assert.equal(snap.gamesUntilNextRank, newSpan - expectedInto, `${id}: остават до следващото`)
    assert.ok(expectedInto < newSpan, `${id}: без преминаване към следващо ниво заради миграцията`)
    assert.ok(snap.progressRatio >= oldInto / oldSpan, `${id}: прогресът не намалява`)
    assert.ok(snap.progressRatio - oldInto / oldSpan < 1 / newSpan + 1e-12, `${id}: закръглението е най-много една игра`)
  }
  assert.equal(migratedProfiles, rows.filter((r) => r.c >= 1800 && r.o > 0).length)
  assert.ok(migratedProfiles > 7000, 'профилите над 1800 игри са мигрирани')
})

await check('[R3c] Реалните броячи (общи, победи, по игри) и записаното ниво са непроменени (освен таван 99)', () => {
  const countersAfter = readCounters(after)
  assert.equal(countersAfter.size, countersBefore.size)
  // Записаното ниво е непроменено; единственото изключение е таванът 99 (старо ниво над 99 → 99).
  for (const [id, b] of countersBefore) assert.deepEqual(countersAfter.get(id), { ...b, rl: Math.min(99, b.rl) }, id)
  // profiles.level/rank_title също не са пипани (освен таванът 99).
  const lv = after.prepare(`SELECT level, rank_title FROM profiles WHERE profile_id = 'lv-3618'`).get() as { level: number; rank_title: string }
  assert.deepEqual({ ...lv }, { level: 70, rank_title: 'Легенда' })
  const overCap = after.prepare(`SELECT MAX(level) m FROM profiles WHERE profile_id LIKE 'lv-%'`).get() as { m: number }
  assert.equal(overCap.m, 99, 'няма ниво над 99')
})

await check('[R3d] Примерът: 3618 игри, ниво 70, 20% → offset 462, прогрес 30/150, остават 120', () => {
  const row = after.prepare(`SELECT rank_games_offset o, completed_games_count c, rank_level rl FROM profile_progress WHERE profile_id = 'lv-3618'`).get() as { o: number; c: number; rl: number }
  assert.deepEqual({ ...row }, { o: 462, c: 3618, rl: 70 })
  const snap = createRankProgressSnapshot(row.c, row.o)
  assert.equal(snap.rankLevel, 70)
  assert.equal(snap.completedGamesCount, 3618, 'реалните игри са 3618')
  assert.equal(snap.completedGamesCount - snap.currentRankGames, 30)
  assert.equal(snap.nextRankGames - snap.currentRankGames, 150)
  assert.equal(snap.gamesUntilNextRank, 120)
  assert.equal(snap.progressRatio, 30 / 150)
  // Профил под 1800 игри и профил точно на 1800 / 1801.
  const small = (id: string) => (after.prepare(`SELECT rank_games_offset o FROM profile_progress WHERE profile_id = ?`).get(id) as { o: number }).o
  assert.equal(small('lv-1799'), 0)
  assert.equal(small('lv-1800'), 0)
  assert.equal(small('lv-1801'), 1, '1/90 → 2/100 (закръгляне нагоре)')
})

await check('[R3e] Миграцията е без индекси/тригери/таймери; повторен старт не прилага нищо и не променя offset', async () => {
  const sql = (await import('node:fs')).readFileSync(join(migrationsDir, RANK_MIGRATION), 'utf8').replace(/--[^\n]*/g, '')
  assert.ok(!/CREATE\s+(UNIQUE\s+)?INDEX/i.test(sql), 'без нови индекси')
  assert.ok(!/CREATE\s+TRIGGER/i.test(sql), 'без тригери')
  assert.ok(/ADD COLUMN rank_games_offset INTEGER NOT NULL DEFAULT 0\s+CHECK \(rank_games_offset >= 0\)/.test(sql))
  const snapshotBefore = JSON.stringify(offsetRows())
  const second = await ensureServerDatabaseReady({ serverRootOverride: runnerRoot })
  assert.equal(second.appliedCount, 0)
  assert.equal(JSON.stringify(offsetRows()), snapshotBefore)
})

// ═══════════════════════════════════════════════════════════════════════
// R4: нормално преминаване към следващо ниво и таван 99 (реалният store)
// ═══════════════════════════════════════════════════════════════════════
const store = await createPlayerProgressStore(dbPath)
const progressOf = (id: string) => after.prepare(`SELECT completed_games_count c, won_games_count w, rank_level rl, rank_games_offset o, ludo_completed_games_count lc, ludo_won_games_count lw FROM profile_progress WHERE profile_id = ?`).get(id) as { c: number; w: number; rl: number; o: number; lc: number; lw: number }
const profileRow = (id: string) => after.prepare(`SELECT level, rank_title FROM profiles WHERE profile_id = ?`).get(id) as { level: number; rank_title: string }
const progressGames = (id: string): { into: number; span: number; until: number; ratio: number; level: number } => {
  const p = store.getPublicProfile(id)!
  return { into: p.completedGamesCount! - p.currentRankGames!, span: p.nextRankGames! - p.currentRankGames!, until: p.gamesUntilNextRank!, ratio: p.rankProgressRatio!, level: p.level! }
}

await check('[R4a] Мигриран профил: игра в нивото не сменя нивото; последната игра → следващо ниво; реалният брояч расте с 1, offset е същият', () => {
  // lv-3618: ниво 70, 30/150. Една игра → 31/150, още ниво 70.
  assert.deepEqual(progressGames('lv-3618'), { into: 30, span: 150, until: 120, ratio: 0.2, level: 70 })
  const b3618 = progressOf('lv-3618')
  assert.equal(store.recordCompletedGameForProfile('r4-a', 'lv-3618', 'ludo_match', false).recorded, true)
  assert.deepEqual(progressGames('lv-3618'), { into: 31, span: 150, until: 119, ratio: 31 / 150, level: 70 })
  assert.deepEqual({ ...progressOf('lv-3618') }, { ...b3618, c: 3619, lc: b3618.lc + 1 }, 'само реалните броячи растат; offset и ниво непроменени')

  // lv-3689: старо ниво 70 с 89/90 → 149/150, остава 1 до ниво 71.
  const edge = progressGames('lv-3689')
  assert.deepEqual({ into: edge.into, span: edge.span, until: edge.until, level: edge.level }, { into: 149, span: 150, until: 1, level: 70 })
  const wonBefore = progressOf('lv-3689')
  assert.equal(store.recordCompletedGameForProfile('r4-b', 'lv-3689', 'ludo_match', true).recorded, true)
  const next = progressOf('lv-3689')
  assert.equal(next.c, 3690, 'реалният брояч +1')
  assert.equal(next.w, wonBefore.w + 1, 'победата се отчита')
  assert.equal(next.o, wonBefore.o, 'offset не се променя')
  assert.equal(next.rl, 71, 'progress.rank_level е следващото ниво')
  assert.deepEqual({ ...profileRow('lv-3689') }, { level: 71, rank_title: 'Легенда' })
  assert.deepEqual(progressGames('lv-3689'), { into: 0, span: 150, until: 150, ratio: 0, level: 71 })
})

await check('[R4b] Нива 1–50 непроменено: 14 → 15 игри дава ниво 5; 1799 → 1800 дава ниво 50', () => {
  seedProfile('r4-low', 14, 4)
  assert.equal(store.recordCompletedGameForProfile('r4-c', 'r4-low', 'ludo_match', false).recorded, true)
  assert.deepEqual({ ...profileRow('r4-low') }, { level: 5, rank_title: 'Новак' })
  seedProfile('r4-fifty', 1799, oldLevel(1799))
  assert.equal(store.recordCompletedGameForProfile('r4-d', 'r4-fifty', 'ludo_match', false).recorded, true)
  assert.equal(profileRow('r4-fifty').level, 50)
  assert.equal(progressGames('r4-fifty').span, 100, 'новата стъпка на ниво 50')
})

await check('[R4c] Таван 99: на 9100 игри ниво 99 с прогрес 100%; игрите и победите продължават да растат; нивото не надхвърля 99', () => {
  seedProfile('r4-cap', 9098, 98)
  assert.equal(store.recordCompletedGameForProfile('r4-e', 'r4-cap', 'ludo_match', false).recorded, true)
  assert.equal(progressGames('r4-cap').level, 98)
  assert.equal(progressGames('r4-cap').until, 1)
  assert.equal(store.recordCompletedGameForProfile('r4-f', 'r4-cap', 'ludo_match', true).recorded, true)
  const atCap = progressGames('r4-cap')
  assert.deepEqual({ until: atCap.until, ratio: atCap.ratio, level: atCap.level }, { until: 0, ratio: 1, level: 99 })
  assert.equal(store.recordCompletedGameForProfile('r4-g', 'r4-cap', 'ludo_match', true).recorded, true)
  const capped = progressOf('r4-cap')
  assert.equal(capped.c, 9101, 'игрите продължават')
  assert.equal(capped.w, 2, 'победите продължават')
  assert.equal(capped.lc, 3)
  assert.equal(capped.lw, 2)
  assert.equal(capped.rl, 99)
  assert.deepEqual({ ...profileRow('r4-cap') }, { level: 99, rank_title: 'Легенда' })
  const profile = store.getPublicProfile('r4-cap')!
  assert.equal(profile.level, 99)
  assert.equal(profile.rankProgressRatio, 1)
  assert.equal(profile.gamesUntilNextRank, 0)
  assert.equal(profile.completedGamesCount, 9101)
  // Мигриран профил над стария таван (старо ниво ≥ 99) — също 99 / 100 %.
  const old = store.getPublicProfile('lv-9300')!
  assert.deepEqual({ level: old.level, ratio: old.rankProgressRatio, until: old.gamesUntilNextRank, completed: old.completedGamesCount }, { level: 99, ratio: 1, until: 0, completed: 9300 })
  assert.equal(store.recordCompletedGameForProfile('r4-h', 'lv-9300', 'ludo_match', false).recorded, true)
  assert.equal(progressOf('lv-9300').rl, 99)
  assert.equal(progressOf('lv-9300').c, 9301)
})

await check('[R4d] Всички публични SELECT-и на профила носят rank_games_offset (мигриран профил се чете правилно и през списъчния път)', async () => {
  const src = (await import('node:fs')).readFileSync(resolve(__dirname, '../src/db/playerProgressStore.ts'), 'utf8')
  const selects = src.match(/pp\.completed_games_count,\s*\r?\n\s*pp\.won_games_count,/g) ?? []
  const withOffset = src.match(/pp\.completed_games_count,\s*\r?\n\s*pp\.rank_games_offset,\s*\r?\n\s*pp\.won_games_count,/g) ?? []
  assert.equal(selects.length, 0, 'няма SELECT без offset')
  assert.ok(withOffset.length >= 9, `SELECT-и с offset: ${withOffset.length}`)
  const byIds = store.getPublicProfilesByIds(['lv-4000', 'lv-3689'])
  for (const id of ['lv-4000', 'lv-3689']) {
    const viaGet = store.getPublicProfile(id)!
    const viaList = byIds.get(id)!
    assert.deepEqual([viaList.level, viaList.currentRankGames, viaList.nextRankGames, viaList.gamesUntilNextRank], [viaGet.level, viaGet.currentRankGames, viaGet.nextRankGames, viaGet.gamesUntilNextRank], id)
  }
  assert.equal(byIds.get('lv-4000')!.level, oldLevel(4000), 'нивото на мигриран профил е запазено и през списъчния път')
})

// ═══════════════════════════════════════════════════════════════════════
// R5: профилът показва прогреса спрямо текущото ниво
// ═══════════════════════════════════════════════════════════════════════
await check('[R5] Профил: „30 / 150“ и „Остават 120 игри“ (без ефективните 4080/4200); при ниво 99 — 100% и „Максимално ниво“', () => {
  const render = (profileId: string, light: boolean): string => {
    const profile = store.getPublicProfile(profileId)!
    return renderPlayerProfilePopup({ isOpen: true, seat: 'bottom', profile: profile as never, isOwnProfile: true, light })
  }
  const text = (html: string, attr: string): string => {
    const m = html.match(new RegExp(`${attr}="1"[^>]*>([^<]*)<`))
    assert.ok(m, `липсва ${attr}`)
    return m![1]!.trim()
  }
  // lv-3618 вече е 3619 игри след R4a (31/150): ползваме профил с offset, който не е пипан в R4 — lv-3700.
  const o = progressOf('lv-3700')
  assert.ok(o.o > 0)
  const progress = progressGames('lv-3700')
  const expectedCounter = `${progress.into} / ${progress.span}`
  const rich = render('lv-3700', true)
  assert.equal(text(rich, 'data-player-profile-rank-counter'), expectedCounter)
  assert.equal(text(rich, 'data-player-profile-rank-remaining'), `Остават ${progress.until} игри до следващо ниво`)
  const plain = render('lv-3700', false)
  assert.ok(plain.includes(expectedCounter) && plain.includes(`Остават ${progress.until} игри до следващо ниво`), 'и по подразбиране оформление')
  const effective = progressOf('lv-3700').c + o.o
  for (const html of [rich, plain]) {
    assert.ok(!html.includes(String(effective)) && !html.includes(new Intl.NumberFormat('bg-BG').format(effective)), 'ефективните игри не се показват')
    assert.ok(/(?:^|[^\d])3700(?:[^\d]|$)/.test(html) || /3\D700/.test(html), 'реалните игри са показани (картата „Игри“)')
  }
  // Максимално ниво.
  const max = render('r4-cap', true)
  assert.equal(text(max, 'data-player-profile-rank-counter'), '100%')
  assert.equal(text(max, 'data-player-profile-rank-remaining'), 'Максимално ниво')
  assert.ok(max.includes('width:100.00%'))
})

function seedProfile(id: string, games: number, level: number): void {
  after.prepare(
    `INSERT INTO profiles (profile_id, account_id, profile_kind, username, normalized_username, display_name, normalized_display_name, avatar_url, level, rank_title, skill_rating, status)
     VALUES (?, NULL, 'human', NULL, NULL, ?, ?, NULL, ?, ?, 1000, 'active')`,
  ).run(id, id, id, level, getRankTitleForLevel(level))
  after.prepare(`INSERT INTO profile_progress (profile_id, completed_games_count, won_games_count, rank_level) VALUES (?, ?, 0, ?)`).run(id, games, level)
}

store.close()
after.close()
await rm(workDir, { recursive: true, force: true }).catch(() => {})

console.log('\n' + '═'.repeat(75))
console.log(`Passed: ${passed}  Failed: ${failed}`)
console.log('═'.repeat(75) + '\n')
process.exit(failed > 0 ? 1 : 0)
