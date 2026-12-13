import type { SvaraMatchState } from '../engine/svaraMatch.js'
import type { SvaraDeadline } from './svaraDeadlines.js'

/**
 * Етап 3А: заключена частна маса — кой има право да заеме място (създателят +
 * приелите покана; за целия живот на масата). Не е част от игровото
 * състояние на двигателя и не влиза в processedCommands/revision.
 * Липсва → отключена маса (както всички записи отпреди Етап 3А).
 */
export type SvaraTableAccess = {
  locked: true
  authorizedProfileIds: string[]
}

/** Таван на профилите с право за сядане на една маса (ограничава размера на записа). */
export const SVARA_TABLE_ACCESS_MAX_PROFILES = 64
/** Таван на отстранените профили на една маса (ограничава размера на записа). */
export const SVARA_TABLE_REMOVED_MAX_PROFILES = 64

/**
 * Етап 3Б: време за изчакване на чакащата маса — абсолютен краен срок от
 * създаването (оцелява рестарт: след него масата не получава нови минути).
 * Като access — извън игровото състояние, processedCommands и revision.
 * Липсва → без срок (всички записи отпреди Етап 3Б запазват старото поведение).
 */
export type SvaraWaitingDeadline = {
  minutes: 5 | 10 | 15 | 30
  /** Епоха (ms). */
  expiresAt: number
}

/** Server-only durable format. Never pass to the client snapshot serializer. */
export type SvaraStoredMatch = {
  formatVersion: 1
  matchId: string
  revision: number
  state: SvaraMatchState
  deadlines: SvaraDeadline[]
  deadlineSequence: number
  /** Етап 3А — незадължително (по-стар запис/отключена маса го няма). */
  access?: SvaraTableAccess
  /** Етап 3Б — незадължително (по-стар запис го няма → без срок). */
  waitingDeadline?: SvaraWaitingDeadline
  /**
   * Отстранени от създателя играчи на ТАЗИ чакаща маса — не могат да седнат отново, докато масата е чакаща.
   * Незадължително (по-стар запис го няма → никой); извън игровото състояние и revision, както access.
   */
  removedProfileIds?: string[]
}

/**
 * Етап 9Д.6: резултат на неуспешен запис (само за 'write-failed'):
 *  - 'not-written' — СИГУРНО нищо не е записано (грешка преди COMMIT или COMMIT върнат);
 *  - 'unknown'     — COMMIT е бил изпълнен, но резултатът е неясен (транзакцията е
 *    затворена) → редът може да е записан; изисква проверка преди нов запис.
 * Липсва → друга причина (конфликт и т.н.).
 */
export type SvaraWriteOutcome = 'not-written' | 'unknown'
/** Етап 9Д.6: 'written' | 'not-written' | 'unknown' — резултат на verifyWrite. */
export type SvaraWriteVerification = 'written' | 'not-written' | 'unknown'
export type SvaraSaveOptions = {
  /** Етап 9Д.6: системни записи не чакат синхронно за чужд lock (timeout 0 само за този запис). */
  nonBlocking?: boolean
}

export class SvaraPersistenceError extends Error {
  constructor(readonly code: 'write-failed' | 'revision-conflict' | 'match-exists' | 'invalid-snapshot' | 'recovery-failed' | 'commitment-conflict' | 'schema-missing',
    readonly outcome?: SvaraWriteOutcome) {
    super(`Svara persistence ${code}`) // No SQL, hidden state or underlying exception in logs/clients.
    this.name = 'SvaraPersistenceError'
  }
}

export interface SvaraMatchPersistence {
  /** Synchronous commit. null inserts only; a revision replaces exactly that revision. */
  save(snapshot: SvaraStoredMatch, expectedRevision: number | null, options?: SvaraSaveOptions): void
  /**
   * Етап 9Д.6: само четене след запис с неясен резултат. 'written' — редът е точно
   * кандидатът (revision + пълен JSON); 'not-written' — редът още е на очакваната
   * revision; всичко друго → 'unknown'. Без него неясният запис не може да се
   * потвърди (мачът остава замразен).
   */
  verifyWrite?(snapshot: SvaraStoredMatch, expectedRevision: number): SvaraWriteVerification
  /**
   * Етап 3А: записва новото право за сядане на ЧАКАЩА заключена маса на място —
   * същата revision (не е игрова команда). Отказ при друга revision/фаза.
   * Без него (по-стар store) правото не може да се запише → отказ (fail closed).
   */
  saveTableAccess?(snapshot: SvaraStoredMatch): void
  /** Strictly server-only validated reads; never a client snapshot. */
  load(matchId: string): SvaraStoredMatch | null
  loadActiveMatches(): SvaraStoredMatch[]
  /** Durable admission guard, including initialization/quarantine. */
  findActiveMatchId(playerId: string): string | null
  /**
   * Етап 6Б3: findActiveMatchId за всички играчи с едно четене (играч → първият
   * мач по match_id). Хвърля точно когато findActiveMatchId би хвърлил.
   */
  listActiveMatchCommitments?(): ReadonlyMap<string, string>
  /**
   * Раздел „Приключили“ в лобито: последните завършени мачове (само публични
   * полета — без карти и вътрешно състояние). Невалидните записи се пропускат.
   */
  /** Всички приключили мачове от последните `withinHours` часа, най-новите първи (без лимит). */
  listRecentFinished?(withinHours: number): SvaraFinishedMatchSummary[]
  /**
   * Етап 6Б2: същият резултат като listRecentFinished (редове, ред, прозорец,
   * пропускане на невалидните), но без пълното парсване на snapshot-ите — само
   * за публичния списък „Приключили“. Без него лобито ползва listRecentFinished.
   */
  listRecentFinishedPublic?(withinHours: number): SvaraFinishedMatchSummary[]
}

export type SvaraFinishedMatchSummary = {
  matchId: string
  capacity: 2 | 3 | 4
  entryFee: number
  playerIds: string[]
  winnerId: string | null
  /** Епоха (ms), UTC. */
  finishedAt: number
}
