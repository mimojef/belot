// Домино — ПРОДУКЦИОННИЯТ вход на runtime в паметта (Етап 3Ж).
//
// createDominoRuntime е единственият вход за бъдещата интеграция (Етапи 4–5). Той фиксира зависимостите: монотонния сървърен часовник,
// таймерите на Node.js и криптографските източници на случайност (разбъркване, семе на мача, подредба на местата). НЕ приема часовник,
// scheduler, случайност, семе или стратегия на бота — тестовите настройки са само във вътрешния вход на ядрото (dominoRuntimeCore.ts).
// Получателят на уведомленията (`onNotification`) е ЗАДЪЛЖИТЕЛЕН: без него никой не може да предаде и потвърди крайния резултат.
// Етап 4В: по избор се подава `persistence` (SQLite store на Етап 4Б) — тогава всеки преход е трайно записан ПРЕДИ да стане активен. Без него runtime е
// само в паметта. Runtime НЕ е регистриран в основния сървър: няма WebSocket, маси, финанси, възстановяване при старт и администрация.

import { DominoRuntimeError, createDominoRuntimeWithDependencies, type DominoRuntime, type DominoRuntimeOptions } from './dominoRuntimeCore.js'
import { createDominoMonotonicClock, createNodeDominoScheduler } from './dominoRuntimeTime.js'

const PRODUCT_OPTION_KEYS: readonly string[] = ['limits', 'onNotification', 'persistence', 'admission']

/**
 * Runtime с продукционните зависимости. Настройки: границите (`limits`, по избор), получателят на уведомленията (`onNotification`, задължителен) и трайният
 * запис (`persistence`, по избор — Етап 4В) и startup barrier (`admission: 'closed'` — нови мачове и команди към непознат мач се отказват, докато възстановяването при старт не го отвори; Етап 4Г).
 */
export function createDominoRuntime(options: DominoRuntimeOptions): DominoRuntime {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new DominoRuntimeError('invalid-config', 'options: expected an object')
  for (const key of Object.keys(options)) {
    if (!PRODUCT_OPTION_KEYS.includes(key)) throw new DominoRuntimeError('invalid-config', `options.${key}: not accepted by the product runtime`)
  }
  if (typeof options.onNotification !== 'function') throw new DominoRuntimeError('invalid-config', 'options.onNotification: the product runtime requires a listener')
  return createDominoRuntimeWithDependencies({ clock: createDominoMonotonicClock(), scheduler: createNodeDominoScheduler() }, options)
}
