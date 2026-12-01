/**
 * checkCampaignStage2SvaraRulesCredit.ts — Етап 2 на кампаниите: начисляване
 * за „Свара“, общо правило, индивидуални изключения, видове маси, версии на
 * правилата, повторна обработка, възстановяване, архив и производителност.
 * Реални миграции; всеки сценарий — собствено копие на мигрирана база.
 *
 *  [A] приоритет: вид маса → индивидуално правило (вкл. 0 единици) → общо → нищо;
 *      неизвестен вид при кампания с филтър; без зависимост от каталога; стара кампания
 *  [B] версии: промени по време на активна кампания → еднакво незабавно и повторно
 *  [C] „Свара“: само успешно уреден платен мач; период по finished_at; 2/3/4 играчи;
 *      идемпотентност; една транзакция на мач; архив; подсказки
 *  [D] производителност: без BEGIN IMMEDIATE, когато няма какво да се запише;
 *      приключила неархивирана кампания продължава да получава дължимото
 *  [E] повторна обработка на Белот: видът маса от трайния ledger, подсказки
 *  [F] лобито на „Свара“: hook-ът след изплащането, веднъж; рестарт; от край до край
 *
 *   cd server && npx tsx scripts/checkCampaignStage2SvaraRulesCredit.ts
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createCampaignsStore, type CampaignsStore } from '../src/campaigns/campaignsStore.js'
import { createCampaignAdminStore, type CampaignAdminSaveInput, type CampaignAdminStore } from '../src/campaigns/campaignAdminStore.js'
import { createCampaignCreditStore, type CampaignCreditStore, type CreditCampaignUnitsResult } from '../src/campaigns/campaignCreditStore.js'
import { createCampaignArchiveStore, type CampaignArchiveStore } from '../src/campaigns/campaignArchiveStore.js'
import {
  createCampaignCreditReconciliationJob,
  reconcileMissingBelotCampaignCredits,
  reconcileMissingSvaraCampaignCredits,
  recordBelotMatchForCampaign,
  recordSvaraMatchForCampaign,
} from '../src/campaigns/campaignGameHooks.js'
import type { Seat, ServerRoom } from '../src/core/serverTypes.js'
import { getRoomStakeLedgerScope } from '../src/db/matchEconomyStore.js'
import { createSvaraEconomyStore } from '../src/db/svaraEconomyStore.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import type { SvaraPaidEconomy } from '../src/games/svara/svaraPaidEconomy.js'
import type { SvaraAccessSession } from '../src/games/svara/svaraAccess.js'
import { SVARA_TEST_ENTRY_FEES } from '../src/games/svara/svaraTableCreationOptions.js'

process.env.CAMPAIGNS_FEATURE_ENABLED = '1'
process.env.SVARA_TEST_ENABLED = '1'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`) }
}
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message) }
const eq = (a: unknown, b: unknown, message: string) => assert(JSON.stringify(a) === JSON.stringify(b), `${message}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`)

const HOUR = 3_600_000
const DAY = 24 * HOUR
const iso = (ms: number) => new Date(ms).toISOString()
const sqliteSeconds = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')

console.log('\ncheckCampaignStage2SvaraRulesCredit\n')
const dir = mkdtempSync(join(tmpdir(), 'belot-campaign-stage2-'))
const templatePath = join(dir, 'template.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: templatePath })
{
  const db = new DatabaseSync(templatePath)
  for (const fee of SVARA_TEST_ENTRY_FEES) {
    db.prepare('INSERT OR IGNORE INTO match_rooms (stake_amount, min_level, prize_amount, is_enabled, site_commission_bps) VALUES (?, 1, ?, 1, 2000)').run(fee, fee * 8 / 5)
  }
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  db.close()
}

type Env = {
  path: string
  raw: DatabaseSync
  admin: CampaignAdminStore
  campaigns: CampaignsStore
  credit: CampaignCreditStore
  archive: CampaignArchiveStore
  close: () => void
}
let envSeq = 0
async function makeEnv(): Promise<Env> {
  envSeq += 1
  const path = join(dir, `env-${envSeq}.sqlite`)
  const template = new DatabaseSync(templatePath)
  template.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`)
  template.close()
  const raw = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  raw.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
  const admin = await createCampaignAdminStore(path)
  const campaigns = await createCampaignsStore(path)
  const credit = await createCampaignCreditStore(path)
  const archive = await createCampaignArchiveStore(path, credit)
  return {
    path, raw, admin, campaigns, credit, archive,
    close: () => { archive.close(); credit.close(); campaigns.close(); admin.close(); raw.close() },
  }
}

const adminId = 'admin-stage2'
const actor = { type: 'admin' as const, profileId: adminId }
function profile(env: Env, id: string, kind: 'human' | 'bot' = 'human'): string {
  env.raw.prepare(`INSERT OR IGNORE INTO profiles (profile_id, display_name, normalized_display_name, profile_kind) VALUES (?, ?, ?, ?)`).run(id, id, id.toLowerCase(), kind)
  return id
}

type CampaignOptions = {
  startMs: number
  endMs: number
  earnRules?: CampaignAdminSaveInput['earnRules']
  defaultRule?: CampaignAdminSaveInput['defaultRule']
  tableKinds?: CampaignAdminSaveInput['tableKinds']
  thresholdUnits?: number
  activate?: boolean
}
function saveInput(options: CampaignOptions, campaignId?: string): CampaignAdminSaveInput {
  return {
    ...(campaignId ? { campaignId } : {}),
    name: 'Кампания Етап 2',
    startsAt: iso(options.startMs),
    endsAt: iso(options.endMs),
    unitNameSingular: 'тиква',
    unitNamePlural: 'тикви',
    earnRules: options.earnRules ?? [],
    packageEarnRules: [],
    rewardTiers: [{ tierId: null, thresholdUnits: options.thresholdUnits ?? 1_000, rewards: [{ rewardType: 'yellow_coins', amount: 100 }] }],
    ...(options.defaultRule !== undefined ? { defaultRule: options.defaultRule } : {}),
    ...(options.tableKinds !== undefined ? { tableKinds: options.tableKinds } : {}),
  }
}
function createCampaign(env: Env, options: CampaignOptions): string {
  profile(env, adminId)
  const saved = env.admin.saveCampaignConfiguration(saveInput(options), actor)
  assert(saved.ok, `запис на кампания: ${JSON.stringify(saved)}`)
  if (options.activate !== false) {
    const activated = env.campaigns.activateCampaign(saved.value.campaignId, new Date(), actor)
    assert(activated.ok, `активиране: ${JSON.stringify(activated)}`)
  }
  return saved.value.campaignId
}
/** Приключила (неархивирана) кампания с минал период: активиране с бъдещ край, после краят в миналото + finishCampaign. */
function createFinishedCampaign(env: Env, startMs: number, endMs: number): string {
  const campaignId = createCampaign(env, { startMs, endMs: NOW + DAY })
  env.raw.prepare('UPDATE campaigns SET ends_at = ? WHERE campaign_id = ?').run(iso(endMs), campaignId)
  const finished = env.campaigns.finishCampaign(campaignId, new Date(), actor)
  assert(finished.ok, `приключване: ${JSON.stringify(finished)}`)
  return campaignId
}
/** Стара кампания (както след миграцията): без версии, общото правило изключено, без филтър. */
function makeLegacy(env: Env, campaignId: string): void {
  env.raw.prepare(`UPDATE campaigns SET default_rule_enabled = 0, default_rule_belot = 0, default_rule_ludo = 0, default_rule_svara = 0,
    include_private_tables = NULL, include_random_tables = NULL WHERE campaign_id = ?`).run(campaignId)
  env.raw.prepare(`DELETE FROM campaign_rule_versions WHERE campaign_id = ?`).run(campaignId)
}

const ledgerRows = (env: Env, sourceType: string, sourceId: string) => env.raw.prepare(
  `SELECT campaign_id, profile_id, units_amount, event_at FROM campaign_unit_ledger WHERE source_type = ? AND source_id = ? ORDER BY profile_id`,
).all(sourceType, sourceId) as Array<{ campaign_id: string; profile_id: string; units_amount: number; event_at: string }>
const versionCount = (env: Env, campaignId: string) => (env.raw.prepare(`SELECT COUNT(*) AS c FROM campaign_rule_versions WHERE campaign_id = ?`).get(campaignId) as { c: number }).c

function game(env: Env, input: { profileId: string; sourceType?: 'belot_win' | 'ludo_win' | 'svara_win'; sourceId?: string; eventMs: number; stake: number; didWin: boolean; tableKind?: 'private' | 'random' | null }): CreditCampaignUnitsResult {
  return env.credit.creditCampaignUnits({
    profileId: input.profileId,
    sourceType: input.sourceType ?? 'belot_win',
    sourceId: input.sourceId ?? `m-${randomUUID()}`,
    eventAt: new Date(input.eventMs),
    stakeAmount: input.stake,
    didWin: input.didWin,
    tableKind: input.tableKind === undefined ? 'private' : input.tableKind,
  })
}
const unitsOf = (result: CreditCampaignUnitsResult) => (result.ok ? result.unitsCredited : result.reason)

function bmcl(env: Env, row: { profileId: string; roomId?: string; matchScope?: string; didWin: boolean; stake: number; endedMs: number; tableKind: 'private' | 'random' | null }): string {
  const roomId = row.roomId ?? `room-${randomUUID()}`
  const matchScope = row.matchScope ?? `${roomId}:v1`
  env.raw.prepare(`INSERT INTO belot_match_completion_ledger (match_scope, profile_id, room_id, team, did_win, stake_amount, ended_at, is_guest_trial, table_kind)
    VALUES (?, ?, ?, 'A', ?, ?, ?, 0, ?)`).run(matchScope, row.profileId, roomId, row.didWin ? 1 : 0, row.stake, iso(row.endedMs), row.tableKind)
  return matchScope
}

function svaraMatch(env: Env, input: { matchId?: string; participants: string[]; winner: string | null; entryFee: number; finishedMs: number; status?: 'paid' | 'held' | 'refunded' | 'collected' }): string {
  const matchId = input.matchId ?? `svara-${randomUUID()}`
  const status = input.status ?? 'paid'
  env.raw.prepare(`INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, finished_at) VALUES (?, 1, 5, 'finished', '{}', ?)`)
    .run(matchId, sqliteSeconds(input.finishedMs))
  env.raw.prepare(`INSERT INTO svara_match_finance (match_id, attempt, ledger_scope, status, terms_json, participants_json, winner_profile_id, held_reason) VALUES (?, 1, ?, ?, ?, ?, ?, ?)`)
    .run(matchId, `${matchId}:a1`, status, JSON.stringify({ gameKey: 'svara', entryFee: input.entryFee, paidEntries: input.participants.length }),
      JSON.stringify(input.participants), status === 'paid' ? input.winner : null, status === 'held' ? 'no-winner' : null)
  return matchId
}

// ─── Белот fixture за незабавния hook (вид маса от конфигурацията на стаята) ───
function belotRoom(roomId: string, seats: Record<Seat, string>, options: { stake: number; endedAt: number; origin: 'private' | 'random' | 'unknown' }): ServerRoom {
  const participant = (profileId: string) => ({
    kind: 'human' as const, playerId: randomUUID(), connectionId: null, isConnected: true, joinedAt: 0, lastSeenAt: 0, reconnectToken: null, permanentlyLeftAt: null,
    identity: { accountId: null, profileId, username: null, displayName: 'P', avatarUrl: null, level: null, rankTitle: null, skillRating: null, gender: null },
  })
  return {
    id: roomId, status: 'playing', createdAt: 0, updatedAt: 0, hostPlayerId: null,
    config: {
      maxPlayers: 4, allowBots: true, isPrivate: false, joinCode: null, stakeAmount: options.stake, targetScore: 151, turnTimeMs: 15000, reconnectGraceMs: 30000,
      isGuestTrial: false,
      ...(options.origin === 'private' ? { isPrivateTableOrigin: true } : {}),
      ...(options.origin === 'random' ? { isMatchmakingOrigin: true } : {}),
    },
    seats: {
      bottom: { seat: 'bottom', team: 'A', participant: participant(seats.bottom) },
      top: { seat: 'top', team: 'A', participant: participant(seats.top) },
      right: { seat: 'right', team: 'B', participant: participant(seats.right) },
      left: { seat: 'left', team: 'B', participant: participant(seats.left) },
    },
    game: {
      phase: 'match-ended', stateVersion: 1, startedAt: 0, updatedAt: 0, activeTimerId: null, timerDeadlineAt: null,
      authoritativeState: { phase: 'match-ended', matchEnded: { winnerTeam: 'A', targetScore: 151, finalScore: { teamA: 160, teamB: 0 }, endedAt: options.endedAt } },
    },
    replayVotes: [], leaveVotes: [],
  } as unknown as ServerRoom
}

const NOW = Date.now()
const FUTURE_START = NOW + DAY
const FUTURE_END = NOW + 11 * DAY
const IN_FUTURE = NOW + 2 * DAY
const env0 = await makeEnv()
const commonStakes = env0.admin.getSnapshot().referenceData.allowedStakes.belot
const svaraStakes = env0.admin.getSnapshot().referenceData.allowedStakes.svara
env0.close()
const S1 = commonStakes[0]!
const S2 = commonStakes[1]!
const SV = svaraStakes[0]!
assert(S1 > 0 && S2 > 0 && SV > 0, 'каталог')

try {
  // ═══════════════════════════════ [A] Приоритет ═══════════════════════════════
  await check('[A1] нова кампания (общо правило, само частни): частна победа 1; загуба — нищо; случайна/неизвестна — изключени; Човече/Свара частни — 1', async () => {
    const env = await makeEnv()
    try {
      createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END })
      const p = profile(env, 'a1-p')
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: true })), 1, 'Белот частна победа')
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: false })), 'not_winner', 'Белот загуба')
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: true, tableKind: 'random' })), 'table_kind_excluded', 'случайна')
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: true, tableKind: null })), 'table_kind_excluded', 'неизвестна')
      eq(unitsOf(game(env, { profileId: p, sourceType: 'ludo_win', eventMs: IN_FUTURE, stake: S1, didWin: true })), 1, 'Човече')
      eq(unitsOf(game(env, { profileId: p, sourceType: 'svara_win', eventMs: IN_FUTURE, stake: SV, didWin: true })), 1, 'Свара')
    } finally { env.close() }
  })

  await check('[A2] частни + случайни: случайната — 1; неизвестната остава изключена (одобрено)', async () => {
    const env = await makeEnv()
    try {
      createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END, tableKinds: { private: true, random: true } })
      const p = profile(env, 'a2-p')
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: true, tableKind: 'random' })), 1, 'случайна')
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: true, tableKind: null })), 'table_kind_excluded', 'неизвестна')
      // Само случайни: частната вече е изключена — индивидуалното правило не заобикаля филтъра.
      const env2 = await makeEnv()
      try {
        createCampaign(env2, { startMs: FUTURE_START, endMs: FUTURE_END, tableKinds: { private: false, random: true },
          earnRules: [{ gameKind: 'belot', stakeAmount: S1, unitsPerWin: 9, creditMode: 'all_participants' }] })
        const q = profile(env2, 'a2-q')
        eq(unitsOf(game(env2, { profileId: q, eventMs: IN_FUTURE, stake: S1, didWin: true, tableKind: 'private' })), 'table_kind_excluded', 'индивидуалното не заобикаля вида')
        eq(unitsOf(game(env2, { profileId: q, eventMs: IN_FUTURE, stake: S1, didWin: false, tableKind: 'random' })), 9, 'случайна, индивидуално')
      } finally { env2.close() }
    } finally { env.close() }
  })

  await check('[A3] индивидуалното правило замества общото изцяло; 0 единици блокира общото (без fallback)', async () => {
    const env = await makeEnv()
    try {
      const campaignId = createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END, earnRules: [
        { gameKind: 'belot', stakeAmount: S1, unitsPerWin: 3, creditMode: 'all_participants' },
        { gameKind: 'belot', stakeAmount: S2, unitsPerWin: 0, creditMode: 'winner_only' },
        { gameKind: 'svara', stakeAmount: SV, unitsPerWin: 0, creditMode: 'all_participants' },
      ] })
      const p = profile(env, 'a3-p')
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: false })), 3, 'губещ по индивидуално all_participants')
      const zero = game(env, { profileId: p, eventMs: IN_FUTURE, stake: S2, didWin: true })
      assert(zero.ok && zero.unitsCredited === 0 && !zero.alreadyCredited, `0 единици вместо общото правило: ${JSON.stringify(zero)}`)
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S2, didWin: false })), 'not_winner', '0-правило winner_only, загуба')
      const svaraZero = game(env, { profileId: p, sourceType: 'svara_win', eventMs: IN_FUTURE, stake: SV, didWin: true })
      assert(svaraZero.ok && svaraZero.unitsCredited === 0, `Свара 0: ${JSON.stringify(svaraZero)}`)
      eq(env.credit.getProfileCampaignTotal(campaignId, p), 3, 'общо (без единица от общото правило)')
    } finally { env.close() }
  })

  await check('[A4] общото правило: изключена игра → нищо; безплатен вход (0) → нищо', async () => {
    const env = await makeEnv()
    try {
      createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END, defaultRule: { enabled: true, belot: true, ludo: true, svara: false, unitsPerWin: 2, creditMode: 'winner_only' } })
      const p = profile(env, 'a4-p')
      const svara = game(env, { profileId: p, sourceType: 'svara_win', eventMs: IN_FUTURE, stake: SV, didWin: true })
      assert(svara.ok && svara.unitsCredited === 0, `Свара изключена: ${JSON.stringify(svara)}`)
      const free = game(env, { profileId: p, eventMs: IN_FUTURE, stake: 0, didWin: true })
      assert(free.ok && free.unitsCredited === 0, `безплатен вход: ${JSON.stringify(free)}`)
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: true })), 2, 'Белот 2')
    } finally { env.close() }
  })

  await check('[A5] без зависимост от каталога: общото важи за вход извън каталога; изключен по-късно вход пази правилото (начисляване и редакция)', async () => {
    const env = await makeEnv()
    try {
      const campaignId = createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END, earnRules: [{ gameKind: 'belot', stakeAmount: S2, unitsPerWin: 4, creditMode: 'winner_only' }] })
      const p = profile(env, 'a5-p')
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: 7_777, didWin: true })), 1, 'вход извън каталога — общото правило')
      env.raw.prepare('UPDATE match_rooms SET is_enabled = 0 WHERE stake_amount = ?').run(S2)
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S2, didWin: true })), 4, 'изключен вход — индивидуалното правило остава')
      const resaved = env.admin.saveCampaignConfiguration(saveInput({ startMs: FUTURE_START, endMs: FUTURE_END + DAY, earnRules: [{ gameKind: 'belot', stakeAmount: S2, unitsPerWin: 4, creditMode: 'winner_only' }] }, campaignId), actor)
      assert(resaved.ok, `редакция с изключен вход в съществуващо правило: ${JSON.stringify(resaved)}`)
      const added = env.admin.saveCampaignConfiguration(saveInput({ startMs: FUTURE_START, endMs: FUTURE_END + DAY, earnRules: [
        { gameKind: 'belot', stakeAmount: S2, unitsPerWin: 4, creditMode: 'winner_only' },
        { gameKind: 'ludo', stakeAmount: S2, unitsPerWin: 1, creditMode: 'winner_only' },
      ] }, campaignId), actor)
      assert(!added.ok && added.reason === 'invalid_stake', `НОВО правило за изключен вход — отказ: ${JSON.stringify(added)}`)
    } finally { env.close() }
  })

  await check('[A6] стара кампания (без версии, без общо правило, без филтър): точно досегашното поведение', async () => {
    const env = await makeEnv()
    try {
      const campaignId = createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END, earnRules: [{ gameKind: 'belot', stakeAmount: S1, unitsPerWin: 5, creditMode: 'winner_only' }] })
      makeLegacy(env, campaignId)
      const p = profile(env, 'a6-p')
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: true, tableKind: null })), 5, 'неизвестен вид — допустим')
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: true, tableKind: 'random' })), 5, 'случайна — допустима')
      eq(unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: false, tableKind: null })), 'not_winner', 'загуба')
      const none = game(env, { profileId: p, eventMs: IN_FUTURE, stake: S2, didWin: true, tableKind: null })
      assert(none.ok && none.unitsCredited === 0, `без правило → 0: ${JSON.stringify(none)}`)
      eq(versionCount(env, campaignId), 0, 'без версии')
    } finally { env.close() }
  })

  // ═══════════════════════════════ [B] Версии ═══════════════════════════════
  await check('[B1] промяна на единици/игри/изключения по време на активна кампания → еднакво незабавно и повторно', async () => {
    const env = await makeEnv()
    try {
      const startMs = NOW - 2 * DAY
      const campaignId = createCampaign(env, { startMs, endMs: NOW + 5 * DAY })
      const before = NOW - HOUR
      const [p1, p2, p3, p4] = ['b1-p1', 'b1-p2', 'b1-p3', 'b1-p4'].map((id) => profile(env, id))
      // Мач X — незабавно ПРЕДИ промяната.
      eq(unitsOf(game(env, { profileId: p1!, eventMs: before, stake: S1, didWin: true })), 1, 'X преди промяната')
      // Промяна: общото 1 → 5, Свара изключена, индивидуално (Белот, S1) = 7.
      const edited = env.admin.saveCampaignConfiguration(saveInput({ startMs, endMs: NOW + 5 * DAY,
        defaultRule: { enabled: true, belot: true, ludo: true, svara: false, unitsPerWin: 5, creditMode: 'winner_only' },
        earnRules: [{ gameKind: 'belot', stakeAmount: S1, unitsPerWin: 7, creditMode: 'winner_only' }] }, campaignId), actor)
      assert(edited.ok, `редакция: ${JSON.stringify(edited)}`)
      eq(versionCount(env, campaignId), 2, 'версии')
      // Мач Y — същите факти (приключил ПРЕДИ промяната), пропуснат и довършен от повторната обработка СЛЕД нея.
      const scopeY = bmcl(env, { profileId: p2!, didWin: true, stake: S1, endedMs: before, tableKind: 'private' })
      await reconcileMissingBelotCampaignCredits(env.path, env.credit, {})
      eq(ledgerRows(env, 'belot_win', scopeY).map((r) => r.units_amount), [1], 'Y повторно = като X (1)')
      // Незабавно, но СЛЕД промяната, за мач приключил ПРЕДИ нея — също 1.
      eq(unitsOf(game(env, { profileId: p3!, eventMs: before, stake: S1, didWin: true })), 1, 'късно незабавно за стар мач')
      eq(unitsOf(game(env, { profileId: p3!, sourceType: 'svara_win', eventMs: before, stake: SV, didWin: true })), 1, 'Свара преди изключването')
      // Мач след промяната — новите правила.
      const after = Date.now() + HOUR
      eq(unitsOf(game(env, { profileId: p4!, eventMs: after, stake: S1, didWin: true })), 7, 'след промяната — индивидуално 7')
      eq(unitsOf(game(env, { profileId: p4!, eventMs: after, stake: S2, didWin: true })), 5, 'след промяната — общо 5')
      const svaraAfter = game(env, { profileId: p4!, sourceType: 'svara_win', eventMs: after, stake: SV, didWin: true })
      assert(svaraAfter.ok && svaraAfter.unitsCredited === 0, `Свара изключена след промяната: ${JSON.stringify(svaraAfter)}`)
    } finally { env.close() }
  })

  await check('[B2] премахнато изключение при активна кампания: стар губещ остава без единици (общото all_participants важи само напред)', async () => {
    const env = await makeEnv()
    try {
      const startMs = NOW - 2 * DAY
      const campaignId = createCampaign(env, { startMs, endMs: NOW + 5 * DAY,
        defaultRule: { enabled: true, belot: true, ludo: true, svara: true, unitsPerWin: 2, creditMode: 'all_participants' },
        earnRules: [{ gameKind: 'belot', stakeAmount: S1, unitsPerWin: 3, creditMode: 'winner_only' }] })
      const loser = profile(env, 'b2-loser')
      const before = NOW - HOUR
      const scope = bmcl(env, { profileId: loser, didWin: false, stake: S1, endedMs: before, tableKind: 'private' })
      eq(unitsOf(game(env, { profileId: loser, sourceId: scope, eventMs: before, stake: S1, didWin: false })), 'not_winner', 'незабавно: губещ')
      const edited = env.admin.saveCampaignConfiguration(saveInput({ startMs, endMs: NOW + 5 * DAY,
        defaultRule: { enabled: true, belot: true, ludo: true, svara: true, unitsPerWin: 2, creditMode: 'all_participants' }, earnRules: [] }, campaignId), actor)
      assert(edited.ok, `премахване на изключението: ${JSON.stringify(edited)}`)
      await reconcileMissingBelotCampaignCredits(env.path, env.credit, {})
      eq(ledgerRows(env, 'belot_win', scope), [], 'повторно: пак без единици')
      eq(unitsOf(game(env, { profileId: loser, eventMs: Date.now() + HOUR, stake: S1, didWin: false })), 2, 'нов мач след промяната: общото all_participants')
    } finally { env.close() }
  })

  await check('[B3] стара кампания без версии: първата редакция пази досегашните правила като базова версия; непроменен запис — без нова версия', async () => {
    const env = await makeEnv()
    try {
      const startMs = NOW - 2 * DAY
      const campaignId = createCampaign(env, { startMs, endMs: NOW + 5 * DAY, earnRules: [{ gameKind: 'belot', stakeAmount: S1, unitsPerWin: 4, creditMode: 'winner_only' }] })
      makeLegacy(env, campaignId)
      const p = profile(env, 'b3-p')
      const before = NOW - HOUR
      const input = saveInput({ startMs, endMs: NOW + 5 * DAY, earnRules: [{ gameKind: 'belot', stakeAmount: S1, unitsPerWin: 9, creditMode: 'winner_only' }] }, campaignId)
      assert(env.admin.saveCampaignConfiguration(input, actor).ok, 'редакция')
      eq(versionCount(env, campaignId), 2, 'базова + нова')
      eq(unitsOf(game(env, { profileId: p, eventMs: before, stake: S1, didWin: true, tableKind: null })), 4, 'стар мач — досегашните 4 (и без филтър)')
      eq(unitsOf(game(env, { profileId: p, eventMs: Date.now() + HOUR, stake: S1, didWin: true, tableKind: null })), 9, 'нов мач — 9')
      assert(env.admin.saveCampaignConfiguration(input, actor).ok, 'повторен запис')
      eq(versionCount(env, campaignId), 2, 'непроменен набор — без нова версия')
    } finally { env.close() }
  })

  await check('[B4] редакция ПРЕДИ активиране (чернова с минало начало) замества правилата — по нея се оценява целият период', async () => {
    const env = await makeEnv()
    try {
      const startMs = NOW - 2 * DAY
      const campaignId = createCampaign(env, { startMs, endMs: NOW + 5 * DAY, activate: false })
      const edited = env.admin.saveCampaignConfiguration(saveInput({ startMs, endMs: NOW + 5 * DAY, tableKinds: { private: true, random: true },
        defaultRule: { enabled: true, belot: true, ludo: true, svara: true, unitsPerWin: 8, creditMode: 'winner_only' } }, campaignId), actor)
      assert(edited.ok, `редакция: ${JSON.stringify(edited)}`)
      eq(versionCount(env, campaignId), 1, 'една версия преди активиране')
      assert(env.campaigns.activateCampaign(campaignId, new Date(), actor).ok, 'активиране')
      const p = profile(env, 'b4-p')
      eq(unitsOf(game(env, { profileId: p, eventMs: NOW - HOUR, stake: S1, didWin: true, tableKind: 'random' })), 8, 'мач в периода преди редакцията — активираните правила')
    } finally { env.close() }
  })

  // ═══════════════════════════════ [C] „Свара“ ═══════════════════════════════
  await check('[C1] уреден 3-играчен мач: само победителят (общо правило); source_id = matchId; event_at = finished_at; показване', async () => {
    const env = await makeEnv()
    try {
      const campaignId = createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END })
      const [w, l1, l2] = ['c1-w', 'c1-l1', 'c1-l2'].map((id) => profile(env, id))
      const finishedMs = IN_FUTURE + 1_234
      const matchId = svaraMatch(env, { participants: [l1!, w!, l2!], winner: w!, entryFee: SV, finishedMs })
      assert(recordSvaraMatchForCampaign({ campaignCreditStore: env.credit, matchId }), 'hook')
      const rows = ledgerRows(env, 'svara_win', matchId)
      eq(rows.map((r) => [r.profile_id, r.units_amount, r.campaign_id === campaignId]), [[w, 1, true]], 'само победителят')
      eq(rows[0]!.event_at, new Date(Math.floor(finishedMs / 1000) * 1000).toISOString(), 'моментът на приключване')
      eq(env.credit.getMatchCreditSnapshot(w!, 'svara_win', matchId, null)?.unitsAmount, 1, 'показване: победител')
      eq(env.credit.getMatchCreditSnapshot(l1!, 'svara_win', matchId, null), null, 'показване: губещ')
    } finally { env.close() }
  })

  await check('[C2] идемпотентност: повторен hook + повторна обработка → без второ начисление и без втора награда', async () => {
    const env = await makeEnv()
    try {
      const campaignId = createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END, thresholdUnits: 1 })
      const [w, l] = ['c2-w', 'c2-l'].map((id) => profile(env, id))
      const matchId = svaraMatch(env, { participants: [w!, l!], winner: w!, entryFee: SV, finishedMs: IN_FUTURE })
      recordSvaraMatchForCampaign({ campaignCreditStore: env.credit, matchId })
      recordSvaraMatchForCampaign({ campaignCreditStore: env.credit, matchId })
      const recon = await reconcileMissingSvaraCampaignCredits(env.path, env.credit, { useDurableCursor: true })
      eq(ledgerRows(env, 'svara_win', matchId).length, 1, 'един ред')
      eq(env.credit.getProfileCampaignTotal(campaignId, w!), 1, 'общо 1')
      eq((env.raw.prepare('SELECT COUNT(*) AS c FROM campaign_reward_claims WHERE campaign_id = ? AND profile_id = ?').get(campaignId, w!) as { c: number }).c, 1, 'една награда')
      eq(recon.credited, 0, 'повторната обработка не начислява')
    } finally { env.close() }
  })

  await check('[C3] неуреден мач (collected / held без победител / refunded) → нищо; held → paid по-късно → повторната обработка начислява', async () => {
    const env = await makeEnv()
    try {
      createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END })
      const [a, b] = ['c3-a', 'c3-b'].map((id) => profile(env, id))
      const ids = (['collected', 'held', 'refunded'] as const).map((status) => svaraMatch(env, { participants: [a!, b!], winner: null, entryFee: SV, finishedMs: IN_FUTURE, status }))
      for (const id of ids) recordSvaraMatchForCampaign({ campaignCreditStore: env.credit, matchId: id })
      await reconcileMissingSvaraCampaignCredits(env.path, env.credit, { useDurableCursor: true })
      eq(ids.map((id) => ledgerRows(env, 'svara_win', id).length), [0, 0, 0], 'нищо')
      env.raw.prepare(`UPDATE svara_match_finance SET status = 'paid', winner_profile_id = ?, resolved_held_reason = held_reason, held_reason = NULL WHERE match_id = ?`).run(b!, ids[1]!)
      await reconcileMissingSvaraCampaignCredits(env.path, env.credit, { useDurableCursor: true })
      eq(ledgerRows(env, 'svara_win', ids[1]!).map((r) => [r.profile_id, r.units_amount]), [[b, 1]], 'уреден по-късно')
    } finally { env.close() }
  })

  await check('[C4] периодът — по действителния край: в периода, изплатен след края на кампанията → начислен; преди началото, изплатен в периода → не', async () => {
    const env = await makeEnv()
    try {
      const campaignId = createFinishedCampaign(env, NOW - 3 * DAY, NOW - DAY)
      const [w, l] = ['c4-w', 'c4-l'].map((id) => profile(env, id))
      const inside = svaraMatch(env, { participants: [w!, l!], winner: null, entryFee: SV, finishedMs: NOW - 2 * DAY, status: 'held' })
      const beforeStart = svaraMatch(env, { participants: [w!, l!], winner: w!, entryFee: SV, finishedMs: NOW - 4 * DAY })
      env.raw.prepare(`UPDATE svara_match_finance SET status = 'paid', winner_profile_id = ?, held_reason = NULL WHERE match_id = ?`).run(w!, inside)
      assert(env.credit.hasCreditCandidateCampaign(), 'приключила неархивирана кампания е кандидат')
      recordSvaraMatchForCampaign({ campaignCreditStore: env.credit, matchId: inside })
      recordSvaraMatchForCampaign({ campaignCreditStore: env.credit, matchId: beforeStart })
      eq(ledgerRows(env, 'svara_win', inside).map((r) => [r.profile_id, r.units_amount, r.campaign_id === campaignId]), [[w, 1, true]], 'в периода')
      eq(ledgerRows(env, 'svara_win', beforeStart), [], 'преди началото')
    } finally { env.close() }
  })

  await check('[C5] 2 и 4 играчи; индивидуално all_participants → всички участници', async () => {
    const env = await makeEnv()
    try {
      createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END, earnRules: [{ gameKind: 'svara', stakeAmount: SV, unitsPerWin: 2, creditMode: 'all_participants' }] })
      const four = ['c5-a', 'c5-b', 'c5-c', 'c5-d'].map((id) => profile(env, id))
      const two = ['c5-e', 'c5-f'].map((id) => profile(env, id))
      const m4 = svaraMatch(env, { participants: four, winner: four[2]!, entryFee: SV, finishedMs: IN_FUTURE })
      const m2 = svaraMatch(env, { participants: two, winner: two[0]!, entryFee: SV * 2, finishedMs: IN_FUTURE })
      recordSvaraMatchForCampaign({ campaignCreditStore: env.credit, matchId: m4 })
      recordSvaraMatchForCampaign({ campaignCreditStore: env.credit, matchId: m2 })
      eq(ledgerRows(env, 'svara_win', m4).map((r) => r.units_amount), [2, 2, 2, 2], '4 играчи, всички')
      eq(ledgerRows(env, 'svara_win', m2).map((r) => [r.profile_id, r.units_amount]), [[two[0], 1]], '2 играчи, друг вход — общото правило')
    } finally { env.close() }
  })

  await check('[C6] една транзакция на мач: грешка при втория участник връща и първия; повторната обработка довършва', async () => {
    const env = await makeEnv()
    try {
      createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END, earnRules: [{ gameKind: 'svara', stakeAmount: SV, unitsPerWin: 1, creditMode: 'all_participants' }] })
      const [a, b] = ['c6-a', 'c6-b'].map((id) => profile(env, id))
      const matchId = svaraMatch(env, { participants: [a!, b!], winner: a!, entryFee: SV, finishedMs: IN_FUTURE })
      env.raw.exec(`CREATE TRIGGER stage2_abort BEFORE INSERT ON campaign_unit_ledger WHEN NEW.profile_id = 'c6-b' BEGIN SELECT RAISE(ABORT, 'stage2 abort'); END;`)
      const errors: unknown[] = []
      const originalError = console.error
      console.error = (...args: unknown[]) => { errors.push(args) }
      let ok = true
      try { ok = recordSvaraMatchForCampaign({ campaignCreditStore: env.credit, matchId }) } finally { console.error = originalError }
      assert(!ok && errors.length > 0, 'hook-ът докладва неуспех')
      eq(ledgerRows(env, 'svara_win', matchId), [], 'нито един ред (атомарно)')
      env.raw.exec('DROP TRIGGER stage2_abort;')
      await reconcileMissingSvaraCampaignCredits(env.path, env.credit, { useDurableCursor: true })
      eq(ledgerRows(env, 'svara_win', matchId).map((r) => r.units_amount), [1, 1], 'довършено')
    } finally { env.close() }
  })

  await check('[C7] архив: неначислен уреден мач на „Свара“ блокира; след повторната обработка — units_from_svara', async () => {
    const env = await makeEnv()
    try {
      const campaignId = createFinishedCampaign(env, NOW - 3 * DAY, NOW - DAY)
      const [w, l] = ['c7-w', 'c7-l'].map((id) => profile(env, id))
      const matchId = svaraMatch(env, { participants: [w!, l!], winner: w!, entryFee: SV, finishedMs: NOW - 2 * DAY })
      svaraMatch(env, { participants: [w!, l!], winner: null, entryFee: SV, finishedMs: NOW - 2 * DAY, status: 'held' })
      const readiness = env.archive.getArchivalReadiness(campaignId)
      assert(readiness.ok && readiness.readiness.pendingSvaraWin === 1 && !readiness.ready, `чакащо: ${JSON.stringify(readiness)}`)
      const blocked = env.archive.archiveCampaign(campaignId, actor, null)
      assert(!blocked.ok && blocked.reason === 'reconciliation_incomplete', `блокирано: ${JSON.stringify(blocked)}`)
      await reconcileMissingSvaraCampaignCredits(env.path, env.credit, { useDurableCursor: true })
      eq(ledgerRows(env, 'svara_win', matchId).length, 1, 'начислено')
      const archived = env.archive.archiveCampaign(campaignId, actor, null)
      assert(archived.ok, `архив: ${JSON.stringify(archived)}`)
      eq([archived.detail.summary.unitsFromSvara, archived.detail.summary.totalUnits], [1, 1], 'обобщение')
      // Задържан мач, уреден СЛЕД архивирането → без ново начисление (незабавно и повторно).
      const held = (env.raw.prepare("SELECT match_id FROM svara_match_finance WHERE status = 'held'").get() as { match_id: string }).match_id
      env.raw.prepare("UPDATE svara_match_finance SET status = 'paid', winner_profile_id = ?, held_reason = NULL WHERE match_id = ?").run(w!, held)
      recordSvaraMatchForCampaign({ campaignCreditStore: env.credit, matchId: held })
      await reconcileMissingSvaraCampaignCredits(env.path, env.credit, { useDurableCursor: true })
      eq(ledgerRows(env, 'svara_win', held), [], 'след архивиране — нищо')
    } finally { env.close() }
  })

  await check('[C9] план: заявките за Свара тръгват от покриващия индекс по finished_at (без четене на snapshot_json, без пълно сортиране)', async () => {
    const { readFileSync } = await import('node:fs')
    const env = await makeEnv()
    try {
      const hooks = readFileSync(join(import.meta.dirname, '../src/campaigns/campaignGameHooks.ts'), 'utf8')
      const archive = readFileSync(join(import.meta.dirname, '../src/campaigns/campaignArchiveStore.ts'), 'utf8')
      const between = (source: string, start: string) => { const i = source.indexOf(start); assert(i >= 0, start); return source.slice(i + start.length, source.indexOf(String.fromCharCode(96), i + start.length)) }
      const from = between(hooks, "const SVARA_FROM_SQL = `")
      const columns = between(hooks, "const SVARA_COLUMNS_SQL = `")
      const archiveSql = between(archive, "selectPendingSvaraWinCandidatesStatement ??= database.prepare(`")
      const plan = (sql: string, params: number) => (env.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: params }, () => 'x')) as Array<{ detail: string }>).map((row) => row.detail)
      for (const [label, steps] of [
        ['страница след cursor', plan(`SELECT ${columns} ${from} AND s.finished_at >= ? AND s.finished_at < ? AND (s.finished_at, s.match_id, je.value) > (?, ?, ?) ORDER BY s.finished_at ASC, s.match_id ASC, je.value ASC LIMIT ?`, 6)],
        ['страница без cursor', plan(`SELECT ${columns} ${from} AND s.finished_at >= ? AND s.finished_at < ? ORDER BY s.finished_at ASC, s.match_id ASC, je.value ASC LIMIT ?`, 3)],
        ['архив', plan(archiveSql, 4)],
      ] as const) {
        assert(/SEARCH s USING COVERING INDEX idx_svara_match_snapshots_finished_at/.test(steps[0]!), `${label}: ${steps.join(' | ')}`)
        assert(!steps.some((step) => step === 'USE TEMP B-TREE FOR ORDER BY'), `${label} пълно сортиране: ${steps.join(' | ')}`)
      }
    } finally { env.close() }
  })

  await check('[C8] подсказки: кампания само със случайни маси → редовете на Свара/Човече не се обработват', async () => {
    const env = await makeEnv()
    try {
      createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END, tableKinds: { private: false, random: true } })
      const [w, l] = ['c8-w', 'c8-l'].map((id) => profile(env, id))
      svaraMatch(env, { participants: [w!, l!], winner: w!, entryFee: SV, finishedMs: IN_FUTURE })
      eq(env.credit.getCreditScanHints(), { acceptsPrivate: false, acceptsRandom: true, acceptsUnknown: false }, 'подсказки')
      const job = createCampaignCreditReconciliationJob({
        databaseFilePath: env.path, campaignCreditStore: env.credit,
        hasCreditCandidateCampaign: () => env.credit.hasCreditCandidateCampaign(),
        getCreditCandidateWindows: () => env.credit.listCreditCandidateWindows(),
        getCreditScanHints: () => env.credit.getCreditScanHints(),
      })
      await job.tickNow()
      const health = job.getHealth()
      assert(health.lastError === null, String(health.lastError))
      eq([health.lastTickRowsBySource?.svara, health.lastTickExaminedBySource?.svara], [0, 2], 'прегледани, не обработени')
      job.close()
    } finally { env.close() }
  })

  // ═══════════════════════════════ [D] Производителност ═══════════════════════════════
  const blockWrites = (env: Env) => {
    const blocker = new DatabaseSync(env.path)
    blocker.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;')
    return () => { blocker.exec('ROLLBACK;'); blocker.close() }
  }
  const timed = <T>(fn: () => T): { value: T; ms: number } => { const t = performance.now(); const value = fn(); return { value, ms: performance.now() - t } }

  await check('[D1] без кандидат-кампания: без BEGIN IMMEDIATE (не чака заключена база)', async () => {
    const env = await makeEnv()
    try {
      const p = profile(env, 'd1-p')
      const release = blockWrites(env)
      try {
        const { value, ms } = timed(() => game(env, { profileId: p, eventMs: NOW, stake: S1, didWin: true }))
        eq(unitsOf(value), 'no_eligible_campaign', 'резултат')
        assert(ms < 1_000, `не чака write lock (${ms.toFixed(0)} ms)`)
        const svara = timed(() => env.credit.creditMatchParticipants({ sourceType: 'svara_win', sourceId: 'x', eventAt: new Date(NOW), stakeAmount: SV, tableKind: 'private', participants: [{ profileId: p, didWin: true }] }))
        assert(svara.ms < 1_000 && !svara.value[0]!.result.ok, `Свара без транзакция (${svara.ms.toFixed(0)} ms)`)
      } finally { release() }
    } finally { env.close() }
  })

  await check('[D2] активна кампания: загуба / изключен вид / бот / вече начислено — без BEGIN IMMEDIATE', async () => {
    const env = await makeEnv()
    try {
      createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END })
      const p = profile(env, 'd2-p')
      const bot = profile(env, 'd2-bot', 'bot')
      const sourceId = `m-${randomUUID()}`
      eq(unitsOf(game(env, { profileId: p, sourceId, eventMs: IN_FUTURE, stake: S1, didWin: true })), 1, 'първо начисление')
      const release = blockWrites(env)
      try {
        const outcomes = timed(() => [
          unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: false })),
          unitsOf(game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: true, tableKind: 'random' })),
          unitsOf(game(env, { profileId: bot, eventMs: IN_FUTURE, stake: S1, didWin: true })),
        ])
        eq(outcomes.value, ['not_winner', 'table_kind_excluded', 'ineligible_profile'], 'резултати')
        const again = timed(() => game(env, { profileId: p, sourceId, eventMs: IN_FUTURE, stake: S1, didWin: true }))
        assert(again.value.ok && again.value.alreadyCredited, `вече начислено: ${JSON.stringify(again.value)}`)
        assert(outcomes.ms < 1_000 && again.ms < 1_000, `не чака write lock (${outcomes.ms.toFixed(0)} / ${again.ms.toFixed(0)} ms)`)
        // Контрола: дължимо начисление (запис) наистина чака заключването (busy_timeout 5 s) и не минава.
        const control = timed(() => { try { game(env, { profileId: p, eventMs: IN_FUTURE, stake: S1, didWin: true }); return 'written' } catch { return 'busy' } })
        assert(control.value === 'busy' && control.ms >= 4_000, `контрола: ${control.value} след ${control.ms.toFixed(0)} ms`)
      } finally { release() }
    } finally { env.close() }
  })

  await check('[D3] приключила неархивирана кампания: закъсняло дължимо начисление минава (Белот, Човече, Свара)', async () => {
    const env = await makeEnv()
    try {
      const campaignId = createFinishedCampaign(env, NOW - 3 * DAY, NOW - DAY)
      assert(env.campaigns.getActiveCampaign() === null, 'без активна кампания')
      const p = profile(env, 'd3-p')
      eq(['belot_win', 'ludo_win', 'svara_win'].map((sourceType) => unitsOf(game(env, { profileId: p, sourceType: sourceType as 'belot_win', eventMs: NOW - 2 * DAY, stake: SV, didWin: true }))), [1, 1, 1], 'начислено')
      eq(env.credit.getProfileCampaignTotal(campaignId, p), 3, 'общо')
    } finally { env.close() }
  })

  // ═══════════════════════════════ [E] Белот — повторна обработка ═══════════════════════════════
  await check('[E1] Белот: незабавният hook подава вида на стаята; повторната обработка — трайната колона; подсказките прескачат случайните/неизвестните', async () => {
    const env = await makeEnv()
    try {
      createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END })
      const seatsOf = (prefix: string): Record<Seat, string> => ({ bottom: profile(env, `${prefix}-b`), top: profile(env, `${prefix}-t`), right: profile(env, `${prefix}-r`), left: profile(env, `${prefix}-l`) })
      const privateRoom = belotRoom('e1-private', seatsOf('e1p'), { stake: S1, endedAt: IN_FUTURE, origin: 'private' })
      const randomRoom = belotRoom('e1-random', seatsOf('e1r'), { stake: S1, endedAt: IN_FUTURE, origin: 'random' })
      const unknownRoom = belotRoom('e1-unknown', seatsOf('e1u'), { stake: S1, endedAt: IN_FUTURE, origin: 'unknown' })
      for (const room of [privateRoom, randomRoom, unknownRoom]) recordBelotMatchForCampaign({ campaignCreditStore: env.credit, room, isTournamentMatch: false })
      eq([privateRoom, randomRoom, unknownRoom].map((room) => ledgerRows(env, 'belot_win', getRoomStakeLedgerScope(room)).map((r) => r.units_amount)), [[1, 1], [], []], 'незабавно')
      // Повторна обработка (пропуснати мачове) — вид от belot_match_completion_ledger.table_kind.
      const winners = ['e1-x', 'e1-y', 'e1-z'].map((id) => profile(env, id))
      const scopes = (['private', 'random', null] as const).map((tableKind, index) => bmcl(env, { profileId: winners[index]!, didWin: true, stake: S1, endedMs: IN_FUTURE + index, tableKind }))
      const job = createCampaignCreditReconciliationJob({
        databaseFilePath: env.path, campaignCreditStore: env.credit,
        hasCreditCandidateCampaign: () => env.credit.hasCreditCandidateCampaign(),
        getCreditScanHints: () => env.credit.getCreditScanHints(),
      })
      await job.tickNow()
      eq(scopes.map((scope) => ledgerRows(env, 'belot_win', scope).map((r) => r.units_amount)), [[1], [], []], 'повторно')
      eq(job.getHealth().lastTickRowsBySource?.belotPrimary, 1, 'обработен е само частният ред')
      job.close()
    } finally { env.close() }
  })

  await check('[E2] стара кампания (без филтър): повторната обработка начислява и случайни, и неизвестни', async () => {
    const env = await makeEnv()
    try {
      const campaignId = createCampaign(env, { startMs: FUTURE_START, endMs: FUTURE_END, earnRules: [{ gameKind: 'belot', stakeAmount: S1, unitsPerWin: 2, creditMode: 'winner_only' }] })
      makeLegacy(env, campaignId)
      const winners = ['e2-x', 'e2-y', 'e2-z'].map((id) => profile(env, id))
      const scopes = (['private', 'random', null] as const).map((tableKind, index) => bmcl(env, { profileId: winners[index]!, didWin: true, stake: S1, endedMs: IN_FUTURE + index, tableKind }))
      eq(env.credit.getCreditScanHints(), { acceptsPrivate: true, acceptsRandom: true, acceptsUnknown: true }, 'подсказки')
      const job = createCampaignCreditReconciliationJob({
        databaseFilePath: env.path, campaignCreditStore: env.credit,
        hasCreditCandidateCampaign: () => env.credit.hasCreditCandidateCampaign(),
        getCreditScanHints: () => env.credit.getCreditScanHints(),
      })
      await job.tickNow()
      eq(scopes.map((scope) => ledgerRows(env, 'belot_win', scope).map((r) => r.units_amount)), [[2], [2], [2]], 'всички')
      job.close()
    } finally { env.close() }
  })

  // ═══════════════════════════════ [F] Лобито на „Свара“ ═══════════════════════════════
  class Clock implements SvaraClock {
    constructor(public time = 1_800_000_000_000) {}
    jobs: Array<{ at: number; active: boolean; callback: () => void }> = []
    now = () => this.time
    schedule = (callback: () => void, delay: number) => { const job = { at: this.time + delay, active: true, callback }; this.jobs.push(job); return () => { job.active = false } }
    defer = (callback: () => void) => this.schedule(callback, 0)
    advance(ms: number) {
      const end = this.time + ms
      for (let count = 0; count < 5_000; count++) {
        const job = this.jobs.filter((j) => j.active && j.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!job) break
        this.time = job.at; job.active = false; job.callback()
      }
      this.time = end
    }
  }
  type Frame = { type: string; table?: { matchId: string; phase: string } }
  async function lobbyEnv(env: Env, economy: SvaraPaidEconomy, onPaidMatchSettled: (matchId: string) => void, clock: Clock) {
    const store = await createSvaraMatchSnapshotStore(env.path)
    const lobby = createSvaraLobby({ persistence: store, clock, hasOtherGameCommitment: () => false, onError: () => {}, paidEconomy: economy, onPaidMatchSettled })
    const frames = new Map<string, Frame[]>()
    const attach = (id: string) => {
      const session = { account: { role: 'admin' }, profile: { profileId: id } } as SvaraAccessSession
      frames.set(id, [])
      lobby.attachConnection(id, { profileId: id, getSession: () => session, send: (frame: unknown) => frames.get(id)!.push((typeof frame === 'string' ? JSON.parse(frame) : frame) as Frame) } as never)
    }
    return { store, lobby, frames, attach }
  }
  const finishedDelivered = (frames: Map<string, Frame[]>, id: string, matchId: string) => (frames.get(id) ?? []).some((f) => f.type === 'svara_table_updated' && f.table?.matchId === matchId && f.table.phase === 'finished')
  const wallet = (env: Env, id: string, amount: number) => env.raw.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance').run(id, amount)

  await check('[F1] лобито: hook-ът — веднъж, СЛЕД изплащането и ПРЕДИ доставката на финала; от край до край → единици за победителя', async () => {
    const env = await makeEnv()
    try {
      createCampaign(env, { startMs: NOW - DAY, endMs: NOW + DAY })
      for (const id of ['F1A', 'F1B']) { profile(env, id); wallet(env, id, 1_000_000) }
      const economy = await createSvaraEconomyStore(env.path)
      const calls: Array<{ matchId: string; status: string | undefined; finishedAlreadyDelivered: boolean }> = []
      const clock = new Clock()
      let framesRef: Map<string, Frame[]> | null = null
      const { lobby, frames, attach, store } = await lobbyEnv(env, economy, (matchId) => {
        calls.push({ matchId, status: economy.getFinance(matchId)?.status, finishedAlreadyDelivered: finishedDelivered(framesRef!, 'F1B', matchId) })
        recordSvaraMatchForCampaign({ campaignCreditStore: env.credit, matchId })
      }, clock)
      framesRef = frames
      assert(lobby.initializeRecovery() === 'ready', 'ready')
      attach('F1A'); attach('F1B')
      lobby.handle('F1A', { type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: 5_000, entryPercent: 1, startMode: 'auto' } as never)
      const matchId = (frames.get('F1A')!.findLast((f) => f.type === 'svara_table_updated')!.table!.matchId)
      lobby.handle('F1B', { type: 'join_svara_table', matchId, requestId: randomUUID() } as never)
      eq(calls.length, 0, 'без hook преди края')
      lobby.handle('F1A', { type: 'leave_svara_table', matchId, requestId: randomUUID() } as never)
      clock.advance(10 * 60_000)
      eq(economy.getFinance(matchId)?.status, 'paid', 'изплатено')
      eq(calls.map((c) => [c.matchId, c.status, c.finishedAlreadyDelivered]), [[matchId, 'paid', false]], 'веднъж, след изплащането, преди финала')
      assert(finishedDelivered(frames, 'F1B', matchId), 'финалът е доставен')
      lobby.handle('F1B', { type: 'leave_svara_table', matchId, requestId: randomUUID() } as never)
      clock.advance(60_000)
      eq(calls.length, 1, 'без повторно извикване при следващи публикации')
      eq(ledgerRows(env, 'svara_win', matchId).map((r) => [r.profile_id, r.units_amount]), [['F1B', 1]], 'единици за победителя')
      lobby.shutdown(); store.close(); economy.close()
    } finally { env.close() }
  })

  await check('[F2] лобито: неуспешно изплащане → без hook; рестарт изплаща → hook за изплатения мач', async () => {
    const env = await makeEnv()
    try {
      for (const id of ['F2A', 'F2B']) { profile(env, id); wallet(env, id, 1_000_000) }
      const economy = await createSvaraEconomyStore(env.path)
      const noSettle: SvaraPaidEconomy = { ...economy, settleMatch: () => ({ ok: false, message: 'simulated crash before payout' }) }
      const calls: string[] = []
      const clock = new Clock()
      const first = await lobbyEnv(env, noSettle, (matchId) => calls.push(matchId), clock)
      first.lobby.initializeRecovery()
      first.attach('F2A'); first.attach('F2B')
      first.lobby.handle('F2A', { type: 'create_svara_table', requestId: randomUUID(), capacity: 2, entryFee: 5_000, entryPercent: 1, startMode: 'auto' } as never)
      const matchId = first.frames.get('F2A')!.findLast((f) => f.type === 'svara_table_updated')!.table!.matchId
      first.lobby.handle('F2B', { type: 'join_svara_table', matchId, requestId: randomUUID() } as never)
      first.lobby.handle('F2A', { type: 'leave_svara_table', matchId, requestId: randomUUID() } as never)
      clock.advance(10 * 60_000)
      eq([economy.getFinance(matchId)?.status, calls.length], ['collected', 0], 'неуредено — без hook')
      first.lobby.shutdown(); first.store.close()
      const second = await lobbyEnv(env, economy, (id) => calls.push(id), new Clock(clock.time))
      assert(second.lobby.initializeRecovery() === 'ready', 'рестарт')
      eq([economy.getFinance(matchId)?.status, calls], ['paid', [matchId]], 'рестарт: изплатено → hook')
      second.lobby.shutdown(); second.store.close(); economy.close()
    } finally { env.close() }
  })

  // ═══════════════════ [G] Един трайен момент на приключване; версии в една секунда ═══════════════════
  const { createLudoRoomMatchStore } = await import('../src/db/ludoRoomMatchStore.js')
  const { recordLudoMatchForCampaign, reconcileMissingLudoCampaignCredits } = await import('../src/campaigns/campaignGameHooks.js')
  const { appendCampaignRuleVersion, createCampaignRuleSetReader } = await import('../src/campaigns/campaignEarnRuleSet.js')
  const { dbDateToUtc } = await import('../src/db/dbDate.js')
  type LudoSnapshot = Parameters<typeof recordLudoMatchForCampaign>[0]['snapshot']
  const lrmFinishedAt = (env: Env, matchId: string) => (env.raw.prepare('SELECT finished_at FROM ludo_room_matches WHERE match_id = ?').get(matchId) as { finished_at: string | null }).finished_at

  await check('[G1] Човече: ludo_room_matches получава ТОЧНО трайния момент; вече записан не се сменя; невалиден → досегашното', async () => {
    const env = await makeEnv()
    try {
      const store = await createLudoRoomMatchStore(env.path)
      const players = [{ profileId: 'g1-a', displayName: 'A', avatarUrl: null, color: 'red' as const }, { profileId: 'g1-b', displayName: 'B', avatarUrl: null, color: 'blue' as const }]
      for (const matchId of ['g1-m1', 'g1-m2', 'g1-m3']) store.recordMatchStarted({ matchId, ludoRoomId: 'room', stake: S1, playerCount: 2, players })
      const durable = sqliteSeconds(NOW - 5 * HOUR)
      store.recordMatchFinished('g1-m1', 'g1-a', durable)
      eq(lrmFinishedAt(env, 'g1-m1'), durable, 'трайният момент')
      store.recordMatchFinished('g1-m1', 'g1-a', sqliteSeconds(NOW))
      eq(lrmFinishedAt(env, 'g1-m1'), durable, 'исторически момент не се сменя')
      store.recordMatchFinished('g1-m2', 'g1-a', 'не е дата')
      store.recordMatchFinished('g1-m3', 'g1-a')
      for (const matchId of ['g1-m2', 'g1-m3']) {
        const value = lrmFinishedAt(env, matchId)
        assert(value !== null && Math.abs(Date.parse(dbDateToUtc(value.replace(' ', 'T'))) - Date.now()) < 60_000, `${matchId}: CURRENT_TIMESTAMP (${value})`)
      }
      store.close()
    } finally { env.close() }
  })

  await check('[G2] Човече: мач, приключил непосредствено около промяна на правилата → еднакво незабавно, повторно и при показване', async () => {
    const env = await makeEnv()
    try {
      const campaignId = createCampaign(env, { startMs: NOW - 2 * DAY, endMs: NOW + 5 * DAY })
      const reader = createCampaignRuleSetReader(env.raw)
      const base = reader.loadLive(campaignId)
      const withUnits = (units: number) => ({ ...base, defaultRule: { ...base.defaultRule, unitsPerWin: units } })
      const store = await createLudoRoomMatchStore(env.path)
      // Мачовете приключват в секундата S (трайният момент е с точност до секунда: S.000).
      const firstSecondMs = Math.floor((NOW - 3 * HOUR) / 1000) * 1000
      const secondSecondMs = firstSecondMs + 60_000
      // Промяна 1 ms СЛЕД S → мачовете в S са по старата версия; промяна ТОЧНО в S2 → мачовете в S2 са по новата.
      appendCampaignRuleVersion(env.raw, campaignId, withUnits(4), iso(firstSecondMs + 1))
      appendCampaignRuleVersion(env.raw, campaignId, withUnits(6), iso(secondSecondMs))
      const results: Record<string, number[]> = {}
      for (const [label, secondMs, expected] of [['S', firstSecondMs, 1], ['S2', secondSecondMs, 6]] as const) {
        const durable = sqliteSeconds(secondMs)
        const immediate = `g2-${label}-immediate`
        const recovered = `g2-${label}-recovered`
        for (const matchId of [immediate, recovered]) {
          const winner = profile(env, `${matchId}-w`)
          profile(env, `${matchId}-l`)
          store.recordMatchStarted({ matchId, ludoRoomId: 'room', stake: S1, playerCount: 2, players: [
            { profileId: winner, displayName: 'W', avatarUrl: null, color: 'red' }, { profileId: `${matchId}-l`, displayName: 'L', avatarUrl: null, color: 'blue' },
          ] })
          store.recordMatchFinished(matchId, winner, durable)
        }
        // Незабавно — както index.ts: eventAt от трайния момент.
        const snapshot = { matchId: immediate, stake: S1, players: [{ profileId: `${immediate}-w`, color: 'red' }, { profileId: `${immediate}-l`, color: 'blue' }], state: { status: 'finished', winnerColor: 'red' } } as unknown as LudoSnapshot
        recordLudoMatchForCampaign({ campaignCreditStore: env.credit, snapshot, eventAt: new Date(dbDateToUtc(lrmFinishedAt(env, immediate)!)) })
        // Пропуснатият — повторната обработка (по ludo_room_matches.finished_at).
        await reconcileMissingLudoCampaignCredits(env.path, env.credit, {})
        results[label] = [immediate, recovered].flatMap((matchId) => [
          ...ledgerRows(env, 'ludo_win', matchId).map((row) => row.units_amount),
          env.credit.getMatchCreditSnapshot(`${matchId}-w`, 'ludo_win', matchId, null)?.unitsAmount ?? -1,
        ])
        eq(results[label], [expected, expected, expected, expected], `${label}: незабавно, показване, повторно, показване`)
        eq(ledgerRows(env, 'ludo_win', immediate)[0]!.event_at, ledgerRows(env, 'ludo_win', recovered)[0]!.event_at, `${label}: еднакъв момент`)
      }
      store.close()
    } finally { env.close() }
  })

  await check('[G3] няколко редакции в една и съща секунда/милисекунда и върнат часовник → еднозначен, детерминистичен избор', async () => {
    const env = await makeEnv()
    try {
      const campaignId = createCampaign(env, { startMs: NOW - 2 * DAY, endMs: NOW + 5 * DAY })
      const reader = createCampaignRuleSetReader(env.raw)
      const base = reader.loadLive(campaignId)
      const withUnits = (units: number) => ({ ...base, defaultRule: { ...base.defaultRule, unitsPerWin: units } })
      const x = NOW - HOUR
      for (const units of [2, 3, 4]) appendCampaignRuleVersion(env.raw, campaignId, withUnits(units), iso(x))
      // Върнат часовник: по-ранен момент → изравнява се с последния (не „прескача“ напред в историята).
      appendCampaignRuleVersion(env.raw, campaignId, withUnits(5), iso(x - 10_000))
      const stored = env.raw.prepare('SELECT version_no, effective_from FROM campaign_rule_versions WHERE campaign_id = ? ORDER BY version_no').all(campaignId) as Array<{ version_no: number; effective_from: string }>
      eq(stored.map((row) => row.effective_from), ['', iso(x), iso(x), iso(x), iso(x)], 'моментите не намаляват')
      const unitsAt = (ms: number) => reader.ruleSetAt(campaignId, iso(ms)).defaultRule.unitsPerWin
      eq([unitsAt(x - 1), unitsAt(x), unitsAt(x + 1)], [1, 5, 5], 'преди / в момента / след: последната записана')
      eq(Array.from({ length: 5 }, () => unitsAt(x)), [5, 5, 5, 5, 5], 'повторно четене — еднакво')
      const p = profile(env, 'g3-p')
      eq([unitsOf(game(env, { profileId: p, eventMs: x - 1, stake: S1, didWin: true })), unitsOf(game(env, { profileId: p, eventMs: x, stake: S1, didWin: true }))], [1, 5], 'начисляването')
      // Три бързи записа през админа (в една и съща секунда) → важи последният.
      for (const units of [7, 8, 9]) {
        assert(env.admin.saveCampaignConfiguration(saveInput({ startMs: NOW - 2 * DAY, endMs: NOW + 5 * DAY,
          defaultRule: { enabled: true, belot: true, ludo: true, svara: true, unitsPerWin: units, creditMode: 'winner_only' } }, campaignId), actor).ok, 'запис')
      }
      eq(unitOfLatest(env, campaignId), 9, 'последната записана версия')
      eq(unitsOf(game(env, { profileId: p, eventMs: Date.now() + HOUR, stake: S1, didWin: true })), 9, 'мач след трите записа')
    } finally { env.close() }
  })

  await check('[G4] index.ts: Човече — един момент за hook-а и ludo_room_matches; без new Date() вместо трайния момент', async () => {
    const { readFileSync } = await import('node:fs')
    const index = readFileSync(join(import.meta.dirname, '../src/index.ts'), 'utf8')
    assert(index.includes('function resolveLudoDurableFinishedAt(matchId: string): string | null'), 'помощникът')
    assert(index.includes('ludoRoomMatchStore.recordMatchFinished(snapshot.matchId, winnerProfileId, durableFinishedAt)'), 'onSnapshot записва същия момент')
    assert(index.includes('ludoRoomMatchStore.recordMatchFinished(persisted.matchId, winnerProfileId, recoveredFinishedAt)'), 'възстановяването записва същия момент')
    assert(index.includes('eventAt: new Date(dbDateToUtc(durableFinishedAt)),') && index.includes('eventAt: new Date(dbDateToUtc(recoveredFinishedAt)),'), 'hook-ът ползва същия момент')
    assert(!/recordLudoMatchForCampaign\(\{[\s\S]{0,400}?new Date\(\),/.test(index), 'без new Date() fallback в Ludo hook-а')
    const onSnapshot = index.slice(index.indexOf('const durableFinishedAt ='), index.indexOf('ludoRoomMatchStore.recordMatchFinished(snapshot.matchId'))
    assert(onSnapshot.indexOf('const durableFinishedAt') < onSnapshot.indexOf('markMatchRemoved'), 'моментът се чете преди изтриването на активния snapshot')
  })
} finally {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows: заключен файл — временна папка */ }
}

function unitOfLatest(env: Env, campaignId: string): number {
  const row = env.raw.prepare('SELECT rules_json FROM campaign_rule_versions WHERE campaign_id = ? ORDER BY version_no DESC LIMIT 1').get(campaignId) as { rules_json: string }
  return (JSON.parse(row.rules_json) as { defaultRule: { unitsPerWin: number } }).defaultRule.unitsPerWin
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
