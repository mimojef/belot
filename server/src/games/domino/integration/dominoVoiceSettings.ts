// Домино — гласовата маса на мача в трайните настройки на масата (Етап 5Г). Чисти функции; без състояние, без база.
//
// Една и съща гласова маса е в чакалнята и в мача (като Човече). Идентификаторът се пази в `settings` на `domino_match_tables` (`settings_json`): свободна карта до 16 ключа, ключ
// `^[a-zA-Z][a-zA-Z0-9_]{0,31}$`, низ до 128 знака — ИЗВЪН игровия snapshot и извън неговата контролна сума. Идентификатор на гласова маса (UUID) се побира; НОВА КОЛОНА И МИГРАЦИЯ НЕ СА НУЖНИ.
//
// Последица (решение): гласовата връзка НЕ е част от доказателствата за целостта на мача. Повредена, липсваща или невалидна стойност означава „мач без глас“ — никога повреда на мача и никога изключение.

/** Ключът в `settings` на масата на мача. */
export const DOMINO_VOICE_SETTING_KEY = 'voiceTableId'

/** Границата на низ в настройка на масата (същата като в хранилището на мачовете). */
export const DOMINO_VOICE_SETTING_MAX_LENGTH = 128

/** Настройките за `createMatch` (Етап 5Д): `{ voiceTableId }` за мач с глас, празен обект за мач без глас. Невалиден идентификатор → без глас (не се записва нищо, което хранилището би отказало). */
export function dominoVoiceTableSettings(voiceTableId: string | null | undefined): Readonly<Record<string, string>> {
  return isVoiceTableId(voiceTableId) ? Object.freeze({ [DOMINO_VOICE_SETTING_KEY]: voiceTableId }) : Object.freeze({})
}

/** Гласовата маса от записаните настройки на мача; всичко неочаквано (липсва, не е низ, празен, прекалено дълъг, нечетима карта) → null („мач без глас“). Не хвърля. */
export function readDominoVoiceTableId(settings: unknown): string | null {
  try {
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) return null
    const descriptor = Object.getOwnPropertyDescriptor(settings, DOMINO_VOICE_SETTING_KEY)
    if (descriptor === undefined || !('value' in descriptor)) return null
    return isVoiceTableId(descriptor.value) ? descriptor.value : null
  } catch {
    return null
  }
}

function isVoiceTableId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= DOMINO_VOICE_SETTING_MAX_LENGTH && value.trim() === value
}
