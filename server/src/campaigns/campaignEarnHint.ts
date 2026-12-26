// Кампании — краткият описателен текст под брояча на единиците в профила
// („Всяка победа на частна маса ви носи 1 ботуш.“). Чиста функция (без база):
// изгражда се САМО от действителните правила, които решават начисляването
// (campaignEarnRuleSet.ts — вид маса → индивидуално правило → общо правило),
// плюс правилата за покупки. Нищо не е заложено за конкретна кампания или
// символ — името на единицата идва от кампанията.
//
// Принцип: текстът никога не обещава повече от правилата. Еднакъв брой за
// всички допустими действия → точно число; само определени входове → „при
// определени входове“; различни бройки → без обещание за точен брой.

import type { CampaignCreditMode, CampaignEarnRuleSet, CampaignGameKind } from './campaignEarnRuleSet.js'

export type CampaignEarnHintInput = {
  /** Правилата, действащи в момента (campaignRuleSetAt за „сега“). */
  rules: CampaignEarnRuleSet
  /** units_per_purchase на пакетите с > 0 единици (празно — покупките не носят единици). */
  purchaseUnits: readonly number[]
  unitNameSingular: string
  unitNamePlural: string
  /**
   * Етап 10 (затворено тестване): false → „Домино“ не съществува за този зрител (няма достъп до играта) — текстът се изгражда САМО по останалите игри, точно както преди Домино (нито споменава играта, нито
   * променя изброяването). По подразбиране true (зрител с достъп / публичен режим).
   */
  includeDomino?: boolean
}

/** Ред на изброяване в текста. */
const GAME_ORDER: readonly CampaignGameKind[] = ['belot', 'svara', 'ludo', 'domino']

const GAME_LABEL: Record<CampaignGameKind, string> = {
  belot: 'Белот',
  svara: 'Свара',
  ludo: '„Не се сърди човече“',
  domino: 'Домино',
}

type GameEarning = {
  game: CampaignGameKind
  /** Различните бройки единици (> 0), които играта може да донесе. */
  units: number[]
  modes: CampaignCreditMode[]
  /** Всеки платен вход носи единици (общото правило важи без изключени входове). */
  complete: boolean
}

function uniqueSorted<T extends number | string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/** Видът маса на мачовете в тази игра допуска ли се изобщо (виж campaignTableKind.ts). */
function isGameTableKindAllowed(rules: CampaignEarnRuleSet, game: CampaignGameKind): boolean {
  const filter = rules.tableKinds
  if (filter === null) return true
  // „Свара“, „Не се сърди човече“ и „Домино“ — само създадени от играч (частни) маси.
  return game === 'belot' ? filter.includePrivate || filter.includeRandom : filter.includePrivate
}

function analyzeGame(rules: CampaignEarnRuleSet, game: CampaignGameKind): GameEarning | null {
  if (!isGameTableKindAllowed(rules, game)) return null
  const units: number[] = []
  const modes: CampaignCreditMode[] = []
  const defaultRule = rules.defaultRule
  const defaultApplies = defaultRule.enabled && defaultRule[game] && defaultRule.unitsPerWin > 0
  if (defaultApplies) {
    units.push(defaultRule.unitsPerWin)
    modes.push(defaultRule.creditMode)
  }
  let excludesPaidEntry = false
  const prefix = `${game}:`
  for (const [key, rule] of rules.individual) {
    if (!key.startsWith(prefix)) continue
    const stakeAmount = Number(key.slice(prefix.length))
    if (rule.unitsPerWin > 0) {
      units.push(rule.unitsPerWin)
      modes.push(rule.creditMode)
    } else if (stakeAmount > 0) {
      excludesPaidEntry = true
    }
  }
  if (units.length === 0) return null
  return { game, units: uniqueSorted(units), modes: uniqueSorted(modes), complete: defaultApplies && !excludesPaidEntry }
}

function lower(value: string): string {
  return value.trim().toLocaleLowerCase('bg-BG')
}

function unitsLabel(amount: number, singular: string, plural: string): string {
  return `${new Intl.NumberFormat('bg-BG').format(amount)} ${amount === 1 ? singular : plural}`
}

function joinBulgarian(items: readonly string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} и ${items[items.length - 1]}`
}

/** Вид маса: единствено/множествено число; празно — без ограничение (или и двата вида). */
function tablePhrase(rules: CampaignEarnRuleSet, plural: boolean): string {
  const filter = rules.tableKinds
  if (filter === null || filter.includePrivate === filter.includeRandom) return ''
  if (filter.includePrivate) return plural ? ' на частни маси' : ' на частна маса'
  return plural ? ' на случайни маси' : ' на случайна маса'
}

function describeGames(rules: CampaignEarnRuleSet, singular: string, plural: string, includeDomino: boolean): string | null {
  const universe = includeDomino ? GAME_ORDER : GAME_ORDER.filter((game) => game !== 'domino')
  const earnings = universe.map((game) => analyzeGame(rules, game)).filter((entry): entry is GameEarning => entry !== null)
  if (earnings.length === 0) return null

  const modes = uniqueSorted(earnings.flatMap((entry) => entry.modes))
  const allUnits = uniqueSorted(earnings.flatMap((entry) => entry.units))
  const gamesPhrase = earnings.length === universe.length ? '' : ` в ${joinBulgarian(earnings.map((entry) => GAME_LABEL[entry.game]))}`

  if (modes.length > 1) {
    return `Игрите${gamesPhrase}${tablePhrase(rules, true)} ви носят ${plural} според играта, входа и резултата.`
  }
  const winnerOnly = modes[0] === 'winner_only'
  const subjectSingular = winnerOnly ? 'Всяка победа' : 'Всяка изиграна игра'
  const subjectPlural = winnerOnly ? 'Победите' : 'Изиграните игри'
  const allComplete = earnings.every((entry) => entry.complete)
  const eachGameUniform = earnings.every((entry) => entry.units.length === 1)

  if (allComplete && allUnits.length === 1) {
    return `${subjectSingular}${gamesPhrase}${tablePhrase(rules, false)} ви носи ${unitsLabel(allUnits[0]!, singular, plural)}.`
  }
  // (Всички игри „пълни“ и различни бройки между тях не е възможно: пълна игра
  // винаги носи бройката на общото правило, която е обща за всички игри.)
  if (eachGameUniform && allUnits.length === 1) {
    return `${subjectPlural}${gamesPhrase}${tablePhrase(rules, true)} при определени входове ви носят по ${unitsLabel(allUnits[0]!, singular, plural)}.`
  }
  const differsByGame = earnings.some((entry) => entry.units.join() !== earnings[0]!.units.join())
  const dependsOn = differsByGame ? 'играта и входа' : 'входа'
  return `${subjectPlural}${gamesPhrase}${tablePhrase(rules, true)} ви носят ${plural} според ${dependsOn}.`
}

function describePurchases(purchaseUnits: readonly number[], singular: string, plural: string, afterGames: boolean): string | null {
  const units = uniqueSorted(purchaseUnits.filter((value) => value > 0))
  if (units.length === 0) return null
  if (units.length === 1) return `Някои покупки${afterGames ? ' също' : ''} ви носят по ${unitsLabel(units[0]!, singular, plural)}.`
  return `Някои покупки${afterGames ? ' също' : ''} ви носят ${plural}.`
}

/** null — нищо не носи единици (текстът не се показва). */
export function describeCampaignEarnHint(input: CampaignEarnHintInput): string | null {
  const singular = lower(input.unitNameSingular)
  const plural = lower(input.unitNamePlural)
  if (singular === '' || plural === '') return null
  const games = describeGames(input.rules, singular, plural, input.includeDomino !== false)
  const purchases = describePurchases(input.purchaseUnits, singular, plural, games !== null)
  const parts = [games, purchases].filter((part): part is string => part !== null)
  return parts.length === 0 ? null : parts.join(' ')
}
