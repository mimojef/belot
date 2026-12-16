// Домино — ДОВЕРЕНО ДЕЙСТВИЕ НА БОТ за място под управление на бот (чиста логика; Етапи 2В, 3А и 3В).
//
// Двигателят НЕ съдържа стратегия на бота (тя е Етап 3Д). Тук е само чистият интерфейс, през който сървърът играе вместо мястото под бот —
// доброволно напуснал ('leaving') или временно заместен ('active' + 'bot', Етап 3В):
//   • `getDominoBotTurn(state)` — кое място под бот е на ход и какво вижда то (собствена ръка, верига, брой на чуждите плочки, разрешени
//     действия) — само данни за сървъра, никога към клиент;
//   • `createDominoTrustedBotCommand(state, decision)` — единственият начин да се получи доверена команда на бот;
//   • `applyDominoTrustedBotCommand` (в dominoMatchCommands.ts) — единственият вход, който я приема.
//
// Фабриката (Етап 3А) приема САМО игровото действие — `{ action: 'place', tile, end? }` или `{ action: 'draw', slotId }`. Мачът (`matchId`),
// мястото (`playerId`) и идентичността на хода (`roundNo`, `turnSeq`, `step`) се извличат от състоянието чрез `getDominoBotTurn`: решението
// на бота не може да посочи друг участник, друг мач или друг ход. Без бот на ход (рундът не тече, на ход е място под човек) — няма команда.
// Етап 3В: каналът важи за всяко място под бот; командата е обвързана и с ПОКОЛЕНИЕТО на управлението на мястото (`controlEpoch`) в момента на
// създаването — след връщане на човека и ново поемане старата команда е остаряла.
//
// Доверието НЕ е поле в данните, а САМОЛИЧНОСТ НА ОБЕКТА: доверени са само обектите, направени от фабриката (вътрешен WeakMap, невидим
// отвън). Клиентската команда е обикновен обект и никакво поле („bot“, „trusted“, „source“, „actor“, „controlEpoch“ …) не я прави доверена; копие,
// JSON, обект със същите полета, наследник на доверена команда или прокси около нея НЕ са доверени. Поколението на управлението е вързано към
// същата самоличност (стойност в WeakMap-а), а не поле в данните: формата на командата е непроменена и не може да бъде подправена.
// ГРАНИЦА: WeakMap доказва само, че обектът е създаден от фабриката в същия процес. Той НЕ удостоверява кой сървърен модул я е извикал и
// защо — всеки код, който импортира двигателя, може да я извика. Фабриката не бива да е достъпна през клиентския протокол и runtime не бива
// да ѝ подава клиентски данни; решението идва само от стратегията на бота (Етап 3Д) върху изгледа на мястото.

import { DOMINO_SLOT_ID_PATTERN } from './dominoDeal.js'
import type { DominoPlacementEnd } from './dominoChain.js'
import { createDominoRoundView, type DominoRoundView } from './dominoRoundView.js'
import type { DominoDrawCommand, DominoPlaceCommand } from './dominoRoundCommands.js'
import { assertDominoMatchState, type DominoMatchState } from './dominoMatch.js'
import { getDominoPlayerControl } from './dominoMatchPlayers.js'
import { DominoEngineError, isDominoTileId } from './dominoTiles.js'

declare const dominoTrustedBotBrand: unique symbol

/** Доверена команда на бот: само тип, не данни; прави се единствено от `createDominoTrustedBotCommand`. Носи мача и идентичността на хода. */
export type DominoTrustedBotCommand = Readonly<(DominoPlaceCommand | DominoDrawCommand) & { matchId: string }> & { readonly [dominoTrustedBotBrand]: true }

/** Решението на бота: само игровото действие. Без участник, мач и идентичност на хода — те се извличат от състоянието. */
export type DominoBotDecision = { action: 'place'; tile: number; end?: DominoPlacementEnd } | { action: 'draw'; slotId: string }

/** Какво трябва да направи ботът: мястото под бот на ход и изгледът на това място. Само за сървъра. */
export type DominoBotTurn = { playerId: string; view: DominoRoundView }

/** Командата на играч има най-много 8 полета (поставяне с мач и край); повече е сигурно неправилна и не се чете. */
const MAX_COMMAND_FIELDS = 8

/** Доверените команди → поколението на управлението на мястото в момента на създаването им (Етап 3В). */
const trustedCommands = new WeakMap<object, { controlEpoch: number }>()

/**
 * Моментна снимка на недоверена команда: обикновен обект, всяко негово собствено изброимо поле се чете точно ВЕДНЪЖ (акцесор или прокси,
 * което връща различни стойности при всяко четене, не може да мине проверка с една стойност и да се ползва с друга). Всяка грешка при
 * четене или неподходяща форма → null (неправилно оформена команда). Резултатът е обект без прототип.
 */
export function readDominoCommandSnapshot(command: unknown): Record<string, unknown> | null {
  try {
    if (typeof command !== 'object' || command === null || Array.isArray(command)) return null
    const prototype: unknown = Object.getPrototypeOf(command)
    if (prototype !== Object.prototype && prototype !== null) return null
    const record = command as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length > MAX_COMMAND_FIELDS) return null
    const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of keys) snapshot[key] = record[key]
    return snapshot
  } catch {
    return null
  }
}

/**
 * Решението на бота като обикновени данни: точно `{ action: 'place', tile, end? }` или `{ action: 'draw', slotId }` с валидни стойности; иначе null.
 * Недоверен вход (стратегията е външен код): всяко поле се чете веднъж в моментна снимка, изключение при четене → null. Не проверява легалността
 * спрямо рунда — тя се проверява при прилагането.
 */
export function readDominoBotDecision(decision: unknown): DominoBotDecision | null {
  const snapshot = readDominoCommandSnapshot(decision)
  if (snapshot === null) return null
  const keys = Object.keys(snapshot).sort()
  if (snapshot.action === 'place' && isDominoTileId(snapshot.tile) && sameKeys(keys, ['action', 'tile'])) return { action: 'place', tile: snapshot.tile }
  if (snapshot.action === 'place' && isDominoTileId(snapshot.tile) && (snapshot.end === 'left' || snapshot.end === 'right') && sameKeys(keys, ['action', 'end', 'tile'])) {
    return { action: 'place', tile: snapshot.tile, end: snapshot.end }
  }
  if (snapshot.action === 'draw' && typeof snapshot.slotId === 'string' && DOMINO_SLOT_ID_PATTERN.test(snapshot.slotId) && sameKeys(keys, ['action', 'slotId'])) {
    return { action: 'draw', slotId: snapshot.slotId }
  }
  return null
}

/**
 * Доверена команда на бот за мястото под бот, което е на ход в `state`. `decision` е само действието; мачът, мястото, идентичността на хода и
 * поколението на управлението на мястото се вземат от състоянието. Няма бот на ход, неправилно решение или поле извън действието → 'invalid-input'
 * (грешка на сървъра). Състоянието се проверява (повредено → 'invariant-violation'). Резултатът е замразен; легалността се проверява при прилагането.
 */
export function createDominoTrustedBotCommand(state: DominoMatchState, decision: DominoBotDecision): DominoTrustedBotCommand {
  const turn = getDominoBotTurn(state)
  if (turn === null) throw new DominoEngineError('invalid-input', 'bot command: no seat played by the bot is on turn')
  const parsed = readDominoBotDecision(decision)
  if (parsed === null) throw new DominoEngineError('invalid-input', 'bot decision: expected { action: "place", tile, end? } or { action: "draw", slotId } and nothing else')
  const identity = { matchId: state.matchId, playerId: turn.playerId, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, step: state.round.step }
  const command: Record<string, unknown> = parsed.action === 'draw'
    ? { type: 'draw', ...identity, slotId: parsed.slotId }
    : parsed.end === undefined ? { type: 'place', ...identity, tile: parsed.tile } : { type: 'place', ...identity, tile: parsed.tile, end: parsed.end }
  const trusted = Object.freeze(command)
  trustedCommands.set(trusted, { controlEpoch: state.controlEpoch[turn.playerId]! })
  return trusted as unknown as DominoTrustedBotCommand
}

/** Дали обектът е направен от `createDominoTrustedBotCommand` (самоличност на обекта, не съдържание). */
export function isDominoTrustedBotCommand(value: unknown): value is DominoTrustedBotCommand {
  return typeof value === 'object' && value !== null && trustedCommands.has(value)
}

/** Поколението на управлението, към което е вързана доверена команда (Етап 3В); null за всичко, което не е от фабриката. */
export function getDominoTrustedBotCommandControlEpoch(value: unknown): number | null {
  if (typeof value !== 'object' || value === null) return null
  const binding = trustedCommands.get(value)
  return binding === undefined ? null : binding.controlEpoch
}

/**
 * Мястото под бот на ход — доброволно напуснал ('leaving') или временно заместен ('active' + 'bot', Етап 3В) — и изгледът на това място; иначе
 * null (рундът не тече, раздаване, на ход е място под човек — включително човек, който се е върнал след срока и чийто ход се довършва от
 * системния `turn-timeout`). Състоянието се проверява (повредено → 'invariant-violation').
 */
export function getDominoBotTurn(state: DominoMatchState): DominoBotTurn | null {
  assertDominoMatchState(state)
  // По време на раздаването (Етап 3Б) никой не играе — и ботът.
  if (state.phase !== 'round-active' || state.timing === null || state.timing.kind !== 'turn') return null
  const playerId = state.round.currentPlayerId
  if (playerId === null || getDominoPlayerControl(state.control, playerId) !== 'bot') return null
  return { playerId, view: createDominoRoundView(state.round, playerId) }
}

function sameKeys(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}
