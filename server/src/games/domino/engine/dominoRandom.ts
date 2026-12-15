// Домино — източник на случайност и разбъркване (чиста логика).
//
// Продукция: node:crypto randomInt — криптографски сигурен генератор с равномерно разпределение
// без modulo bias. Всички функции, които разбъркват или теглят случайност, приемат източника като
// параметър с ПО ПОДРАЗБИРАНЕ криптографския. Това е ЕДИНСТВЕНИЯТ източник в двигателя.
//
// Детерминистичният източник за тестове НЕ е тук (Етап 3А): той е в server/scripts/dominoTestRandom.ts —
// извън server/src, затова не влиза в production компилацията и двигателят не може да го импортира
// (проверките за изолация допускат само ./*.js и node:crypto). Източникът се подава само от сървърен код
// (startDominoMatch и системния вход) — никога от клиентска команда. Клиентът никога не участва в разбъркването.

import { randomInt } from 'node:crypto'
import { DominoEngineError } from './dominoTiles.js'

export interface DominoRandomSource {
  /** Цяло число в [0, maxExclusive), равномерно разпределено. */
  nextInt(maxExclusive: number): number
}

/** randomInt допуска диапазон до 2^48 − 1. */
const MAX_EXCLUSIVE_LIMIT = 2 ** 48

function assertMaxExclusive(maxExclusive: unknown): asserts maxExclusive is number {
  if (typeof maxExclusive !== 'number' || !Number.isSafeInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > MAX_EXCLUSIVE_LIMIT) {
    throw new DominoEngineError('invalid-input', 'nextInt: maxExclusive must be an integer in [1, 2^48]')
  }
}

export function createCryptoDominoRandomSource(): DominoRandomSource {
  return {
    nextInt(maxExclusive: number): number {
      assertMaxExclusive(maxExclusive)
      return randomInt(maxExclusive)
    },
  }
}

/** Проверява, че източникът е върнал цяло число в [0, maxExclusive); иначе отказ (никога тихо коригиране). */
export function checkedDominoRandomInt(random: DominoRandomSource, maxExclusive: number): number {
  const value = random.nextInt(maxExclusive)
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= maxExclusive) {
    throw new DominoEngineError('invalid-input', `random source returned ${String(value)}, expected an integer in [0, ${maxExclusive - 1}]`)
  }
  return value
}

/** Fisher–Yates; не променя входа. */
export function shuffleWithDominoRandom<T>(items: readonly T[], random: DominoRandomSource): T[] {
  const result = [...items]
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = checkedDominoRandomInt(random, i + 1)
    ;[result[i], result[j]] = [result[j]!, result[i]!]
  }
  return result
}
