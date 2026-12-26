// Кампании — набор от правила за начисляване от игри и решението за един
// участник в един мач. ЕДИНСТВЕНОТО място с приоритета на правилата —
// ползва се от незабавното начисляване, повторната обработка, проверката за
// архивиране и подсказките за сканиране (без дублирана SQL логика).
//
// Приоритет (никога не се сумира):
//   A. вид маса — глобалният филтър на кампанията; недопустим вид → нищо
//      (индивидуално правило НЕ може да го заобиколи);
//   B. индивидуално правило за (игра, вход) — замества изцяло общото,
//      включително „Само при победа“; 0 единици изрично изключва
//      комбинацията (БЕЗ преминаване към общото правило);
//   C. общото правило — ако е включено, играта е избрана и входът е платен
//      (> 0). Важи за всеки платен вход, включително добавен по-късно в
//      каталога; текущата активност на входа в каталога НЕ участва;
//   D. нищо → 0 единици (досегашното „липсва правило“).
//
// Версии (campaign_rule_versions): правилата, действали в момента на
// приключване на мача — еднакво при незабавна и повторна обработка. Кампания
// без версии → текущите правила (точно досегашното поведение).

import type { CampaignTableKind, CampaignTableKindFilter } from './campaignTableKind.js'
import { campaignTableKindFilterFromColumns, isCampaignTableKindEligible } from './campaignTableKind.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

export type CampaignGameKind = 'belot' | 'ludo' | 'svara' | 'domino'
export type CampaignCreditMode = 'winner_only' | 'all_participants'

export type CampaignIndividualEarnRule = { unitsPerWin: number; creditMode: CampaignCreditMode }

export type CampaignDefaultEarnRule = {
  enabled: boolean
  belot: boolean
  ludo: boolean
  svara: boolean
  /** Етап 9Б: общото правило важи и за „Домино“ (липсва в стари версии → false). */
  domino: boolean
  unitsPerWin: number
  creditMode: CampaignCreditMode
}

export type CampaignEarnRuleSet = {
  /** Ключ `${gameKind}:${stakeAmount}`. */
  individual: ReadonlyMap<string, CampaignIndividualEarnRule>
  defaultRule: CampaignDefaultEarnRule
  tableKinds: CampaignTableKindFilter
}

export type CampaignGameCreditEvent = {
  gameKind: CampaignGameKind
  stakeAmount: number
  didWin: boolean
  /** null — неизвестен вид маса. */
  tableKind: CampaignTableKind | null
}

export type CampaignGameCreditDecision =
  | { kind: 'table_kind_excluded' }
  | { kind: 'not_winner' }
  | { kind: 'units'; units: number; source: 'individual' | 'default' | 'none' }

const DISABLED_DEFAULT_RULE: CampaignDefaultEarnRule = {
  enabled: false, belot: false, ludo: false, svara: false, domino: false, unitsPerWin: 1, creditMode: 'winner_only',
}

export function campaignIndividualRuleKey(gameKind: CampaignGameKind, stakeAmount: number): string {
  return `${gameKind}:${stakeAmount}`
}

export function decideCampaignGameCredit(rules: CampaignEarnRuleSet, event: CampaignGameCreditEvent): CampaignGameCreditDecision {
  if (!isCampaignTableKindEligible(rules.tableKinds, event.tableKind)) return { kind: 'table_kind_excluded' }
  const individual = rules.individual.get(campaignIndividualRuleKey(event.gameKind, event.stakeAmount))
  if (individual !== undefined) {
    if (individual.creditMode === 'winner_only' && !event.didWin) return { kind: 'not_winner' }
    return { kind: 'units', units: individual.unitsPerWin, source: 'individual' }
  }
  const defaultRule = rules.defaultRule
  if (defaultRule.enabled && defaultRule[event.gameKind] && event.stakeAmount > 0) {
    if (defaultRule.creditMode === 'winner_only' && !event.didWin) return { kind: 'not_winner' }
    return { kind: 'units', units: defaultRule.unitsPerWin, source: 'default' }
  }
  return { kind: 'units', units: 0, source: 'none' }
}

/** Може ли губещ участник изобщо да получи > 0 единици по този набор. */
export function campaignRuleSetLetsLosersEarn(rules: CampaignEarnRuleSet): boolean {
  for (const rule of rules.individual.values()) {
    if (rule.creditMode === 'all_participants' && rule.unitsPerWin > 0) return true
  }
  const defaultRule = rules.defaultRule
  return defaultRule.enabled && defaultRule.creditMode === 'all_participants' && defaultRule.unitsPerWin > 0 &&
    (defaultRule.belot || defaultRule.ludo || defaultRule.svara || defaultRule.domino)
}

// ─── Сериализация (campaign_rule_versions.rules_json) ───

type RuleSetJson = {
  format: 1
  individual: Array<{ gameKind: CampaignGameKind; stakeAmount: number; unitsPerWin: number; creditMode: CampaignCreditMode }>
  /** `domino` липсва във версиите, записани преди Етап 9Б (чете се като false). */
  defaultRule: Omit<CampaignDefaultEarnRule, 'domino'> & { domino?: boolean }
  tableKinds: { includePrivate: boolean; includeRandom: boolean } | null
}

/** Детерминистичен JSON (подредени правила) — еднакви набори дават еднакъв низ. */
export function serializeCampaignEarnRuleSet(rules: CampaignEarnRuleSet): string {
  const individual = [...rules.individual.entries()]
    .map(([key, rule]) => {
      const separator = key.indexOf(':')
      return {
        gameKind: key.slice(0, separator) as CampaignGameKind,
        stakeAmount: Number(key.slice(separator + 1)),
        unitsPerWin: rule.unitsPerWin,
        creditMode: rule.creditMode,
      }
    })
    .sort((a, b) => (a.gameKind === b.gameKind ? a.stakeAmount - b.stakeAmount : a.gameKind < b.gameKind ? -1 : 1))
  const d = rules.defaultRule
  const json: RuleSetJson = {
    format: 1,
    individual,
    // Етап 9Б: `domino` се записва САМО когато е включено — наборите без Домино остават с байт по байт същия JSON като преди (иначе всеки досегашен набор би създал фалшива нова версия при първото сравнение).
    defaultRule: { enabled: d.enabled, belot: d.belot, ludo: d.ludo, svara: d.svara, ...(d.domino ? { domino: true } : {}), unitsPerWin: d.unitsPerWin, creditMode: d.creditMode },
    tableKinds: rules.tableKinds === null ? null : { includePrivate: rules.tableKinds.includePrivate, includeRandom: rules.tableKinds.includeRandom },
  }
  return JSON.stringify(json)
}

function isCreditMode(value: unknown): value is CampaignCreditMode {
  return value === 'winner_only' || value === 'all_participants'
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Строго — повредена версия хвърля (начисляването отказва, вместо да приложи грешни правила). */
export function parseCampaignEarnRuleSet(rulesJson: string): CampaignEarnRuleSet {
  const parsed = JSON.parse(rulesJson) as Partial<RuleSetJson> | null
  if (parsed === null || typeof parsed !== 'object' || parsed.format !== 1 || !Array.isArray(parsed.individual)) {
    throw new Error('campaign_rule_version_invalid')
  }
  const individual = new Map<string, CampaignIndividualEarnRule>()
  for (const rule of parsed.individual) {
    if (
      (rule?.gameKind !== 'belot' && rule?.gameKind !== 'ludo' && rule?.gameKind !== 'svara' && rule?.gameKind !== 'domino') ||
      !isNonNegativeInteger(rule.stakeAmount) || !isNonNegativeInteger(rule.unitsPerWin) || !isCreditMode(rule.creditMode)
    ) {
      throw new Error('campaign_rule_version_invalid')
    }
    individual.set(campaignIndividualRuleKey(rule.gameKind, rule.stakeAmount), { unitsPerWin: rule.unitsPerWin, creditMode: rule.creditMode })
  }
  const d = parsed.defaultRule
  if (
    d === null || typeof d !== 'object' || typeof d.enabled !== 'boolean' || typeof d.belot !== 'boolean' ||
    typeof d.ludo !== 'boolean' || typeof d.svara !== 'boolean' || (d.domino !== undefined && typeof d.domino !== 'boolean') ||
    !isNonNegativeInteger(d.unitsPerWin) || !isCreditMode(d.creditMode)
  ) {
    throw new Error('campaign_rule_version_invalid')
  }
  const t = parsed.tableKinds
  if (t !== null && (typeof t !== 'object' || typeof t.includePrivate !== 'boolean' || typeof t.includeRandom !== 'boolean')) {
    throw new Error('campaign_rule_version_invalid')
  }
  return {
    individual,
    defaultRule: { enabled: d.enabled, belot: d.belot, ludo: d.ludo, svara: d.svara, domino: d.domino === true, unitsPerWin: d.unitsPerWin, creditMode: d.creditMode },
    tableKinds: t === null || t === undefined ? null : { includePrivate: t.includePrivate, includeRandom: t.includeRandom },
  }
}

// ─── Четене от базата ───

export type CampaignRuleTimeline = {
  /** Подредени по (effective_from, version_no). Празно → важат текущите правила (live). */
  versions: ReadonlyArray<{ effectiveFrom: string; rules: CampaignEarnRuleSet }>
  live: CampaignEarnRuleSet | null
}

/** Правилата, действали в момента eventAtIso (ISO от toISOString). */
export function campaignRuleSetAt(timeline: CampaignRuleTimeline, eventAtIso: string): CampaignEarnRuleSet {
  if (timeline.versions.length === 0) {
    if (timeline.live === null) throw new Error('campaign_rule_timeline_empty')
    return timeline.live
  }
  let selected = timeline.versions[0]!.rules
  for (const version of timeline.versions) {
    if (version.effectiveFrom <= eventAtIso) selected = version.rules
    else break
  }
  return selected
}

/** Всички набори, които могат да се приложат (за подсказки при сканиране — надмножество). */
export function campaignRuleTimelineSets(timeline: CampaignRuleTimeline): CampaignEarnRuleSet[] {
  return timeline.versions.length > 0 ? timeline.versions.map((version) => version.rules) : timeline.live === null ? [] : [timeline.live]
}

export type CampaignRuleSetReader = {
  loadLive: (campaignId: string) => CampaignEarnRuleSet
  hasVersions: (campaignId: string) => boolean
  loadTimeline: (campaignId: string) => CampaignRuleTimeline
  ruleSetAt: (campaignId: string, eventAtIso: string) => CampaignEarnRuleSet
}

export function createCampaignRuleSetReader(database: SqliteDatabase): CampaignRuleSetReader {
  const selectLiveRulesStatement = database.prepare(`
    SELECT game_kind, stake_amount, units_per_win, credit_mode FROM campaign_earn_rules WHERE campaign_id = ?;
  `)
  const selectLiveSettingsStatement = database.prepare(`
    SELECT default_rule_enabled, default_rule_belot, default_rule_ludo, default_rule_svara, default_rule_domino,
           default_rule_units_per_win, default_rule_credit_mode, include_private_tables, include_random_tables
    FROM campaigns WHERE campaign_id = ? LIMIT 1;
  `)
  // Мързеливо — таблицата идва от по-нова миграция; липсва → няма версии.
  let selectVersionsStatement: ReturnType<SqliteDatabase['prepare']> | null | undefined
  function versionsStatement(): ReturnType<SqliteDatabase['prepare']> | null {
    if (selectVersionsStatement === undefined) {
      try {
        selectVersionsStatement = database.prepare(`
          SELECT effective_from, rules_json FROM campaign_rule_versions
          WHERE campaign_id = ?
          ORDER BY effective_from ASC, version_no ASC;
        `)
      } catch {
        selectVersionsStatement = null
      }
    }
    return selectVersionsStatement
  }

  function loadLive(campaignId: string): CampaignEarnRuleSet {
    const individual = new Map<string, CampaignIndividualEarnRule>()
    for (const row of selectLiveRulesStatement.all(campaignId) as Array<{
      game_kind: CampaignGameKind; stake_amount: number; units_per_win: number; credit_mode: string
    }>) {
      individual.set(campaignIndividualRuleKey(row.game_kind, row.stake_amount), {
        unitsPerWin: row.units_per_win,
        creditMode: row.credit_mode === 'all_participants' ? 'all_participants' : 'winner_only',
      })
    }
    const settings = selectLiveSettingsStatement.get(campaignId) as
      | {
          default_rule_enabled: number; default_rule_belot: number; default_rule_ludo: number; default_rule_svara: number; default_rule_domino: number
          default_rule_units_per_win: number; default_rule_credit_mode: string
          include_private_tables: number | null; include_random_tables: number | null
        }
      | undefined
    if (settings === undefined) return { individual, defaultRule: { ...DISABLED_DEFAULT_RULE }, tableKinds: null }
    return {
      individual,
      defaultRule: {
        enabled: settings.default_rule_enabled === 1,
        belot: settings.default_rule_belot === 1,
        ludo: settings.default_rule_ludo === 1,
        svara: settings.default_rule_svara === 1,
        domino: settings.default_rule_domino === 1,
        unitsPerWin: settings.default_rule_units_per_win,
        creditMode: settings.default_rule_credit_mode === 'all_participants' ? 'all_participants' : 'winner_only',
      },
      tableKinds: campaignTableKindFilterFromColumns(settings.include_private_tables, settings.include_random_tables),
    }
  }

  function loadVersions(campaignId: string): Array<{ effectiveFrom: string; rules: CampaignEarnRuleSet }> {
    const statement = versionsStatement()
    if (statement === null) return []
    return (statement.all(campaignId) as Array<{ effective_from: string; rules_json: string }>).map((row) => ({
      effectiveFrom: row.effective_from,
      rules: parseCampaignEarnRuleSet(row.rules_json),
    }))
  }

  function loadTimeline(campaignId: string): CampaignRuleTimeline {
    const versions = loadVersions(campaignId)
    return { versions, live: versions.length === 0 ? loadLive(campaignId) : null }
  }

  return {
    loadLive,
    hasVersions: (campaignId) => {
      const statement = versionsStatement()
      return statement !== null && statement.all(campaignId).length > 0
    },
    loadTimeline,
    ruleSetAt: (campaignId, eventAtIso) => campaignRuleSetAt(loadTimeline(campaignId), eventAtIso),
  }
}

/**
 * Добавя версия (в транзакцията на извикващия). Без нова версия, ако
 * наборът съвпада с последната. version_no = последната + 1.
 *
 * Еднозначност (няколко редакции в една и съща секунда/милисекунда или
 * върнат назад системен часовник): effective_from на новата версия никога
 * не е по-ранен от този на последната — при нужда се изравнява с него.
 * Така подредбата (effective_from, version_no) съвпада с реда на записа, а
 * при равни моменти важи версията с по-голям version_no (последната
 * записана). Мач с момент T се оценява по последната версия с
 * effective_from <= T — детерминистично, при всяко четене еднакво.
 */
export function appendCampaignRuleVersion(
  database: SqliteDatabase,
  campaignId: string,
  rules: CampaignEarnRuleSet,
  effectiveFrom: string,
): boolean {
  const rulesJson = serializeCampaignEarnRuleSet(rules)
  const latest = database.prepare(`
    SELECT version_no, effective_from, rules_json FROM campaign_rule_versions
    WHERE campaign_id = ? ORDER BY version_no DESC LIMIT 1;
  `).get(campaignId) as { version_no: number; effective_from: string; rules_json: string } | undefined
  if (latest !== undefined && latest.rules_json === rulesJson) return false
  const monotonicEffectiveFrom = latest !== undefined && latest.effective_from > effectiveFrom ? latest.effective_from : effectiveFrom
  database.prepare(`
    INSERT INTO campaign_rule_versions (campaign_id, version_no, effective_from, rules_json) VALUES (?, ?, ?, ?);
  `).run(campaignId, (latest?.version_no ?? 0) + 1, monotonicEffectiveFrom, rulesJson)
  return true
}
