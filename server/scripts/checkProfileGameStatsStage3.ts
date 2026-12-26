/**
 * Етап 3 — отделна статистика по игра в публичния профил (данни).
 *
 *  [G1] Шестте брояча от Етап 1 стигат до публичния профил като gameStats (без нова заявка): през
 *       getPublicProfile, getPublicProfilesByIds и списъчните пътища; всички 9 SELECT-а ги носят.
 *  [G2] Четирите опции на менюто дават правилни Игри / Победи / Успех: Белот, Свара, Не се сърди
 *       човече — от gameStats; Обща статистика — от съществуващите общи броячи (дори да са различни
 *       от сбора по игри); липсващи данни → „—“, без изключения.
 *  [G3] gameStats не променя нищо друго в снимката (ниво, ранг, прогрес, оценки) и профил без
 *       profile_progress ред получава нули.
 *
 * Визуализацията и смяната без презареждане се проверяват в scripts/checkProfileGameStatsUi.ts.
 */
import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createPlayerProgressStore } from '../src/db/playerProgressStore.js'
import { createRankProgressSnapshot } from '../src/progression/rankProgression.js'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { getProfileGameStatsView } from '../../src/ui/overlays/renderPlayerProfilePopup.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const migrationsDir = resolve(__dirname, '../database/migrations')

let passed = 0
let failed = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) } catch (err) {
    failed++
    console.error(`  FAIL  ${label}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
  }
}

console.log('\ncheckProfileGameStatsStage3\n')

const workDir = await mkdtemp(join(tmpdir(), 'belot-gamestats-'))
const root = join(workDir, 'runner-root')
await mkdir(join(root, 'database', 'migrations'), { recursive: true })
for (const f of (await readdir(migrationsDir)).filter((x) => x.endsWith('.sql'))) {
  await copyFile(join(migrationsDir, f), join(root, 'database', 'migrations', f))
}
const origLog = console.log
console.log = () => {}
const ready = await ensureServerDatabaseReady({ serverRootOverride: root })
console.log = origLog
const db = new DatabaseSync(ready.databaseFilePath, { open: true, enableForeignKeyConstraints: true })
db.exec('PRAGMA foreign_keys = ON;')
const store = await createPlayerProgressStore(ready.databaseFilePath)

function seed(id: string, kind: 'human' | 'bot', progress: Record<string, number> | null): void {
  db.prepare(
    `INSERT INTO profiles (profile_id, account_id, profile_kind, username, normalized_username, display_name, normalized_display_name, avatar_url, level, rank_title, skill_rating, status)
     VALUES (?, ?, ?, NULL, NULL, ?, ?, NULL, 20, 'Напреднал', 1234, 'active')`,
  ).run(id, kind === 'human' ? `acc-${id}` : null, kind, `Играч ${id}`, `играч ${id}`)
  db.prepare(`INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 500)`).run(id)
  if (progress !== null) {
    db.prepare(
      `INSERT INTO profile_progress (profile_id, completed_games_count, won_games_count, rank_level,
         belot_completed_games_count, belot_won_games_count, svara_completed_games_count, svara_won_games_count, ludo_completed_games_count, ludo_won_games_count)
       VALUES (?, ?, ?, 20, ?, ?, ?, ?, ?, ?)`,
    ).run(id, progress.c!, progress.w!, progress.bc!, progress.bw!, progress.sc!, progress.sw!, progress.lc!, progress.lw!)
  }
}
// Общият брояч (200/100) е НАМЕРЕНО различен от сбора по игри (193/100) — „Обща статистика“ ползва общите.
const FULL = { c: 200, w: 100, bc: 120, bw: 70, sc: 40, sw: 10, lc: 33, lw: 20 }
seed('gs-human', 'human', FULL)
seed('gs-bot', 'bot', { c: 12, w: 5, bc: 12, bw: 5, sc: 0, sw: 0, lc: 0, lw: 0 })
seed('gs-new', 'human', null)

await check('[G1] gameStats стига до публичния профил през всички пътища; всички 9 SELECT-а носят шестте брояча', () => {
  // Етап 9Б: + „Домино“ (нови колони, 0 за профил без мачове на Домино).
  const zero = { completedGamesCount: 0, wonGamesCount: 0 }
  const expected = { belot: { completedGamesCount: 120, wonGamesCount: 70 }, svara: { completedGamesCount: 40, wonGamesCount: 10 }, ludo: { completedGamesCount: 33, wonGamesCount: 20 }, domino: zero }
  assert.deepEqual(store.getPublicProfile('gs-human')!.gameStats, expected)
  assert.deepEqual(store.getVisiblePublicProfile('gs-human')!.gameStats, expected)
  assert.deepEqual(store.getPublicProfilesByIds(['gs-human']).get('gs-human')!.gameStats, expected)
  assert.deepEqual(store.getPublicProfile('gs-bot')!.gameStats, { belot: { completedGamesCount: 12, wonGamesCount: 5 }, svara: { completedGamesCount: 0, wonGamesCount: 0 }, ludo: { completedGamesCount: 0, wonGamesCount: 0 }, domino: zero })

  const src = readFileSync(resolve(__dirname, '../src/db/playerProgressStore.ts'), 'utf8')
  const selects = src.match(/pp\.rank_games_offset,/g) ?? []
  assert.ok(selects.length >= 9)
  for (const game of ['belot', 'svara', 'ludo', 'domino']) {
    for (const kind of ['completed', 'won']) {
      const column = src.match(new RegExp(`pp\\.${game}_${kind}_games_count,`, 'g')) ?? []
      assert.equal(column.length, selects.length, `всеки SELECT носи pp.${game}_${kind}_games_count`)
    }
  }
  // Без нови заявки/JOIN-и: профилният SELECT остава един (същите LEFT JOIN-и), само с 6 колони повече.
  assert.ok(!/gameStats[\s\S]{0,200}database\.prepare/.test(src), 'mapper-ът не прави заявки')
})

await check('[G2] Петте опции: Белот / Свара / Не се сърди човече / Домино от gameStats, Обща статистика от общите броячи', () => {
  const profile = store.getPublicProfile('gs-human')!
  const view = (game: 'belot' | 'svara' | 'ludo' | 'domino' | 'all') => getProfileGameStatsView(profile as never, game)
  assert.deepEqual(view('domino'), { games: '0', wins: '0', rate: '—' }, 'Етап 9Б: Домино без мачове')
  assert.deepEqual(view('belot'), { games: '120', wins: '70', rate: '58%' })
  assert.deepEqual(view('svara'), { games: '40', wins: '10', rate: '25%' })
  assert.deepEqual(view('ludo'), { games: '33', wins: '20', rate: '61%' })
  assert.deepEqual(view('all'), { games: '200', wins: '100', rate: '50%' }, 'общите броячи, не сборът по игри (193)')
  // Без игри в избраната игра → „—“ за успех; липсващ gameStats (стар сървър) → „—“, общата статистика работи.
  assert.deepEqual(getProfileGameStatsView(store.getPublicProfile('gs-bot')! as never, 'svara'), { games: '0', wins: '0', rate: '—' })
  const withoutStats = { ...profile, gameStats: undefined }
  assert.deepEqual(getProfileGameStatsView(withoutStats as never, 'belot'), { games: '—', wins: '—', rate: '—' })
  assert.deepEqual(getProfileGameStatsView(withoutStats as never, 'all'), { games: '200', wins: '100', rate: '50%' })
  assert.deepEqual(getProfileGameStatsView({ ...profile, completedGamesCount: null, wonGamesCount: null } as never, 'all'), { games: '—', wins: '—', rate: '—' })
})

await check('[G3] gameStats не променя нивото, ранга, прогреса и оценките; профил без progress ред получава нули', () => {
  const { gameStats, ...rest } = store.getPublicProfile('gs-human')!
  assert.ok(gameStats !== undefined && gameStats !== null)
  assert.equal(rest.level, 20)
  assert.equal(rest.rankTitle, 'Напреднал')
  assert.equal(rest.skillRating, 1234)
  assert.equal(rest.completedGamesCount, 200)
  assert.equal(rest.wonGamesCount, 100)
  // Прогресът е точно този от createRankProgressSnapshot(200 игри) — gameStats не го пипа.
  const rank = createRankProgressSnapshot(200)
  assert.deepEqual(
    [rest.currentRankGames, rest.nextRankGames, rest.gamesUntilNextRank, rest.rankProgressRatio],
    [rank.currentRankGames, rank.nextRankGames, rank.gamesUntilNextRank, rank.progressRatio],
  )
  const fresh = store.getPublicProfile('gs-new')!
  assert.deepEqual(fresh.gameStats, { belot: { completedGamesCount: 0, wonGamesCount: 0 }, svara: { completedGamesCount: 0, wonGamesCount: 0 }, ludo: { completedGamesCount: 0, wonGamesCount: 0 }, domino: { completedGamesCount: 0, wonGamesCount: 0 } })
  assert.equal(fresh.completedGamesCount, 0)
})

store.close()
db.close()
await rm(workDir, { recursive: true, force: true }).catch(() => {})

console.log('\n' + '═'.repeat(75))
console.log(`Passed: ${passed}  Failed: ${failed}`)
console.log('═'.repeat(75) + '\n')
process.exit(failed > 0 ? 1 : 0)
