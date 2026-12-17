// Домино — устойчиво съхранено състояние (Етап 4А): формат на snapshot-а, сериализация, десериализация, строго валидиране и компенсиране на
// престоя. Чисти функции върху състоянието на двигателя (../engine/); без база, запис, outbox, възстановяване при старт и SIGTERM (Етапи 4Б–4Д).
// Не е свързано с runtime и с основния сървър.
export {
  DOMINO_SNAPSHOT_FORMAT,
  DOMINO_SNAPSHOT_MAX_CHARS,
  DOMINO_SNAPSHOT_VERSION,
  DominoSnapshotError,
  checkDominoSnapshotVersion,
  minimumDominoSnapshotRevision,
  parseDominoMatchSnapshot,
  serializeDominoMatchSnapshot,
  validateDominoMatchSnapshot,
  type DominoMatchSnapshot,
  type DominoSnapshotExpectation,
  type DominoSnapshotField,
  type DominoSnapshotInput,
  type DominoSnapshotRejection,
  type DominoSnapshotRejectionCategory,
  type DominoSnapshotRejectionReason,
  type DominoSnapshotValidation,
} from './dominoSnapshot.js'
export {
  DOMINO_GAME_TIME_FIELDS,
  restoreDominoSnapshotTime,
  shiftDominoMatchTime,
  type DominoSnapshotTimeRestore,
  type DominoTimeAnchor,
} from './dominoSnapshotTime.js'
