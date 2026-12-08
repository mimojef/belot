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
}

export class SvaraPersistenceError extends Error {
  constructor(readonly code: 'write-failed' | 'revision-conflict' | 'match-exists' | 'invalid-snapshot' | 'recovery-failed' | 'commitment-conflict' | 'schema-missing') {
    super(`Svara persistence ${code}`) // No SQL, hidden state or underlying exception in logs/clients.
    this.name = 'SvaraPersistenceError'
  }
}

export interface SvaraMatchPersistence {
  /** Synchronous commit. null inserts only; a revision replaces exactly that revision. */
  save(snapshot: SvaraStoredMatch, expectedRevision: number | null): void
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
