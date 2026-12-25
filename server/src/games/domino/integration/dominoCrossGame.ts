// Домино — участие в ДРУГА игра за порта на масите (Етап 5В): композиция на източниците и разпознаване на местоположенията на общия попъп „Виж“. Чисти функции.
//
// Източниците (чакаща маса или активен мач в другите игри) се подават от index.ts — модулът не знае как да ги намери и не знае кои са играта; затова реалната им композиция е тестваема
// без сървър. Правилото на D1 е двупосочно и fail-closed: „недостъпно“ (напр. недостъпно хранилище на Свара) НЕ е „свободен“ — отказва. Обратната посока (другите игри питат Домино) и
// разширяването на общия тип на ангажиментите са Етап 5Е.

import type { DominoCrossGameFinding } from '../tables/dominoParticipation.js'

export type DominoCrossGameLocation = Readonly<Record<string, unknown>>

/** Един източник: местоположение на ангажимента, `null` — свободен, `'unavailable'` — проверката не е възможна. Хвърлено изключение се третира от порта като „недостъпно“. */
export type DominoCrossGameSource = (profileId: string) => DominoCrossGameLocation | null | 'unavailable'

/**
 * Съставя търсача: за всеки източник по ред; ангажимент → `committed` (има предимство пред „недостъпно“ — показва „Виж“); иначе поне едно „недостъпно“ → `unavailable`; иначе `free`.
 * Всички източници се питат, докато не се намери ангажимент (при хвърлено изключение останалите не се питат — портът отказва fail-closed).
 */
export function createDominoCrossGameFinder(sources: readonly DominoCrossGameSource[]): (profileId: string) => DominoCrossGameFinding {
  return (profileId) => {
    let unavailable = false
    for (const source of sources) {
      const result = source(profileId)
      if (result === 'unavailable') { unavailable = true; continue }
      if (result !== null) return { status: 'committed', location: result }
    }
    return unavailable ? { status: 'unavailable' } : { status: 'free' }
  }
}

/**
 * Местоположенията, които общият попъп „Вече участвате в друга игра“ познава (същите форми като `CrossGameCommitmentLocation` на протокола). Активен Белот мач не е в тях:
 * той се връща през `session_in_game` (виж index.ts); за него лобито отговаря с типизиран отказ.
 */
export function isKnownCrossGameLocation(value: DominoCrossGameLocation): boolean {
  const { gameType, kind } = value
  if (gameType === 'ludo') return (kind === 'waiting_room' && typeof value.ludoRoomId === 'string') || (kind === 'active_match' && typeof value.matchId === 'string')
  if (gameType === 'belot') return (kind === 'waiting_room' && typeof value.privateRoomId === 'string') || (kind === 'matchmaking' && typeof value.stake === 'number')
  if (gameType === 'svara') return (kind === 'waiting_room' || kind === 'active_match') && typeof value.matchId === 'string'
  // Домино (Етап 5Е): чакаща маса или активен мач (в общия попъп „Виж“ и за самото Домино — по `gameType` клиентът различава „друга игра“ от „върни се в мача“).
  if (gameType === 'domino') return (kind === 'waiting_room' && typeof value.roomId === 'string') || (kind === 'active_match' && typeof value.matchId === 'string')
  return false
}
