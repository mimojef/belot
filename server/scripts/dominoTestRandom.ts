// Домино — ДЕТЕРМИНИРАН ИЗТОЧНИК НА СЛУЧАЙНОСТ САМО ЗА ТЕСТОВЕ (Етап 3А: структурна изолация).
//
// Преди Етап 3А този източник беше част от двигателя (server/src/games/domino/engine/dominoRandom.ts) и се реекспортираше от него;
// защитата беше само „отказ при NODE_ENV=production“, а production средата не е задължена да задава NODE_ENV.
// Сега той е ИЗВЪН server/src:
//   • не влиза в production компилацията (tsconfig.json компилира само src/**);
//   • двигателят не може да го импортира (проверките за изолация допускат само ./*.js и node:crypto);
//   • никой файл в server/src не може да го импортира (check:domino-engine-stage3a сканира целия src);
//   • отказът при NODE_ENV=production остава като втора защита.
// Механизмът на генератора (mulberry32) е същият, затова тестовете със запазени семена дават същите раздавания.
// Не е криптографски сигурен — никога за реална игра. Единственият производствен източник е криптографският по подразбиране.

import { DominoEngineError, type DominoRandomSource } from '../src/games/domino/engine/index.js'

/** Същата граница като при криптографския източник: randomInt допуска диапазон до 2^48. */
const MAX_EXCLUSIVE_LIMIT = 2 ** 48

/** Детерминиран източник (mulberry32) за автоматизираните проверки. Отказва се в production среда и при невалидно семе. */
export function createSeededDominoRandomSourceForTests(seed: number): DominoRandomSource {
  if (process.env.NODE_ENV === 'production') throw new DominoEngineError('invalid-input', 'seeded random source is for tests only')
  if (typeof seed !== 'number' || !Number.isSafeInteger(seed)) throw new DominoEngineError('invalid-input', 'seed must be a safe integer')
  let state = seed >>> 0
  return {
    nextInt(maxExclusive: number): number {
      if (typeof maxExclusive !== 'number' || !Number.isSafeInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > MAX_EXCLUSIVE_LIMIT) {
        throw new DominoEngineError('invalid-input', 'nextInt: maxExclusive must be an integer in [1, 2^48]')
      }
      state = (state + 0x6d2b79f5) >>> 0
      let t = state
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      const unit = ((t ^ (t >>> 14)) >>> 0) / 4294967296
      return Math.floor(unit * maxExclusive)
    },
  }
}
