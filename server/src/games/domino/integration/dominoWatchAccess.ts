// Домино — правото за НАБЛЮДЕНИЕ на мач в трайните настройки на масата. Чисти функции; без състояние, без база.
//
// Заключената маса (само с покана) остава заключена и за зрителите: при старта на мача се записват `locked` и профилите с право за сядане (поканени/приели), които не са участници (участник
// никога не гледа собствения си мач). Записът е в `settings` на `domino_match_tables` (`settings_json`): свободна карта до 16 ключа, низ до 128 знака — ИЗВЪН игровия snapshot; НОВА КОЛОНА И МИГРАЦИЯ НЕ СА НУЖНИ.
// Списъкът се пакетира в няколко низа (ключове `watchAuth0…`) със запетая между идентификаторите. Какво не се побира в бюджета, НЕ се записва (fail-closed: непознатият профил не гледа заключен мач).
// Повредена/неочаквана стойност → заключен мач с празен списък (никой не гледа), никога „отворен“.

import type { DominoTableSettingValue } from '../store/dominoStoreTypes.js'

export const DOMINO_WATCH_LOCKED_KEY = 'watchLocked'
const AUTH_KEY_PREFIX = 'watchAuth'
/** Бюджетът на ключовете (общо 16; един е за гласа, един за `watchLocked`). */
export const DOMINO_WATCH_AUTH_MAX_KEYS = 12
const MAX_STRING = 128
const ID_PATTERN = /^[^,\s]{1,64}$/

export type DominoWatchAccess = { locked: boolean; authorizedProfileIds: ReadonlySet<string> }

/** Настройките за `createMatch`: нищо за отворена маса; `watchLocked` и пакетираните профили за заключена. */
export function dominoWatchAccessSettings(locked: boolean, authorizedProfileIds: readonly string[], participantProfileIds: readonly string[]): Readonly<Record<string, string | boolean>> {
  if (!locked) return Object.freeze({})
  const participants = new Set(participantProfileIds)
  const chunks: string[] = []
  let current = ''
  for (const id of new Set(authorizedProfileIds)) {
    if (participants.has(id) || !ID_PATTERN.test(id)) continue
    const next = current === '' ? id : `${current},${id}`
    if (next.length <= MAX_STRING) { current = next; continue }
    if (current !== '') chunks.push(current)
    if (chunks.length >= DOMINO_WATCH_AUTH_MAX_KEYS) { current = ''; break }
    current = id
  }
  if (current !== '' && chunks.length < DOMINO_WATCH_AUTH_MAX_KEYS) chunks.push(current)
  const settings: Record<string, string | boolean> = { [DOMINO_WATCH_LOCKED_KEY]: true }
  chunks.forEach((chunk, index) => { settings[`${AUTH_KEY_PREFIX}${index}`] = chunk })
  return Object.freeze(settings)
}

function readOwn(settings: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(settings, key)
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined
}

/** Правото за наблюдение от записаните настройки на мача. Не хвърля. */
export function readDominoWatchAccess(settings: unknown): DominoWatchAccess {
  try {
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) return { locked: false, authorizedProfileIds: new Set() }
    const locked = readOwn(settings, DOMINO_WATCH_LOCKED_KEY)
    if (locked === undefined || locked === null || locked === false) return { locked: false, authorizedProfileIds: new Set() }
    const authorized = new Set<string>()
    if (locked === true) {
      for (let index = 0; index < DOMINO_WATCH_AUTH_MAX_KEYS; index += 1) {
        const chunk = readOwn(settings, `${AUTH_KEY_PREFIX}${index}`) as DominoTableSettingValue | undefined
        if (typeof chunk !== 'string') continue
        for (const id of chunk.split(',')) if (ID_PATTERN.test(id)) authorized.add(id)
      }
    }
    // Всичко различно от `true` (повредена стойност) → заключен мач без право за никого.
    return { locked: true, authorizedProfileIds: authorized }
  } catch {
    return { locked: true, authorizedProfileIds: new Set() }
  }
}
