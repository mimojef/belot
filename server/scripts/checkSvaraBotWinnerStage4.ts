/**
 * checkSvaraBotWinnerStage4.ts — Етап 4 (финанси, прогрес и кампании): победа на заместващ бот (R22–R24; раздели 7–8 на
 * docs/svara-bot-takeover-architecture.md). Реални миграции, реален SQLite и (за краен сценарий) реално лоби с мач по
 * новите правила (тестов флаг, изолирано). Новите правила остават изключени в production.
 *
 *  [1] миграцията и уреждането: пълната награда при реалния профил, признакът в същата транзакция, идемпотентност,
 *      затворено при липсваща колона, повторно уреждане при старт (reconcile)
 *  [2] прогресът: победа на бот не се отчита (само игра), стари правила и победа на човек — непроменени
 *  [3] кампаниите: бърз път, повторна обработка и архив (чакащи) филтрират еднакво; загубилите — както досега
 *  [4] краен сценарий през лобито: победа на бот и победа на човек — пари, прогрес, кампания
 *
 * Пускане: npx tsx scripts/checkSvaraBotWinnerStage4.ts
 */

import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraEconomyStore } from '../src/db/svaraEconomyStore.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createCampaignsStore } from '../src/campaigns/campaignsStore.js'
import { createCampaignAdminStore, type CampaignAdminSaveInput } from '../src/campaigns/campaignAdminStore.js'
import { createCampaignCreditStore, parseSvaraSettledMatchRow } from '../src/campaigns/campaignCreditStore.js'
import { createCampaignArchiveStore } from '../src/campaigns/campaignArchiveStore.js'
import { reconcileMissingSvaraCampaignCredits, recordSvaraMatchForCampaign } from '../src/campaigns/campaignGameHooks.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { getSvaraProgressionParticipants, type SvaraProgression } from '../src/games/svara/svaraProgression.js'
import { reconcileSvaraPaidMatches } from '../src/games/svara/svaraPaidEconomy.js'
import type { SvaraAccessSession } from '../src/games/svara/svaraAccess.js'
import { SVARA_TEST_ENTRY_FEES } from '../src/games/svara/svaraTableCreationOptions.js'

process.env.CAMPAIGNS_FEATURE_ENABLED = '1'
process.env.SVARA_TEST_ENABLED = '1'
process.env.SVARA_BOT_RULES_TEST = '1'
let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 900)}`}`) }
}
async function scenario(label: string, run: () => void | Promise<void>): Promise<void> {
  console.log(`\n${label}`)
  try { await run() } catch (error) { check(`${label}: сценарият приключи без изключение`, false, String((error as Error)?.stack ?? error)) }
}

const DAY = 86_400_000
const NOW = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()
const sqliteSeconds = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
const dir = mkdtempSync(join(tmpdir(), 'svara-stage4-'))
const dbPath = join(dir, 'svara.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
const raw = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true })
raw.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
for (const fee of SVARA_TEST_ENTRY_FEES) raw.prepare('INSERT OR IGNORE INTO match_rooms (stake_amount, min_level, prize_amount, is_enabled, site_commission_bps) VALUES (?, 1, ?, 1, 2000)').run(fee, fee * 8 / 5)
const economy = await createSvaraEconomyStore(dbPath)
const START = 1_000_000
const profile = (id: string, balance = START) => {
  raw.prepare('INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name, profile_kind) VALUES (?, ?, ?, ?)').run(id, id, id.toLowerCase(), 'human')
  raw.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(id, balance)
}
const balance = (id: string) => (raw.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(id) as { b: number }).b
const payouts = (matchId: string) => (raw.prepare(`SELECT COUNT(*) AS n FROM svara_match_economy_ledger WHERE match_id LIKE ? AND entry_type = 'svara_winner_payout'`).get(`${matchId}:a%`) as { n: number }).n
const flag = (matchId: string) => (raw.prepare('SELECT winner_controlled_by_bot AS f, status FROM svara_match_finance WHERE match_id = ?').get(matchId) as { f: number; status: string })
const ENTRY = 5_000
const PRIZE = ENTRY * 2 * 4 / 5

await scenario('1. Миграцията и уреждането: пълната награда при реалния профил; признакът в същата транзакция; затворено без колоната', async () => {
  const columns = (raw.prepare('PRAGMA table_info(svara_match_finance)').all() as Array<{ name: string; dflt_value: string | null; notnull: number }>).find((c) => c.name === 'winner_controlled_by_bot')
  check('колоната winner_controlled_by_bot съществува, NOT NULL, по подразбиране 0 (старите редове — победа на човек)', !!columns && columns.notnull === 1 && columns.dflt_value === '0')
  for (const id of ['s1a', 's1b', 's1c', 's1d']) profile(id)
  // победа на бот
  check('удържане на входовете (бот-мач)', economy.collectEntries({ matchId: 'm-bot', entryFee: ENTRY, participantIds: ['s1a', 's1b'] }).ok)
  const before = balance('s1a')
  const botResult = economy.settleMatch('m-bot', 's1a', { winnerControlledByBot: true })
  check('победа на бот: платено, пълната награда при реалния профил (R22)', botResult.ok && botResult.status === 'paid' && botResult.prize === PRIZE && balance('s1a') - before === PRIZE, botResult)
  check('признакът е записан в същия ред и е изравнен с изплащането', flag('m-bot').f === 1 && flag('m-bot').status === 'paid' && economy.getFinance('m-bot')?.winnerControlledByBot === true)
  const again = economy.settleMatch('m-bot', 's1a', { winnerControlledByBot: true })
  const withOther = economy.settleMatch('m-bot', 's1b', { winnerControlledByBot: false })
  check('повторно уреждане (и с различни данни) е без ефект: един запис за изплащане, баланс непроменен, признакът не се променя (R24)', again.ok && again.alreadySettled && withOther.ok && withOther.alreadySettled && payouts('m-bot') === 1 && balance('s1a') - before === PRIZE && flag('m-bot').f === 1)
  // победа на човек
  economy.collectEntries({ matchId: 'm-human', entryFee: ENTRY, participantIds: ['s1c', 's1d'] })
  const human = economy.settleMatch('m-human', 's1c')
  check('победа на човек (без опциите, както досега): платено, признакът 0', human.ok && human.status === 'paid' && flag('m-human').f === 0 && economy.getFinance('m-human')?.winnerControlledByBot === false)
  // без победител при бот → задържане, признакът е записан (няма движение на пари)
  economy.collectEntries({ matchId: 'm-held', entryFee: ENTRY, participantIds: ['s1a', 's1d'] })
  const held = economy.settleMatch('m-held', null, { winnerControlledByBot: true })
  check('без победител → задържане без движение на пари (както досега)', held.ok && held.status === 'held' && payouts('m-held') === 0)
  // затворено без колоната
  const copy = join(dir, 'no-column.sqlite')
  raw.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`)
  const stripped = new DatabaseSync(copy)
  stripped.exec('ALTER TABLE svara_match_finance DROP COLUMN winner_controlled_by_bot')
  stripped.close()
  const old = await createSvaraEconomyStore(copy)
  const oldRaw = new DatabaseSync(copy)
  oldRaw.prepare('INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)').run('nc-a', 'nc-a', 'nc-a')
  oldRaw.prepare('INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)').run('nc-b', 'nc-b', 'nc-b')
  oldRaw.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run('nc-a', START)
  oldRaw.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run('nc-b', START)
  old.collectEntries({ matchId: 'nc-m', entryFee: ENTRY, participantIds: ['nc-a', 'nc-b'] })
  const walletBefore = (oldRaw.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get('nc-a') as { b: number }).b
  const refused = old.settleMatch('nc-m', 'nc-a', { winnerControlledByBot: true })
  const stillCollected = (oldRaw.prepare('SELECT status FROM svara_match_finance WHERE match_id = ?').get('nc-m') as { status: string }).status
  check('без колоната (миграцията не е приложена): победа на бот НЕ се урежда — нито плащане, нито смяна на статус (затворено)', !refused.ok && stillCollected === 'collected' && (oldRaw.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get('nc-a') as { b: number }).b === walletBefore)
  const humanOld = old.settleMatch('nc-m', 'nc-a')
  check('без колоната победа на човек се урежда както досега', humanOld.ok && humanOld.status === 'paid')
  old.close(); oldRaw.close()
})

await scenario('1б. Повторно уреждане при старт (reconcile) носи признака', () => {
  for (const id of ['r1a', 'r1b', 'r2a', 'r2b']) profile(id)
  economy.collectEntries({ matchId: 'rec-bot', entryFee: ENTRY, participantIds: ['r1a', 'r1b'] })
  economy.collectEntries({ matchId: 'rec-human', entryFee: ENTRY, participantIds: ['r2a', 'r2b'] })
  const report = reconcileSvaraPaidMatches(economy, (matchId) => matchId === 'rec-bot' ? { kind: 'state', phase: 'finished', winnerId: 'r1a', winnerControlledByBot: true }
    : matchId === 'rec-human' ? { kind: 'state', phase: 'finished', winnerId: 'r2a' } : { kind: 'missing' })
  check('приключили по време на престоя: и двата са платени; признакът е 1 само за победата на бот', report.settled.length === 2 && flag('rec-bot').f === 1 && flag('rec-human').f === 0 && flag('rec-bot').status === 'paid')
})

await scenario('2. Прогрес: победа на бот не се отчита (само игра); всичко останало — непроменено', () => {
  const base = { phase: 'finished' as const, seats: ['a', 'b', 'c'], winnerId: 'a' }
  check('победа на човек: победителят a отчита победа', getSvaraProgressionParticipants({ ...base, decidedWinner: { playerId: 'a', byBot: false } })!.winnerId === 'a')
  check('стари правила (без decidedWinner): непроменено', getSvaraProgressionParticipants(base)!.winnerId === 'a')
  const bot = getSvaraProgressionParticipants({ ...base, decidedWinner: { playerId: 'a', byBot: true } })!
  check('победа на бот: никой не отчита победа, всички участници получават игра (предложение 0.5)', bot.winnerId === null && bot.playerIds.join() === 'a,b,c')
  check('незавършен мач — нищо', getSvaraProgressionParticipants({ ...base, phase: 'in-progress' as never }) === null)
})

// ── Кампании ────────────────────────────────────────────────────────────────────────
const adminId = 'admin-stage4'
const admin = await createCampaignAdminStore(dbPath)
const campaigns = await createCampaignsStore(dbPath)
const credit = await createCampaignCreditStore(dbPath)
const archive = await createCampaignArchiveStore(dbPath, credit)
const actor = { type: 'admin' as const, profileId: adminId }
raw.prepare('INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name, profile_kind) VALUES (?, ?, ?, ?)').run(adminId, adminId, adminId, 'human')
const svaraStake = admin.getSnapshot().referenceData.allowedStakes.svara[0]!
const campaignInput = (startMs: number, endMs: number): CampaignAdminSaveInput => ({
  name: 'Кампания Етап 4', startsAt: iso(startMs), endsAt: iso(endMs), unitNameSingular: 'тиква', unitNamePlural: 'тикви', earnRules: [], packageEarnRules: [],
  rewardTiers: [{ tierId: null, thresholdUnits: 1_000, rewards: [{ rewardType: 'yellow_coins', amount: 100 }] }],
})
// Минала (приключена) кампания — за проверката на архива; създава се ПЪРВА, за да не се застъпва с активната.
const PAST = NOW - 15 * DAY
const pastSaved = admin.saveCampaignConfiguration(campaignInput(NOW - 20 * DAY, NOW + DAY - 3_600_000), actor)
if (!pastSaved.ok) throw new Error(`минала кампания: ${JSON.stringify(pastSaved)}`)
const pastActivated = campaigns.activateCampaign(pastSaved.value.campaignId, new Date(), actor)
if (!pastActivated.ok) throw new Error(`активиране на минала кампания: ${JSON.stringify(pastActivated)}`)
raw.prepare('UPDATE campaigns SET ends_at = ? WHERE campaign_id = ?').run(iso(NOW - 10 * DAY), pastSaved.value.campaignId)
const pastFinished = campaigns.finishCampaign(pastSaved.value.campaignId, new Date(), actor)
if (!pastFinished.ok) throw new Error(`приключване: ${JSON.stringify(pastFinished)}`)
// Активна кампания, покриваща РЕАЛНОТО „сега“ (finished_at на снимките е истинско CURRENT_TIMESTAMP на SQLite).
const saved = admin.saveCampaignConfiguration(campaignInput(NOW - 3 * DAY, NOW + 10 * DAY), actor)
if (!saved.ok) throw new Error(`кампания: ${JSON.stringify(saved)}`)
const activated = campaigns.activateCampaign(saved.value.campaignId, new Date(), actor)
if (!activated.ok) throw new Error(`активиране: ${JSON.stringify(activated)}`)
const IN_CAMPAIGN = NOW - DAY

/** Приключил платен мач в базата — както го оставя лобито: снимка + финансов ред (за всеки пътя на кампаниите). */
function settledMatch(matchId: string, participants: string[], winner: string, byBot: boolean): void {
  for (const id of participants) profile(id)
  raw.prepare(`INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, finished_at) VALUES (?, 1, 5, 'finished', '{}', ?)`).run(matchId, sqliteSeconds(IN_CAMPAIGN))
  raw.prepare(`INSERT INTO svara_match_finance (match_id, attempt, ledger_scope, status, terms_json, participants_json, winner_profile_id, winner_controlled_by_bot) VALUES (?, 1, ?, 'paid', ?, ?, ?, ?)`)
    .run(matchId, `${matchId}:a1`, JSON.stringify({ gameKey: 'svara', entryFee: svaraStake, paidEntries: participants.length }), JSON.stringify(participants), winner, byBot ? 1 : 0)
}
const ledger = (matchId: string) => (raw.prepare(`SELECT profile_id, units_amount FROM campaign_unit_ledger WHERE source_type = 'svara_win' AND source_id = ? ORDER BY profile_id`).all(matchId) as Array<{ profile_id: string; units_amount: number }>).map((r) => `${r.profile_id}:${r.units_amount}`).join(',')

await scenario('3. Кампании: бърз път, повторна обработка и архив решават еднакво — победител под бот е УЧАСТНИК без победа (единното правило на всички игри); победа на човек и загубилите — както досега', async () => {
  settledMatch('c-bot-fast', ['cf1', 'cf2'], 'cf1', true)
  settledMatch('c-human-fast', ['cf3', 'cf4'], 'cf3', false)
  const parsed = parseSvaraSettledMatchRow({ match_id: 'x', participants_json: '["a","b"]', winner_profile_id: 'a', entry_fee: svaraStake, finished_at: sqliteSeconds(IN_CAMPAIGN), winner_controlled_by_bot: 1 })
  check('парсерът носи признака; без колона/стойност → победа на човек', parsed?.winnerControlledByBot === true && parseSvaraSettledMatchRow({ match_id: 'x', participants_json: '["a","b"]', winner_profile_id: 'a', entry_fee: svaraStake, finished_at: sqliteSeconds(IN_CAMPAIGN) })?.winnerControlledByBot === false)
  // бърз път
  const calls: Array<{ profileId: string; didWin: boolean }[]> = []
  const spy = new Proxy(credit, { get(target, key) { if (key === 'creditMatchParticipants') return (input: { participants: Array<{ profileId: string; didWin: boolean }> }) => { calls.push(input.participants); return (target as never as Record<string, (i: unknown) => unknown>)[key](input) } ; const v = (target as never as Record<string | symbol, unknown>)[key]; return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v } }) as typeof credit
  recordSvaraMatchForCampaign({ campaignCreditStore: spy, matchId: 'c-bot-fast' })
  recordSvaraMatchForCampaign({ campaignCreditStore: spy, matchId: 'c-human-fast' })
  check('бърз път: при победа на бот победителят е сред участниците, но с did_win=false (като загубилия) — не е изключен', JSON.stringify(calls[0]) === JSON.stringify([{ profileId: 'cf1', didWin: false }, { profileId: 'cf2', didWin: false }]), calls[0])
  check('бърз път: при победа на човек и двамата са сред участниците, победителят с did_win=true', JSON.stringify(calls[1]) === JSON.stringify([{ profileId: 'cf3', didWin: true }, { profileId: 'cf4', didWin: false }]), calls[1])
  check('начисленията при „Само при победа“: бот-победител — нищо (няма победа); човек-победител — 1 единица', ledger('c-bot-fast') === '' && ledger('c-human-fast') === 'cf3:1', { bot: ledger('c-bot-fast'), human: ledger('c-human-fast') })
  // повторна обработка (пропуснат бърз път)
  settledMatch('c-bot-rec', ['cr1', 'cr2'], 'cr1', true)
  settledMatch('c-human-rec', ['cr3', 'cr4'], 'cr3', false)
  const result = await reconcileMissingSvaraCampaignCredits(dbPath, credit, { sinceIso: iso(NOW - DAY) })
  check('повторна обработка при „Само при победа“: бот-победителят не печели (не е победа); човек-победителят — веднъж', ledger('c-bot-rec') === '' && ledger('c-human-rec') === 'cr3:1' && result.failed === 0, { bot: ledger('c-bot-rec'), human: ledger('c-human-rec'), result })
  const again = await reconcileMissingSvaraCampaignCredits(dbPath, credit, { sinceIso: iso(NOW - DAY) })
  check('повторно пускане: без нови начисления (идемпотентно)', ledger('c-human-rec') === 'cr3:1' && ledger('c-bot-rec') === '' && again.failed === 0)
  // архив: чакащите начисления на приключила (неархивирана) кампания не броят бот-победителя
  const pastMatch = (matchId: string, participants: string[], winner: string, byBot: boolean) => {
    settledMatch(matchId, participants, winner, byBot)
    raw.prepare('UPDATE svara_match_snapshots SET finished_at = ? WHERE match_id = ?').run(sqliteSeconds(PAST), matchId)
  }
  const pendingOf = () => { const r = archive.getArchivalReadiness(pastSaved.value.campaignId); return r.ok ? r.readiness.pendingSvaraWin : -1 }
  check('архив: без мачове в периода — нищо дължимо', pendingOf() === 0, pendingOf())
  pastMatch('c-bot-pend', ['cp1', 'cp2'], 'cp1', true)
  check('архив/чакащи при „Само при победа“: победа на бот НЕ е „дължима“ (няма победа за кампанията)', pendingOf() === 0, pendingOf())
  pastMatch('c-human-pend', ['cp3', 'cp4'], 'cp3', false)
  check('архив/чакащи: победа на човек е дължима — точно 1 (същото като бързия път и повторната обработка)', pendingOf() === 1, pendingOf())
})

// ── Краен сценарий през лобито ─────────────────────────────────────────────────────
class Clock implements SvaraClock {
  constructor(public time = NOW + 3 * DAY) {}
  jobs: Array<{ at: number; active: boolean; callback: () => void }> = []
  now = () => this.time
  schedule = (callback: () => void, delay: number) => { const job = { at: this.time + delay, active: true, callback }; this.jobs.push(job); return () => { job.active = false } }
  defer = (callback: () => void) => this.schedule(callback, 0)
  advance(ms: number) {
    const end = this.time + ms
    for (let count = 0; count < 50_000; count++) {
      const job = this.jobs.filter((j) => j.active && j.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!job) break
      this.time = Math.max(this.time, job.at); job.active = false; job.callback()
    }
    this.time = end
  }
}
type Frame = { type: string; table?: { matchId: string; phase: string } }

await scenario('4. Краен сценарий през лобито (мач по новите правила): победа на бот и победа на човек — пари, прогрес, кампания', async () => {
  for (const mode of ['bot', 'human'] as const) {
    const A = `e2e-${mode}-a`, B = `e2e-${mode}-b`
    profile(A); profile(B)
    const clock = new Clock()
    const store = await createSvaraMatchSnapshotStore(dbPath)
    const runtime = createSvaraMatchRuntime({ persistence: store, now: clock.now, botRulesForTests: {} })
    const progressRows: Array<{ matchId: string; profileId: string; didWin: boolean }> = []
    const progression: SvaraProgression = {
      record: (matchId, profileId, didWin) => { progressRows.push({ matchId, profileId, didWin }); return true },
      recordedCount: (matchId) => progressRows.filter((r) => r.matchId === matchId).length,
      liveSince: () => null,
    }
    const errors: unknown[] = []
    let settledMatchId = ''
    const lobby = createSvaraLobby({ runtime, clock, hasOtherGameCommitment: () => false, onError: (e) => { errors.push(e) }, paidEconomy: economy, progression,
      onPaidMatchSettled: (matchId) => { settledMatchId = matchId; recordSvaraMatchForCampaign({ campaignCreditStore: credit, matchId }) } })
    const frames = new Map<string, Frame[]>()
    const attach = (id: string) => {
      const session = { account: { role: 'admin' }, profile: { profileId: id } } as SvaraAccessSession
      frames.set(id, [])
      lobby.attachConnection(id, { profileId: id, getSession: () => session, send: (frame: unknown) => frames.get(id)!.push((typeof frame === 'string' ? JSON.parse(frame) : frame) as Frame) } as never)
    }
    check(`[${mode}] лобито е готово`, lobby.initializeRecovery() === 'ready')
    attach(A); attach(B)
    lobby.handle(A, { type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: ENTRY, entryPercent: 1, startMode: 'auto' } as never)
    const matchId = frames.get(A)!.filter((f) => f.type === 'svara_table_updated').pop()!.table!.matchId
    lobby.handle(B, { type: 'join_svara_table', matchId, requestId: randomUUID() } as never)
    check(`[${mode}] мачът е започнал по новите правила, входовете са удържани`, runtime.exportInternalStateForServer(matchId).rulesVersion === 2 && economy.getFinance(matchId)?.status === 'collected')
    let leaver = B, winner = A
    if (mode === 'bot') {
      clock.advance(25_000) // първият на ход изтича → заместен от бот
      const controlled = runtime.exportInternalStateForServer(matchId).botControlled!
      check('[bot] един играч е заместен от бот', controlled.length === 1)
      winner = controlled[0]!; leaver = winner === A ? B : A
    }
    const balanceBefore = balance(winner)
    lobby.handle(leaver, { type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: runtime.getMatchRevision(matchId), command: { type: 'exit' } } as never)
    clock.advance(5_000)
    const state = runtime.hasMatch(matchId) ? runtime.exportInternalStateForServer(matchId) : store.load(matchId)!.state
    check(`[${mode}] мачът приключи с победител ${mode === 'bot' ? 'бот-управляван' : 'човек'}`, state.phase === 'finished' && state.winnerId === winner && state.decidedWinner?.byBot === (mode === 'bot'), { phase: state.phase, winner: state.winnerId, decided: state.decidedWinner })
    check(`[${mode}] пари: пълната награда при победителя, веднъж; признакът в финансовия ред`, economy.getFinance(matchId)?.status === 'paid' && balance(winner) - balanceBefore === PRIZE && payouts(matchId) === 1 && flag(matchId).f === (mode === 'bot' ? 1 : 0), { f: flag(matchId), delta: balance(winner) - balanceBefore })
    const rows = progressRows.filter((r) => r.matchId === matchId)
    check(`[${mode}] прогрес: двамата получават игра; победа — ${mode === 'bot' ? 'никой (R23)' : 'победителят'}`, rows.length === 2 && rows.filter((r) => r.didWin).map((r) => r.profileId).join() === (mode === 'bot' ? '' : winner), rows)
    check(`[${mode}] кампания: ${mode === 'bot' ? 'без единици за бот-победителя (R23)' : 'единица за победителя'}`, settledMatchId === matchId && ledger(matchId) === (mode === 'bot' ? '' : `${winner}:1`), ledger(matchId))
    check(`[${mode}] без грешки в лобито`, errors.length === 0, errors.map(String))
    lobby.shutdown(); store.close()
  }
})

for (const closer of [archive, credit, campaigns, admin, economy]) { try { (closer as { close(): void }).close() } catch { /* затворен */ } }
raw.close()
try { rmSync(dir, { recursive: true, force: true }) } catch { /* временна папка */ }
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
