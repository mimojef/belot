/**
 * checkCampaignEarnHint.ts — описателният текст под брояча на единиците
 * (server/src/campaigns/campaignEarnHint.ts) и пътят му през
 * getProfileCampaignSummary.
 *
 *  [P] чистата функция при различни конфигурации (видове маси, игри, общо
 *      правило, индивидуални правила/изключения, режим, покупки, стари кампании,
 *      име на единицата)
 *  [S] getProfileCampaignSummary върху реално мигрирана временна база:
 *      настоящата конфигурация, стара кампания без общо правило, покупки,
 *      версия на правилата по момента, промяна на настройките → следващото
 *      четене, повредена версия → без текст (обобщението остава)
 *
 *   cd server && npx tsx scripts/checkCampaignEarnHint.ts
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createCampaignCreditStore } from '../src/campaigns/campaignCreditStore.js'
import { describeCampaignEarnHint } from '../src/campaigns/campaignEarnHint.js'
import type { CampaignCreditMode, CampaignDefaultEarnRule, CampaignEarnRuleSet, CampaignIndividualEarnRule } from '../src/campaigns/campaignEarnRuleSet.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function eq(actual: unknown, expected: unknown, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: ${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`)
}

// Етап 9Б: „всички игри“ включва и „Домино“ (общият текст без изброяване важи, когато печелят ВСИЧКИ игри).
const ALL_GAMES: CampaignDefaultEarnRule = { enabled: true, belot: true, ludo: true, svara: true, domino: true, unitsPerWin: 1, creditMode: 'winner_only' }
const NO_DEFAULT: CampaignDefaultEarnRule = { enabled: false, belot: false, ludo: false, svara: false, domino: false, unitsPerWin: 1, creditMode: 'winner_only' }
const PRIVATE_ONLY = { includePrivate: true, includeRandom: false }

function rules(input: {
  defaultRule?: Partial<CampaignDefaultEarnRule>
  noDefault?: boolean
  individual?: Array<[string, number, CampaignCreditMode?]>
  tableKinds?: CampaignEarnRuleSet['tableKinds']
}): CampaignEarnRuleSet {
  const individual = new Map<string, CampaignIndividualEarnRule>()
  for (const [key, unitsPerWin, creditMode] of input.individual ?? []) individual.set(key, { unitsPerWin, creditMode: creditMode ?? 'winner_only' })
  return {
    individual,
    defaultRule: input.noDefault === true ? NO_DEFAULT : { ...ALL_GAMES, ...input.defaultRule },
    tableKinds: input.tableKinds === undefined ? PRIVATE_ONLY : input.tableKinds,
  }
}
const hint = (r: CampaignEarnRuleSet, purchaseUnits: number[] = [], singular = 'ботуш', plural = 'ботуши') =>
  describeCampaignEarnHint({ rules: r, purchaseUnits, unitNameSingular: singular, unitNamePlural: plural })

console.log('\ncheckCampaignEarnHint\n')

// ─── [P] чистата функция ───

await check('[P1] настоящата кампания: трите игри, само частни маси, 1 за победа, без покупки', () => {
  eq(hint(rules({})), 'Всяка победа на частна маса ви носи 1 ботуш.', 'текст')
})
await check('[P2] няколко единици → множествено число; голямо число с bg-BG формат', () => {
  eq(hint(rules({ defaultRule: { unitsPerWin: 3 } })), 'Всяка победа на частна маса ви носи 3 ботуши.', '3')
  eq(hint(rules({ defaultRule: { unitsPerWin: 1500 } })), `Всяка победа на частна маса ви носи ${new Intl.NumberFormat('bg-BG').format(1500)} ботуши.`, '1500')
})
await check('[P3] частни + случайни / стара кампания без филтър → без вид маса', () => {
  eq(hint(rules({ tableKinds: { includePrivate: true, includeRandom: true } })), 'Всяка победа ви носи 1 ботуш.', 'и двата вида')
  eq(hint(rules({ tableKinds: null })), 'Всяка победа ви носи 1 ботуш.', 'без филтър')
})
await check('[P4] само случайни маси → само Белот (Свара и Човече нямат случайни маси)', () => {
  eq(hint(rules({ tableKinds: { includePrivate: false, includeRandom: true } })), 'Всяка победа в Белот на случайна маса ви носи 1 ботуш.', 'случайни')
})
await check('[P5] нито един вид маса → без текст', () => {
  eq(hint(rules({ tableKinds: { includePrivate: false, includeRandom: false } })), null, 'нищо')
})
await check('[P6] част от игрите → изброяване с правилни съюзи', () => {
  eq(hint(rules({ defaultRule: { svara: false, domino: false } })), 'Всяка победа в Белот и „Не се сърди човече“ на частна маса ви носи 1 ботуш.', 'две игри')
  eq(hint(rules({ defaultRule: { belot: false, ludo: false, domino: false } })), 'Всяка победа в Свара на частна маса ви носи 1 ботуш.', 'една игра')
  // Етап 9Б: „Домино“ е част от изброяването (и единственият печеливш е също позволен).
  eq(hint(rules({ defaultRule: { belot: false } })), 'Всяка победа в Свара, „Не се сърди човече“ и Домино на частна маса ви носи 1 ботуш.', 'три игри, сред тях Домино')
  eq(hint(rules({ defaultRule: { belot: false, ludo: false, svara: false } })), 'Всяка победа в Домино на частна маса ви носи 1 ботуш.', 'само Домино')
})
await check('[P7] общо правило включено, но без игри / изключено → без текст', () => {
  eq(hint(rules({ defaultRule: { belot: false, ludo: false, svara: false, domino: false } })), null, 'без игри')
  eq(hint(rules({ defaultRule: { enabled: false } })), null, 'изключено')
})
await check('[P8] индивидуално правило с друга бройка → без обещание за точен брой', () => {
  eq(hint(rules({ individual: [['belot:500', 3]] })), 'Победите на частни маси ви носят ботуши според играта и входа.', 'Белот 1/3')
  eq(hint(rules({ defaultRule: { svara: false, ludo: false, domino: false }, individual: [['belot:500', 3]] })),
    'Победите в Белот на частни маси ви носят ботуши според входа.', 'само Белот 1/3')
})
await check('[P9] индивидуално изключение (0) на платен вход → „при определени входове“', () => {
  eq(hint(rules({ individual: [['belot:100', 0]] })), 'Победите на частни маси при определени входове ви носят по 1 ботуш.', 'изключение')
  // 0 за безплатна маса (вход 0) не стеснява общото правило (то и без това е само за платени входове).
  eq(hint(rules({ individual: [['belot:0', 0]] })), 'Всяка победа на частна маса ви носи 1 ботуш.', '0 за вход 0')
})
await check('[P10] стари кампании без общо правило (само индивидуални правила, без филтър)', () => {
  eq(hint(rules({ noDefault: true, tableKinds: null, individual: [['belot:100', 1]] }), [], 'тиква', 'тикви'),
    'Победите в Белот при определени входове ви носят по 1 тиква.', 'един вход')
  eq(hint(rules({ noDefault: true, tableKinds: null, individual: [['belot:100', 1], ['ludo:50', 1]] }), [], 'тиква', 'тикви'),
    'Победите в Белот и „Не се сърди човече“ при определени входове ви носят по 1 тиква.', 'две игри, еднаква бройка')
  eq(hint(rules({ noDefault: true, tableKinds: null, individual: [['belot:100', 1], ['belot:500', 3], ['ludo:50', 1]] }), [], 'тиква', 'тикви'),
    'Победите в Белот и „Не се сърди човече“ ви носят тикви според играта и входа.', 'различни бройки')
  eq(hint(rules({ noDefault: true, tableKinds: null, individual: [['belot:100', 0]] }), [], 'тиква', 'тикви'), null, 'само 0')
  eq(hint(rules({ noDefault: true, tableKinds: null }), [], 'тиква', 'тикви'), null, 'нищо')
})
await check('[P11] „Само при победа“ изключено → изиграна игра; смесени режими → без обещание', () => {
  eq(hint(rules({ defaultRule: { creditMode: 'all_participants' } })), 'Всяка изиграна игра на частна маса ви носи 1 ботуш.', 'всички участници')
  eq(hint(rules({ individual: [['svara:20', 1, 'all_participants']] })), 'Игрите на частни маси ви носят ботуши според играта, входа и резултата.', 'смесено')
})
await check('[P12] покупки: само ако носят единици; еднаква/различна бройка; само покупки', () => {
  eq(hint(rules({}), [0]), 'Всяка победа на частна маса ви носи 1 ботуш.', 'пакет с 0 не се споменава')
  eq(hint(rules({}), [5]), 'Всяка победа на частна маса ви носи 1 ботуш. Някои покупки също ви носят по 5 ботуши.', 'еднаква')
  eq(hint(rules({}), [1, 1]), 'Всяка победа на частна маса ви носи 1 ботуш. Някои покупки също ви носят по 1 ботуш.', 'по 1')
  eq(hint(rules({}), [5, 10]), 'Всяка победа на частна маса ви носи 1 ботуш. Някои покупки също ви носят ботуши.', 'различна')
  eq(hint(rules({ defaultRule: { enabled: false } }), [5]), 'Някои покупки ви носят по 5 ботуши.', 'само покупки')
})
await check('[P13] без заложени думи: името на единицата идва от кампанията (и се пише с малка буква)', () => {
  eq(hint(rules({}), [], 'Звезда', 'Звезди'), 'Всяка победа на частна маса ви носи 1 звезда.', 'звезда')
  eq(hint(rules({ defaultRule: { unitsPerWin: 2 } }), [], 'Снежинка', 'Снежинки'), 'Всяка победа на частна маса ви носи 2 снежинки.', 'снежинки')
  eq(hint(rules({}), [], '  ', 'x'), null, 'празно име → без текст')
})

// ─── [S] през getProfileCampaignSummary ───

const dir = mkdtempSync(join(tmpdir(), 'belot-campaign-earn-hint-'))
const dbPath = join(dir, 'db.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
const raw = new DatabaseSync(dbPath)
raw.exec('PRAGMA foreign_keys = ON;')
const profileId = randomUUID()
raw.prepare('INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)').run(profileId, 'Играч Тест', 'играч тест')
const credit = await createCampaignCreditStore(dbPath)
const nowMs = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()

function insertCampaign(id: string, status: string, columns: Record<string, unknown>): void {
  const all: Record<string, unknown> = {
    campaign_id: id, name: `Кампания ${id}`, status, starts_at: iso(nowMs - 3_600_000), ends_at: iso(nowMs + 86_400_000),
    unit_name_singular: 'Ботуш', unit_name_plural: 'Ботуши', ...columns,
  }
  const keys = Object.keys(all)
  raw.prepare(`INSERT INTO campaigns (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...(Object.values(all) as Array<string | number | null>))
}
const earnHint = () => credit.getProfileCampaignSummary(profileId).active?.earnHint

await check('[S1] настоящата конфигурация (общо правило, трите игри, частни маси) → точният текст', () => {
  insertCampaign('xmas', 'active', {
    default_rule_enabled: 1, default_rule_belot: 1, default_rule_ludo: 1, default_rule_svara: 1, default_rule_domino: 1,
    default_rule_units_per_win: 1, default_rule_credit_mode: 'winner_only', include_private_tables: 1, include_random_tables: 0,
  })
  eq(earnHint(), 'Всяка победа на частна маса ви носи 1 ботуш.', 'текст')
})
await check('[S2] промяна на настройките → следващото отваряне на профила показва новия текст', () => {
  raw.prepare(`UPDATE campaigns SET include_random_tables = 1, default_rule_svara = 0, default_rule_domino = 0 WHERE campaign_id = 'xmas'`).run()
  eq(earnHint(), 'Всяка победа в Белот и „Не се сърди човече“ ви носи 1 ботуш.', 'след промяна')
  raw.prepare(`UPDATE campaigns SET include_random_tables = 0, default_rule_svara = 1, default_rule_domino = 1 WHERE campaign_id = 'xmas'`).run()
  eq(earnHint(), 'Всяка победа на частна маса ви носи 1 ботуш.', 'обратно')
})
await check('[S3] покупки с единици се добавят; пакет с 0 — не', () => {
  raw.prepare(`INSERT INTO campaign_package_earn_rules (campaign_id, package_key, units_per_purchase) VALUES ('xmas', 'coins_s', 0)`).run()
  eq(earnHint(), 'Всяка победа на частна маса ви носи 1 ботуш.', 'пакет 0')
  raw.prepare(`INSERT INTO campaign_package_earn_rules (campaign_id, package_key, units_per_purchase) VALUES ('xmas', 'coins_l', 4)`).run()
  eq(earnHint(), 'Всяка победа на частна маса ви носи 1 ботуш. Някои покупки също ви носят по 4 ботуши.', 'пакет 4')
  raw.prepare(`DELETE FROM campaign_package_earn_rules WHERE campaign_id = 'xmas'`).run()
})
await check('[S4] версии на правилата: важи версията към момента (не бъдещата и не текущите колони)', () => {
  const v1 = '{"format":1,"individual":[],"defaultRule":{"enabled":true,"belot":true,"ludo":true,"svara":true,"domino":true,"unitsPerWin":1,"creditMode":"winner_only"},"tableKinds":{"includePrivate":true,"includeRandom":false}}'
  const v2 = '{"format":1,"individual":[],"defaultRule":{"enabled":true,"belot":true,"ludo":false,"svara":false,"unitsPerWin":2,"creditMode":"winner_only"},"tableKinds":{"includePrivate":true,"includeRandom":true}}'
  raw.prepare(`INSERT INTO campaign_rule_versions (campaign_id, version_no, effective_from, rules_json) VALUES ('xmas', 1, '', ?), ('xmas', 2, ?, ?)`).run(v1, iso(nowMs + 3_600_000), v2)
  raw.prepare(`UPDATE campaigns SET default_rule_units_per_win = 7 WHERE campaign_id = 'xmas'`).run()
  eq(earnHint(), 'Всяка победа на частна маса ви носи 1 ботуш.', 'версия 1 (сега)')
  raw.prepare(`UPDATE campaign_rule_versions SET effective_from = ? WHERE campaign_id = 'xmas' AND version_no = 2`).run(iso(nowMs - 60_000))
  eq(earnHint(), 'Всяка победа в Белот ви носи 2 ботуши.', 'версия 2 (вече в сила)')
})
await check('[S5] повредена версия → без текст, но обобщението (брояч, прагове) остава', () => {
  raw.prepare(`UPDATE campaign_rule_versions SET rules_json = '{"format":99}' WHERE campaign_id = 'xmas' AND version_no = 2`).run()
  const originalError = console.error
  console.error = () => {}
  try {
    const active = credit.getProfileCampaignSummary(profileId).active
    eq(active?.campaignId, 'xmas', 'обобщението остава')
    eq(active?.earnHint, null, 'без текст')
  } finally {
    console.error = originalError
  }
})
await check('[S6] стара кампания без общо правило и без филтър (само индивидуални правила)', () => {
  raw.prepare(`DELETE FROM campaign_rule_versions WHERE campaign_id = 'xmas'`).run()
  raw.prepare(`UPDATE campaigns SET status = 'finished' WHERE campaign_id = 'xmas'`).run()
  insertCampaign('old', 'active', { unit_name_singular: 'тиква', unit_name_plural: 'тикви' })
  raw.prepare(`INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win) VALUES ('old', 'belot', 100, 1), ('old', 'ludo', 50, 1)`).run()
  eq(earnHint(), 'Победите в Белот и „Не се сърди човече“ при определени входове ви носят по 1 тиква.', 'стара кампания')
  raw.prepare(`DELETE FROM campaign_earn_rules WHERE campaign_id = 'old'`).run()
  eq(earnHint(), null, 'без правила → без текст')
})

credit.close()
raw.close()
rmSync(dir, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed\n`)
if (failed > 0) process.exit(1)
