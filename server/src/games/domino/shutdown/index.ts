// Домино — контролирано спиране (Етап 4Д): затваряне на приема, довършване на започнатите трайни записи, отмяна на таймерите и повторенията, запис на
// маркера `stoppedAt` (без промяна на ревизията и `savedAt`), ограничено време, идемпотентност. Само изолирана тестова среда; НЕ е свързано със SIGTERM
// и общото спиране на сървъра. Вътрешният вход `createDominoShutdownWithDependencies` (подменими таймери и часовник) умишлено НЕ се реекспортира.
export { DominoShutdownError, createDominoShutdown } from './dominoShutdown.js'
export {
  DOMINO_SHUTDOWN_DEFAULT_LIMITS,
  DOMINO_SHUTDOWN_LIMIT_BOUNDS,
  DOMINO_SHUTDOWN_RETRY_DELAYS_MS,
  type DominoShutdown,
  type DominoShutdownDependencies,
  type DominoShutdownLimits,
  type DominoShutdownMatchOutcome,
  type DominoShutdownMatchReport,
  type DominoShutdownOptions,
  type DominoShutdownRecovery,
  type DominoShutdownReport,
  type DominoShutdownRuntime,
  type DominoShutdownScheduler,
  type DominoShutdownState,
  type DominoShutdownStore,
} from './dominoShutdownTypes.js'
