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
//
// СЕМЕ НА МАЧА И ЗАКЪСНЕНИЕ НА БОТА (Етап 3Г). При старта на мача от същия източник (в продукция — криптографския) се тегли фиксирано скрито
// семе от 128 бита (32 шестнайсетични знака); то е в JSON състоянието, но никога в изглед или събитие. Реакцията на бота за ход е детерминирана:
// 1000 + (SHA-256(семе, roundNo, turnSeq, участник) mod 1001) ms — в [1000, 2000]. Не зависи от скритите плочки, не ползва некриптографския
// генератор на JavaScript и се изчислява веднъж при планирането (абсолютният срок се записва в състоянието).

import { createHash, randomInt } from 'node:crypto'
import { DominoEngineError } from './dominoTiles.js'

/** Границите (включително) на реакцията на бота в ms (Етап 3Г). */
export const DOMINO_BOT_DELAY_MIN_MS = 1000
export const DOMINO_BOT_DELAY_MAX_MS = 2000
/** Формат на семето на мача: 32 малки шестнайсетични знака (128 бита). */
export const DOMINO_MATCH_SEED_PATTERN = /^[0-9a-f]{32}$/

export function isDominoMatchSeed(value: unknown): value is string {
  return typeof value === 'string' && DOMINO_MATCH_SEED_PATTERN.test(value)
}

/** Ново скрито семе на мача от източника (4 × 32 бита). Тегли точно 4 стойности. */
export function createDominoMatchSeed(random: DominoRandomSource): string {
  if (typeof random !== 'object' || random === null || typeof random.nextInt !== 'function') throw new DominoEngineError('invalid-input', 'the match seed needs a random source')
  let seed = ''
  for (let index = 0; index < 4; index += 1) seed += checkedDominoRandomInt(random, 2 ** 32).toString(16).padStart(8, '0')
  return seed
}

/**
 * Детерминираната реакция на бота (ms, в [DOMINO_BOT_DELAY_MIN_MS, DOMINO_BOT_DELAY_MAX_MS]) за хода `turnSeq` от рунд `roundNo` на `playerId`.
 * Входът се кодира еднозначно (JSON масив), затова различни комбинации не се сливат. Чиста функция; без часовник и без скрити плочки.
 */
export function deriveDominoBotDelayMs(seed: string, roundNo: number, turnSeq: number, playerId: string): number {
  if (!isDominoMatchSeed(seed)) throw new DominoEngineError('invariant-violation', 'the match seed is invalid')
  const digest = createHash('sha256').update(JSON.stringify(['domino-bot-delay', seed, roundNo, turnSeq, playerId])).digest()
  const span = DOMINO_BOT_DELAY_MAX_MS - DOMINO_BOT_DELAY_MIN_MS + 1
  return DOMINO_BOT_DELAY_MIN_MS + (digest.readUIntBE(0, 6) % span)
}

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
