#!/usr/bin/env node
// Генерира еднократната защитена миграция с ДОКАЗАНАТА ценова история от
// proven-history.json (изход на price-history-proof.mjs evaluate).
//
//   node generate-proven-history-migration.mjs --evidence=<proven-history.json> --out=<migration.sql>
//        [--categories=coins,bundle] [--levels=PROVEN]
//
// Детерминиран: същият вход → същият файл (няма време на генериране). Миграцията в
// server/database/migrations е точно изходът на тази команда над записаното в
// docs/shop-price-history-evidence/ доказателство (проверява се от
// check-proven-history-migration.mts).
//
// Какво попада в миграцията:
//   * само продукти с ниво от --levels (по подразбиране PROVEN) в --categories;
//   * за всеки продукт — сегментите, които покриват или следват началото на прозореца на
//     доказателството (последният сегмент с writtenAt ≤ windowStart и всички след него);
//   * по един ред `regular_change` с РЕАЛНИЯ момент на записа (updated_at от снимката),
//     реалната цена и съдържание; evidence блок в content_json;
//   * ЗАЩИТА: редът се вмъква само ако продуктът в момента на deploy е точно в доказаното
//     ТЕКУЩО състояние (цена, съдържание, валута, статус И updated_at); иначе не се вмъква нищо.
import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'

const sq = (value) => `'${String(value).replace(/'/g, "''")}'`
const toSqliteTime = (iso) => iso.slice(0, 19).replace('T', ' ')
const num = (value) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Невалидно число: ${value}`)
  return String(value)
}

function guardSql(product) {
  const c = product.current
  const [category, productId] = [product.key.split('/')[0], product.key.slice(product.key.indexOf('/') + 1)]
  if (category === 'coins') {
    return `EXISTS (SELECT 1 FROM coin_packages WHERE package_id = ${sq(productId)} AND price_cents = ${num(c.priceCents)} AND currency = ${sq(c.currency)} AND yellow_coins_amount = ${num(c.coins)} AND status = 'active' AND updated_at = ${sq(toSqliteTime(c.updatedAt))})`
  }
  if (category === 'bundle') {
    return `EXISTS (SELECT 1 FROM shop_bundle_packages WHERE package_id = ${sq(productId)} AND price_cents = ${num(c.priceCents)} AND currency = ${sq(c.currency)} AND yellow_coins_amount = ${num(c.coins)} AND vip_days = ${num(c.vipDays)} AND status = 'active' AND updated_at = ${sq(toSqliteTime(c.updatedAt))})`
  }
  throw new Error(`Категория без защита: ${category} (VIP не се въвежда без потвърдена история)`)
}

export function selectRows(evidence, { levels = ['PROVEN'], categories = ['coins', 'bundle'] } = {}) {
  const windowStart = Date.parse(evidence.windowStart)
  const rows = []
  const skipped = []
  for (const product of evidence.products) {
    const category = product.key.split('/')[0]
    if (!categories.includes(category)) { skipped.push({ key: product.key, reason: `категория ${category} не е включена` }); continue }
    if (!levels.includes(product.level)) { skipped.push({ key: product.key, reason: `ниво ${product.level}` }); continue }
    if (product.contentChangedAt !== null) { skipped.push({ key: product.key, reason: 'смяна на съдържание в прозореца' }); continue }
    const startIndex = product.segments.findLastIndex((s) => Date.parse(s.writtenAt) <= windowStart)
    if (startIndex < 0) { skipped.push({ key: product.key, reason: 'няма сегмент, обхващащ началото на прозореца' }); continue }
    const last = product.segments.at(-1)
    if (last.priceCents !== product.current.priceCents || last.coins !== product.current.coins || last.vipDays !== product.current.vipDays || last.writtenAt !== product.current.updatedAt) {
      skipped.push({ key: product.key, reason: 'последният сегмент не съвпада с текущото състояние' }); continue
    }
    for (const segment of product.segments.slice(startIndex)) rows.push({ product, segment })
  }
  rows.sort((a, b) => a.product.key.localeCompare(b.product.key) || a.segment.writtenAt.localeCompare(b.segment.writtenAt))
  return { rows, skipped }
}

export function generateMigrationSql(evidence, evidenceFileName, options = {}) {
  const { rows, skipped } = selectRows(evidence, options)
  const archiveByName = new Map(evidence.archives.map((a) => [a.name, a]))
  const lines = []
  lines.push(`-- 20261221_001: Еднократно въвеждане на ДОКАЗАНАТА ценова история („Празнични оферти“).`)
  lines.push(`--`)
  lines.push(`-- Защо: сравнителна цена (зачертана цена и процент) се показва само при потвърдена 30-дневна`)
  lines.push(`-- история на продукта. Историята на цените започва от миграция 20261217_001, затова без това`)
  lines.push(`-- въвеждане първите 30 дни след deploy нямат потвърдена история. Тук се записват САМО факти,`)
  lines.push(`-- доказани от реални архивни снимки на production базата (виж docs/shop-price-history-evidence/`)
  lines.push(`-- и scripts/shop-price-evidence/ARCHIVE-PROOF.md); нищо не е изведено от липса на покупки,`)
  lines.push(`-- интерполирано или попълнено с предположения.`)
  lines.push(`--`)
  lines.push(`-- Доказателство: ${evidenceFileName}`)
  lines.push(`--   текущо състояние прочетено на ${evidence.evidenceUntil}; прозорец на проверката от ${evidence.windowStart}`)
  lines.push(`--   (кампания ${evidence.campaignStart}); допускане: всеки запис в реда на продукта вдига updated_at.`)
  lines.push(`--   Ползвани архиви (SHA-256 на архива, проверен при теглене):`)
  for (const archive of evidence.archives) lines.push(`--     ${archive.name}  stamp=${archive.stamp}  sha256=${archive.sha256}`)
  lines.push(`--`)
  lines.push(`-- Въвеждат се: ${rows.length} реда за ${new Set(rows.map((r) => r.product.key)).size} продукта (по един ред \`regular_change\` с реалния момент на записа).`)
  lines.push(`-- НЕ се въвеждат (недоказано / извън решението): ${skipped.map((s) => `${s.key} [${s.reason}]`).join('; ') || '—'}.`)
  lines.push(`--`)
  lines.push(`-- ЗАЩИТА: ред се вмъква само ако към момента на deploy продуктът е точно в доказаното ТЕКУЩО`)
  lines.push(`-- състояние (цена, съдържание, валута, статус и updated_at). Иначе — нищо (безопасно: няма`)
  lines.push(`-- сравнителна цена за този продукт). Идемпотентна е (NOT EXISTS) и не пипа каталога, цените,`)
  lines.push(`-- тригерите за бъдещо проследяване, нито плащанията. Сървърната проверка на 30-дневния`)
  lines.push(`-- прозорец остава непроменена: сравнение има само ако записът е на/преди началото на прозореца`)
  lines.push(`-- на конкретната кампания и няма смяна на съдържание в него.`)
  lines.push(``)
  for (const { product, segment } of rows) {
    const category = product.key.split('/')[0]
    const productId = product.key.slice(product.key.indexOf('/') + 1)
    const recordedAt = segment.writtenAt
    const observed = segment.observedIn.map((label) => {
      const archive = archiveByName.get(label)
      return archive === undefined ? label : `${label}@sha256:${archive.sha256}`
    })
    const content = JSON.stringify({
      title: product.title,
      coins: segment.coins,
      vipDays: segment.vipDays,
      evidence: {
        source: 'pikabg-db-archive-proof',
        method: 'updated_at-chain',
        provenFrom: segment.writtenAt,
        provenUntil: segment.provenUntil,
        observedIn: observed,
      },
    })
    lines.push(`-- ${product.key} — ${product.title}: ${segment.priceCents} ц. от ${recordedAt}`)
    lines.push(`INSERT INTO shop_price_history (`)
    lines.push(`  category, product_id, event_kind, regular_price_cents, sale_price_cents,`)
    lines.push(`  currency, content_json, is_available, promotion_id, recorded_at`)
    lines.push(`)`)
    lines.push(`SELECT ${sq(category)}, ${sq(productId)}, 'regular_change', ${num(segment.priceCents)}, NULL,`)
    lines.push(`  ${sq(product.current.currency)}, ${sq(content)}, 1, NULL, ${sq(recordedAt.replace(/\.\d+Z$/, '.000Z'))}`)
    lines.push(`WHERE ${guardSql(product)}`)
    lines.push(`  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = ${sq(category)} AND product_id = ${sq(productId)} AND recorded_at = ${sq(recordedAt.replace(/\.\d+Z$/, '.000Z'))});`)
    lines.push(``)
  }
  return lines.join('\n')
}

function main() {
  const options = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => { const i = a.indexOf('='); return [a.slice(2, i < 0 ? undefined : i), i < 0 ? true : a.slice(i + 1)] }))
  if (typeof options.evidence !== 'string' || typeof options.out !== 'string') {
    console.error('Употреба: node generate-proven-history-migration.mjs --evidence=<proven-history.json> --out=<migration.sql> [--categories=coins,bundle] [--levels=PROVEN]')
    process.exit(2)
  }
  const evidence = JSON.parse(readFileSync(options.evidence, 'utf8'))
  const sql = generateMigrationSql(evidence, basename(options.evidence), {
    categories: typeof options.categories === 'string' ? options.categories.split(',') : undefined,
    levels: typeof options.levels === 'string' ? options.levels.split(',') : undefined,
  })
  writeFileSync(options.out, sql)
  console.error(`Записано: ${options.out}`)
}

if (basename(process.argv[1] ?? '') === 'generate-proven-history-migration.mjs') main()
