/**
 * Етап 3В: окончателните стратегии на заместващите ботове — предпазлива, нормална, агресивна (по подразбиране).
 *
 * ДОГОВОР (раздел 18.9 на docs/svara-bot-takeover-architecture.md): `decideSvaraBot` е ДЕТЕРМИНИСТИЧНА ЧИСТА функция на
 * `SvaraBotChoices` — семе на мача, мач, ревизия, играч, рунд, actionVersion, botMoves, позволените опции, защитения
 * изглед и стратегията. Не ползва Math.random(), Date.now(), часовник, глобални броячи, process.env или друг външен
 * източник; „случайността“ е хеш от полетата на избора (както закъснението на бота). Така повторен опит, рестарт и
 * неясен COMMIT дават същото решение и същия payload.
 *
 * Размерът на залога/повишението е ВИНАГИ от допустимите суми на човека (min × 1/2/3/5/10 — engine/svaraBetSizes.ts,
 * същият източник като проверката на сървъра и бутоните на клиента); стратегиите се различават само по теглата им.
 *
 * Информация: само `view` (минимален защитен изглед — собствени карти едва след поглеждане) и `options` (позволените
 * от двигателя действия). Стратегията не съдържа правила — двигателят валидира всяко действие, а при отказ lifecycle-ът
 * прилага минималния резервен ход. Решението е винаги от позволените опции.
 *
 * Поглеждането и следващото действие са ОТДЕЛНИ решения (две команди, две закъснения 1–2 s). „Покажи/Скрий“ няма решение
 * на бота (R5). Агресивната стратегия скъсява мачовете чрез по-чести залози, увеличения и ол-ин, но отчита картите,
 * цената на плащането, стека и броя на противниците; никога не променя правила, чипове или карти.
 */

import { createHash } from 'node:crypto'
import { svaraBetSizeLadder, type SvaraBetFactor } from '../engine/svaraBetSizes.js'
import type { SvaraBotDecision, SvaraBotStrategy } from '../engine/svaraMatch.js'
import { chooseMinimalSvaraBotDecision, type SvaraBotChoices } from '../runtime/svaraBotMinimalDecision.js'

type Strength = 'weak' | 'medium' | 'good' | 'strong'
type Weights = { fold: number; noBet: number; call: number; bet: number; allIn: number }

type Profile = {
  weights: Record<Strength, Weights>
  /** Допълнително желание да бяга, когато плащането е над половината от стека (не при силна ръка). */
  expensiveFold: number
  /** Умножител на залога и ол-ин при един противник. */
  headsUp: number
  /** Играч, който още не е погледнал: шанс за „Оставам на тъмно“ и за тъмен залог (иначе поглежда). */
  blind: { stayBlind: number; blindBet: number }
  /**
   * Тегла на допустимите размери на залог/повишаване (min × 1, 2, 3, 5, 10 — същите суми като бутоните на човека,
   * engine/svaraBetSizes.ts), по сила на ръката. Размер без тегло или недостъпен (над стека) не се избира.
   * При смяната на множителите (30.12.2026: 5/10/20/50 → 2/3/5/10) теглата са пренесени по позиция в стълбата
   * (старото ×5 → ×2, ×10 → ×3, ×20 → ×5, ×50 → ×10), за да запазят формата на поведението на ботовете.
   */
  sizes: Record<Strength, Partial<Record<SvaraBetFactor, number>>>
  /** Шанс за включване в Свара: евтино (≤ 40% от стека) / скъпо. */
  join: { cheap: number; expensive: number }
  /** Когато единственият начин да продължи е ол-ин: слаба ръка / останалите. */
  allInOnly: { weak: number; other: number }
}

const PROFILES: Record<SvaraBotStrategy, Profile> = {
  cautious: {
    weights: {
      weak: { fold: 0.6, noBet: 0.3, call: 0.15, bet: 0.01, allIn: 0 },
      medium: { fold: 0.3, noBet: 0.4, call: 0.4, bet: 0.05, allIn: 0 },
      good: { fold: 0.1, noBet: 0.2, call: 0.5, bet: 0.2, allIn: 0.01 },
      strong: { fold: 0, noBet: 0.1, call: 0.4, bet: 0.4, allIn: 0.08 },
    },
    expensiveFold: 0.3, headsUp: 1, blind: { stayBlind: 0.2, blindBet: 0.03 },
    sizes: { weak: { 1: 1, 2: 0.1 }, medium: { 1: 1, 2: 0.2 }, good: { 1: 1, 2: 0.5, 3: 0.15 }, strong: { 1: 1, 2: 1, 3: 0.5, 5: 0.15 } },
    join: { cheap: 0.35, expensive: 0.12 }, allInOnly: { weak: 0.03, other: 0.25 },
  },
  normal: {
    weights: {
      weak: { fold: 0.45, noBet: 0.4, call: 0.35, bet: 0.07, allIn: 0 },
      medium: { fold: 0.2, noBet: 0.35, call: 0.5, bet: 0.15, allIn: 0.02 },
      good: { fold: 0.07, noBet: 0.15, call: 0.45, bet: 0.4, allIn: 0.05 },
      strong: { fold: 0, noBet: 0.05, call: 0.3, bet: 0.5, allIn: 0.15 },
    },
    expensiveFold: 0.2, headsUp: 1.15, blind: { stayBlind: 0.35, blindBet: 0.12 },
    sizes: { weak: { 1: 1, 2: 0.2 }, medium: { 1: 1, 2: 0.4, 3: 0.1 }, good: { 1: 1, 2: 1, 3: 0.5, 5: 0.15 }, strong: { 1: 0.6, 2: 1, 3: 0.8, 5: 0.4, 10: 0.1 } },
    join: { cheap: 0.55, expensive: 0.3 }, allInOnly: { weak: 0.1, other: 0.45 },
  },
  aggressive: {
    weights: {
      weak: { fold: 0.22, noBet: 0.3, call: 0.3, bet: 0.18, allIn: 0.03 },
      medium: { fold: 0.08, noBet: 0.2, call: 0.4, bet: 0.28, allIn: 0.06 },
      good: { fold: 0.02, noBet: 0.08, call: 0.35, bet: 0.45, allIn: 0.1 },
      strong: { fold: 0, noBet: 0.02, call: 0.2, bet: 0.5, allIn: 0.28 },
    },
    expensiveFold: 0.08, headsUp: 1.4, blind: { stayBlind: 0.5, blindBet: 0.25 },
    sizes: { weak: { 1: 1, 2: 0.5, 3: 0.15 }, medium: { 1: 1, 2: 1, 3: 0.5, 5: 0.15 }, good: { 1: 0.6, 2: 1, 3: 0.9, 5: 0.5, 10: 0.1 }, strong: { 1: 0.4, 2: 1, 3: 1, 5: 0.8, 10: 0.3 } },
    join: { cheap: 0.75, expensive: 0.45 }, allInOnly: { weak: 0.35, other: 0.8 },
  },
}

/**
 * Детерминистичен източник [0, 1) за ЕДНО решение: хеш от (семе на мача, мач, ревизия, играч, рунд, actionVersion, botMoves,
 * вид) и номера на тегленето в рамките на самото решение (локален брояч). Без глобално състояние.
 */
export function createSvaraBotRandom(choices: Pick<SvaraBotChoices, 'seed' | 'matchId' | 'revision' | 'playerId' | 'roundId' | 'actionVersion' | 'botMoves' | 'kind'>): () => number {
  let draw = 0
  const base = [choices.seed, choices.matchId, choices.revision, choices.playerId, choices.roundId, choices.actionVersion, choices.botMoves, choices.kind].join('\0')
  return () => createHash('sha256').update(`${base}\0${draw++}`).digest().readUInt32BE(0) / 4294967296
}

function strengthOf(points: number | null): Strength {
  if (points === null) return 'medium' // непогледнал/заключен на тъмно: ръката е неизвестна
  if (points >= 29) return 'strong'
  if (points >= 24) return 'good'
  if (points >= 20) return 'medium'
  return 'weak'
}

function pickWeighted<T>(entries: Array<[T, number]>, random: () => number): T | null {
  const usable = entries.filter(([, weight]) => weight > 0)
  const total = usable.reduce((sum, [, weight]) => sum + weight, 0)
  if (total <= 0) return null
  let roll = random() * total
  for (const [value, weight] of usable) {
    roll -= weight
    if (roll < 0) return value
  }
  return usable[usable.length - 1]![0]
}

/** Допустимите и достъпни размери на залог/повишаване по опциите на хода (единният източник — svaraBetSizes.ts). */
function affordableBetSizes(options: NonNullable<SvaraBotChoices['options']>): Array<{ factor: SvaraBetFactor; total: number }> {
  const ladder = svaraBetSizeLadder(options)
  return ladder && ladder.kind === 'bet' ? ladder.sizes.filter((size) => size.affordable) : []
}

/** Избира размер само от допустимите по теглата на профила; без тегло за нито един — най-малкия допустим. */
function pickBetTotal(sizes: Array<{ factor: SvaraBetFactor; total: number }>, weights: Partial<Record<SvaraBetFactor, number>>, random: () => number): number {
  const picked = pickWeighted<number>(sizes.map((size): [number, number] => [size.total, weights[size.factor] ?? 0]), random)
  return picked ?? sizes[0]!.total
}

function decideJoin(choices: SvaraBotChoices, profile: Profile, random: () => number): SvaraBotDecision {
  const stack = choices.view?.stack ?? 0
  const fee = choices.view?.joinFee ?? 0
  if (stack <= 0) return { kind: 'svara-decline' }
  const chance = fee <= stack * 0.4 ? profile.join.cheap : profile.join.expensive
  return random() < chance ? { kind: 'svara-join' } : { kind: 'svara-decline' }
}

function decideTurn(choices: SvaraBotChoices, profile: Profile, random: () => number): SvaraBotDecision | null {
  const o = choices.options
  if (!o || !o.canAct) return null
  const act = (action: Extract<SvaraBotDecision, { kind: 'act' }>['action']): SvaraBotDecision => ({ kind: 'act', action })
  // Непогледнал: понякога игра на тъмно („Оставам на тъмно“ / тъмен залог), иначе поглежда (отделно действие).
  if (!choices.looked && choices.canLook) {
    if (o.lookRequired) {
      if (o.stayBlind && random() < profile.blind.stayBlind) return act({ kind: 'stay-blind' })
      if (o.blindBet && random() < profile.blind.blindBet) return act({ kind: 'blind-bet', total: o.blindBet.min })
    }
    return { kind: 'look' }
  }
  const strength = strengthOf(choices.view?.ownPoints ?? null)
  const stack = choices.view?.stack ?? 0
  const expensive = o.call !== null && stack > 0 && o.call > stack * 0.5
  const allInOnly = o.allIn !== null && o.call === null && o.bet === null && !o.noBet
  const headsUp = (choices.view?.opponentsInHand ?? 2) === 1 ? profile.headsUp : 1
  const w = profile.weights[strength]
  const betSizes = affordableBetSizes(o)
  type Choice = 'fold' | 'noBet' | 'call' | 'bet' | 'allIn'
  const choice = pickWeighted<Choice>([
    // Да бяга, когато може безплатно „без залог“, е безсмислено.
    ['fold', o.fold ? (o.noBet ? 0.02 : w.fold + (expensive && strength !== 'strong' ? profile.expensiveFold : 0)) : 0],
    ['noBet', o.noBet ? w.noBet : 0],
    ['call', o.call !== null ? w.call : 0],
    ['bet', o.bet && betSizes.length > 0 ? w.bet * headsUp : 0],
    ['allIn', o.allIn !== null ? (allInOnly ? (strength === 'weak' ? profile.allInOnly.weak : profile.allInOnly.other) : w.allIn * headsUp) : 0],
  ], random)
  switch (choice) {
    case 'fold': return act({ kind: 'fold' })
    case 'noBet': return act({ kind: 'no-bet' })
    case 'call': return act({ kind: 'call' })
    case 'bet': return act({ kind: 'bet', total: pickBetTotal(betSizes, profile.sizes[strength], random) })
    case 'allIn': return act({ kind: 'all-in' })
    default: return o.fold ? act({ kind: 'fold' }) : null
  }
}

/** Решението на бота за една възможност. Никога не хвърля; при липса на избор — минималният резервен ход. */
export function decideSvaraBot(choices: SvaraBotChoices): SvaraBotDecision {
  const profile = PROFILES[choices.strategy] ?? PROFILES.aggressive
  const random = createSvaraBotRandom(choices)
  const decision = choices.kind === 'join' ? decideJoin(choices, profile, random) : decideTurn(choices, profile, random)
  return decision ?? chooseMinimalSvaraBotDecision(choices)
}
