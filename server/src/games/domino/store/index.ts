// Домино — устойчиво съхранение върху SQLite (Етап 4Б): store на мача (snapshot, участници, данни на масата, краен резултат, outbox) в една
// транзакция на една връзка, контролна сума, неясен COMMIT, четене по мач. Схемата е САМО за изолирана тестова база (без production миграции).
// Не е свързано с runtime, WebSocket, финанси и клиент (Етапи 4В, 5, 6). Вътрешният вход `createDominoMatchStoreForDatabase` умишлено НЕ се реекспортира.
export { DOMINO_STORE_MAX_WAIT_MS, DominoStoreError, computeDominoSnapshotSha256, createDominoMatchStore } from './dominoMatchStore.js'
export type { DominoMatchStore, DominoMatchStoreOptions, DominoStoreActionResult, DominoStoreDatabase, DominoStoreStatement, DominoWriteOptions } from './dominoMatchStore.js'
export { DOMINO_STORE_REQUIRED_OBJECTS, DOMINO_STORE_SCHEMA_SQL, DOMINO_STORE_SCHEMA_VERSION, DOMINO_STORE_TABLES } from './dominoStoreSchema.js'
export type { DominoStoreRequiredObject } from './dominoStoreSchema.js'
export {
  DOMINO_PERSISTED_SYSTEM_WORK_BUDGET_MS,
  DOMINO_STORE_RETRY_DELAYS_MS,
  dominoStoreRetryDelayMs,
  isDominoLoadProvenUnrecoverable,
  prepareDominoRecoveryCandidate,
  type DominoRecoveryCandidate,
} from './dominoStoreRecovery.js'
export type * from './dominoStoreTypes.js'
