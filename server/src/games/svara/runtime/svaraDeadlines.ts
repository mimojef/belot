import { performance } from 'node:perf_hooks'
import { describeSvaraLifecycle, type SvaraMatchState } from '../engine/svaraMatch.js'
import { svaraAbsenceLimitTarget } from './svaraAbsenceBudget.js'
import { tableTurnMs, tableTurnSecondsOrDefault } from '../../../tables/tableTurnTime.js'

/** Срокът за действие по подразбиране (маси без избор и по-стари мачове). */
export const SVARA_TURN_MS = 15_000
/**
 * Етап 3В: срокът 'turn' на конкретния мач — изборът от създаването на масата
 * (15/20/30 s); липсва → 15 s. Само за действието в залагането; всички други
 * срокове по-долу (вкл. присъединяването към Свара и финалните 15 s) не зависят от него.
 */
export function svaraTurnMs(state: Pick<SvaraMatchState, 'config'>): number {
  return tableTurnMs(tableTurnSecondsOrDefault(state.config.turnSeconds))
}
export const SVARA_JOIN_MS = 15_000
/** Финалният срок, когато остане само един активен (готов) играч: 15 s за завръщане, после край на мача. */
export const SVARA_PRESENCE_WAIT_MS = 15_000
/** 2Б.3.7.1: прозорец за избор „Покажи“/„Скрий“ след отпадането на всички противници. */
export const SVARA_REVEAL_CHOICE_MS = 5_000
/** 2Б.3.7.1: публичен показ на картите, само след „Покажи“. */
export const SVARA_REVEAL_DISPLAY_MS = 3_000
/** 2Б.3.7.6А: публично сравняване при истинско приключило showdown (2+ оставащи) — §6 на заданието. */
export const SVARA_SHOWDOWN_DISPLAY_MS = 3_000
/**
 * 2Б.3.7.6А: продължителност на ЕДНА последователна стъпка на изплащане
 * (основна банка, после всяка странична поотделно, §7) — временна, лесно
 * променима стойност преди 2Б.3.7.6Б's реална анимация с летящи чипове.
 * Общата продължителност на прозореца = (брой стъпки) × тази константа.
 */
export const SVARA_PAYOUT_STEP_MS = 1_200
/**
 * 2Б.3.7.4Б: сървърно определена продължителност на представянето на
 * раздаването (Вход + карти), преди първият ход да стане активен. Временни,
 * леснo променими преди 2Б.3.7.5 стойности (НЕ окончателно художествено
 * решение) — виж заданието §4: 800ms за анимацията на задължителния Вход
 * (отделен именуван параметър) + 350ms на карта × 3 карти на участник.
 */
export const SVARA_DEAL_ENTRY_ANIMATION_MS = 800
export const SVARA_DEAL_CARD_ANIMATION_MS = 350
export const SVARA_DEAL_CARDS_PER_PLAYER = 3
/** Новите правила: ботът действа след случаен интервал в тези граници. */
export const SVARA_BOT_DELAY_MIN_MS = 1_000
export const SVARA_BOT_DELAY_MAX_MS = 2_000
/** Новите правила (R30, R46): двусекундна пауза за анимацията на разпределените чипове след напускане. */
export const SVARA_EXIT_PAUSE_MS = 2_000
/** 2/3/4 участници -> 2900/3950/5000ms при текущите временни константи. */
export function svaraDealingAnimationMs(participantCount: number): number {
  return SVARA_DEAL_ENTRY_ANIMATION_MS + participantCount * SVARA_DEAL_CARDS_PER_PLAYER * SVARA_DEAL_CARD_ANIMATION_MS
}
export const svaraEpochNow = () => Math.floor(performance.timeOrigin + performance.now())
export type SvaraDeadlineKind = 'dealing' | 'turn' | 'svara-joining' | 'presence-wait' | 'reveal-choice' | 'reveal-display' | 'showdown-display' | 'payout-display' | 'absence-limit' | 'bot-action' | 'exit-pause'
export type SvaraDeadline = {
  kind: SvaraDeadlineKind
  key: string
  generation: number
  phase: 'in-progress'
  baseRevision: number
  deadlineAt: number
  playerId: string | null
  roundId: string | null
  actionVersion: number
}

/**
 * Pure planning: no handles, callbacks or writes. Unchanged semantic keys keep their absolute deadline.
 * random ([0, 1)) се ползва само за забавянето на НОВ срок 'bot-action'.
 */
export function planSvaraDeadlines(state: SvaraMatchState, revision: number,
  previous: readonly SvaraDeadline[], sequence: number, now: number, random: () => number = Math.random) {
  const view = describeSvaraLifecycle(state)
  const deadlines: SvaraDeadline[] = []
  if (view.phase !== 'in-progress') return { deadlines, deadlineSequence: sequence }
  // Пауза след напускане (новите правила, R46–R49). Когато се появи НОВ ключ на пауза,
  // всеки запазен срок се измества с краят на новата пауза минус max(сега, краят на старата):
  // така остава точно оставащото време, и при второ напускане по време на паузата. Изместеният
  // срок получава ново generation (lifecycle-ът пренастройва таймер само при смяна на generation).
  // Срок, създаден по време на пауза, започва да тече след нея.
  const pauseKey = view.pause ? JSON.stringify(['exit-pause', view.pause.id]) : null
  const existingPause = pauseKey ? previous.find((entry) => entry.kind === 'exit-pause' && entry.key === pauseKey) : undefined
  const pauseEnd = view.pause ? existingPause?.deadlineAt ?? now + SVARA_EXIT_PAUSE_MS : null
  const shift = view.pause && !existingPause
    ? pauseEnd! - Math.max(now, previous.find((entry) => entry.kind === 'exit-pause')?.deadlineAt ?? now)
    : 0
  if (view.pause) {
    deadlines.push(existingPause ?? { kind: 'exit-pause', key: pauseKey!, generation: ++sequence, phase: 'in-progress', baseRevision: revision,
      deadlineAt: pauseEnd!, playerId: null, roundId: view.roundId, actionVersion: view.actionVersion })
  }
  const carryOver = (existing: SvaraDeadline): SvaraDeadline => shift === 0 ? existing : { ...existing, deadlineAt: existing.deadlineAt + shift, generation: ++sequence }
  function want(kind: SvaraDeadlineKind, key: string, duration: number | (() => number), playerId: string | null) {
    const existing = previous.find((entry) => entry.kind === kind && entry.key === key)
    deadlines.push(existing ? carryOver(existing) : { kind, key, generation: ++sequence, phase: 'in-progress', baseRevision: revision,
      deadlineAt: (pauseEnd ?? now) + (typeof duration === 'number' ? duration : duration()), playerId, roundId: view.roundId, actionVersion: view.actionVersion })
  }
  const botDelay = () => SVARA_BOT_DELAY_MIN_MS + Math.floor(random() * (SVARA_BOT_DELAY_MAX_MS - SVARA_BOT_DELAY_MIN_MS + 1))
  if (view.dealingParticipantCount !== null) want('dealing', JSON.stringify(['dealing', view.roundId]), svaraDealingAnimationMs(view.dealingParticipantCount), null)
  if (view.actorId && !view.actorAbsent && !view.botTurn) want('turn', JSON.stringify(['turn', view.roundId, view.actorId, view.actionVersion]), svaraTurnMs(state), view.actorId)
  if (view.joining?.open && view.joining.undecided.length > 0) want('svara-joining', JSON.stringify(['join', view.roundId]), SVARA_JOIN_MS, null)
  if (view.revealChoice?.decision === 'pending') want('reveal-choice', JSON.stringify(['reveal-choice', view.roundId]), SVARA_REVEAL_CHOICE_MS, view.revealChoice.winnerId)
  if (view.revealChoice?.decision === 'revealed') want('reveal-display', JSON.stringify(['reveal-display', view.roundId]), SVARA_REVEAL_DISPLAY_MS, view.revealChoice.winnerId)
  if (view.showdownDisplay?.phase === 'showdown') want('showdown-display', JSON.stringify(['showdown-display', view.roundId]), SVARA_SHOWDOWN_DISPLAY_MS, null)
  if (view.showdownDisplay?.phase === 'payout') want('payout-display', JSON.stringify(['payout-display', view.roundId]), Math.max(1, view.showdownDisplay.payoutStepCount) * SVARA_PAYOUT_STEP_MS, null)
  // Новите правила. Ключът не зависи от това кой управлява: връщане и повторно
  // поемане запазват вече планирания момент, а 'turn' срок за такъв ход няма.
  if (view.botTurn) {
    want('bot-action', JSON.stringify(['bot-turn', view.roundId, view.botTurn.playerId, view.botTurn.actionVersion, view.botTurn.botMoves]), botDelay, view.botTurn.playerId)
  } else if (view.botJoinPlayerIds?.length) {
    const playerId = view.botJoinPlayerIds[0]!
    want('bot-action', JSON.stringify(['bot-join', view.roundId, playerId]), botDelay, playerId)
  }
  if (state.rulesVersion !== 2 && view.atBoundary && view.readyPlayerIds.length < 2) want('presence-wait', JSON.stringify(['wait', view.readyPlayerIds]), SVARA_PRESENCE_WAIT_MS, view.readyPlayerIds[0] ?? null)
  // Общият бюджет за отсъствие: абсолютен срок от състоянието (не от „сега“),
  // само за най-ранното изчерпване; след него планировчикът дава следващото.
  const absence = svaraAbsenceLimitTarget(state)
  if (absence) {
    const key = JSON.stringify(['absence-limit', absence.playerId, absence.since])
    const existing = previous.find((entry) => entry.kind === 'absence-limit' && entry.key === key)
    deadlines.push(existing ? carryOver(existing) : { kind: 'absence-limit', key, generation: ++sequence, phase: 'in-progress', baseRevision: revision,
      deadlineAt: absence.deadlineAt, playerId: absence.playerId, roundId: null, actionVersion: 0 })
  }
  return { deadlines, deadlineSequence: sequence }
}
