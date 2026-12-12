/**
 * Етап 3Б (раздел 18.8): стабилна идентичност на системните команди при новите правила (rulesVersion 2).
 *
 * Идентификаторът се извежда САМО от трайни данни — идентичността на мача, вида на срока, поколението на срока
 * (`deadlineSequence`, записано), хеш на ключа на срока (рунд, играч, `actionVersion`, `botMoves`) и, за автоматичните
 * команди, ревизията и вида на командата. Нищо от паметта на процеса: след повторен опит и след рестарт една и съща
 * команда получава същия идентификатор, а различните действия — различни. Старите правила не минават оттук
 * (lifecycle-ът им пази стария формат с пространство на инстанцията).
 *
 * Системните команди са в отделно пространство на runtime-а (`["s", id]`); този префикс е допълнителна яснота, не защита.
 */

import { createHash } from 'node:crypto'
import type { SvaraDeadline } from './svaraDeadlines.js'

export const SVARA_STABLE_SYSTEM_ID_PREFIX = 's2:'
/** Най-дългият допустим идентификатор на системна команда (виж SVARA_RUNTIME_LIMITS.maxSystemCommandIdLength). */
const MAX_LENGTH = 128

function checked(id: string): string {
  if (id.length > MAX_LENGTH) throw new Error(`system command id is longer than ${MAX_LENGTH} characters`)
  return id
}

/** Идентификатор на командата, предизвикана от изтекъл срок. */
export function svaraTimerCommandId(matchId: string, deadline: Pick<SvaraDeadline, 'kind' | 'generation' | 'key'>): string {
  const keyHash = createHash('sha256').update(deadline.key).digest('hex').slice(0, 12)
  return checked(`${SVARA_STABLE_SYSTEM_ID_PREFIX}${matchId}:${deadline.kind}:${deadline.generation}:${keyHash}`)
}

/** Идентификатор на автоматична команда (без срок): състоянието определя еднозначно командата, ревизията е записана. */
export function svaraProgressCommandId(matchId: string, revision: number, commandType: string): string {
  return checked(`${SVARA_STABLE_SYSTEM_ID_PREFIX}${matchId}:progress:${revision}:${commandType}`)
}
