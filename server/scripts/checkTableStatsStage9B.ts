/**
 * checkTableStatsStage9B — Етап 9Б на Домино: приключил мач в ОБЩИТЕ системи — статистика на профилите, обща статистика, нива, дневни мисии, кампании, административни отчети (раздел 54 на docs/domino-architecture.md).
 * РЕАЛЕН мигриран сървърен хранилищен слой (всички миграции вкл. подготвените 20261226_00x), РЕАЛНИЯТ playerProgressStore и campaign stores, РЕАЛНИЯТ модул на мачовете на Домино върху изолираната му база
 * (реален outbox, рестарт, повторна обработка). Целеви проверки; без мутационни тестове и пълна регресия.
 *
 *   [1]  миграции: броячите на профила (2 колони); кампаниите приемат „domino“/„domino_win“, досегашните данни са запазени байт по байт, индексите са наново, повторно изпълнение — нищо
 *   [2]  обработчикът: строг разбор; +1 за ВСЕКИ участник; победа само без бот; анулирано → нищо; временна грешка → повторение без двойно отчитане
 *   [3]  реалната статистика: общи броячи + брояч „Домино“ + нива (преминаване на ниво) + дневни мисии (играна/спечелена) + журнал по мач; идемпотентност; изтрит профил; граница на мисиите
 *   [4]  реален мач до край (напускане → победа без бот; време → победа с бот; 4 играча): всички участници +1, напусналият също, заместените също
 *   [5]  анулиран мач (рестарт): без статистика, прогрес, мисии, кампании
 *   [6]  устойчивост: срив преди доставката и частичен успех → довършване след рестарт точно веднъж; повторна обработка на доставеното
 *   [7]  административен отчет „Изиграни игри“: приключилите мачове на Домино по софийските дни; анулирани/текущи не се броят; без таблица → 0; общата сума
 *   [8]  кампании: общо правило/индивидуално правило, „само победа“/„всички участници“, победа с бот без кампания за победа, идемпотентност, вид маса, изключено правило, архив (единици, готовност), подсказка
 *   [9]  правилата на кампаниите: версиите на правилата са стабилни за досегашните набори и четат стари версии без „domino“
 *   [10] клиент и документация (статично): профилна статистика, админ отчет, админ панел на кампаниите, свързване в index.ts, раздел 54
 *
 * Пускане: npm run check:domino-stats-stage9b (от папка server).
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

process.env.CAMPAIGNS_FEATURE_ENABLED = '1'

import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createPlayerProgressStore, GAMES_PLAYED_SQL, type PlayerProgressStore } from '../src/db/playerProgressStore.js'
import { createCampaignAdminStore, NEW_CAMPAIGN_DEFAULT_RULE, type CampaignAdminSaveInput, type CampaignAdminStore } from '../src/campaigns/campaignAdminStore.js'
import { createCampaignsStore, type CampaignsStore } from '../src/campaigns/campaignsStore.js'
import { createCampaignCreditStore, type CampaignCreditStore } from '../src/campaigns/campaignCreditStore.js'
import { createCampaignArchiveStore, type CampaignArchiveStore } from '../src/campaigns/campaignArchiveStore.js'
import { recordDominoMatchForCampaign } from '../src/campaigns/campaignGameHooks.js'
import { describeCampaignEarnHint } from '../src/campaigns/campaignEarnHint.js'
import { campaignRuleSetAt, parseCampaignEarnRuleSet, serializeCampaignEarnRuleSet, type CampaignEarnRuleSet } from '../src/campaigns/campaignEarnRuleSet.js'
import { createDominoCompletionHandler, DOMINO_COMPLETION_SOURCE, readDominoFinishedPayload, type DominoCompletionCampaignInput } from '../src/games/domino/integration/dominoCompletion.js'
import type { DominoOutboxEvent } from '../src/games/domino/store/index.js'
import { createRankProgressSnapshot } from '../src/progression/rankProgression.js'
import { T0 } from './dominoTestTable.js'
import { P, createStartWorld, type StartWorld } from './dominoStartTestWorld.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const repoRoot = resolve(serverRoot, '..')

let passedChecks = 0
let failedChecks = 0
let assertions = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const startedAt = Date.now()
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - startedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
function ok(condition: unknown, message = 'assertion'): void { assertions += 1; assert.ok(condition, message) }
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }

const DAY = 86_400_000
const iso = (ms: number): string => new Date(ms).toISOString()
const NOW = Date.now()

// ── Общата мигрирана база (шаблон) и среди ──────────────────────────────────────────────────────────────

const workDir = mkdtempSync(join(tmpdir(), 'pika-domino-stats-9b-'))
const templatePath = join(workDir, 'template.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: templatePath })
{
  const db = new DatabaseSync(templatePath)
  // Каталогът на входовете (общият) — за индивидуалните правила на кампаниите.
  db.prepare('INSERT OR IGNORE INTO match_rooms (stake_amount, min_level, prize_amount, is_enabled, site_commission_bps) VALUES (?, 1, ?, 1, 2000)').run(5000, 8000)
  // Активни мисии „изиграна игра“ / „спечелена игра“ (общите — не са по игра).
  const ins = db.prepare(`INSERT OR IGNORE INTO mission_templates (mission_id, mission_type, title, target_count, reward_yellow_coins, is_active, is_staged, sort_order) VALUES (?, ?, ?, 3, 10, 1, 0, 0)`)
  ins.run('m-play-9b', 'play_games', 'Изиграй игри')
  ins.run('m-win-9b', 'win_games', 'Спечели игри')
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  db.close()
}

type Env = {
  path: string
  raw: DatabaseSync
  progress: PlayerProgressStore
  admin: CampaignAdminStore
  campaigns: CampaignsStore
  credit: CampaignCreditStore
  archive: CampaignArchiveStore
  close: () => void
}
let envSeq = 0
async function makeEnv(): Promise<Env> {
  envSeq += 1
  const path = join(workDir, `env-${envSeq}.sqlite`)
  const template = new DatabaseSync(templatePath)
  template.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`)
  template.close()
  const raw = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  raw.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
  const progress = await createPlayerProgressStore(path)
  const admin = await createCampaignAdminStore(path)
  const campaigns = await createCampaignsStore(path)
  const credit = await createCampaignCreditStore(path)
  const archive = await createCampaignArchiveStore(path, credit)
  return { path, raw, progress, admin, campaigns, credit, archive, close: () => { archive.close(); credit.close(); campaigns.close(); admin.close(); progress.close(); raw.close() } }
}
function profile(env: Env, id: string): string {
  env.raw.prepare(`INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name, profile_kind) VALUES (?, ?, ?, 'human')`).run(id, id, id.toLowerCase())
  return id
}
const one = <T>(db: DatabaseSync, sql: string, ...params: unknown[]): T => {
  const row = db.prepare(sql).get(...(params as Array<string | number | null>))
  return (row === undefined ? undefined : { ...row }) as T
}
const progressOf = (env: Env, id: string): { completed: number; won: number; dominoCompleted: number; dominoWon: number; belotCompleted: number; rank: number } | undefined =>
  one(env.raw, `SELECT completed_games_count AS completed, won_games_count AS won, domino_completed_games_count AS dominoCompleted, domino_won_games_count AS dominoWon,
    belot_completed_games_count AS belotCompleted, rank_level AS rank FROM profile_progress WHERE profile_id = ?`, id)
const missionCount = (env: Env, id: string, missionId: string): number => Number(one<{ n: number }>(env.raw, 'SELECT COALESCE(SUM(progress_count), 0) AS n FROM player_mission_progress WHERE profile_id = ? AND mission_id = ?', id, missionId).n)
const ledgerOf = (env: Env, matchId: string): Array<{ id: string; win: number; source: string }> =>
  (env.raw.prepare('SELECT profile_id AS id, did_win AS win, source FROM profile_completed_game_ledger WHERE scope_id = ? ORDER BY profile_id').all(matchId) as Array<{ id: string; win: number; source: string }>).map((row) => ({ ...row }))

/** Събитие „мачът е приключил“ така, както го записва хранилището (раздел 47.4). */
function finishedEvent(matchId: string, participants: string[], winnerId: string, winnerControlledByBot: boolean, finishedAt = T0 + 600_000, entryFee = 5000): DominoOutboxEvent {
  return {
    outboxId: 1, matchId, eventType: 'match-finished', idempotencyKey: `domino:match-finished:${matchId}`, createdAt: finishedAt, deliveredAt: null, deliveryAttempts: 0,
    payload: { v: 1, event: 'match-finished', matchId, revision: 9, finishedAt, winnerId, reason: 'target', winnerControlledByBot, initialPlayerCount: participants.length, entryFee, participants: participants.map((profileId, seat) => ({ profileId, seat, status: seat === 3 ? 'leaving' : 'active', score: 10 * seat })) },
  }
}
const cancelledEvent = (matchId: string, participants: string[]): DominoOutboxEvent => ({
  outboxId: 2, matchId, eventType: 'match-cancelled', idempotencyKey: `domino:match-cancelled:${matchId}`, createdAt: T0, deliveredAt: null, deliveryAttempts: 0,
  payload: { v: 1, event: 'match-cancelled', matchId, reason: 'unrecoverable', cancelledAt: T0, initialPlayerCount: participants.length, participants: participants.map((profileId, seat) => ({ profileId, seat, status: 'active' })) },
})

/** Обработчикът върху РЕАЛНИТЕ хранилища на средата (като в index.ts). */
function realHandler(env: Env, extra: { failProfile?: (profileId: string) => boolean; campaigns?: boolean; entryFee?: number | null } = {}) {
  const errors: unknown[] = []
  const campaignCalls: DominoCompletionCampaignInput[] = []
  const handler = createDominoCompletionHandler({
    recordProfile: (matchId, profileId, didWin) => (extra.failProfile?.(profileId) === true ? false : env.progress.recordCompletedGameForProfile(matchId, profileId, DOMINO_COMPLETION_SOURCE, didWin).ok),
    ...(extra.campaigns === true ? {
      readEntryFee: () => ({ status: 'ok' as const, value: extra.entryFee === undefined ? 5000 : extra.entryFee }),
      rewardCampaign: (input: DominoCompletionCampaignInput) => {
        campaignCalls.push(input)
        return recordDominoMatchForCampaign({ campaignCreditStore: env.credit, matchId: input.matchId, entryFee: input.entryFee, finishedAtMs: input.finishedAtMs, winnerProfileId: input.winnerProfileId, winnerControlledByBot: input.winnerControlledByBot, participants: input.participants })
      },
    } : {}),
    onError: (cause) => { errors.push(cause) },
  })
  return { handler, errors, campaignCalls }
}

// ── [1] ──────────────────────────────────────────────────────────────

await check('[1] миграции: броячите на профила; кампаниите приемат domino/domino_win; досегашните данни са запазени; индексите са наново; повторно изпълнение — нищо', async () => {
  // Всички миграции без двете нови (002 и 003) → данни → после двете през реалния runner.
  const root = join(workDir, 'mig-root')
  mkdirSync(join(root, 'database', 'migrations'), { recursive: true })
  const all = (await import('node:fs')).readdirSync(join(serverRoot, 'database', 'migrations')).filter((name) => name.endsWith('.sql')).sort()
  const stats = '20261226_002_add_domino_profile_stats_counters.sql'
  const campaignsMigration = '20261226_003_campaigns_domino.sql'
  ok(all.includes(stats) && all.includes(campaignsMigration), 'both Stage 9B migrations exist')
  ok(all.indexOf(stats) > all.indexOf('20261226_001_create_domino_store.sql') && all.indexOf(campaignsMigration) > all.indexOf(stats), 'ordered after the Stage 9A migration')
  for (const name of all) if (name !== stats && name !== campaignsMigration) cpSync(join(serverRoot, 'database', 'migrations', name), join(root, 'database', 'migrations', name))
  const first = await ensureServerDatabaseReady({ serverRootOverride: root })
  const db = new DatabaseSync(first.databaseFilePath, { enableForeignKeyConstraints: true })
  try {
    ok(!(db.prepare("SELECT name FROM pragma_table_info('profile_progress')").all() as Array<{ name: string }>).some((column) => column.name === 'domino_completed_games_count'), 'no Domino counter yet')
    // Данни в досегашните таблици (кампания, правило, начисления, архив).
    db.prepare(`INSERT INTO profiles (profile_id, display_name, normalized_display_name, profile_kind) VALUES ('mig-p', 'mig-p', 'mig-p', 'human')`).run()
    db.prepare(`INSERT INTO profile_progress (profile_id, completed_games_count, won_games_count) VALUES ('mig-p', 7, 3)`).run()
    db.prepare(`INSERT INTO campaigns (campaign_id, name, starts_at, ends_at, status, unit_name_singular, unit_name_plural) VALUES ('c-old', 'Стара', '2026-01-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', 'active', 'тиква', 'тикви')`).run()
    db.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win, credit_mode) VALUES ('c-old', 'svara', 5000, 2, 'all_participants')`).run()
    db.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at, created_at) VALUES ('c-old', 'mig-p', 'ludo_win', 'm-1', 4, '2026-03-03T10:00:00.000Z', '2026-03-03 10:00:01')`).run()
    db.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at) VALUES ('c-old', NULL, 'admin_adjustment', 'adj-1', 1, '2026-03-04T10:00:00.000Z')`).run()
    const before = {
      rules: db.prepare('SELECT * FROM campaign_earn_rules ORDER BY campaign_id, game_kind, stake_amount').all().map((row) => ({ ...row })),
      ledger: db.prepare('SELECT * FROM campaign_unit_ledger ORDER BY source_type, source_id').all().map((row) => ({ ...row })),
      campaign: { ...db.prepare('SELECT * FROM campaigns WHERE campaign_id = ?').get('c-old') },
    }
    db.close()
    // Двете миграции през същия runner.
    cpSync(join(serverRoot, 'database', 'migrations', stats), join(root, 'database', 'migrations', stats))
    cpSync(join(serverRoot, 'database', 'migrations', campaignsMigration), join(root, 'database', 'migrations', campaignsMigration))
    await ensureServerDatabaseReady({ serverRootOverride: root })
    const after = new DatabaseSync(first.databaseFilePath, { enableForeignKeyConstraints: true })
    try {
      const recorded = (after.prepare('SELECT filename FROM server_migrations WHERE filename IN (?, ?) ORDER BY filename').all(stats, campaignsMigration) as Array<{ filename: string }>).map((row) => row.filename)
      eq(recorded, [stats, campaignsMigration], 'both are recorded by the shared runner')
      eq({ ...after.prepare('SELECT domino_completed_games_count AS c, domino_won_games_count AS w, completed_games_count AS total FROM profile_progress WHERE profile_id = ?').get('mig-p') }, { c: 0, w: 0, total: 7 }, 'existing rows: Domino counters start at 0, the totals are untouched')
      eq(after.prepare('SELECT * FROM campaign_earn_rules ORDER BY campaign_id, game_kind, stake_amount').all().map((row) => ({ ...row })), before.rules, 'earn rules are preserved')
      eq(after.prepare('SELECT * FROM campaign_unit_ledger ORDER BY source_type, source_id').all().map((row) => ({ ...row })), before.ledger, 'the unit ledger is preserved (incl. the NULL profile and the creation time)')
      const campaignAfter = { ...after.prepare('SELECT * FROM campaigns WHERE campaign_id = ?').get('c-old') } as Record<string, unknown>
      eq(campaignAfter.default_rule_domino, 0, 'an existing campaign has Domino switched off')
      delete campaignAfter.default_rule_domino
      eq(campaignAfter, before.campaign, 'nothing else of the campaign changed')
      // Новите допустими стойности; непознати — още отказани; индексите са наново.
      after.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win, credit_mode) VALUES ('c-old', 'domino', 5000, 1, 'winner_only')`).run()
      after.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at) VALUES ('c-old', 'mig-p', 'domino_win', 'dm-1', 1, '2026-03-05T10:00:00.000Z')`).run()
      assert.throws(() => after.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win) VALUES ('c-old', 'chess', 5000, 1)`).run(), /CHECK/i)
      assert.throws(() => after.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at) VALUES ('c-old', 'mig-p', 'chess_win', 'x', 1, '2026-03-05T10:00:00.000Z')`).run(), /CHECK/i)
      assert.throws(() => after.prepare(`INSERT INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at) VALUES ('c-old', 'mig-p', 'domino_win', 'dm-1', 1, '2026-03-05T10:00:00.000Z')`).run(), /UNIQUE|PRIMARY/i, 'the natural key still makes a repeat impossible')
      assertions += 3
      const indexes = (after.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'campaign_unit_ledger' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name)
      eq(indexes, ['idx_campaign_unit_ledger_event_at', 'idx_campaign_unit_ledger_profile', 'idx_campaign_unit_ledger_profile_source'], 'the three indexes exist again')
      eq(after.prepare('PRAGMA foreign_key_check').all().length, 0, 'no foreign key violation')
      ok(Number((after.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('campaign_archive_summary') WHERE name = 'units_from_domino'").get() as { n: number }).n) === 1, 'the archive summary has units_from_domino')
    } finally { after.close() }
    // Повторно изпълнение на runner-а: нищо.
    const recordedBefore = (new DatabaseSync(first.databaseFilePath).prepare('SELECT COUNT(*) AS n FROM server_migrations').get() as { n: number }).n
    await ensureServerDatabaseReady({ serverRootOverride: root })
    eq((new DatabaseSync(first.databaseFilePath).prepare('SELECT COUNT(*) AS n FROM server_migrations').get() as { n: number }).n, recordedBefore, 'a second run applies nothing')
  } finally { try { if (db.isOpen) db.close() } catch { /* затворена */ } }
})

// ── [2] ──────────────────────────────────────────────────────────────

await check('[2] обработчикът: строг разбор; +1 за ВСЕКИ участник; победа само без бот; анулирано → нищо; временна грешка → повторение без двойно отчитане', () => {
  const calls: Array<[string, string, boolean]> = []
  let failing = new Set<string>()
  const errors: unknown[] = []
  const handler = createDominoCompletionHandler({ recordProfile: (matchId, profileId, didWin) => { calls.push([matchId, profileId, didWin]); return !failing.has(profileId) }, onError: (cause) => { errors.push(cause) } })
  // Човешка победа: всички участници (вкл. този с 'leaving') получават мач; победа — само на победителя.
  eq(handler.handle(finishedEvent('m1', ['a', 'b', 'c', 'd'], 'b', false)), 'done')
  eq(calls, [['m1', 'a', false], ['m1', 'b', true], ['m1', 'c', false], ['m1', 'd', false]], 'every participant once; the win only for the human winner')
  // Победа под управление на бот: всички +1 мач, НИКОЙ победа (победителят също).
  calls.length = 0
  eq(handler.handle(finishedEvent('m2', ['a', 'b'], 'a', true)), 'done')
  eq(calls, [['m2', 'a', false], ['m2', 'b', false]], 'a bot-controlled victory records no win')
  // Анулиран мач — нищо.
  calls.length = 0
  eq(handler.handle(cancelledEvent('m3', ['a', 'b'])), 'done')
  eq(calls, [], 'a cancelled match carries nothing')
  // Временна грешка: retry; повторението записва всички (идемпотентността е на писача).
  failing = new Set(['b'])
  eq(handler.handle(finishedEvent('m4', ['a', 'b'], 'a', false)), 'retry')
  failing = new Set()
  eq(handler.handle(finishedEvent('m4', ['a', 'b'], 'a', false)), 'done')
  // Изключение в писача: retry, не хвърля.
  const throwing = createDominoCompletionHandler({ recordProfile: () => { throw new Error('db down') }, onError: (cause) => { errors.push(cause) } })
  eq(throwing.handle(finishedEvent('m5', ['a', 'b'], 'a', false)), 'retry')
  ok(errors.some((cause) => String(cause).includes('db down')), 'the failure is reported')
  // Повреден товар: никога не се повтаря безкрайно и никога не хвърля.
  errors.length = 0
  for (const bad of [null, 'x', {}, { event: 'match-finished' }, { event: 'match-finished', matchId: 'm', winnerId: 'zz', winnerControlledByBot: false, finishedAt: 1, participants: [{ profileId: 'a' }, { profileId: 'b' }] },
    { event: 'match-finished', matchId: 'm', winnerId: 'a', winnerControlledByBot: 'no', finishedAt: 1, participants: [{ profileId: 'a' }, { profileId: 'b' }] },
    { event: 'match-finished', matchId: 'm', winnerId: 'a', winnerControlledByBot: false, finishedAt: 1, participants: [{ profileId: 'a' }, { profileId: 'a' }] },
    { event: 'match-finished', matchId: 'm', winnerId: 'a', winnerControlledByBot: false, finishedAt: 1, participants: [{ profileId: 'a' }] }]) {
    ok(readDominoFinishedPayload(bad) === null, `rejected: ${JSON.stringify(bad)}`)
    calls.length = 0
    eq(handler.handle({ ...finishedEvent('m6', ['a', 'b'], 'a', false), payload: bad }), 'done')
    eq(calls, [], 'a malformed payload records nothing')
  }
  eq(errors.length, 8, 'each malformed payload is reported')
  // Кампании: непълен вход/хранилище → повторение; безплатен мач → няма кампания.
  const campaignCalls: DominoCompletionCampaignInput[] = []
  let entry: { status: 'ok'; value: number | null } | { status: 'unavailable' } = { status: 'unavailable' }
  let campaignOk = true
  const withCampaigns = createDominoCompletionHandler({ recordProfile: () => true, readEntryFee: () => entry, rewardCampaign: (input) => { campaignCalls.push(input); return campaignOk } })
  eq(withCampaigns.handle(finishedEvent('m7', ['a', 'b'], 'a', false)), 'retry', 'the entry fee is unavailable → retry')
  entry = { status: 'ok', value: null }
  eq(withCampaigns.handle(finishedEvent('m7', ['a', 'b'], 'a', false)), 'done', 'no table record → nothing to reward')
  entry = { status: 'ok', value: 0 }
  eq(withCampaigns.handle(finishedEvent('m7', ['a', 'b'], 'a', false)), 'done', 'a free match is not a campaign match')
  eq(campaignCalls, [])
  entry = { status: 'ok', value: 5000 }
  campaignOk = false
  eq(withCampaigns.handle(finishedEvent('m7', ['a', 'b'], 'a', true, T0 + 5)), 'retry', 'a campaign failure → retry')
  campaignOk = true
  eq(withCampaigns.handle(finishedEvent('m7', ['a', 'b'], 'a', true, T0 + 5)), 'done')
  eq(campaignCalls[campaignCalls.length - 1], { matchId: 'm7', entryFee: 5000, finishedAtMs: T0 + 5, winnerProfileId: 'a', winnerControlledByBot: true, participants: ['a', 'b'] })
})

// ── [3] ──────────────────────────────────────────────────────────────

await check('[3] реалната статистика: общи броячи + брояч „Домино“ + ниво + дневни мисии + журнал; идемпотентност; изтрит профил; граница на мисиите', async () => {
  const env = await makeEnv()
  try {
    for (const id of ['a', 'b', 'c']) profile(env, id)
    // Ниво: профил на ръба на следващо ниво (остава 1 мач).
    env.raw.prepare('INSERT INTO profile_progress (profile_id, completed_games_count, won_games_count) VALUES (?, ?, 0)').run('c', 0)
    let edge = 0
    while (createRankProgressSnapshot(edge).gamesUntilNextRank > 1) edge += 1
    const levelBefore = createRankProgressSnapshot(edge).rankLevel
    env.raw.prepare('UPDATE profile_progress SET completed_games_count = ?, rank_level = ? WHERE profile_id = ?').run(edge, levelBefore, 'c')
    const { handler, errors } = realHandler(env)
    eq(handler.handle(finishedEvent('dm-1', ['a', 'b', 'c'], 'a', false)), 'done')
    eq(progressOf(env, 'a'), { completed: 1, won: 1, dominoCompleted: 1, dominoWon: 1, belotCompleted: 0, rank: 1 }, 'the winner: +1 match, +1 win, in the Domino counter too')
    eq(progressOf(env, 'b'), { completed: 1, won: 0, dominoCompleted: 1, dominoWon: 0, belotCompleted: 0, rank: 1 }, 'a loser: +1 match only')
    const cAfter = progressOf(env, 'c')!
    eq([cAfter.completed, cAfter.dominoCompleted, cAfter.rank], [edge + 1, 1, levelBefore + 1], 'the level progress follows the general counter (no separate rules)')
    eq(ledgerOf(env, 'dm-1'), [{ id: 'a', win: 1, source: 'domino_match' }, { id: 'b', win: 0, source: 'domino_match' }, { id: 'c', win: 0, source: 'domino_match' }], 'one journal row per participant, keyed by the match')
    // Дневни мисии (общите): изиграна игра — всички; спечелена — само победителят.
    eq([missionCount(env, 'a', 'm-play-9b'), missionCount(env, 'a', 'm-win-9b'), missionCount(env, 'b', 'm-play-9b'), missionCount(env, 'b', 'm-win-9b')], [1, 1, 1, 0], 'daily missions: play for all, win for the winner only')
    // Идемпотентност: повторна обработка на същото събитие — нищо ново.
    const snapshot = JSON.stringify(['a', 'b', 'c'].map((id) => progressOf(env, id)))
    for (let i = 0; i < 3; i += 1) eq(handler.handle(finishedEvent('dm-1', ['a', 'b', 'c'], 'a', false)), 'done')
    eq(JSON.stringify(['a', 'b', 'c'].map((id) => progressOf(env, id))), snapshot, 'repeating the event changes nothing')
    eq([missionCount(env, 'a', 'm-play-9b'), missionCount(env, 'a', 'm-win-9b')], [1, 1], 'missions are not accrued twice')
    // Победа под управление на бот: мач за всички; победа/мисия за победа — за никого.
    handler.handle(finishedEvent('dm-2', ['a', 'b'], 'a', true))
    eq([progressOf(env, 'a')!.completed, progressOf(env, 'a')!.won, progressOf(env, 'a')!.dominoWon, missionCount(env, 'a', 'm-play-9b'), missionCount(env, 'a', 'm-win-9b')], [2, 1, 1, 2, 1], 'bot-controlled victory: the match counts, the win and the win mission do not')
    eq(ledgerOf(env, 'dm-2').map((row) => row.win), [0, 0])
    // Анулиран мач: нищо (и никакъв журнален ред).
    handler.handle(cancelledEvent('dm-3', ['a', 'b']))
    eq(ledgerOf(env, 'dm-3'), [], 'a cancelled match writes nothing')
    // Изтрит профил: без грешка, без запис, обработката завършва.
    eq(handler.handle(finishedEvent('dm-4', ['a', 'deleted-0123456789abcdef0123456789abcdef'], 'a', false)), 'done', 'a deleted profile is a no-op (the event is not stuck)')
    eq(ledgerOf(env, 'dm-4').map((row) => row.id), ['a'])
    // Граница на дневните мисии: мач, приключил ПРЕДИ границата, се отчита в статистиката, но не дава мисии.
    const cutover = Number(one<{ v: string }>(env.raw, "SELECT setting_value AS v FROM admin_settings WHERE setting_key = 'profile_stats_v2_cutover_ms'").v)
    env.raw.prepare(`INSERT INTO domino_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256, created_at_ms, updated_at_ms, finished_at_ms)
      VALUES ('dm-old', 1, 3, 'finished', '{}', ?, 1, 1, ?)`).run('0'.repeat(64), cutover - 3_600_000)
    const playBefore = missionCount(env, 'b', 'm-play-9b')
    handler.handle(finishedEvent('dm-old', ['b', 'c'], 'b', false, cutover - 3_600_000))
    eq([progressOf(env, 'b')!.dominoCompleted, missionCount(env, 'b', 'm-play-9b')], [3, playBefore], 'an old match counts in the statistics but gives no daily mission (no back-dated missions)')
    eq(errors, [])
    // Моментната снимка на профила носи броячите по игра.
    const view = env.progress.getPublicProfile('a')
    // „a“: dm-1 (победа), dm-2 (победа с бот — без победа), dm-4 (победа) → 3 мача, 2 победи.
    eq([view?.gameStats?.domino.completedGamesCount, view?.gameStats?.domino.wonGamesCount, view?.gameStats?.belot.completedGamesCount], [3, 2, 0], 'the public profile snapshot carries the Domino counters')
    ok(view?.completedGamesCount === 3 && view.wonGamesCount === 2, 'the general counters include Domino')
  } finally { env.close() }
})

// ── Реален мач в изолираната база на Домино, отчитан в общата база на средата ─────────────────────────

type Reality = { env: Env; world: StartWorld; handlerErrors: unknown[]; campaignCalls: DominoCompletionCampaignInput[] }
async function makeReality(options: { campaigns?: boolean } = {}): Promise<Reality> {
  const env = await makeEnv()
  const { handler, errors, campaignCalls } = realHandler(env, { campaigns: options.campaigns === true })
  const world = createStartWorld({ finance: true, outboxHandlers: [handler] })
  world.boot()
  for (let i = 1; i <= 6; i += 1) { profile(env, P(i)); world.setBalance(i, 50_000) }
  return { env, world, handlerErrors: errors, campaignCalls }
}
const resultRow = (w: StartWorld, matchId: string) => one<{ winner_profile_id: string; winner_controlled_by_bot: number; reason: string }>(w.peek, 'SELECT winner_profile_id, winner_controlled_by_bot, reason FROM domino_match_results WHERE match_id = ?', matchId)
const delivered = (w: StartWorld, matchId: string): boolean => w.outboxRows().some((row) => row.match_id === matchId && row.delivered_at_ms !== null)

await check('[4] реален мач до край: напускане → победа без бот; време → победа с бот; 4 играча (напусналият и заместените също +1 мач)', async () => {
  const { env, world: w, handlerErrors } = await makeReality()
  try {
    // (а) 2 играча: p2 напуска → p1 печели (човек) — победа и мисия за победа.
    w.fillPair({ entryFee: 5000 }, 1, 2)
    const human = w.activeMatchOf(1)!
    w.pump(1500)
    const c2 = w.openConnection(2)
    w.channelSend(c2, { type: 'submit_domino_command', matchId: human, requestId: 'leave-human', command: { type: 'leave' } })
    w.playToEnd(human)
    w.pump(15_000)
    const humanResult = resultRow(w, human)
    eq([humanResult.winner_profile_id, humanResult.winner_controlled_by_bot, humanResult.reason], [P(1), 0, 'last-remaining'], 'the remaining human wins')
    ok(delivered(w, human), 'the outbox event is delivered only after every handler is done')
    eq(ledgerOf(env, human), [{ id: P(1), win: 1, source: 'domino_match' }, { id: P(2), win: 0, source: 'domino_match' }], 'the leaver also gets +1 match; only the human winner gets the win')
    eq([progressOf(env, P(1))!.dominoWon, progressOf(env, P(2))!.dominoWon, missionCount(env, P(1), 'm-win-9b'), missionCount(env, P(2), 'm-play-9b')], [1, 0, 1, 1])
    // (б) 2 играча, никой не играе: и двамата са заместени от бот → победител под управление на бот.
    w.fillPair({ entryFee: 5000 }, 3, 4)
    const bots = w.activeMatchOf(3)!
    w.playToEnd(bots)
    w.pump(15_000)
    const botResult = resultRow(w, bots)
    eq(botResult.winner_controlled_by_bot, 1, 'the winner was controlled by a bot at the end')
    eq(ledgerOf(env, bots).map((row) => [row.id, row.win]), [[P(3), 0], [P(4), 0]], 'both replaced players get +1 match; nobody gets a win')
    eq([progressOf(env, P(3))!.completed, progressOf(env, P(3))!.won, progressOf(env, P(4))!.dominoCompleted, progressOf(env, P(4))!.dominoWon], [1, 0, 1, 0])
    eq([missionCount(env, P(3), 'm-play-9b'), missionCount(env, P(3), 'm-win-9b'), missionCount(env, P(4), 'm-win-9b')], [1, 0, 0], 'the play mission counts, the win mission does not')
    ok(delivered(w, bots))
    // (в) 4 играча: p6 напуска, останалите са заместени от бот.
    for (let i = 1; i <= 4; i += 1) w.setBalance(i, 50_000)
    const room = w.create(1, { capacity: 4, entryFee: 5000, startMode: 'auto' })!
    for (const i of [2, 3, 4]) w.join(i, room)
    const four = w.activeMatchOf(1)!
    w.pump(1500)
    const c4 = w.openConnection(4)
    w.channelSend(c4, { type: 'submit_domino_command', matchId: four, requestId: 'leave-four', command: { type: 'leave' } })
    w.playToEnd(four)
    w.pump(15_000)
    eq(ledgerOf(env, four).map((row) => row.id), [P(1), P(2), P(3), P(4)], 'all four initial participants are recorded (the leaver too)')
    eq(ledgerOf(env, four).filter((row) => row.win === 1).length <= 1, true, 'at most one win')
    ok(delivered(w, four))
    eq([progressOf(env, P(1))!.dominoCompleted, progressOf(env, P(4))!.dominoCompleted], [2, 2], 'one match counted once per match, not per round (p1: the leave match + the 4-player match; p4: the bot match + the 4-player match)')
    eq(handlerErrors, [])
    eq(w.proc.errors.map(String), [])
  } finally { w.dispose(); env.close() }
})

// ── [5] ──────────────────────────────────────────────────────────────

await check('[5] анулиран мач (автоматично при рестарт): без статистика, прогрес, мисии, кампании; изиграният преди това мач остава', async () => {
  const { env, world: w } = await makeReality({ campaigns: true })
  try {
    w.fillPair({ entryFee: 5000 }, 1, 2)
    const match = w.activeMatchOf(1)!
    w.peek.prepare('UPDATE domino_match_snapshots SET snapshot_sha256 = ? WHERE match_id = ?').run('0'.repeat(64), match)
    w.crash(); w.restart(); w.boot()
    eq(one<{ match_status: string }>(w.peek, 'SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', match).match_status, 'cancelled')
    w.pump(30_000)
    ok(w.outboxRows().filter((row) => row.match_id === match).every((row) => row.event_type === 'match-cancelled' && row.delivered_at_ms !== null), 'the cancellation event was processed by every handler')
    eq([ledgerOf(env, match), progressOf(env, P(1)), progressOf(env, P(2)), missionCount(env, P(1), 'm-play-9b')], [[], undefined, undefined, 0], 'nothing was recorded for a cancelled match')
    eq(Number(one<{ n: number }>(env.raw, 'SELECT COUNT(*) AS n FROM campaign_unit_ledger').n), 0, 'no campaign units')
  } finally { w.dispose(); env.close() }
})

// ── [6] ──────────────────────────────────────────────────────────────

await check('[6] устойчивост: частичен успех и срив преди доставката → довършване след рестарт точно веднъж; повторна обработка на доставеното', async () => {
  const env = await makeEnv()
  let failBoth = true
  const { handler } = realHandler(env, { failProfile: (profileId) => failBoth && profileId === P(2) })
  const w = createStartWorld({ finance: true, outboxHandlers: [handler] })
  try {
    w.boot()
    for (let i = 1; i <= 2; i += 1) { profile(env, P(i)); w.setBalance(i, 50_000) }
    w.fillPair({ entryFee: 5000 }, 1, 2)
    const match = w.activeMatchOf(1)!
    w.pump(1500)
    w.channelSend(w.openConnection(2), { type: 'submit_domino_command', matchId: match, requestId: 'l', command: { type: 'leave' } })
    w.playToEnd(match)
    w.pump(15_000)
    // p1 е отчетен, p2 — не; събитието НЕ е доставено (повтаря се).
    eq(ledgerOf(env, match).map((row) => row.id), [P(1)], 'partial success: p1 recorded, p2 failed')
    ok(!delivered(w, match), 'the event stays undelivered while a participant is not recorded')
    // Срив (без спиране) и нов процес: събитието се чете от трайния ред; грешката е отстранена.
    w.crash()
    failBoth = false
    w.restart()
    w.boot()
    w.pump(120_000)
    eq(ledgerOf(env, match).map((row) => row.id), [P(1), P(2)], 'after the restart the missing participant is recorded')
    eq([progressOf(env, P(1))!.completed, progressOf(env, P(2))!.completed, progressOf(env, P(1))!.won], [1, 1, 1], 'exactly one match each — p1 was not counted a second time')
    ok(delivered(w, match), 'delivered once everything is recorded')
    // Още два рестарта и ръчно повторно пускане на доставеното: нищо ново.
    for (let i = 0; i < 2; i += 1) { w.crash(); w.restart(); w.boot(); w.pump(30_000) }
    const delivered1 = w.outboxRows().find((row) => row.match_id === match)!
    const event = (w.proc.store.getOutboxForMatch(match) as { status: 'ok'; value: DominoOutboxEvent[] }).value.find((item) => item.eventType === 'match-finished')!
    ok(delivered1.delivered_at_ms !== null && event !== undefined)
    for (let i = 0; i < 3; i += 1) eq(handler.handle(event), 'done')
    eq([progressOf(env, P(1))!.completed, progressOf(env, P(2))!.completed, progressOf(env, P(1))!.dominoWon, missionCount(env, P(1), 'm-play-9b')], [1, 1, 1, 1], 'restarts and repeated processing never count twice')
  } finally { w.dispose(); env.close() }
})

// ── [7] ──────────────────────────────────────────────────────────────

await check('[7] административен отчет „Изиграни игри“: приключилите мачове на Домино по софийските дни; анулирани/текущи не се броят; без таблица → 0; общата сума', async () => {
  const env = await makeEnv()
  try {
    const now = new Date('2026-12-26T12:00:00.000Z') // 14:00 в София
    const todayStart = Date.parse('2026-12-25T22:00:00.000Z') // 00:00 София на 26.12
    const insert = env.raw.prepare(`INSERT INTO domino_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256, created_at_ms, updated_at_ms, finished_at_ms, cancelled_at_ms) VALUES (?, 1, 2, ?, '{}', ?, 1, 1, ?, ?)`)
    const zeros = '0'.repeat(64)
    insert.run('t1', 'finished', zeros, todayStart + 3_600_000, null)
    insert.run('t2', 'finished', zeros, todayStart + 7_200_000, null)
    insert.run('t3', 'cancelled', zeros, null, todayStart + 1_000)
    insert.run('t4', 'in-progress', zeros, null, null)
    insert.run('y1', 'finished', zeros, todayStart - 3_600_000, null)
    insert.run('o1', 'finished', zeros, todayStart - 3 * DAY, null)
    const stats = env.progress.getUserGamesPlayedStats(now)
    eq([stats.today.domino, stats.yesterday.domino], [2, 1], 'finished matches only, by the Sofia day')
    eq(stats.today.total, stats.today.belot + stats.today.svara + stats.today.ludo + stats.today.domino, 'the total includes Domino')
    ok(/match_status = 'finished'/.test(GAMES_PLAYED_SQL.domino) && /finished_at_ms >= \? AND finished_at_ms < \?/.test(GAMES_PLAYED_SQL.domino), 'the SQL counts only finished matches in a half-open range')
    // Таблицата липсва (миграцията на Домино още не е приложена) → 0, не грешка.
    const root = join(workDir, 'no-domino-root')
    mkdirSync(join(root, 'database', 'migrations'), { recursive: true })
    for (const name of (await import('node:fs')).readdirSync(join(serverRoot, 'database', 'migrations')).filter((file) => file.endsWith('.sql'))) {
      if (name !== '20261226_001_create_domino_store.sql') cpSync(join(serverRoot, 'database', 'migrations', name), join(root, 'database', 'migrations', name))
    }
    const ready = await ensureServerDatabaseReady({ serverRootOverride: root })
    const without = await createPlayerProgressStore(ready.databaseFilePath)
    try {
      const empty = without.getUserGamesPlayedStats(now)
      eq([empty.today.domino, empty.yesterday.domino, empty.today.total], [0, 0, empty.today.belot + empty.today.svara + empty.today.ludo], 'no Domino table → 0, the rest is unaffected')
    } finally { without.close() }
  } finally { env.close() }
})

// ── [8] ──────────────────────────────────────────────────────────────

const aCampaignWindow = { startMs: T0 - DAY, endMs: NOW + DAY }
function saveInput(options: { earnRules?: CampaignAdminSaveInput['earnRules']; defaultRule?: CampaignAdminSaveInput['defaultRule']; tableKinds?: CampaignAdminSaveInput['tableKinds'] }, campaignId?: string): CampaignAdminSaveInput {
  return {
    ...(campaignId === undefined ? {} : { campaignId }),
    name: 'Кампания Домино', startsAt: iso(aCampaignWindow.startMs), endsAt: iso(aCampaignWindow.endMs), unitNameSingular: 'тиква', unitNamePlural: 'тикви',
    earnRules: options.earnRules ?? [], packageEarnRules: [], rewardTiers: [{ tierId: null, thresholdUnits: 1_000, rewards: [{ rewardType: 'yellow_coins', amount: 100 }] }],
    ...(options.defaultRule === undefined ? {} : { defaultRule: options.defaultRule }), ...(options.tableKinds === undefined ? {} : { tableKinds: options.tableKinds }),
  }
}
function createCampaign(env: Env, options: Parameters<typeof saveInput>[0]): string {
  profile(env, 'admin-9b')
  const actor = { type: 'admin' as const, profileId: 'admin-9b' }
  const saved = env.admin.saveCampaignConfiguration(saveInput(options), actor)
  assert(saved.ok, `save: ${JSON.stringify(saved)}`)
  const activated = env.campaigns.activateCampaign(saved.value.campaignId, new Date(), actor)
  assert(activated.ok, `activate: ${JSON.stringify(activated)}`)
  return saved.value.campaignId
}
const unitsOf = (env: Env, matchId: string): Array<[string, number]> =>
  // Само реално спечелените единици (> 0): при „липсва правило“ кампаниите пишат стабилен ред с 0 единици (идемпотентност на повторната обработка) — той не е начисление.
  (env.raw.prepare(`SELECT profile_id AS id, units_amount AS units FROM campaign_unit_ledger WHERE source_type = 'domino_win' AND source_id = ? AND units_amount > 0 ORDER BY profile_id`).all(matchId) as Array<{ id: string; units: number }>).map((row) => [row.id, row.units])

await check('[8] кампании: общо/индивидуално правило, „само победа“/„всички“, победа с бот без кампания за победа, идемпотентност, изключено правило, период, безплатен мач, подсказка', async () => {
  const fourPlayers = ['a', 'b', 'c', 'd']
  const adminActor = { type: 'admin' as const, profileId: 'admin-9b' }
  /** Нова среда с една ДЕЙСТВАЩА кампания (всички настройки се задават при създаването — активна кампания заключва част от тях). */
  async function scenario<T>(options: Parameters<typeof saveInput>[0], run: (env: Env, campaignId: string, handler: ReturnType<typeof realHandler>) => T | Promise<T>): Promise<T> {
    const env = await makeEnv()
    try {
      for (const id of fourPlayers) profile(env, id)
      const campaignId = createCampaign(env, options)
      return await run(env, campaignId, realHandler(env, { campaigns: true }))
    } finally { env.close() }
  }
  // (а) Нова кампания: общото правило е включено и за „Домино“ (по подразбиране), 1 единица, само при победа; каталогът е ОБЩИЯТ.
  // Етап 10 (решение на собственика, 27.12.2026): докато Домино е в затворен тест, нова кампания НЕ го включва по подразбиране, но може да се избере. Поведението на самото включване се проверява изрично.
  ok(NEW_CAMPAIGN_DEFAULT_RULE.domino === false, 'the new-campaign default rule does not include Domino while it is in closed testing')
  await scenario({}, (env, _campaignId, { handler }) => {
    handler.handle(finishedEvent('c-0', fourPlayers, 'b', false))
    eq(unitsOf(env, 'c-0'), [], 'a campaign created with the defaults earns nothing for Domino')
  })
  await scenario({ defaultRule: { ...NEW_CAMPAIGN_DEFAULT_RULE, domino: true } }, (env, campaignId, { handler, errors }) => {
    const reference = env.admin.getSnapshot().referenceData
    eq(reference.allowedStakes.domino, reference.allowedStakes.belot, 'Domino uses the SHARED catalog — no separate list')
    ok(reference.allowedStakes.domino.includes(5000), 'the shared catalog entry is offered for Domino')
    eq(handler.handle(finishedEvent('c-1', fourPlayers, 'b', false)), 'done')
    eq(unitsOf(env, 'c-1'), [['b', 1]], 'winner-only: only the human winner earns')
    for (let i = 0; i < 3; i += 1) handler.handle(finishedEvent('c-1', fourPlayers, 'b', false))
    eq(unitsOf(env, 'c-1'), [['b', 1]], 'repeating the event gives no second row')
    eq(Number(one<{ n: number }>(env.raw, "SELECT COUNT(*) AS n FROM campaign_unit_ledger WHERE source_id = 'c-1'").n), 1)
    // Победа под управление на бот: БЕЗ кампания за победа (победителят) — останалите са „не победители“ при „само при победа“.
    handler.handle(finishedEvent('c-2', fourPlayers, 'a', true))
    eq(unitsOf(env, 'c-2'), [], 'a bot-controlled victory earns no campaign units under „only on a win“')
    // Периодът се определя от действителния момент на приключване, не от „сега“.
    handler.handle(finishedEvent('c-3', fourPlayers, 'a', false, T0 - 10 * DAY))
    eq(unitsOf(env, 'c-3'), [], 'a match that finished before the campaign started earns nothing, whenever it is processed')
    eq(errors, [])
    // Подсказката за начисляване: при всички четири игри — общият текст; само Домино — назовава го.
    const all = describeCampaignEarnHint({ rules: readLiveRules(env, campaignId), purchaseUnits: [], unitNameSingular: 'тиква', unitNamePlural: 'тикви' })
    ok(all !== null && !all.includes('в Белот'), `all four games earn → no per-game list: ${all}`)
  })
  // (б) „Всички участници“, 2 единици: всички получават; победителят с бот също получава КАТО ИЗИГРАН МАЧ (кампанията „за победа“ — „Само при победа“ — него не го начислява; виж check:domino-campaigns-stage9b2 [2]).
  await scenario({ defaultRule: { ...NEW_CAMPAIGN_DEFAULT_RULE, domino: true, creditMode: 'all_participants', unitsPerWin: 2 } }, (env, _id, { handler }) => {
    handler.handle(finishedEvent('c-4', fourPlayers, 'c', false))
    eq(unitsOf(env, 'c-4'), [['a', 2], ['b', 2], ['c', 2], ['d', 2]], 'all-participants mode: everyone earns')
    handler.handle(finishedEvent('c-5', fourPlayers, 'c', true))
    eq(unitsOf(env, 'c-5'), [['a', 2], ['b', 2], ['c', 2], ['d', 2]], 'a bot-controlled winner is still a participant (a played match); the others earn as usual')
  })
  // (в) Индивидуално правило за „Домино“ и вход 5000 (5 единици само при победа) замества общото.
  await scenario({ earnRules: [{ gameKind: 'domino', stakeAmount: 5000, unitsPerWin: 5, creditMode: 'winner_only' }], defaultRule: { ...NEW_CAMPAIGN_DEFAULT_RULE, domino: true, creditMode: 'all_participants', unitsPerWin: 2 } }, (env, _id, { handler }) => {
    handler.handle(finishedEvent('c-6', fourPlayers, 'd', false))
    eq(unitsOf(env, 'c-6'), [['d', 5]], 'the individual rule replaces the default one')
  })
  // (г) Само правило за Белот и общо правило без „Домино“ → нищо за Домино; подсказката назовава само игрите, които печелят.
  await scenario({ earnRules: [{ gameKind: 'belot', stakeAmount: 5000, unitsPerWin: 9, creditMode: 'winner_only' }], defaultRule: { ...NEW_CAMPAIGN_DEFAULT_RULE, domino: false } }, (env, campaignId, { handler }) => {
    handler.handle(finishedEvent('c-7', fourPlayers, 'a', false))
    eq(unitsOf(env, 'c-7'), [], 'Domino switched off in the default rule and no Domino rule → nothing')
    const hint = describeCampaignEarnHint({ rules: readLiveRules(env, campaignId), purchaseUnits: [], unitNameSingular: 'тиква', unitNamePlural: 'тикви' })
    ok(hint !== null && !hint.includes('Домино'), `the hint does not promise Domino: ${hint}`)
  })
  // (д) Само „Домино“ в общото правило: подсказката го назовава.
  await scenario({ defaultRule: { ...NEW_CAMPAIGN_DEFAULT_RULE, belot: false, ludo: false, svara: false, domino: true } }, (env, campaignId, { handler }) => {
    handler.handle(finishedEvent('c-8', fourPlayers, 'a', false))
    eq(unitsOf(env, 'c-8'), [['a', 1]])
    const hint = describeCampaignEarnHint({ rules: readLiveRules(env, campaignId), purchaseUnits: [], unitNameSingular: 'тиква', unitNamePlural: 'тикви' })
    ok(hint !== null && hint.includes('Домино'), `the hint names Domino: ${hint}`)
  })
  // (е) Безплатен мач → не се предлага на кампаниите; статистиката не зависи от кампаниите (липсва хранилище).
  await scenario({}, (env, _id) => {
    const free = realHandler(env, { campaigns: true, entryFee: 0 })
    free.handler.handle(finishedEvent('c-9', fourPlayers, 'a', false))
    eq(free.campaignCalls.length, 0, 'a free match is not offered to campaigns')
    const noCampaigns = realHandler(env, { campaigns: false })
    eq(noCampaigns.handler.handle(finishedEvent('c-10', fourPlayers, 'a', false)), 'done')
    eq(ledgerOf(env, 'c-10').length, 4, 'statistics do not depend on campaigns')
    eq(unitsOf(env, 'c-10'), [], 'no campaign units without the campaign store')
  })
})

function loadRules(env: Env, campaignId: string): CampaignEarnRuleSet {
  // Същият четец като при начисляване (текущите правила на кампанията).
  return readLiveRules(env, campaignId)
}
function readLiveRules(env: Env, campaignId: string): CampaignEarnRuleSet {
  const row = one<Record<string, number | null>>(env.raw, 'SELECT * FROM campaigns WHERE campaign_id = ?', campaignId)
  const individual = new Map(((env.raw.prepare('SELECT game_kind, stake_amount, units_per_win, credit_mode FROM campaign_earn_rules WHERE campaign_id = ?').all(campaignId)) as Array<{ game_kind: string; stake_amount: number; units_per_win: number; credit_mode: string }>)
    .map((rule) => [`${rule.game_kind}:${rule.stake_amount}`, { unitsPerWin: rule.units_per_win, creditMode: rule.credit_mode === 'all_participants' ? 'all_participants' as const : 'winner_only' as const }]))
  return {
    individual,
    defaultRule: { enabled: row.default_rule_enabled === 1, belot: row.default_rule_belot === 1, ludo: row.default_rule_ludo === 1, svara: row.default_rule_svara === 1, domino: row.default_rule_domino === 1, unitsPerWin: Number(row.default_rule_units_per_win), creditMode: row.default_rule_credit_mode === 'all_participants' as unknown as number ? 'all_participants' : 'winner_only' },
    tableKinds: row.include_private_tables === null && row.include_random_tables === null ? null : { includePrivate: row.include_private_tables === 1, includeRandom: row.include_random_tables === 1 },
  }
}

await check('[8б] архив: единиците от Домино в обобщението и в общата сума; готовността за архивиране чака недоставените събития в периода', async () => {
  const env = await makeEnv()
  try {
    for (const id of ['a', 'b']) profile(env, id)
    // Домино се включва изрично (по подразбиране нова кампания не го включва — Етап 10).
    const campaignId = createCampaign(env, { defaultRule: { ...NEW_CAMPAIGN_DEFAULT_RULE, domino: true } })
    const { handler } = realHandler(env, { campaigns: true })
    handler.handle(finishedEvent('ar-1', ['a', 'b'], 'a', false))
    handler.handle(finishedEvent('ar-2', ['a', 'b'], 'b', false))
    eq(unitsOf(env, 'ar-1').length + unitsOf(env, 'ar-2').length, 2)
    // Кампанията приключва; в периода има недоставено събитие на Домино → още не е готова за архив.
    env.raw.prepare('UPDATE campaigns SET ends_at = ? WHERE campaign_id = ?').run(iso(T0 + DAY), campaignId)
    const finished = env.campaigns.finishCampaign(campaignId, new Date(), { type: 'admin', profileId: 'admin-9b' })
    assert(finished.ok, `finish: ${JSON.stringify(finished)}`)
    // Приключил мач на Домино в периода, който още НЯМА начисление (outbox не е стигнал/не е успял) → готовността го вижда от реалните мачове и чака (Етап 9Б, допълнение).
    const pendingAt = T0 + 1000
    env.raw.prepare(`INSERT INTO domino_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256, created_at_ms, updated_at_ms, finished_at_ms) VALUES ('ar-pending', 1, 2, 'finished', '{}', ?, 1, 1, ?)`).run('0'.repeat(64), pendingAt)
    env.raw.prepare(`INSERT INTO domino_match_tables (match_id, table_id, creator_profile_id, entry_fee, capacity, turn_seconds, target_score, settings_json, started_at_ms) VALUES ('ar-pending', 'table-ar-pending', 'a', 5000, 2, 15, 100, '{}', 1)`).run()
    for (const [seat, id] of ['a', 'b'].entries()) env.raw.prepare(`INSERT INTO domino_match_players (match_id, profile_id, seat, status, commitment, final_score) VALUES ('ar-pending', ?, ?, 'active', 0, 10)`).run(id, seat)
    env.raw.prepare(`INSERT INTO domino_match_results (match_id, winner_profile_id, reason, winner_controlled_by_bot, initial_player_count, final_revision, finished_at_ms) VALUES ('ar-pending', 'a', 'target', 0, 2, 2, ?)`).run(pendingAt)
    const blocked = env.archive.getArchivalReadiness(campaignId)
    ok(blocked.ok && blocked.readiness.pendingDominoWin === 1, `a finished match without its credit blocks the archive: ${JSON.stringify(blocked)}`)
    eq(env.archive.archiveCampaign(campaignId, { type: 'admin', profileId: 'admin-9b' }, null).ok, false, 'archiving is refused while the credit is missing')
    // Начислението се довършва (outbox пътят) → няма какво да чака.
    eq(handler.handle(finishedEvent('ar-pending', ['a', 'b'], 'a', false, pendingAt)), 'done')
    const clear = env.archive.getArchivalReadiness(campaignId)
    ok(clear.ok && clear.readiness.pendingDominoWin === 0, 'credited → not pending')
    const archived = env.archive.archiveCampaign(campaignId, { type: 'admin', profileId: 'admin-9b' }, null)
    ok(archived.ok, `archive: ${JSON.stringify(archived)}`)
    if (archived.ok) {
      eq([archived.detail.summary.unitsFromDomino, archived.detail.summary.totalUnits, archived.detail.summary.unitsFromBelot], [3, 3, 0], 'the Domino units are in the summary and in the total')
    }
  } finally { env.close() }
})

// ── [9] ──────────────────────────────────────────────────────────────

await check('[9] версиите на правилата: наборите без „Домино“ са с БАЙТ ПО БАЙТ същия JSON; стара версия (без поле) се чете; „Домино“ се запазва и сравнява', () => {
  const legacy: CampaignEarnRuleSet = {
    individual: new Map([['belot:5000', { unitsPerWin: 3, creditMode: 'winner_only' }], ['svara:5000', { unitsPerWin: 1, creditMode: 'all_participants' }]]),
    defaultRule: { enabled: true, belot: true, ludo: false, svara: true, domino: false, unitsPerWin: 2, creditMode: 'winner_only' },
    tableKinds: { includePrivate: true, includeRandom: false },
  }
  // Точният низ, който досегашният код записваше (без поле domino): сравнението със записаната версия остава „непроменен набор“.
  const previousJson = '{"format":1,"individual":[{"gameKind":"belot","stakeAmount":5000,"unitsPerWin":3,"creditMode":"winner_only"},{"gameKind":"svara","stakeAmount":5000,"unitsPerWin":1,"creditMode":"all_participants"}],"defaultRule":{"enabled":true,"belot":true,"ludo":false,"svara":true,"unitsPerWin":2,"creditMode":"winner_only"},"tableKinds":{"includePrivate":true,"includeRandom":false}}'
  eq(serializeCampaignEarnRuleSet(legacy), previousJson, 'no spurious new version for existing campaigns')
  const parsedOld = parseCampaignEarnRuleSet(previousJson)
  eq(parsedOld.defaultRule.domino, false, 'a version recorded before Stage 9B reads as Domino off')
  eq(serializeCampaignEarnRuleSet(parsedOld), previousJson, 'a round trip keeps the old JSON')
  const withDomino: CampaignEarnRuleSet = { ...legacy, defaultRule: { ...legacy.defaultRule, domino: true }, individual: new Map([...legacy.individual, ['domino:5000', { unitsPerWin: 4, creditMode: 'winner_only' as const }]]) }
  const json = serializeCampaignEarnRuleSet(withDomino)
  ok(json !== previousJson && json.includes('"domino":true') && json.includes('"gameKind":"domino"'), json)
  const parsed = parseCampaignEarnRuleSet(json)
  eq([parsed.defaultRule.domino, parsed.individual.get('domino:5000')?.unitsPerWin], [true, 4], 'Domino survives a round trip')
  eq(serializeCampaignEarnRuleSet(parsed), json)
  // Версията, действала в момента на мача, решава (и за Домино).
  eq(campaignRuleSetAt({ versions: [{ effectiveFrom: '', rules: parsedOld }, { effectiveFrom: '2026-06-01T00:00:00.000Z', rules: parsed }], live: null }, '2026-05-01T00:00:00.000Z').defaultRule.domino, false)
  eq(campaignRuleSetAt({ versions: [{ effectiveFrom: '', rules: parsedOld }, { effectiveFrom: '2026-06-01T00:00:00.000Z', rules: parsed }], live: null }, '2026-07-01T00:00:00.000Z').defaultRule.domino, true)
  // Повреден запис на играта се отказва (никога тихо).
  assert.throws(() => parseCampaignEarnRuleSet(previousJson.replace('"belot","stakeAmount":5000', '"chess","stakeAmount":5000')), /campaign_rule_version_invalid/)
  assert.throws(() => parseCampaignEarnRuleSet(previousJson.replace('"svara":true,', '"svara":true,"domino":"yes",')), /campaign_rule_version_invalid/)
  assertions += 2
})

// ── [10] ─────────────────────────────────────────────────────────────

await check('[10] клиент и документация (статично): профилна статистика, админ отчет, админ панел на кампаниите, свързване, раздел 54', () => {
  const read = (...parts: string[]): string => readFileSync(join(repoRoot, ...parts), 'utf8')
  const index = read('server', 'src', 'index.ts')
  ok(index.includes('createDominoCompletionHandler({') && index.includes('DOMINO_COMPLETION_SOURCE') && index.includes('recordDominoMatchForCampaign({'), 'index.ts wires the completion handler and the campaign hook')
  ok(index.includes('dominoGamesToday: userGamesPlayed.today.domino'), 'the admin games-played payload carries Domino')
  const popup = read('src', 'ui', 'overlays', 'renderPlayerProfilePopup.ts')
  ok(popup.includes("{ key: 'domino', label: 'Домино' }") && popup.includes("'belot' | 'svara' | 'ludo' | 'domino' | 'all'"), 'the profile statistics selector has Domino')
  const lobby = read('src', 'app', 'lobby', 'renderLobbyScreen.ts')
  ok(lobby.includes("label: 'Домино', today: stats.gamesPlayed?.dominoGamesToday"), 'the admin "games played" card shows Domino')
  const campaignsPanel = read('src', 'app', 'adminCampaigns', 'adminCampaignTypes.ts')
  ok(campaignsPanel.includes("'belot' | 'ludo' | 'svara' | 'domino'") && campaignsPanel.includes("domino: 'Домино'"), 'the admin campaign panel offers Domino')
  const hooks = read('server', 'src', 'campaigns', 'campaignGameHooks.ts')
  // Допълнение към 9Б: „Домино“ Е част от периодичната повторна обработка (кампания със задна дата) — виж check:domino-campaigns-stage9b2.
  ok(/domino_win/.test(hooks.slice(hooks.indexOf('export type ReconciliationSourceType'), hooks.indexOf('export type ReconciliationSourceType') + 400)), 'Domino is part of the periodic reconciliation (back-dated campaigns)')
  const handler = read('server', 'src', 'games', 'domino', 'integration', 'dominoCompletion.ts')
  ok(!/\b(ELO|elo|submitPartnerRating|skill_rating)\b/.test(handler.replace(/\/\/[^\n]*/g, '')), 'no ELO and no partner rating for Domino')
  const docs = read('docs', 'domino-architecture.md')
  ok(/## 54\. Етап 9Б/.test(docs) && /domino_match/.test(docs) && /20261226_002_add_domino_profile_stats_counters/.test(docs) && /20261226_003_campaigns_domino/.test(docs), 'section 54 documents the integration and the migrations')
  ok(existsSync(join(serverRoot, 'database', 'migrations', '20261226_002_add_domino_profile_stats_counters.sql')) && existsSync(join(serverRoot, 'database', 'migrations', '20261226_003_campaigns_domino.sql')))
})

try { rmSync(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* временна папка; Windows може да държи WAL файл за кратко */ }
void randomUUID
console.log(`\n${passedChecks} passed, ${failedChecks} failed (${assertions} assertions)`)
process.exit(failedChecks === 0 ? 0 : 1)
