// Домино — ДОВЕРЕНО ДЕЙСТВИЕ НА БОТ за участник, който е напуснал доброволно (чиста логика; Етап 2В).
//
// Двигателят НЕ съдържа стратегия на бота (тя е Етап 3). Тук е само чистият интерфейс, през който сървърът довършва рунда вместо
// напусналия участник:
//   • `getDominoBotTurn(state)` — кой напуснал участник е на ход и какво вижда неговото място (собствена ръка, верига, брой на чуждите
//     плочки, разрешени действия) — само данни за сървъра, никога към клиент;
//   • `createDominoTrustedBotCommand(command)` — единственият начин да се получи доверена команда на бот;
//   • `applyDominoTrustedBotCommand` (в dominoMatchCommands.ts) — единственият вход, който я приема.
//
// Доверието НЕ е поле в данните. Командата от клиента е обикновен обект (например JSON от мрежата) и никакво поле („bot“, „trusted“,
// „source“, „actor“ …) не я прави доверена: клиентският вход отказва всяко непознато поле, а доверената функция приема САМО обекти,
// направени от `createDominoTrustedBotCommand` (разпознават се по самоличност на обекта, не по съдържание). Копие, JSON, обект със същите
// полета, наследник на доверена команда или прокси около нея НЕ са доверени. Самата команда носи само идентичността на хода
// (roundNo, turnSeq, step) като всяка друга и се проверява със същите правила на играта.

import { createDominoRoundView, type DominoRoundView } from './dominoRoundView.js'
import type { DominoRoundCommand } from './dominoRoundCommands.js'
import { assertDominoMatchState, type DominoMatchState } from './dominoMatch.js'
import { getDominoPlayerStatus } from './dominoMatchPlayers.js'
import { DominoEngineError } from './dominoTiles.js'

declare const dominoTrustedBotBrand: unique symbol

/** Доверена команда на бот: само тип, не данни; прави се единствено от `createDominoTrustedBotCommand`. */
export type DominoTrustedBotCommand = Readonly<DominoRoundCommand> & { readonly [dominoTrustedBotBrand]: true }

/** Какво трябва да направи ботът: напусналият участник на ход и изгледът на неговото място. Само за сървъра. */
export type DominoBotTurn = { playerId: string; view: DominoRoundView }

/** Командата на играч има най-много 7 полета; повече е сигурно неправилна и не се чете. */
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
 * Прави доверена команда на бот от `place` / `draw`. Само сървърен код трябва да я вика (по решение на бота за напусналото място);
 * никога върху данни от клиента. Резултатът е замразен. Пълната проверка на командата е при прилагането ѝ.
 */
export function createDominoTrustedBotCommand(command: DominoRoundCommand): DominoTrustedBotCommand {
  const snapshot = readDominoCommandSnapshot(command)
  if (snapshot === null || (snapshot.type !== 'place' && snapshot.type !== 'draw')) {
    throw new DominoEngineError('invalid-input', 'bot command: expected a plain place or draw command')
  }
  const trusted = Object.freeze({ ...snapshot })
  trustedCommands.add(trusted)
  return trusted as unknown as DominoTrustedBotCommand
}

/** Дали обектът е направен от `createDominoTrustedBotCommand`. */
export function isDominoTrustedBotCommand(value: unknown): value is DominoTrustedBotCommand {
  return typeof value === 'object' && value !== null && trustedCommands.has(value)
}

/**
 * Напусналият участник на ход (чийто рунд се довършва от бот) и изгледът на неговото място; иначе null (рундът не тече, на ход е
 * участник с право или човекът още не е напуснал). Състоянието се проверява (повредено → 'invariant-violation').
 */
export function getDominoBotTurn(state: DominoMatchState): DominoBotTurn | null {
  assertDominoMatchState(state)
  if (state.phase !== 'round-active') return null
  const playerId = state.round.currentPlayerId
  if (playerId === null || getDominoPlayerStatus(state.statuses, playerId) !== 'leaving') return null
  return { playerId, view: createDominoRoundView(state.round, playerId) }
}
