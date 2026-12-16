// Домино — ПРОДУКЦИОННИЯТ вход на runtime в паметта (Етап 3Ж).
//
// createDominoRuntime е единственият вход за бъдещата интеграция (Етапи 4–5). Той фиксира зависимостите: монотонния сървърен часовник,
// таймерите на Node.js и криптографските източници на случайност (разбъркване, семе на мача, подредба на местата). НЕ приема часовник,
// scheduler, случайност, семе или стратегия на бота — тестовите настройки са само във вътрешния вход на ядрото (dominoRuntimeCore.ts).
// Получателят на уведомленията (`onNotification`) е ЗАДЪЛЖИТЕЛЕН: без него никой не може да предаде и потвърди крайния резултат.
// Runtime НЕ е регистриран в основния сървър в Етап 3Ж: няма WebSocket, persistence, маси, финанси и администрация.

import { DominoRuntimeError, createDominoRuntimeWithDependencies, type DominoRuntime, type DominoRuntimeOptions } from './dominoRuntimeCore.js'
import { createDominoMonotonicClock, createNodeDominoScheduler } from './dominoRuntimeTime.js'

const PRODUCT_OPTION_KEYS: readonly string[] = ['limits', 'onNotification']

/** Runtime с продукционните зависимости. Настройки: границите (`limits`, по избор) и получателят на уведомленията (`onNotification`, задължителен). */
export function createDominoRuntime(options: DominoRuntimeOptions): DominoRuntime {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new DominoRuntimeError('invalid-config', 'options: expected an object')
  for (const key of Object.keys(options)) {
    if (!PRODUCT_OPTION_KEYS.includes(key)) throw new DominoRuntimeError('invalid-config', `options.${key}: not accepted by the product runtime`)
  }
  if (typeof options.onNotification !== 'function') throw new DominoRuntimeError('invalid-config', 'options.onNotification: the product runtime requires a listener')
  return createDominoRuntimeWithDependencies({ clock: createDominoMonotonicClock(), scheduler: createNodeDominoScheduler() }, options)
}
