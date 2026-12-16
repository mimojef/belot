// Домино — ФОРМАТ НА РЕШЕНИЕТО НА БОТА и безопасно четене на недоверен вход (чиста логика; Етапи 2В–3Д).
//
// От Етап 3Д няма отделен канал за единично действие на бот: целият ход на бота се довършва САМО от двигателя — системните `turn-timeout`
// (първо поемане при изтекло време) и `bot-act` (планиран ход) през `completeDominoTurnByBot` (dominoMatchControl.ts). Клиентската команда
// никога не задейства действие на бот. Тук остават само:
//   • `DominoBotDecision` — решението на стратегията: САМО игровото действие. Мачът, мястото и идентичността на хода се извличат от състоянието,
//     затова решението не може да посочи друг участник, друг мач или друг ход;
//   • `readDominoBotDecision` — безопасно четене на решение на външна (инжектирана) стратегия: всичко, което не е точно решение, е `null`;
//   • `readDominoCommandSnapshot` — моментна снимка на недоверена клиентска команда (всяко поле се чете точно веднъж).

import { DOMINO_SLOT_ID_PATTERN } from './dominoDeal.js'
import type { DominoPlacementEnd } from './dominoChain.js'
import { isDominoTileId } from './dominoTiles.js'

/** Решението на бота: само игровото действие. Без участник, мач и идентичност на хода — те се извличат от състоянието. */
export type DominoBotDecision = { action: 'place'; tile: number; end?: DominoPlacementEnd } | { action: 'draw'; slotId: string }

/** Командата на играч има най-много 8 полета (поставяне с мач и край); повече е сигурно неправилна и не се чете. */
const MAX_COMMAND_FIELDS = 8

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

function sameKeys(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}
