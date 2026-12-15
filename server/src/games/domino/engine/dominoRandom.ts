// Домино — източник на случайност и разбъркване (чиста логика).
//
// Продукция: node:crypto randomInt — криптографски сигурен генератор с равномерно разпределение
// без modulo bias. Всички функции, които разбъркват или теглят случайност, приемат източника като
// параметър с ПО ПОДРАЗБИРАНЕ криптографския. Детерминистичният източник е само за тестове:
// има изрично име, отказва се при NODE_ENV=production и никъде не е подразбиращ се.
// Клиентът никога не участва в разбъркването.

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

/**
 * Детерминистичен източник (mulberry32) САМО за автоматизирани тестове. Не е криптографски сигурен —
 * не се ползва за реални игри. Отказва се в production среда.
 */
export function createSeededDominoRandomSourceForTests(seed: number): DominoRandomSource {
  if (process.env.NODE_ENV === 'production') throw new DominoEngineError('invalid-input', 'seeded random source is for tests only')
  if (typeof seed !== 'number' || !Number.isSafeInteger(seed)) throw new DominoEngineError('invalid-input', 'seed must be a safe integer')
  let state = seed >>> 0
  return {
    nextInt(maxExclusive: number): number {
      assertMaxExclusive(maxExclusive)
      state = (state + 0x6d2b79f5) >>> 0
      let t = state
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      const unit = ((t ^ (t >>> 14)) >>> 0) / 4294967296
      return Math.floor(unit * maxExclusive)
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
