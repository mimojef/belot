#!/usr/bin/env node
// Генерира миграция 20261221_002 — АТЕСТИРАНА история (след одобрение на собственика, 2026-12-20):
//   1) Черен петък 2026 (само жълтици): ред `regular_change` на РЕАЛНИЯ момент на бонуса (от архивна
//      снимка) с бонус съдържанието и маркер temporaryBonus (само за това историческо доказателство);
//   2) VIP: атестирана начална стойност в НОВА таблица shop_price_attestations — това е твърдение на
//      собственика „състоянието е държано поне от <дата>“, а НЕ запис на промяна и НЕ е ред в
//      shop_price_history с измислена дата на запис.
//
//   node generate-attested-history-migration.mjs --evidence=<proven-history.json> --out=<migration.sql>
// Детерминиран: същият вход → същият файл. Не променя вече приложена миграция.
import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'

export const BONUS_ID = 'owner-attested-black-friday-2026'
export const ATTESTED_AT = '2026-12-20'
export const ATTESTED_SINCE = '2026-06-20T00:00:00.000Z' // „повече от 6 месеца“ към 20.12 → най-много 6 месеца назад
export const STATEMENT =
  'Собственикът потвърждава (20.12.2026), че номиналните цени на продуктите не са променяни повече от 6 месеца и че на Черния петък ' +
  'количеството жълтици е временно увеличено (+50%, 20–23.11.2026), а цените не са намалявани.'

const sq = (value) => `'${String(value).replace(/'/g, "''")}'`
const toSqliteTime = (iso) => iso.slice(0, 19).replace('T', ' ')
const num = (value) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Невалидно число: ${value}`)
  return String(value)
}
const idOf = (key) => key.slice(key.indexOf('/') + 1)

function coinGuard(product) {
  const c = product.current
  return `EXISTS (SELECT 1 FROM coin_packages WHERE package_id = ${sq(idOf(product.key))} AND price_cents = ${num(c.priceCents)} AND currency = ${sq(c.currency)} AND yellow_coins_amount = ${num(c.coins)} AND status = 'active' AND updated_at = ${sq(toSqliteTime(c.updatedAt))})`
}

function vipGuard(product) {
  const c = product.current
  const settingKey = `vip_price_${idOf(product.key).slice(4)}_days_cents`
  return `EXISTS (SELECT 1 FROM admin_settings WHERE setting_key = ${sq(settingKey)} AND setting_value = ${sq(String(c.priceCents))} AND updated_at = ${sq(toSqliteTime(c.updatedAt))})`
}

export function selectBonusRows(evidence) {
  const rows = []
  for (const product of evidence.products) {
    if (!product.key.startsWith('coins/') || product.level !== 'PROVEN') continue
    const [bonus, normal] = product.segments
    // Само ако доказателството показва точно бонус сегмент (повече жълтици, същата цена) → нормален сегмент = сегашното състояние.
    if (product.segments.length !== 2 || bonus.priceCents !== normal.priceCents || bonus.coins <= normal.coins || bonus.vipDays !== 0
      || normal.writtenAt !== product.current.updatedAt || normal.coins !== product.current.coins || normal.priceCents !== product.current.priceCents) {
      throw new Error(`${product.key}: сегментите не са „бонус → нормално“ със същата цена`)
    }
    rows.push({ product, bonus })
  }
  return rows.sort((a, b) => a.product.key.localeCompare(b.product.key))
}

export function selectVipAttestations(evidence) {
  const out = []
  for (const product of evidence.products) {
    if (!product.key.startsWith('vip/')) continue
    const prices = new Set(product.segments.map((s) => s.priceCents))
    // Атестира се само стойност, която е еднаква във ВСИЧКИ архивни наблюдения и е равна на текущата.
    if (prices.size !== 1 || !prices.has(product.current.priceCents)) throw new Error(`${product.key}: цената не е еднаква във всички наблюдения`)
    out.push(product)
  }
  return out.sort((a, b) => a.key.localeCompare(b.key))
}

export function generateAttestedMigrationSql(evidence, evidenceFileName) {
  const bonusRows = selectBonusRows(evidence)
  const vip = selectVipAttestations(evidence)
  const archiveByName = new Map(evidence.archives.map((a) => [a.name, a]))
  const L = []
  L.push(`-- 20261221_002: Атестирана история за коледната кампания — Черен петък 2026 (жълтици) и VIP.`)
  L.push(`--`)
  L.push(`-- Следва 20261221_001 (доказана история, вече приложена; не се променя). Тук:`)
  L.push(`--   (1) ЖЪЛТИЦИ: реален ред \`regular_change\` в момента, в който архивната снимка показва бонуса (20.11.2026),`)
  L.push(`--       със съдържанието на бонуса и маркер temporaryBonus.id='${BONUS_ID}'. Историческо изключение`)
  L.push(`--       САМО за края на този бонус (виж shopPromotionStore.isHistoricalBonusEnd): цената е същата, жълтиците`)
  L.push(`--       само се връщат назад. Всяка друга промяна на цена или съдържание си остава блокираща.`)
  L.push(`--   (2) VIP: АТЕСТАЦИЯ в нова таблица shop_price_attestations — твърдение на собственика „това състояние е`)
  L.push(`--       държано поне от ${ATTESTED_SINCE.slice(0, 10)}“. Това НЕ е запис на промяна на цена и не е ред в shop_price_history;`)
  L.push(`--       датата не е дата на реален запис. Ползва се само като начално състояние, когато историята няма запис`)
  L.push(`--       на/преди началото на прозореца и атестираното състояние съвпада с първия записан ред.`)
  L.push(`--`)
  L.push(`-- Атестация: ${STATEMENT}`)
  L.push(`-- Доказателство: ${evidenceFileName}; архиви (SHA-256, проверен при теглене):`)
  for (const archive of evidence.archives) L.push(`--     ${archive.name}  stamp=${archive.stamp}  sha256=${archive.sha256}`)
  L.push(`-- VIP: една и съща цена в архивните наблюдения (22.11, 11.12, 13.12) и в текущата база; четирите записа на настройката`)
  L.push(`-- (22.11, 11.12 ×2, 13.12) са повторно записване на същата стойност, не промяна на цената.`)
  L.push(`--`)
  L.push(`-- ЗАЩИТА: всеки ред се вмъква само ако продуктът е в доказаното ТЕКУЩО състояние (цена, съдържание, статус и`)
  L.push(`-- updated_at). Идемпотентна; не променя каталога, цените, тригерите за бъдещо проследяване и плащанията.`)
  L.push(``)
  L.push(`CREATE TABLE IF NOT EXISTS shop_price_attestations (`)
  L.push(`  attestation_id TEXT PRIMARY KEY,`)
  L.push(`  category TEXT NOT NULL CHECK (category IN ('coins', 'vip', 'bundle')),`)
  L.push(`  product_id TEXT NOT NULL CHECK (length(product_id) BETWEEN 1 AND 96),`)
  L.push(`  -- „Състоянието е държано поне от“ — твърдение на собственика, НЕ дата на запис на промяна.`)
  L.push(`  attested_since TEXT NOT NULL,`)
  L.push(`  attested_at TEXT NOT NULL,`)
  L.push(`  attested_by TEXT NOT NULL,`)
  L.push(`  regular_price_cents INTEGER NOT NULL CHECK (regular_price_cents > 0),`)
  L.push(`  currency TEXT NOT NULL,`)
  L.push(`  coins INTEGER NOT NULL CHECK (coins >= 0),`)
  L.push(`  vip_days INTEGER NOT NULL CHECK (vip_days >= 0),`)
  L.push(`  statement TEXT NOT NULL,`)
  L.push(`  corroboration TEXT NOT NULL,`)
  L.push(`  UNIQUE (category, product_id, attested_since)`)
  L.push(`);`)
  L.push(``)
  L.push(`CREATE TRIGGER IF NOT EXISTS trg_shop_price_attestations_immutable_update`)
  L.push(`BEFORE UPDATE ON shop_price_attestations`)
  L.push(`BEGIN`)
  L.push(`  SELECT RAISE(ABORT, 'shop_price_attestations_immutable');`)
  L.push(`END;`)
  L.push(``)
  L.push(`CREATE TRIGGER IF NOT EXISTS trg_shop_price_attestations_immutable_delete`)
  L.push(`BEFORE DELETE ON shop_price_attestations`)
  L.push(`BEGIN`)
  L.push(`  SELECT RAISE(ABORT, 'shop_price_attestations_immutable');`)
  L.push(`END;`)
  L.push(``)

  for (const { product, bonus } of bonusRows) {
    const recordedAt = bonus.writtenAt.replace(/\.\d+Z$/, '.000Z')
    const content = JSON.stringify({
      title: product.title,
      coins: bonus.coins,
      vipDays: 0,
      temporaryBonus: { id: BONUS_ID },
      evidence: {
        source: 'pikabg-db-archive-proof',
        method: 'updated_at-chain',
        provenFrom: bonus.writtenAt,
        provenUntil: bonus.provenUntil,
        observedIn: bonus.observedIn.map((label) => (archiveByName.has(label) ? `${label}@sha256:${archiveByName.get(label).sha256}` : label)),
        attestation: { by: 'owner', at: ATTESTED_AT, covers: 'цената е непроменена между последната снимка и края на бонуса (23.11.2026)' },
      },
    })
    L.push(`-- ${product.key} — ${product.title}: Черен петък, ${bonus.coins} жълтици за ${bonus.priceCents} ц. от ${recordedAt}`)
    L.push(`INSERT INTO shop_price_history (`)
    L.push(`  category, product_id, event_kind, regular_price_cents, sale_price_cents,`)
    L.push(`  currency, content_json, is_available, promotion_id, recorded_at`)
    L.push(`)`)
    L.push(`SELECT 'coins', ${sq(idOf(product.key))}, 'regular_change', ${num(bonus.priceCents)}, NULL,`)
    L.push(`  ${sq(product.current.currency)}, ${sq(content)}, 1, NULL, ${sq(recordedAt)}`)
    L.push(`WHERE ${coinGuard(product)}`)
    L.push(`  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = ${sq(idOf(product.key))} AND recorded_at = ${sq(recordedAt)});`)
    L.push(``)
  }

  for (const product of vip) {
    const id = idOf(product.key)
    L.push(`-- ${product.key} — ${product.title}: атестирано състояние ${product.current.priceCents} ц. / ${product.current.vipDays} дни, държано поне от ${ATTESTED_SINCE.slice(0, 10)}`)
    L.push(`INSERT INTO shop_price_attestations (`)
    L.push(`  attestation_id, category, product_id, attested_since, attested_at, attested_by,`)
    L.push(`  regular_price_cents, currency, coins, vip_days, statement, corroboration`)
    L.push(`)`)
    L.push(`SELECT ${sq(`owner-${ATTESTED_AT}/vip/${id}`)}, 'vip', ${sq(id)}, ${sq(ATTESTED_SINCE)}, ${sq(ATTESTED_AT)}, 'owner',`)
    L.push(`  ${num(product.current.priceCents)}, ${sq(product.current.currency)}, 0, ${num(product.current.vipDays)},`)
    L.push(`  ${sq(STATEMENT)},`)
    L.push(`  ${sq(`Същата цена ${product.current.priceCents} ц. в ${product.segments.length} наблюдавани състояния (архивни снимки ${evidence.archives.map((a) => a.stamp.slice(0, 10)).join(', ')} и текущата база); записите на настройката на ${product.segments.map((s) => s.writtenAt.slice(0, 16)).join(', ')} не променят цената.`)}`)
    L.push(`WHERE ${vipGuard(product)}`)
    L.push(`  AND NOT EXISTS (SELECT 1 FROM shop_price_attestations WHERE category = 'vip' AND product_id = ${sq(id)} AND attested_since = ${sq(ATTESTED_SINCE)});`)
    L.push(``)
  }
  return L.join('\n')
}

function main() {
  const options = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => { const i = a.indexOf('='); return [a.slice(2, i < 0 ? undefined : i), i < 0 ? true : a.slice(i + 1)] }))
  if (typeof options.evidence !== 'string' || typeof options.out !== 'string') {
    console.error('Употреба: node generate-attested-history-migration.mjs --evidence=<proven-history.json> --out=<migration.sql>')
    process.exit(2)
  }
  const evidence = JSON.parse(readFileSync(options.evidence, 'utf8'))
  writeFileSync(options.out, generateAttestedMigrationSql(evidence, basename(options.evidence)))
  console.error(`Записано: ${options.out}`)
}

if (basename(process.argv[1] ?? '') === 'generate-attested-history-migration.mjs') main()
