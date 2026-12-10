export const PROFILE_DISPLAY_NAME_INVALID_MESSAGE =
  'Името може да съдържа само букви на кирилица или латиница, цифри и по един интервал между думите.'

export const PROFILE_DISPLAY_NAME_LENGTH_MESSAGE =
  'Името трябва да е между 3 и 32 символа.'

export const PROFILE_DISPLAY_NAME_MIXED_ALPHABETS_MESSAGE =
  'Само кирилица или само латиница'

export const PROFILE_DISPLAY_NAME_RESERVED_PIKA_MESSAGE =
  'Името не може да съдържа PIKABG, PIKA BG, ПИКАБГ или ПИКА БГ'

export const PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE =
  'Това име е резервирано и не може да бъде използвано.'

export type ProfileIdentityValidationCode =
  | 'NOT_STRING'
  | 'LENGTH'
  | 'INVALID_CHARACTERS'
  | 'MIXED_ALPHABETS'
  | 'RESERVED_PIKA_NAME'
  | 'RESERVED_NAME'

export type ProfileIdentityValidationReason =
  | 'not-string'
  | 'length'
  | 'invalid-characters'
  | 'mixed-alphabets'
  | 'reserved-pika-name'
  | 'reserved-name'

export type ProfileIdentityValidationResult =
  | {
      ok: true
      canonicalDisplayName: string
      normalizedKey: string
    }
  | {
      ok: false
      reason: ProfileIdentityValidationReason
      code: ProfileIdentityValidationCode
      message: string
      canonicalCandidate: string
    }

const MIN_DISPLAY_NAME_LENGTH = 3
const MAX_DISPLAY_NAME_LENGTH = 32
export const OFFICIAL_PIKA_PROFILE_ID = '4c146064-85af-4e6e-b08f-08faa39b167e'
export const OFFICIAL_METEORA_PROFILE_ID = '2491bc81-8aea-4412-82c5-463da34d089e'
export const OFFICIAL_SILENCE_PROFILE_ID = '72d4189e-c4c1-49a4-a57d-d1478a12850e'

/**
 * Резервирани имена срещу имитиране (точно съвпадение след нормализация, не
 * „съдържа“). `key` е във вида, който връща getReservedLookalikeDisplayNameKey()
 * (латински главни букви). Само профилите от `ownerProfileIds` могат да ползват
 * името; идентификаторът идва ВИНАГИ от сървъра (сесия / маршрут), никога от
 * тялото на заявката. PIKA има собствена, отделна логика по-долу.
 */
export type ReservedDisplayNameRule = {
  key: string
  ownerProfileIds: readonly string[]
}

export const RESERVED_DISPLAY_NAME_RULES: readonly ReservedDisplayNameRule[] = [
  // МЕТЕОРА — и 2^7 = 128-те кирилица/латиница варианти (М Е Т Е О Р А).
  { key: 'METEOPA', ownerProfileIds: [OFFICIAL_METEORA_PROFILE_ID] },
  // Silence — 2^3 = 8 варианта (латински e, e, c ↔ кирилски е, е, с) × регистър.
  { key: 'SILENCE', ownerProfileIds: [OFFICIAL_SILENCE_PROFILE_ID] },
]

const ALLOWED_DISPLAY_NAME_RE =
  /^[A-Za-zА-Яа-яЍѝ0-9]+(?: [A-Za-zА-Яа-яЍѝ0-9]+)*$/u
const COMBINING_MARK_RE = /\p{M}/u
const FORMAT_CHARACTER_RE = /\p{Cf}/u
const LATIN_LETTER_RE = /\p{Script=Latin}/u
const CYRILLIC_LETTER_RE = /\p{Script=Cyrillic}/u
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const RESERVED_PIKA_NAME_KEY = 'PIKABG'
const RESERVED_PIKA_NAME_KEY_CYRILLIC = 'ПИКАБГ'

export type ProfileDisplayNameValidationOptions = {
  profileId?: string | null
  officialPikaProfileId?: string | null
}

function normalizeOptionalUuid(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null
}

/**
 * Собственическият акаунт (account_id, UUID) — единственият, който може да
 * трие собствените си съобщения в „Поддръжка“. Липсващ/невалиден → null
 * (fail-closed: функцията е изключена за всички, нищо не се приписва).
 */
export function getConfiguredPikaOwnerAccountId(
  value: string | null | undefined = process.env.PIKA_OWNER_ACCOUNT_ID,
): string | null {
  return normalizeOptionalUuid(value)
}

export function getConfiguredOfficialPikaProfileId(
  value: string | null | undefined = process.env.PIKA_OFFICIAL_PROFILE_ID,
): string | null {
  return normalizeOptionalUuid(value)
}

function hasMixedLatinAndCyrillicLetters(value: string): boolean {
  return LATIN_LETTER_RE.test(value) && CYRILLIC_LETTER_RE.test(value)
}

export function getReservedPikaDisplayNameKey(value: string): string {
  return value
    .normalize('NFKC')
    .trim()
    .replace(/\s+/gu, '')
    .toLocaleUpperCase('bg-BG')
    .replace(/[Рр]/gu, 'P')
    .replace(/[Кк]/gu, 'K')
    .replace(/[Аа]/gu, 'A')
    .replace(/[Вв]/gu, 'B')
}

/**
 * Compact uppercase key (NFKC + strip whitespace + uppercase, no lookalike
 * mapping) used for containment checks — unlike getReservedPikaDisplayNameKey
 * this intentionally does NOT fold Cyrillic/Latin lookalikes, so it can be
 * tested against both the Latin and Cyrillic reserved sequences separately.
 */
function getCompactUppercaseKey(value: string): string {
  return value.normalize('NFKC').replace(/\s+/gu, '').toLocaleUpperCase('bg-BG')
}

function containsReservedPikaSequence(value: string): boolean {
  const compactUpperName = getCompactUppercaseKey(value)
  return (
    compactUpperName.includes(RESERVED_PIKA_NAME_KEY) ||
    compactUpperName.includes(RESERVED_PIKA_NAME_KEY_CYRILLIC)
  )
}

const CYRILLIC_TO_LATIN_LOOKALIKE: Readonly<Record<string, string>> = {
  А: 'A',
  Е: 'E',
  М: 'M',
  О: 'O',
  Р: 'P',
  С: 'C',
  Т: 'T',
}
// Всичко, което не е видима буква/цифра: интервали, контролни и невидими
// (формат) символи, комбиниращи знаци. Премахва се ПРЕДИ сравнението, за да не
// може интервал/невидим символ между буквите да заобиколи резервацията.
const RESERVED_KEY_STRIPPED_RE = /[\p{Z}\p{C}\p{M}\s]/gu

/**
 * Ключ за резервирани имена: NFKC → без интервали/невидими символи → главни
 * (bg-BG) → кирилските двойници на латински букви се свеждат до латински.
 * Кирилско и латинско изписване (в който и да е регистър) дават един ключ.
 */
export function getReservedLookalikeDisplayNameKey(value: string): string {
  return value
    .normalize('NFKC')
    .replace(RESERVED_KEY_STRIPPED_RE, '')
    .toLocaleUpperCase('bg-BG')
    .replace(/[АЕМОРСТ]/gu, (letter) => CYRILLIC_TO_LATIN_LOOKALIKE[letter] ?? letter)
}

/**
 * Резервираното правило, което името нарушава за ДАДЕН профил, или null.
 * `profileId` трябва да е доверен идентификатор от сървъра (сесия / маршрут).
 */
function findViolatedReservedDisplayNameRule(
  value: string,
  profileId: string | null | undefined,
): ReservedDisplayNameRule | null {
  const key = getReservedLookalikeDisplayNameKey(value)
  const rule = RESERVED_DISPLAY_NAME_RULES.find((candidate) => candidate.key === key)

  if (rule === undefined) {
    return null
  }

  const normalizedProfileId = normalizeOptionalUuid(profileId)
  const isOwner =
    normalizedProfileId !== null &&
    rule.ownerProfileIds.some((ownerId) => ownerId.toLowerCase() === normalizedProfileId)

  return isOwner ? null : rule
}

function isOfficialPikaProfile(options: ProfileDisplayNameValidationOptions): boolean {
  const profileId = normalizeOptionalUuid(options.profileId)
  const officialProfileId = normalizeOptionalUuid(
    options.officialPikaProfileId ?? getConfiguredOfficialPikaProfileId(),
  )

  return profileId !== null && officialProfileId !== null && profileId === officialProfileId
}

export function canonicalizeProfileDisplayName(
  value: string | null | undefined,
): string | null {
  if (typeof value !== 'string') {
    return null
  }

  return value.normalize('NFKC').replace(/\s+/gu, ' ').trim()
}

export function validateProfileDisplayName(
  value: string | null | undefined,
  options: ProfileDisplayNameValidationOptions = {},
): ProfileIdentityValidationResult {
  const canonicalCandidate = canonicalizeProfileDisplayName(value) ?? ''

  if (typeof value !== 'string') {
    return {
      ok: false,
      reason: 'not-string',
      code: 'NOT_STRING',
      message: PROFILE_DISPLAY_NAME_INVALID_MESSAGE,
      canonicalCandidate,
    }
  }

  if (
    canonicalCandidate.length < MIN_DISPLAY_NAME_LENGTH ||
    canonicalCandidate.length > MAX_DISPLAY_NAME_LENGTH
  ) {
    return {
      ok: false,
      reason: 'length',
      code: 'LENGTH',
      message: PROFILE_DISPLAY_NAME_LENGTH_MESSAGE,
      canonicalCandidate,
    }
  }

  if (
    FORMAT_CHARACTER_RE.test(value) ||
    COMBINING_MARK_RE.test(value) ||
    !ALLOWED_DISPLAY_NAME_RE.test(canonicalCandidate)
  ) {
    return {
      ok: false,
      reason: 'invalid-characters',
      code: 'INVALID_CHARACTERS',
      message: PROFILE_DISPLAY_NAME_INVALID_MESSAGE,
      canonicalCandidate,
    }
  }

  // Резервирани имена — ПРЕДИ проверката за смесване, за да получат и 126-те
  // смесени варианта конкретното съобщение. Собственикът минава оттук, но
  // смесването по-долу важи и за него.
  if (findViolatedReservedDisplayNameRule(canonicalCandidate, options.profileId) !== null) {
    return {
      ok: false,
      reason: 'reserved-name',
      code: 'RESERVED_NAME',
      message: PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE,
      canonicalCandidate,
    }
  }

  if (hasMixedLatinAndCyrillicLetters(canonicalCandidate)) {
    return {
      ok: false,
      reason: 'mixed-alphabets',
      code: 'MIXED_ALPHABETS',
      message: PROFILE_DISPLAY_NAME_MIXED_ALPHABETS_MESSAGE,
      canonicalCandidate,
    }
  }

  const isExactOfficialReservedName =
    getReservedPikaDisplayNameKey(canonicalCandidate) === RESERVED_PIKA_NAME_KEY &&
    isOfficialPikaProfile(options)

  if (containsReservedPikaSequence(canonicalCandidate) && !isExactOfficialReservedName) {
    return {
      ok: false,
      reason: 'reserved-pika-name',
      code: 'RESERVED_PIKA_NAME',
      message: PROFILE_DISPLAY_NAME_RESERVED_PIKA_MESSAGE,
      canonicalCandidate,
    }
  }

  return {
    ok: true,
    canonicalDisplayName: canonicalCandidate,
    normalizedKey: canonicalCandidate.toLocaleLowerCase('bg-BG'),
  }
}

function normalizeProfileIdentityText(
  value: string | null | undefined,
  options: ProfileDisplayNameValidationOptions = {},
): string | null {
  const result = validateProfileDisplayName(value, options)
  return result.ok ? result.normalizedKey : null
}

export function normalizeProfileDisplayName(
  value: string | null | undefined,
  options: ProfileDisplayNameValidationOptions = {},
): string | null {
  return normalizeProfileIdentityText(value, options)
}

export function normalizeProfileUsername(
  value: string | null | undefined,
): string | null {
  return normalizeProfileIdentityText(value)
}

/**
 * Нормализира частичен search term по СЪЩИЯ начин, по който се записва
 * normalized_display_name (NFKC + collapse whitespace + trim + bg-BG
 * lowercase), но БЕЗ строгата дължина/regex валидация на пълно име —
 * търсеният фрагмент не е задължен да е валидно цяло display name.
 */
export function normalizeProfileSearchTerm(value: string): string {
  return value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('bg-BG')
}

/**
 * Ескейпва SQL LIKE wildcard символите (%, _, \), за да не бъдат
 * третирани като wildcard-и, когато потребителят ги въведе буквално.
 * Ползва се заедно с `ESCAPE '\'` в LIKE клаузата.
 */
export function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}
