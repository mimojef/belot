// Домино — възстановяване при старт (Етап 4Г): четене на активните мачове от трайното хранилище, компенсиране на престоя, запис с ревизия +1,
// регистрация в runtime, startup barrier и състояния на готовност. Само изолирана тестова среда; НЕ е включено в общия production старт.
// Вътрешният вход `createDominoRecoveryWithDependencies` (подменими таймери) умишлено НЕ се реекспортира.
export { DOMINO_RECOVERY_WAIT_DELAYS_MS, DominoRecoveryError, createDominoRecovery, dominoRecoveryRetryDelayMs } from './dominoRecovery.js'
export { reconcileDominoRecords, snapshotParticipants, type DominoRecordsVerdict } from './dominoRecoveryReconcile.js'
export {
  DOMINO_RECOVERY_DEFAULT_LIMITS,
  DOMINO_RECOVERY_LIMIT_BOUNDS,
  type DominoReadiness,
  type DominoRecovery,
  type DominoRecoveryCancelContext,
  type DominoRecoveryDependencies,
  type DominoRecoveryFinishContext,
  type DominoRecoveryLimits,
  type DominoRecoveryMatchReport,
  type DominoRecoveryMatchStatus,
  type DominoRecoveryOptions,
  type DominoRecoveryReport,
  type DominoRecoveryRuntime,
  type DominoRecoveryScheduler,
  type DominoRecoveryStore,
  type DominoRecoveryWaitReason,
} from './dominoRecoveryTypes.js'
