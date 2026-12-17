// Превод на защитните тригери от миграция 20261217_003 в разбираем отказ.
//
// Докато активна кампания обхваща продукт, тригерите отказват промяна на
// редовната му цена, валутата, съдържанието и наличността (неактивен →
// активен), както и създаването на нов обхванат продукт. Тук е единственото
// място, което знае маркера на грешката — store-овете на каталога (жълтици,
// пакети, настройки за VIP) само го превеждат в { ok: false }.

export const CATALOG_LOCKED_MARKER = 'shop_promotion_catalog_locked'

export const CATALOG_LOCKED_MESSAGE =
  'Този продукт участва в активна промоция. Цената, съдържанието и наличността му не могат да се променят, докато промоцията е активна — прекратете я първо.'

export type CatalogLockedFailure = { ok: false; message: string; code: 'catalog_locked' }

export function isCatalogLockedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes(CATALOG_LOCKED_MARKER)
}

export function catalogLockedFailure(): CatalogLockedFailure {
  return { ok: false, message: CATALOG_LOCKED_MESSAGE, code: 'catalog_locked' }
}
