// Домино — отчитане на приключил мач в общите системи (Етап 9Б, раздел 54 на docs/domino-architecture.md): статистика на профилите, нива, дневни мисии и кампании.
//
// ЕДИН трайно доставян източник: терминалното събитие `match-finished` на outbox (записва се в СЪЩАТА транзакция, която приключва мача — раздел 47.4). Този обработчик е допълнителен
// обработчик на потребителя на outbox (`outbox.handlers`): събитието се маркира като доставено САМО когато всички обработчици са `done`; `retry`/изключение → повторение по графика (1→60 s), и след рестарт
// (четат се от трайния ред, не от паметта). Затова няма втора таблица за „чакащи отчитания“: недоставеното събитие Е чакащата работа.
//
// Правилата (одобрени от собственика):
//   1. Всеки приключил мач се отчита ТОЧНО веднъж — по мач, не по рунд (рундовете не се броят).
//   2. Всички първоначални участници получават +1 изигран мач — и напусналите, и отпадналите, и заместените от бот.
//   3. Победителят получава +1 победа само ако НЕ е бил управляван от бот при приключването (`winnerControlledByBot`).
//   4. Победа под управление на бот: наградата и +1 изигран мач (нивото) остават, но НЕ се отчитат победа, мисия за победа и кампания за победа.
//   5. Анулираните мачове (`match-cancelled`) не носят нищо — обработчикът ги пропуска.
//   6. Без ELO и партньорска оценка.
//
// Идемпотентност (двойно доставяне, срив насред обработката, рестарт, повторна обработка): всяка стъпка е идемпотентна сама по себе си — общият писач на статистиката е с ключ (мач, профил), а
// кампаниите — с ключ (кампания, профил, вид, мач); при частичен успех следващият опит само довършва недовършеното. Нищо в този модул не пази състояние между извикванията.
//
// Модулът е чист (само структурни портове и типове): без база, без часовник, без мрежа, без други игри; всичко външно се подава от `index.ts`.

import type { DominoOutboxHandler } from '../finance/dominoOutboxProcessor.js'

export const DOMINO_COMPLETION_SOURCE = 'domino_match'

/** Фактите на мача за кампаниите (вход и момент на приключване) — само след валидиран мач. */
export type DominoCompletionCampaignInput = {
  matchId: string
  /** Входът на масата (> 0; безплатен мач не участва в кампании). */
  entryFee: number
  /** Действителният момент на приключване (Unix ms) — по него се определя периодът на кампанията. */
  finishedAtMs: number
  winnerProfileId: string
  /** Победителят е бил управляван от бот → за него няма кампания за победа. */
  winnerControlledByBot: boolean
  participants: readonly string[]
}

export type DominoCompletionDeps = {
  /**
   * +1 изигран мач (и +1 победа при `didWin`) за профила, през общия идемпотентен писач на статистиката (ключ: мач + профил; общи броячи, брояч по игра, ниво, дневни мисии — в една транзакция).
   * `false` — временна грешка (нищо не е записано за този профил; безопасен повторен опит). Изтрит профил е `true` (няма какво да се отчита).
   */
  recordProfile: (matchId: string, profileId: string, didWin: boolean) => boolean
  /** Входът на масата от трайния запис на мача; `unavailable` — хранилището не е достъпно (повторение); `null` — няма запис. Липсва → кампании няма. */
  readEntryFee?: (matchId: string) => { status: 'ok'; value: number | null } | { status: 'unavailable' }
  /** Кампании (по избор: функцията е изключена, ако кампаниите са изключени). `false` — временна грешка (повторение); очакваните откази (няма кампания, недопустим профил) са `true`. */
  rewardCampaign?: (input: DominoCompletionCampaignInput) => boolean
  /** Докладва неочакван проблем (никога не хвърля към извикващия). */
  onError?: (cause: unknown) => void
}

type FinishedPayload = {
  matchId: string
  winnerId: string
  winnerControlledByBot: boolean
  finishedAt: number
  participants: string[]
}

/** Строго четене на полезния товар на `match-finished`; null — повредена/непозната форма (повторението не би помогнало). */
export function readDominoFinishedPayload(payload: unknown): FinishedPayload | null {
  if (typeof payload !== 'object' || payload === null) return null
  const record = payload as Record<string, unknown>
  if (record.event !== 'match-finished' || typeof record.matchId !== 'string' || record.matchId === '') return null
  if (typeof record.winnerId !== 'string' || record.winnerId === '' || typeof record.winnerControlledByBot !== 'boolean') return null
  if (typeof record.finishedAt !== 'number' || !Number.isSafeInteger(record.finishedAt) || record.finishedAt < 0) return null
  if (!Array.isArray(record.participants) || record.participants.length < 2 || record.participants.length > 4) return null
  const participants: string[] = []
  for (const item of record.participants) {
    const profileId = typeof item === 'object' && item !== null ? (item as Record<string, unknown>).profileId : undefined
    if (typeof profileId !== 'string' || profileId === '' || participants.includes(profileId)) return null
    participants.push(profileId)
  }
  if (!participants.includes(record.winnerId)) return null
  return { matchId: record.matchId, winnerId: record.winnerId, winnerControlledByBot: record.winnerControlledByBot, finishedAt: record.finishedAt, participants }
}

/** Обработчикът на outbox за приключил мач. `done` само когато статистиката на ВСИЧКИ участници и кампаниите са трайно отчетени (или няма какво да се отчита). */
export function createDominoCompletionHandler(deps: DominoCompletionDeps): DominoOutboxHandler {
  const report = (cause: unknown): void => {
    try { deps.onError?.(cause) } catch { /* грешката на самия отчет не се разпространява */ }
  }
  return {
    name: 'domino-completion',
    handle: (event) => {
      if (event.eventType !== 'match-finished') return 'done' // анулираният мач не носи статистика, прогрес, мисии или кампании
      const finished = readDominoFinishedPayload(event.payload)
      if (finished === null) {
        // Такъв ред не може да се поправи с повторение: докладва се и не блокира доставянето (финансовият край си има собствен обработчик).
        report(new Error(`domino completion: malformed match-finished payload (match ${event.matchId})`))
        return 'done'
      }
      let allDone = true
      for (const profileId of finished.participants) {
        // Победа само ако победителят не е управляван от бот; всички участници получават +1 изигран мач.
        const didWin = profileId === finished.winnerId && !finished.winnerControlledByBot
        let recorded = false
        try { recorded = deps.recordProfile(finished.matchId, profileId, didWin) } catch (cause) { report(cause) }
        if (!recorded) allDone = false
      }
      if (deps.rewardCampaign !== undefined && deps.readEntryFee !== undefined) {
        try {
          const entry = deps.readEntryFee(finished.matchId)
          if (entry.status !== 'ok') allDone = false
          else if (entry.value !== null && entry.value > 0) {
            const ok = deps.rewardCampaign({
              matchId: finished.matchId,
              entryFee: entry.value,
              finishedAtMs: finished.finishedAt,
              winnerProfileId: finished.winnerId,
              winnerControlledByBot: finished.winnerControlledByBot,
              participants: finished.participants,
            })
            if (!ok) allDone = false
          }
        } catch (cause) {
          report(cause)
          allDone = false
        }
      }
      return allDone ? 'done' : 'retry'
    },
  }
}
