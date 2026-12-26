/**
 * checkCampaignAdminDefaultRuleTableKinds.ts — Етап 1: модел на общото
 * правило, видовете маси и „Свара“ в администрирането на кампаниите
 * (campaignAdminStore / campaignsStore), реални миграции, временна база.
 *
 *  [D1] нова кампания без подадени настройки: общото правило — включено
 *       (Белот, Човече, Свара, 1 единица, само при победа); видове маси —
 *       само частни; работеща кампания БЕЗ индивидуални правила
 *  [D2] изключено общо правило и без други правила → „поне едно правило“
 *  [D3] нова кампания с „без филтър“ (null) — отказ
 *  [D4] „Свара“: индивидуално правило за съвместим вход — да; за несъвместим — не;
 *       0 единици — позволено; повторена комбинация — отказ
 *  [D5] допустимите входове: „Свара“ — подмножество на общия каталог, само съвместимите
 *  [D6] досегашна кампания (като след миграцията): общото правило изключено,
 *       без филтър; запис без новите полета ги пази; явно null се пази
 *  [D7] активна кампания: видовете маси и „Само при победа“ на общото правило
 *       са заключени; единиците/игрите — редактируеми
 *  [D8] клонинг: точно копие на общото правило и видовете маси
 *  [D9] готовност за активиране: кампания само с общото правило — да
 *  [D10] Белот: трайният вид на масата — частна / случайна / неизвестен
 *
 *   node server/node_modules/tsx/dist/cli.mjs server/scripts/checkCampaignAdminDefaultRuleTableKinds.ts
 */
import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createCampaignsStore } from '../src/campaigns/campaignsStore.js'
import { createCampaignAdminStore, type CampaignAdminSaveInput } from '../src/campaigns/campaignAdminStore.js'
import { resolveBelotRoomTableKind, isCampaignTableKindEligible } from '../src/campaigns/campaignTableKind.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message) }
const eq = (a: unknown, b: unknown, message: string) => assert(JSON.stringify(a) === JSON.stringify(b), `${message}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`)

console.log('\ncheckCampaignAdminDefaultRuleTableKinds\n')
const serverRoot = resolve(process.cwd(), process.cwd().endsWith('server') ? '.' : 'server')
const root = await mkdtemp(join(tmpdir(), 'belot-campaign-default-rule-'))
const migrationsDir = join(root, 'database', 'migrations')
await mkdir(migrationsDir, { recursive: true })
await mkdir(join(root, 'database', 'data'), { recursive: true })
for (const entry of await readdir(join(serverRoot, 'database', 'migrations'), { withFileTypes: true })) {
  if (entry.isFile() && extname(entry.name).toLowerCase() === '.sql') await cp(join(serverRoot, 'database', 'migrations', entry.name), join(migrationsDir, entry.name))
}
await ensureServerDatabaseReady({ serverRootOverride: root })
const databaseFile = join(root, 'database', 'data', 'belot-v2.sqlite')
const raw = () => { const db = new DatabaseSync(databaseFile, { enableForeignKeyConstraints: true }); db.exec('PRAGMA foreign_keys = ON;'); return db }

const adminId = randomUUID()
{
  const db = raw()
  db.prepare(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, 'Админ', 'админ')`).run(adminId)
  // Вход в общия каталог, който „Свара“ не поддържа (не е кратен на 100).
  db.prepare(`INSERT INTO match_rooms (stake_amount, prize_amount) VALUES (5050, 8000)`).run()
  db.close()
}
const actor = { type: 'admin' as const, profileId: adminId }
const adminStore = await createCampaignAdminStore(databaseFile)
const campaignsStore = await createCampaignsStore(databaseFile)
const reference = adminStore.getSnapshot().referenceData
const commonStakes = reference.allowedStakes.belot
const svaraStakes = reference.allowedStakes.svara
const nonSvaraStake = commonStakes.find((stake) => !svaraStakes.includes(stake)) ?? null

let seq = 0
function input(overrides: Partial<CampaignAdminSaveInput> = {}): CampaignAdminSaveInput {
  seq += 1
  const start = new Date(Date.now() + (seq * 40 + 24) * 86_400_000)
  return {
    name: `Кампания ${seq}`,
    startsAt: start.toISOString(),
    endsAt: new Date(start.getTime() + 10 * 86_400_000).toISOString(),
    unitNameSingular: 'тиква',
    unitNamePlural: 'тикви',
    earnRules: [],
    packageEarnRules: [],
    rewardTiers: [{ tierId: null, thresholdUnits: 10, rewards: [{ rewardType: 'yellow_coins', amount: 1000 }] }],
    ...overrides,
  }
}

try {
  await check('[D1] нова кампания без настройки: общото правило включено, само частни маси, без индивидуални правила', () => {
    const result = adminStore.saveCampaignConfiguration(input(), actor)
    assert(result.ok, `запис: ${!result.ok ? result.reason : ''}`)
    eq(result.value.defaultRule, { enabled: true, belot: true, ludo: true, svara: true, domino: false, unitsPerWin: 1, creditMode: 'winner_only' }, 'общо правило (Етап 9Б: нова кампания включва и „Домино“)')
    eq(result.value.tableKinds, { private: true, random: false }, 'видове маси')
    eq(result.value.earnRules, [], 'без индивидуални правила')
  })

  await check('[D2] изключено общо правило и без други правила → „поне едно правило“', () => {
    const result = adminStore.saveCampaignConfiguration(input({ defaultRule: { enabled: false, belot: true, ludo: true, svara: true, unitsPerWin: 1, creditMode: 'winner_only' } }), actor)
    assert(!result.ok && result.reason === 'empty_earn_rules', `очакван отказ: ${JSON.stringify(result)}`)
    const noGames = adminStore.saveCampaignConfiguration(input({ defaultRule: { enabled: true, belot: false, ludo: false, svara: false, unitsPerWin: 1, creditMode: 'winner_only' } }), actor)
    assert(!noGames.ok && noGames.reason === 'empty_earn_rules', 'включено общо правило без игри не е правило')
  })

  await check('[D3] нова кампания с „без филтър“ (null) — отказ; невалидна форма — отказ', () => {
    const result = adminStore.saveCampaignConfiguration(input({ tableKinds: null }), actor)
    assert(!result.ok && result.reason === 'invalid_table_kinds', JSON.stringify(result))
    const bad = adminStore.saveCampaignConfiguration(input({ tableKinds: { private: 'yes', random: false } as never }), actor)
    assert(!bad.ok && bad.reason === 'invalid_table_kinds', JSON.stringify(bad))
  })

  await check('[D4] „Свара“: съвместим вход — да; несъвместим — не; 0 единици — да; повторение — не', () => {
    assert(svaraStakes.length > 0, 'каталогът има входове за „Свара“')
    const ok = adminStore.saveCampaignConfiguration(input({ earnRules: [
      { gameKind: 'svara', stakeAmount: svaraStakes[0]!, unitsPerWin: 3, creditMode: 'winner_only' },
      { gameKind: 'belot', stakeAmount: commonStakes[0]!, unitsPerWin: 0, creditMode: 'winner_only' },
    ] }), actor)
    assert(ok.ok, `запис: ${!ok.ok ? ok.reason : ''}`)
    eq(ok.value.earnRules.map((r) => `${r.gameKind}:${r.unitsPerWin}`).sort(), [`belot:0`, `svara:3`], 'правилата')
    assert(nonSvaraStake === 5050, `несъвместимият вход е в общия каталог: ${nonSvaraStake}`)
    {
      const bad = adminStore.saveCampaignConfiguration(input({ earnRules: [{ gameKind: 'svara', stakeAmount: nonSvaraStake, unitsPerWin: 1, creditMode: 'winner_only' }] }), actor)
      assert(!bad.ok && bad.reason === 'invalid_stake', `несъвместим вход: ${JSON.stringify(bad)}`)
    }
    const dup = adminStore.saveCampaignConfiguration(input({ earnRules: [
      { gameKind: 'svara', stakeAmount: svaraStakes[0]!, unitsPerWin: 1, creditMode: 'winner_only' },
      { gameKind: 'svara', stakeAmount: svaraStakes[0]!, unitsPerWin: 2, creditMode: 'winner_only' },
    ] }), actor)
    assert(!dup.ok && dup.reason === 'duplicate_earn_rule', JSON.stringify(dup))
    const negative = adminStore.saveCampaignConfiguration(input({ earnRules: [{ gameKind: 'ludo', stakeAmount: commonStakes[0]!, unitsPerWin: -1, creditMode: 'winner_only' }] }), actor)
    assert(!negative.ok && negative.reason === 'invalid_earn_rule_numbers', JSON.stringify(negative))
  })

  await check(`[D5] допустимите входове: „Свара“ ⊂ общия каталог (${svaraStakes.length} от ${commonStakes.length}), само съвместимите`, () => {
    assert(svaraStakes.every((stake) => commonStakes.includes(stake)), 'подмножество')
    assert(svaraStakes.every((stake) => stake % 100 === 0), 'кратни на 100')
    eq(reference.allowedStakes.ludo, commonStakes, 'Човече = общия каталог')
  })

  let legacyId = ''
  await check('[D6] досегашна кампания: общото правило изключено, без филтър; запис без новите полета ги пази; null се пази', () => {
    legacyId = randomUUID()
    const db = raw()
    const start = new Date(Date.now() + 2000 * 86_400_000)
    db.prepare(`INSERT INTO campaigns (campaign_id, name, status, starts_at, ends_at, unit_name_singular, unit_name_plural) VALUES (?, 'Стара', 'draft', ?, ?, 'тиква', 'тикви')`)
      .run(legacyId, start.toISOString(), new Date(start.getTime() + 86_400_000).toISOString())
    db.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win, credit_mode) VALUES (?, 'belot', ?, 2, 'all_participants')`).run(legacyId, commonStakes[0])
    db.close()
    const snap = adminStore.getSnapshot().campaigns.find((c) => c.campaignId === legacyId)!
    eq(snap.defaultRule.enabled, false, 'общо правило изключено')
    eq(snap.tableKinds, null, 'без филтър')
    const saved = adminStore.saveCampaignConfiguration({ ...input({ earnRules: snap.earnRules }), campaignId: legacyId, startsAt: snap.startsAt, endsAt: snap.endsAt }, actor)
    assert(saved.ok, `запис: ${!saved.ok ? saved.reason : ''}`)
    eq(saved.value.defaultRule.enabled, false, 'след запис: общо правило изключено')
    eq(saved.value.tableKinds, null, 'след запис: без филтър')
    eq(saved.value.earnRules, snap.earnRules, 'индивидуалните правила — непроменени')
    const explicitNull = adminStore.saveCampaignConfiguration({ ...input({ earnRules: snap.earnRules, tableKinds: null }), campaignId: legacyId, startsAt: snap.startsAt, endsAt: snap.endsAt }, actor)
    assert(explicitNull.ok && explicitNull.value.tableKinds === null, 'явно null се пази за досегашна кампания')
    const filtered = adminStore.saveCampaignConfiguration({ ...input({ earnRules: snap.earnRules, tableKinds: { private: true, random: true } }), campaignId: legacyId, startsAt: snap.startsAt, endsAt: snap.endsAt }, actor)
    assert(filtered.ok, 'администраторът може да зададе филтър на чернова')
    eq(filtered.value.tableKinds, { private: true, random: true }, 'филтърът е записан')
  })

  await check('[D7] активна кампания: видове маси и „Само при победа“ на общото правило — заключени; единици/игри — редактируеми', () => {
    const created = adminStore.saveCampaignConfiguration({ ...input(), startsAt: new Date(Date.now() - 3_600_000).toISOString(), endsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }, actor)
    assert(created.ok, `създаване: ${!created.ok ? created.reason : ''}`)
    const activated = campaignsStore.activateCampaign(created.value.campaignId, new Date(), actor)
    assert(activated.ok, `активиране: ${JSON.stringify(activated)}`)
    const edited = adminStore.saveCampaignConfiguration({
      ...input(),
      campaignId: created.value.campaignId,
      startsAt: created.value.startsAt,
      endsAt: created.value.endsAt,
      tableKinds: { private: true, random: true },
      defaultRule: { enabled: true, belot: true, ludo: false, svara: true, unitsPerWin: 4, creditMode: 'all_participants' },
    }, actor)
    assert(edited.ok, `редакция: ${!edited.ok ? edited.reason : ''}`)
    eq(edited.value.tableKinds, { private: true, random: false }, 'видовете маси — заключени')
    eq(edited.value.defaultRule, { enabled: true, belot: true, ludo: false, svara: true, domino: false, unitsPerWin: 4, creditMode: 'winner_only' }, 'creditMode заключен, останалото — променено (липсващо „domino“ от по-стар клиент → изключено, никога тихо включено)')
    campaignsStore.stopCampaign(created.value.campaignId, actor)
  })

  await check('[D8] клонинг: точно копие на общото правило и видовете маси', () => {
    const custom = adminStore.saveCampaignConfiguration(input({
      tableKinds: { private: false, random: true },
      defaultRule: { enabled: true, belot: false, ludo: true, svara: true, unitsPerWin: 7, creditMode: 'all_participants' },
    }), actor)
    assert(custom.ok, 'запис')
    const clone = campaignsStore.cloneCampaign(custom.value.campaignId, actor)
    assert(clone.ok, `клонинг: ${JSON.stringify(clone)}`)
    const cloned = adminStore.getSnapshot().campaigns.find((c) => c.campaignId === clone.campaign.campaignId)!
    eq(cloned.defaultRule, custom.value.defaultRule, 'общо правило')
    eq(cloned.tableKinds, custom.value.tableKinds, 'видове маси')
    const legacyClone = campaignsStore.cloneCampaign(legacyId, actor)
    assert(legacyClone.ok, 'клонинг на досегашна')
    const legacyCloned = adminStore.getSnapshot().campaigns.find((c) => c.campaignId === legacyClone.campaign.campaignId)!
    eq(legacyCloned.defaultRule.enabled, false, 'клонинг на досегашна: общото правило остава изключено')
  })

  await check('[D9] готовност за активиране: кампания само с общото правило — да', () => {
    const created = adminStore.saveCampaignConfiguration(input(), actor)
    assert(created.ok, 'запис')
    const ready = adminStore.validateCampaignReady(created.value.campaignId)
    assert(ready.ok, `готовност: ${JSON.stringify(ready)}`)
  })

  await check('[D10] Белот: трайният вид на масата и филтърът', () => {
    eq(resolveBelotRoomTableKind({ isPrivateTableOrigin: true }), 'private', 'частна')
    eq(resolveBelotRoomTableKind({ isMatchmakingOrigin: true }), 'random', 'случайна')
    eq(resolveBelotRoomTableKind({}), null, 'неизвестен произход')
    eq(resolveBelotRoomTableKind({ isPrivateTableOrigin: true, isTournamentMatchOrigin: true }), null, 'турнир')
    eq(resolveBelotRoomTableKind({ isMatchmakingOrigin: true, isGuestTrial: true }), null, 'гост')
    eq(isCampaignTableKindEligible(null, null), true, 'досегашна кампания: неизвестен вид — допустим (както досега)')
    eq(isCampaignTableKindEligible({ includePrivate: true, includeRandom: false }, null), false, 'нова: неизвестен — не')
    eq(isCampaignTableKindEligible({ includePrivate: true, includeRandom: false }, 'random'), false, 'нова: случайна изключена')
    eq(isCampaignTableKindEligible({ includePrivate: true, includeRandom: false }, 'private'), true, 'нова: частна')
  })
} finally {
  adminStore.close()
  await rm(root, { recursive: true, force: true }).catch(() => {})
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
