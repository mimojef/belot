// Обща проверка „може ли профилът да седне / създаде частна маса с този вход“ — активен вход от каталога match_rooms, минимално ниво, достатъчен баланс (в този ред).
//
// Извадена от index.ts (checkPrivateRoomStakeEligibility) БЕЗ промяна на поведението: същите кодове, същите съобщения, същият ред на проверките. Белот, „Свара“ и
// „Не се сърди човече“ продължават да я викат през тънка обвивка в index.ts; „Домино“ (Етап 5А) я ползва през същата функция, вместо да пренаписва правилата.
//
// Чиста е: само четене през подадените зависимости; не пише в базата, не пипа баланса (жълтиците се удържат другаде — за Домино в Етап 6).

export type PrivateRoomStakeEligibilityResult =
  | { ok: true }
  | {
      ok: false
      code: 'private_room_stake_unavailable' | 'private_room_insufficient_balance' | 'private_room_level_required'
      message: string
    }

/** Минималният изглед на реда от match_rooms (структурно съвместим с MatchRoomSnapshot). */
export type PrivateRoomStakeRoom = { stakeAmount: number; minLevel: number; isEnabled: boolean }

/** Съобщението при неактивен/липсващ вход (общо — ползва го и Домино, когато каталогът отхвърли нивото). */
export const PRIVATE_ROOM_STAKE_UNAVAILABLE_MESSAGE = 'Този залог вече не е наличен. Изберете друг залог.'

export type PrivateRoomStakeEligibilityDeps = {
  /** match_rooms по вход (null — няма такъв ред). */
  getRoom: (stake: number) => PrivateRoomStakeRoom | null
  /** Достатъчен ли е балансът на профила за входа (само четене). */
  hasEnoughBalance: (profileId: string, stake: number) => boolean
}

// Преизползва същите проверки като join_matchmaking (stake config
// активна/съществуваща, минимално ниво, достатъчен баланс), за да не се
// стигне до "счупена" частна маса, която никога не може да потегли.
export function evaluatePrivateRoomStakeEligibility(
  deps: PrivateRoomStakeEligibilityDeps,
  profileId: string,
  playerLevel: number | null,
  stake: number,
): PrivateRoomStakeEligibilityResult {
  const room = deps.getRoom(stake)
  if (!room || !room.isEnabled) {
    return {
      ok: false,
      code: 'private_room_stake_unavailable',
      message: PRIVATE_ROOM_STAKE_UNAVAILABLE_MESSAGE,
    }
  }

  const currentLevel = playerLevel ?? 1
  if (currentLevel < room.minLevel) {
    return {
      ok: false,
      code: 'private_room_level_required',
      message: `За залог ${room.stakeAmount} се изисква ниво ${room.minLevel}. Вашето ниво е ${currentLevel}.`,
    }
  }

  if (!deps.hasEnoughBalance(profileId, stake)) {
    return {
      ok: false,
      code: 'private_room_insufficient_balance',
      message: `Недостатъчен баланс за маса със залог ${room.stakeAmount} жълтици.`,
    }
  }

  return { ok: true }
}
