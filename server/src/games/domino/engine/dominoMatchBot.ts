// Домино — ДОВЕРЕНО ДЕЙСТВИЕ НА БОТ за участник, който е напуснал доброволно (чиста логика; Етапи 2В и 3А).
//
// Двигателят НЕ съдържа стратегия на бота (тя е Етап 3Д). Тук е само чистият интерфейс, през който сървърът довършва рунда вместо
// напусналия участник:
//   • `getDominoBotTurn(state)` — кой напуснал участник е на ход и какво вижда неговото място (собствена ръка, верига, брой на чуждите
//     плочки, разрешени действия) — само данни за сървъра, никога към клиент;
//   • `createDominoTrustedBotCommand(state, decision)` — единственият начин да се получи доверена команда на бот;
//   • `applyDominoTrustedBotCommand` (в dominoMatchCommands.ts) — единственият вход, който я приема.
//
// Фабриката (Етап 3А) приема САМО игровото действие — `{ action: 'place', tile, end? }` или `{ action: 'draw', slotId }`. Мачът (`matchId`),
// мястото (`playerId`) и идентичността на хода (`roundNo`, `turnSeq`, `step`) се извличат от състоянието чрез `getDominoBotTurn`: решението
// на бота не може да посочи друг участник, друг мач или друг ход. Без бот на ход (рундът не тече, на ход е участник с право) — няма команда.
// Довереният канал е само за участници със статус 'leaving'; временното заместване е Етап 3В.
//
// Доверието НЕ е поле в данните, а САМОЛИЧНОСТ НА ОБЕКТА: доверени са само обектите, направени от фабриката (вътрешен WeakSet, невидим
// отвън). Клиентската команда е обикновен обект и никакво поле („bot“, „trusted“, „source“, „actor“ …) не я прави доверена; копие, JSON,
// обект със същите полета, наследник на доверена команда или прокси около нея НЕ са доверени.
// ГРАНИЦА: WeakSet доказва само, че обектът е създаден от фабриката в същия процес. Той НЕ удостоверява кой сървърен модул я е извикал и
// защо — всеки код, който импортира двигателя, може да я извика. Фабриката не бива да е достъпна през клиентския протокол и runtime не бива
// да ѝ подава клиентски данни; решението идва само от стратегията на бота (Етап 3Д) върху изгледа на мястото.

import { DOMINO_SLOT_ID_PATTERN } from './dominoDeal.js'
import type { DominoPlacementEnd } from './dominoChain.js'
import { createDominoRoundView, type DominoRoundView } from './dominoRoundView.js'
import type { DominoDrawCommand, DominoPlaceCommand } from './dominoRoundCommands.js'
import { assertDominoMatchState, type DominoMatchState } from './dominoMatch.js'
import { getDominoPlayerStatus } from './dominoMatchPlayers.js'
import { DominoEngineError, isDominoTileId } from './dominoTiles.js'

declare const dominoTrustedBotBrand: unique symbol

/** Доверена команда на бот: само тип, не данни; прави се единствено от `createDominoTrustedBotCommand`. Носи мача и идентичността на хода. */
export type DominoTrustedBotCommand = Readonly<(DominoPlaceCommand | DominoDrawCommand) & { matchId: string }> & { readonly [dominoTrustedBotBrand]: true }

/** Решението на бота: само игровото действие. Без участник, мач и идентичност на хода — те се извличат от състоянието. */
export type DominoBotDecision = { action: 'place'; tile: number; end?: DominoPlacementEnd } | { action: 'draw'; slotId: string }

/** Какво трябва да направи ботът: напусналият участник на ход и изгледът на неговото място. Само за сървъра. */
export type DominoBotTurn = { playerId: string; view: DominoRoundView }

/** Командата на играч има най-много 8 полета (поставяне с мач и край); повече е сигурно неправилна и не се чете. */
const MAX_COMMAND_FIELDS = 8

const trustedCommands = new WeakSet<object>()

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
 * Доверена команда на бот за напусналия участник, който е на ход в `state`. `decision` е само действието; мачът, мястото и идентичността на
 * хода се вземат от състоянието. Няма бот на ход, неправилно решение или поле извън действието → 'invalid-input' (грешка на сървъра).
 * Състоянието се проверява (повредено → 'invariant-violation'). Резултатът е замразен; легалността на хода се проверява при прилагането.
 */
export function createDominoTrustedBotCommand(state: DominoMatchState, decision: DominoBotDecision): DominoTrustedBotCommand {
  const turn = getDominoBotTurn(state)
  if (turn === null) throw new DominoEngineError('invalid-input', 'bot command: no seat of a departed player is on turn')
  const snapshot = readDominoCommandSnapshot(decision)
  if (snapshot === null) throw new DominoEngineError('invalid-input', 'bot decision: expected a plain object')
  const keys = Object.keys(snapshot).sort()
  const identity = { matchId: state.matchId, playerId: turn.playerId, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq, step: state.round.step }
  let command: Record<string, unknown>
  if (snapshot.action === 'place' && isDominoTileId(snapshot.tile) && sameKeys(keys, ['action', 'tile'])) {
    command = { type: 'place', ...identity, tile: snapshot.tile }
  } else if (snapshot.action === 'place' && isDominoTileId(snapshot.tile) && (snapshot.end === 'left' || snapshot.end === 'right') && sameKeys(keys, ['action', 'end', 'tile'])) {
    command = { type: 'place', ...identity, tile: snapshot.tile, end: snapshot.end }
  } else if (snapshot.action === 'draw' && typeof snapshot.slotId === 'string' && DOMINO_SLOT_ID_PATTERN.test(snapshot.slotId) && sameKeys(keys, ['action', 'slotId'])) {
    command = { type: 'draw', ...identity, slotId: snapshot.slotId }
  } else {
    throw new DominoEngineError('invalid-input', 'bot decision: expected { action: "place", tile, end? } or { action: "draw", slotId } and nothing else')
  }
  const trusted = Object.freeze(command)
  trustedCommands.add(trusted)
  return trusted as unknown as DominoTrustedBotCommand
}

/** Дали обектът е направен от `createDominoTrustedBotCommand` (самоличност на обекта, не съдържание). */
export function isDominoTrustedBotCommand(value: unknown): value is DominoTrustedBotCommand {
  return typeof value === 'object' && value !== null && trustedCommands.has(value)
}

/**
 * Напусналият участник на ход (чийто рунд се довършва от бот) и изгледът на неговото място; иначе null (рундът не тече, на ход е
 * участник с право или човекът още не е напуснал). Състоянието се проверява (повредено → 'invariant-violation').
 */
export function getDominoBotTurn(state: DominoMatchState): DominoBotTurn | null {
  assertDominoMatchState(state)
  // По време на раздаването (Етап 3Б) никой не играе — и ботът.
  if (state.phase !== 'round-active' || state.timing === null || state.timing.kind !== 'turn') return null
  const playerId = state.round.currentPlayerId
  if (playerId === null || getDominoPlayerStatus(state.statuses, playerId) !== 'leaving') return null
  return { playerId, view: createDominoRoundView(state.round, playerId) }
}

function sameKeys(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}
