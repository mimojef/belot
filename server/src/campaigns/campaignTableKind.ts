// Кампании — вид на масата (частна / случайна) и глобалният филтър на
// кампанията по вид маса. Чист модул (без база), общ за незабавното
// начисляване, повторната обработка, възстановяването, проверката за
// архивиране и показването на получените единици.
//
// Видът идва САМО от действителния сървърен произход на масата — никога от
// брой играчи, ботове, вход или клиентски данни:
//   • Белот: room.config.isPrivateTableOrigin (старт от частна маса) /
//     room.config.isMatchmakingOrigin (маса от опашката за случайна игра).
//     Трайно — belot_match_completion_ledger.table_kind (записан при
//     приключването, оцелява рестарт: конфигурацията е част от JSON
//     snapshot-а на стаята).
//   • „Не се сърди човече“ и „Свара“: в сървъра няма случайни маси — всеки
//     мач идва от маса, създадена от играч (ludoRoomsStore → ludo_room_matches;
//     лобито на „Свара“ → svara_match_*). Самият източник е трайното
//     доказателство, че масата е частна.
// Неизвестен вид (стари редове, турнир, гост, стари пътища за създаване) НЕ
// се класифицира произволно: null.

import type { ServerRoomConfig } from '../core/serverTypes.js'

export type CampaignTableKind = 'private' | 'random'

/**
 * Глобалният филтър на кампанията. null — досегашните (стари) кампании:
 * без филтър, точно предишната допустимост (включително мачове с неизвестен
 * вид маса).
 */
export type CampaignTableKindFilter = { includePrivate: boolean; includeRandom: boolean } | null

/** Видът на масата за всеки мач на „Не се сърди човече“ (само създадени от играч маси). */
export const LUDO_MATCH_TABLE_KIND: CampaignTableKind = 'private'
/** Видът на масата за всеки мач на „Свара“ (само създадени от играч маси). */
export const SVARA_MATCH_TABLE_KIND: CampaignTableKind = 'private'
/** Етап 9Б: видът на масата за всеки мач на „Домино“ (само маси, създадени от играч — случайни маси няма). */
export const DOMINO_MATCH_TABLE_KIND: CampaignTableKind = 'private'

type BelotRoomOrigin = Pick<ServerRoomConfig, 'isPrivateTableOrigin' | 'isMatchmakingOrigin' | 'isTournamentMatchOrigin' | 'isGuestTrial'>

/** Белот: видът по действителния произход на стаята; null — неизвестен/недопустим (турнир, гост, друг произход). */
export function resolveBelotRoomTableKind(config: BelotRoomOrigin): CampaignTableKind | null {
  if (config.isTournamentMatchOrigin === true || config.isGuestTrial === true) return null
  if (config.isPrivateTableOrigin === true) return 'private'
  if (config.isMatchmakingOrigin === true) return 'random'
  return null
}

/** Допустим ли е видът маса за кампанията. Неизвестен вид е допустим само при стара кампания (без филтър). */
export function isCampaignTableKindEligible(filter: CampaignTableKindFilter, kind: CampaignTableKind | null): boolean {
  if (filter === null) return true
  if (kind === null) return false
  return kind === 'private' ? filter.includePrivate : filter.includeRandom
}

/**
 * Стойностите в campaigns (include_private_tables / include_random_tables) →
 * филтър. И двете NULL → стара кампания (без филтър). Непълна двойка (не би
 * трябвало да съществува) → липсващата стойност се чете като „изключено“ —
 * най-строгото тълкуване, никога разширяване на допустимостта.
 */
export function campaignTableKindFilterFromColumns(includePrivate: number | null, includeRandom: number | null): CampaignTableKindFilter {
  if (includePrivate === null && includeRandom === null) return null
  return { includePrivate: includePrivate === 1, includeRandom: includeRandom === 1 }
}
