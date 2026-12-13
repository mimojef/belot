// Етап 4 (R35, диагностика): два вида еднократни редове за мачове по новите правила — без промяна на състоянието.
//
//  • `[svara-exit]` — по един ред за всяко напускане с движение на чипове: мач, напуснал, свободни чипове,
//    получатели със суми, остатък и получател. Трайният запис е дневникът на мача (`exit-share`/`forfeit-award`);
//    редът е само за четене от оператора.
//  • `[svara-bots]` — един обобщен ред при край на мача: колко действия са извършили ботовете и от какъв вид.
//    Изчислява се от `processedCommands` (всяко `bot-act` вече е записано там) — без нови броячи в състоянието
//    и без ред за всяко действие.
//
// Чисти функции: нищо не се чете от часовник, не се пише в базата и не излиза към клиента.

import type { SvaraDeparture, SvaraMatchState } from './engine/svaraMatch.js'
import type { SvaraStuckEvent, SvaraStuckInfo } from './runtime/createSvaraLifecycle.js'

/** Един ред за напускане: `[svara-exit] match=… leaver=… free=… to=a:100,b:100 remainder=0 remainderTo=-`. */
export function formatSvaraExitLine(matchId: string, departure: SvaraDeparture): string {
  const to = departure.transfers.length === 0 ? '-' : departure.transfers.map((t) => `${t.playerId}:${t.amount}`).join(',')
  return `[svara-exit] match=${matchId} leaver=${departure.playerId} free=${departure.free} to=${to} remainder=${departure.remainder} remainderTo=${departure.remainderTo ?? '-'}`
}

/** Напусканията, които още не са записани в дневника на оператора (от `alreadyLogged` нататък). */
export function newSvaraDepartures(state: SvaraMatchState, alreadyLogged: number): SvaraDeparture[] {
  return state.rulesVersion === 2 ? (state.departures ?? []).slice(alreadyLogged) : []
}

export type SvaraBotSummary = {
  actions: number
  byDecision: Record<'look' | 'act' | 'svara-join' | 'svara-decline', number>
  /** Различните участници, чиито ходове са изиграни от бот поне веднъж. */
  botPlayers: string[]
}

/** Обобщение на действията на ботовете от записаните команди; null — мач по старите правила. */
export function summarizeSvaraBotActivity(state: SvaraMatchState): SvaraBotSummary | null {
  if (state.rulesVersion !== 2) return null
  const summary: SvaraBotSummary = { actions: 0, byDecision: { look: 0, act: 0, 'svara-join': 0, 'svara-decline': 0 }, botPlayers: [] }
  const players = new Set<string>()
  for (const item of Object.values(state.processedCommands)) {
    let command: { type?: unknown; playerId?: unknown; decision?: { kind?: unknown } }
    try { command = JSON.parse(item.fingerprint) } catch { continue }
    if (command.type !== 'bot-act') continue
    summary.actions++
    const kind = command.decision?.kind
    if (kind === 'look' || kind === 'act' || kind === 'svara-join' || kind === 'svara-decline') summary.byDecision[kind]++
    if (typeof command.playerId === 'string') players.add(command.playerId)
  }
  summary.botPlayers = state.seats.filter((id) => players.has(id))
  return summary
}

/** Един ред при край на мача: `[svara-bots] match=… strategy=… botActions=12 (look=3 act=7 join=1 decline=1) botPlayers=a,b winnerByBot=false`. */
export function formatSvaraBotSummaryLine(matchId: string, state: SvaraMatchState): string | null {
  const summary = summarizeSvaraBotActivity(state)
  if (!summary) return null
  const d = summary.byDecision
  return `[svara-bots] match=${matchId} strategy=${state.botStrategy ?? '-'} botActions=${summary.actions} (look=${d.look} act=${d.act} join=${d['svara-join']} decline=${d['svara-decline']}) botPlayers=${summary.botPlayers.join(',') || '-'} winnerByBot=${state.decidedWinner?.byBot === true}`
}

// ── Етап 7Б: траен технически отказ („заседнал“ мач) ─────────────────────────────────────────────────────────────


const oneLine = (value: string): string => value.replace(/\s+/g, ' ').replace(/"/g, "'").trim()

/**
 * Един ред за серия от неуспехи на системно действие (напр. ботът няма позволен ход):
 * `[svara-stuck] state=stuck match=… code=bot-decision-failed kind=bot-action player=… round=… action=… failures=5 since=42s suppressed=0 detail="…"`.
 * Само идентификатори и броячи — съобщението е изчистено от карти и семе при самата грешка (виж runBotAction).
 */
export function formatSvaraStuckLine(event: SvaraStuckEvent, nowMs: number): string {
  const i = event.info
  const sinceS = Math.max(0, Math.round((nowMs - i.sinceAt) / 1000))
  return `[svara-stuck] state=${event.kind === 'stuck' ? 'stuck' : 'resolved'} match=${i.matchId} code=${i.code} kind=${i.deadlineKind ?? '-'} player=${i.playerId ?? '-'} round=${i.roundId ?? '-'} action=${i.actionVersion ?? '-'} failures=${i.failures} since=${sinceS}s suppressed=${event.suppressed} detail="${oneLine(i.detail).slice(0, 400)}"`
}

/** Публичен за админа вид на един заседнал мач — само идентификатори, броячи и публични факти (без карти и чипове на играчи). */
export type SvaraStuckAdminView = SvaraStuckInfo & {
  phase: SvaraMatchState['phase'] | null
  rulesVersion: 1 | 2
  revision: number | null
  roundKind: string | null
  toActId: string | null
  botControlled: string[]
  botTurnPlayerId: string | null
  paused: boolean
  deadlines: Array<{ kind: string; deadlineAt: number; playerId: string | null }>
}
