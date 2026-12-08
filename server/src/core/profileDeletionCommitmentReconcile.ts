// Етап 6Б3 — пакетен reconcile на заявките за изтриване срещу игровите ангажименти.
//
// Един цикъл (синхронен): чакащите заявки се четат както досега; за пакета
// източниците (масите на Свара в паметта, трайният fallback на Свара и
// persisted snapshot-ите на Белот/Човече/Свара) се четат НАЙ-МНОГО веднъж и се
// ползват за всички профили. Нищо не се пази между циклите.
//
// Единственото действие — системна отмяна — става само при 'present' и само
// след ПОВТОРНА проверка по досегашния път (за един профил, непосредствено
// преди промяната). Затова пакетът никога не отменя заявка, която досегашният
// алгоритъм не би отменил в същия момент; 'absent'/'unknown' не правят нищо.

import type { PersistedActiveGameEvidence } from '../db/profileDeletionParticipationChecks.js'

export type ProfileDeletionCommitmentSources = {
  /** Белот (мач/сесия/частна маса/опашка) и Не се сърди човече — паметта на процеса. */
  hasLocalGameCommitment: (profileId: string) => boolean
  /** Като svaraLobby.findCommitment: { matchId: '' } = недостъпно хранилище (fail-closed маркер). */
  findSvaraCommitment: (profileId: string) => { matchId?: unknown } | null
  /** Като profileDeletionRequestStore.assessPersistedActiveGame. */
  assessPersistedActiveGame: (profileId: string) => PersistedActiveGameEvidence
}

/** Дословно assessProfileDeletionGameCommitment (index.ts) над подадените източници. */
export function assessProfileDeletionCommitmentFrom(sources: ProfileDeletionCommitmentSources, profileId: string): PersistedActiveGameEvidence {
  if (sources.hasLocalGameCommitment(profileId)) return 'present'
  const svaraCommitment = sources.findSvaraCommitment(profileId)
  // { matchId: '' } е fail-closed маркерът на Свара при недостъпно хранилище.
  const svaraUnknown = svaraCommitment !== null && svaraCommitment.matchId === ''
  if (svaraCommitment !== null && !svaraUnknown) return 'present'
  const persisted = sources.assessPersistedActiveGame(profileId)
  if (persisted === 'present') return 'present'
  return svaraUnknown || persisted === 'unknown' ? 'unknown' : 'absent'
}

export type ProfileDeletionReconcileCandidate = { requestId: string; profileId: string }

export type ProfileDeletionCommitmentReconcileDeps = {
  listCandidates: () => ProfileDeletionReconcileCandidate[]
  /** Източниците за ТОЗИ цикъл (мързеливо четене; без кеш между циклите). */
  createBatchSources: () => ProfileDeletionCommitmentSources
  /** Досегашната проверка за един профил — повтаря се точно преди отмяната. */
  assessFresh: (profileId: string) => PersistedActiveGameEvidence
  /** Досегашната системна отмяна (durable протокол, регистър, логове). */
  cancel: (candidate: ProfileDeletionReconcileCandidate) => void
  onError: (error: unknown) => void
}

export function runProfileDeletionCommitmentReconcile(deps: ProfileDeletionCommitmentReconcileDeps): void {
  let candidates: ProfileDeletionReconcileCandidate[]
  try {
    candidates = deps.listCandidates()
  } catch (error) {
    deps.onError(error)
    return
  }
  let sources: ProfileDeletionCommitmentSources | null = null // нито едно четене без заявки
  for (const candidate of candidates) {
    try {
      sources ??= deps.createBatchSources()
      if (assessProfileDeletionCommitmentFrom(sources, candidate.profileId) !== 'present') continue
      if (deps.assessFresh(candidate.profileId) !== 'present') continue
      deps.cancel(candidate)
    } catch (error) {
      deps.onError(error)
    }
  }
}
