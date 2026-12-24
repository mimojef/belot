#!/usr/bin/env node
// Целева проверка на ценовата история на 21-те продукта по архивните backup-и.
// САМО ЗА ЧЕТЕНЕ: никога не пише в production базата. Нужен е Node 22+.
//
//   probe     <db> [--stamp=ISO|now] [--label=..] [--sha256=..] [--expected-sha256=..] [--out=file]
//             Чете 21-те продукта (цена, жълтици, VIP дни, статус, updated_at) от база/снимка.
//   plan      --current=current.json --campaign-start=ISO [--remote=..] [--listing=file]
//             Избира МИНИМАЛНИЯ брой архивни снимки по реалните срокове за съхранение
//             (≤24 ч всички; 24 ч–14 д по една на 6 ч; 14–90 д по една на ден) и печата командите.
//   evaluate  --current=current.json --probes=dir --campaign-start=ISO [--max-gap-hours=6] [--out=file]
//             Прилага правилата за доказателство и изготвя proven-history.json.
//
// Правилата за доказателство са описани в ARCHIVE-PROOF.md. Накратко: всяка запис на ред
// в магазина вдига updated_at (проверено по кода), затова наблюдение „цена P, updated_at U“
// доказва, че P е в сила от U до момента на наблюдението. Архивните снимки (а) дават състоянието
// ПРЕДИ последната промяна, (б) проверяват допускането на реални данни: ако две снимки са с
// еднакъв updated_at, но различна стойност — допускането се срива и продуктът е НЕДОКАЗАН.
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const WINDOW_DAYS = 30
const ARCHIVE_NAME = /^belot-v2-(\d{8}T\d{6}Z)\.sqlite\.zst$/

function parseArgs(argv) {
  const positional = []
  const options = {}
  for (const arg of argv) {
    if (!arg.startsWith('--')) { positional.push(arg); continue }
    const eq = arg.indexOf('=')
    if (eq < 0) options[arg.slice(2)] = true
    else options[arg.slice(2, eq)] = arg.slice(eq + 1)
  }
  return { positional, options }
}

export function stampToIso(stamp) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(stamp)
  if (m === null) throw new Error(`Невалиден stamp: ${stamp}`)
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z`
}

function sqliteToIso(value) {
  if (value === null || value === undefined) return null
  return new Date(`${String(value).replace(' ', 'T')}Z`).toISOString()
}

// ─── probe ───────────────────────────────────────────────────────────────────

const PRODUCTS_SQL = `
WITH vip(product_id, setting_key, days, code_default_cents) AS (
  VALUES ('vip_30', 'vip_price_30_days_cents', 30, 789),
         ('vip_180', 'vip_price_180_days_cents', 180, 3989),
         ('vip_365', 'vip_price_365_days_cents', 365, 6989)
)
SELECT 'coins' AS category, package_id AS product_id, title, price_cents, currency,
       yellow_coins_amount AS coins, 0 AS vip_days, status, updated_at
  FROM coin_packages
UNION ALL
SELECT 'bundle', package_id, title, price_cents, currency, yellow_coins_amount, vip_days, status, updated_at
  FROM shop_bundle_packages
UNION ALL
SELECT 'vip', v.product_id, 'VIP ' || v.days || ' дни', COALESCE(CAST(s.setting_value AS INTEGER), v.code_default_cents),
       'EUR', 0, v.days, CASE WHEN s.setting_key IS NULL THEN 'default-in-code' ELSE 'active' END, s.updated_at
  FROM vip v LEFT JOIN admin_settings s ON s.setting_key = v.setting_key`

export function probeDatabase(dbPath, { stamp, label, sha256, expectedSha256 }) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  db.exec('PRAGMA query_only = ON;')
  const rows = db.prepare(PRODUCTS_SQL).all()
  db.close()
  const stampIso = stamp === undefined || stamp === 'now' ? new Date().toISOString() : stamp
  return {
    version: 1,
    kind: 'price-probe',
    label: label ?? dbPath,
    // Най-ранният възможен момент на снимката (началото на backup-а). Реалният е малко по-късен —
    // всички проверки ползват консервативно този момент.
    stamp: stampIso,
    archive: sha256 === undefined ? null : { sha256, expectedSha256: expectedSha256 ?? null, match: expectedSha256 === undefined ? null : expectedSha256 === sha256 },
    products: rows.map((row) => ({
      key: `${row.category}/${row.product_id}`,
      category: row.category,
      productId: row.product_id,
      title: row.title,
      priceCents: row.price_cents,
      currency: row.currency,
      coins: row.coins,
      vipDays: row.vip_days,
      status: row.status,
      updatedAt: sqliteToIso(row.updated_at),
    })),
  }
}

// ─── evaluate ────────────────────────────────────────────────────────────────

const valueKey = (p) => `${p.priceCents}|${p.coins}|${p.vipDays}|${p.currency}|${p.status}`
const contentKey = (p) => `${p.coins}|${p.vipDays}|${p.currency}`

/**
 * Сегменти от наблюденията на един продукт. Наблюдение = (момент t, стойност, updated_at U).
 * Всеки запис вдига updated_at, затова стойността е в сила от U до t. Две наблюдения с еднакво
 * U са „запечатани“ (между тях няма запис). Различно U = между двете има ≥ 1 запис; последният
 * е в U2, а състоянието в (t1, U2) е НЕНАБЛЮДАВАНО (дупка).
 */
export function buildSegments(observations) {
  const segments = []
  const problems = []
  for (const obs of observations) {
    const last = segments.at(-1)
    const t = Date.parse(obs.t)
    const u = Date.parse(obs.updatedAt)
    if (last !== undefined && last.u === u) {
      if (valueKey(last.value) !== valueKey(obs.value)) {
        problems.push(`противоречие: еднакъв updated_at ${obs.updatedAt}, но различна стойност (${last.value.priceCents}→${obs.value.priceCents}) между ${new Date(last.end).toISOString()} и ${obs.t}`)
        continue
      }
      last.end = Math.max(last.end, t)
      last.observedIn.push(obs.label)
      continue
    }
    if (last !== undefined && u <= last.end - 1000) {
      problems.push(`противоречие: запис на ${obs.updatedAt} предхожда по-ранна снимка (${new Date(last.end).toISOString()}), която не го отразява`)
      continue
    }
    segments.push({
      u,
      end: t,
      value: obs.value,
      observedIn: [obs.label],
      gapBefore: last === undefined ? null : { from: last.end, to: u },
    })
  }
  return { segments, problems }
}

function holesIn(segments, windowStart, windowEnd) {
  const holes = []
  let cursor = windowStart
  for (const seg of segments) {
    if (seg.end <= cursor) continue
    if (seg.u > cursor) holes.push({ from: cursor, to: Math.min(seg.u, windowEnd), kind: seg.gapBefore === null ? 'before_first_observation' : 'between_observations' })
    cursor = Math.max(cursor, seg.end)
    if (cursor >= windowEnd) break
  }
  if (cursor < windowEnd) holes.push({ from: cursor, to: windowEnd, kind: 'after_last_observation' })
  return holes
}

export function evaluateProduct(productKey, observations, { windowStart, windowEnd, maxGapMs }) {
  const { segments, problems } = buildSegments(observations)
  const holes = holesIn(segments, windowStart, windowEnd).filter((h) => h.to > h.from)

  let contentChangedAt = null
  for (let i = 1; i < segments.length; i += 1) {
    if (segments[i].u > windowStart && contentKey(segments[i].value) !== contentKey(segments[i - 1].value)) contentChangedAt = segments[i].u
  }

  const inWindow = segments.filter((seg) => seg.end >= windowStart)
  const lowestPriceInWindow = inWindow.length === 0 ? null : Math.min(...inWindow.map((seg) => seg.value.priceCents))

  let level
  if (problems.length > 0) level = 'CONTRADICTION'
  else if (holes.length === 0) level = 'PROVEN'
  else if (holes.every((h) => h.kind === 'between_observations' && h.to - h.from <= maxGapMs)) level = 'PROVEN_BOUNDED_GAP'
  else level = 'UNPROVEN'

  // Най-ранният старт на кампания, при който прозорецът е изцяло доказан.
  const gapEnds = segments.filter((s) => s.gapBefore !== null).map((s) => s.u)
  const bigGapEnds = segments.filter((s) => s.gapBefore !== null && s.u - s.gapBefore.from > maxGapMs).map((s) => s.u)
  const first = segments[0]?.u ?? null
  const common = [first, contentChangedAt === null ? null : contentChangedAt].filter((v) => v !== null)
  const strictFrom = Math.max(...common, ...gapEnds, 0)
  const boundedFrom = Math.max(...common, ...bigGapEnds, 0)

  return {
    key: productKey,
    level,
    serverWouldConfirm: (level === 'PROVEN' || level === 'PROVEN_BOUNDED_GAP') && contentChangedAt === null,
    problems,
    holes: holes.map((h) => ({ from: new Date(h.from).toISOString(), to: new Date(h.to).toISOString(), kind: h.kind, hours: Number(((h.to - h.from) / HOUR).toFixed(2)) })),
    contentChangedAt: contentChangedAt === null ? null : new Date(contentChangedAt).toISOString(),
    lowestPriceInWindowCents: lowestPriceInWindow,
    earliestStartStrict: strictFrom === 0 ? null : new Date(strictFrom + WINDOW_DAYS * DAY).toISOString(),
    earliestStartWithBoundedGaps: boundedFrom === 0 ? null : new Date(boundedFrom + WINDOW_DAYS * DAY).toISOString(),
    segments: segments.map((seg) => ({
      writtenAt: new Date(seg.u).toISOString(),
      provenUntil: new Date(seg.end).toISOString(),
      priceCents: seg.value.priceCents,
      coins: seg.value.coins,
      vipDays: seg.value.vipDays,
      status: seg.value.status,
      observedIn: seg.observedIn,
      unobservedGapBeforeHours: seg.gapBefore === null ? null : Number(((seg.u - seg.gapBefore.from) / HOUR).toFixed(2)),
    })),
  }
}

export function evaluate({ current, probes, campaignStart, maxGapHours = 6 }) {
  const windowEnd = Date.parse(current.stamp)
  const windowStart = Date.parse(campaignStart) - WINDOW_DAYS * DAY
  const maxGapMs = maxGapHours * HOUR
  const ordered = [...probes].sort((a, b) => Date.parse(a.stamp) - Date.parse(b.stamp))

  const results = []
  for (const product of current.products) {
    if (product.status !== 'active' && product.status !== 'default-in-code') continue
    const observations = []
    for (const snapshot of [...ordered, current]) {
      const found = snapshot.products.find((p) => p.key === product.key)
      if (found === undefined || found.updatedAt === null) continue
      observations.push({ t: snapshot.stamp, updatedAt: found.updatedAt, value: found, label: snapshot === current ? 'current' : snapshot.label })
    }
    if (product.updatedAt === null) {
      results.push({ key: product.key, level: 'UNPROVEN', serverWouldConfirm: false, problems: ['няма updated_at (стойност по подразбиране от кода)'], holes: [], segments: [], contentChangedAt: null, lowestPriceInWindowCents: null, earliestStartStrict: null, earliestStartWithBoundedGaps: null })
      continue
    }
    const evaluated = evaluateProduct(product.key, observations, { windowStart, windowEnd, maxGapMs })
    results.push({
      ...evaluated,
      title: product.title,
      current: { priceCents: product.priceCents, coins: product.coins, vipDays: product.vipDays, currency: product.currency, updatedAt: product.updatedAt },
    })
  }

  const archives = ordered.filter((p) => p.archive !== null).map((p) => ({ name: p.label, stamp: p.stamp, sha256: p.archive.sha256, sha256Matches: p.archive.match }))
  const summary = {
    products: results.length,
    proven: results.filter((r) => r.level === 'PROVEN').length,
    provenBoundedGap: results.filter((r) => r.level === 'PROVEN_BOUNDED_GAP').length,
    unproven: results.filter((r) => r.level === 'UNPROVEN').length,
    contradictions: results.filter((r) => r.level === 'CONTRADICTION').length,
    serverWouldConfirm: results.filter((r) => r.serverWouldConfirm).length,
    contentChangedInWindow: results.filter((r) => r.contentChangedAt !== null).length,
  }
  return {
    version: 1,
    kind: 'proven-price-history',
    generatedAt: new Date().toISOString(),
    campaignStart: new Date(Date.parse(campaignStart)).toISOString(),
    windowStart: new Date(windowStart).toISOString(),
    evidenceUntil: current.stamp,
    maxGapHours,
    archives,
    summary,
    products: results,
  }
}

// ─── plan ────────────────────────────────────────────────────────────────────

/** Само чистата част: от списък „YYYY-MM-DD/belot-v2-…zst“ избира снимките. */
export function selectSnapshots({ listing, current, campaignStart, now }) {
  const windowStart = Date.parse(campaignStart) - WINDOW_DAYS * DAY
  const snapshots = listing
    .map((entry) => {
      const name = entry.path.split('/').pop()
      const m = ARCHIVE_NAME.exec(name)
      return m === null ? null : { ...entry, name, stampMs: Date.parse(stampToIso(m[1])), stamp: stampToIso(m[1]) }
    })
    .filter((s) => s !== null)
    .sort((a, b) => a.stampMs - b.stampMs)

  const newestBefore = (ms) => [...snapshots].reverse().find((s) => s.stampMs < ms) ?? null
  const oldestAtOrAfter = (ms) => snapshots.find((s) => s.stampMs >= ms) ?? null
  const picks = new Map()
  const add = (snapshot, role, mandatory, reason) => {
    if (snapshot === null) return
    const existing = picks.get(snapshot.path)
    if (existing === undefined) picks.set(snapshot.path, { ...snapshot, roles: [role], mandatory, reasons: [reason] })
    else { existing.roles.push(role); existing.mandatory ||= mandatory; existing.reasons.push(reason) }
  }

  // 1) Котва: най-новата снимка ПРЕДИ началото на прозореца.
  add(newestBefore(windowStart), 'anchor_before_window', true, 'състояние към/преди началото на 30-дневния прозорец')
  // 2) За всеки различен момент на последна промяна U в прозореца или малко преди него:
  //    снимка ПРЕДИ промяната (състоянието преди нея) — задължителна, и СЛЕД нея — само за проверка.
  const changes = new Map()
  for (const p of current.products) {
    if (p.updatedAt === null || (p.status !== 'active' && p.status !== 'default-in-code')) continue
    const u = Date.parse(p.updatedAt)
    if (u < Date.parse(current.stamp) - 90 * DAY) continue
    if (!changes.has(p.updatedAt)) changes.set(p.updatedAt, [])
    changes.get(p.updatedAt).push(p.key)
  }
  for (const [updatedAt, keys] of changes) {
    const u = Date.parse(updatedAt)
    // Промяна преди котвата: самата котва вече е СЛЕД нея (запечатано наблюдение) — не са нужни други снимки.
    const anchor = newestBefore(windowStart)
    if (anchor !== null && u < anchor.stampMs) continue
    const label = `${keys.length} прод. (${keys[0]}…) последна промяна ${updatedAt}`
    add(newestBefore(u), 'before_change', u > windowStart, `състояние ПРЕДИ промяната: ${label}`)
    add(oldestAtOrAfter(u), 'after_change', false, `проверка СЛЕД промяната: ${label}`)
  }
  return { windowStart: new Date(windowStart).toISOString(), picks: [...picks.values()].sort((a, b) => a.stampMs - b.stampMs), changes: [...changes.entries()].map(([updatedAt, keys]) => ({ updatedAt, products: keys.length })) }
}

function daysNeeded(current, campaignStart) {
  const windowStart = Date.parse(campaignStart) - WINDOW_DAYS * DAY
  const days = new Set()
  const addAround = (ms) => { for (const d of [-1, 0, 1]) days.add(new Date(ms + d * DAY).toISOString().slice(0, 10)) }
  addAround(windowStart)
  for (const p of current.products) if (p.updatedAt !== null) addAround(Date.parse(p.updatedAt))
  return [...days].sort()
}

function listRemote(remote, days) {
  const listing = []
  for (const day of days) {
    let out = ''
    try {
      out = execFileSync('rclone', ['lsl', `${remote}/${day}/`, '--include', 'belot-v2-*.sqlite.zst'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    } catch { continue }
    for (const line of out.split('\n')) {
      const m = /^\s*(\d+)\s+\S+\s+\S+\s+(\S+)$/.exec(line)
      if (m !== null) listing.push({ path: `${day}/${m[2]}`, bytes: Number(m[1]) })
    }
  }
  return listing
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function fmt(iso) { return iso === null || iso === undefined ? '—' : iso.replace('T', ' ').replace(/\.000Z$/, 'Z') }

function main() {
  const { positional, options } = parseArgs(process.argv.slice(2))
  const [command, ...rest] = positional
  if (command === 'probe') {
    const [dbPath] = rest
    if (dbPath === undefined) throw new Error('Употреба: probe <db> [--stamp=ISO|now] [--out=file]')
    const result = probeDatabase(dbPath, { stamp: options.stamp, label: options.label, sha256: options.sha256, expectedSha256: options['expected-sha256'] })
    const text = JSON.stringify(result, null, 2)
    if (typeof options.out === 'string') writeFileSync(options.out, `${text}\n`)
    else console.log(text)
    console.error(`probe: ${result.products.length} продукта @ ${result.stamp}`)
    return
  }

  if (command === 'plan') {
    const current = JSON.parse(readFileSync(options.current, 'utf8'))
    const campaignStart = options['campaign-start']
    const remote = options.remote ?? 'pikabg-drive:PikaBG-Backups/database'
    const listing = typeof options.listing === 'string'
      ? readFileSync(options.listing, 'utf8').split('\n').filter(Boolean).map((path) => ({ path: path.trim(), bytes: null }))
      : listRemote(remote, daysNeeded(current, campaignStart))
    const plan = selectSnapshots({ listing, current, campaignStart, now: Date.now() })
    console.log(`Прозорец: от ${fmt(plan.windowStart)} (старт на кампанията ${fmt(new Date(campaignStart).toISOString())}); сега ${fmt(current.stamp)}`)
    console.log('Различни моменти на последна промяна (брой продукти):')
    for (const change of plan.changes) console.log(`  ${fmt(change.updatedAt)}  ×${change.products}`)
    if (plan.picks.length === 0) { console.log('\nНяма подходящи снимки в Drive — не може да се избере.'); return }
    console.log('\nИзбрани снимки (минимум; сваляне едно по едно, без да се пази архивът на диска):')
    for (const pick of plan.picks) {
      const size = pick.bytes === null ? '' : `, ${(pick.bytes / 1e6).toFixed(0)} MB компресирана`
      console.log(`  [${pick.mandatory ? 'ЗАДЪЛЖИТЕЛНА' : 'по избор   '}] ${pick.path} (${fmt(pick.stamp)}${size})`)
      for (const reason of pick.reasons) console.log(`        - ${reason}`)
    }
    console.log('\nКоманди (по ред; първо задължителните):')
    for (const pick of [...plan.picks].sort((a, b) => Number(b.mandatory) - Number(a.mandatory))) console.log(`  ./fetch-probe.sh ${pick.path}`)
    return
  }

  if (command === 'evaluate') {
    const current = JSON.parse(readFileSync(options.current, 'utf8'))
    const probes = readdirSync(options.probes).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(join(options.probes, n), 'utf8')))
    const mismatched = probes.filter((p) => p.archive !== null && p.archive.match === false)
    if (mismatched.length > 0) throw new Error(`SHA-256 не съвпада за: ${mismatched.map((p) => p.label).join(', ')} — снимката не се ползва`)
    const result = evaluate({ current, probes, campaignStart: options['campaign-start'], maxGapHours: options['max-gap-hours'] === undefined ? 6 : Number(options['max-gap-hours']) })
    if (typeof options.out === 'string') writeFileSync(options.out, `${JSON.stringify(result, null, 2)}\n`)
    console.log(`Старт на кампанията ${fmt(result.campaignStart)} → прозорец от ${fmt(result.windowStart)}; доказателства до ${fmt(result.evidenceUntil)}; снимки: ${probes.length}`)
    console.table(result.products.map((r) => ({
      продукт: r.key,
      ниво: r.level,
      'сървърът потвърждава': r.serverWouldConfirm ? 'да' : 'не',
      'най-ниска 30д (ц.)': r.lowestPriceInWindowCents,
      'дупки (ч)': r.holes.map((h) => `${h.hours}ч ${h.kind}`).join('; ') || '—',
      'смяна на съдържание': fmt(r.contentChangedAt),
      'най-ранен старт (строго)': fmt(r.earliestStartStrict),
      'най-ранен старт (с ограничени дупки)': fmt(r.earliestStartWithBoundedGaps),
    })))
    for (const r of result.products) for (const problem of r.problems) console.log(`! ${r.key}: ${problem}`)
    console.log('Обобщение:', result.summary)
    return
  }
  console.error('Команди: probe | plan | evaluate (виж коментара в началото на файла)')
  process.exit(2)
}

if (basename(process.argv[1] ?? '') === 'price-history-proof.mjs') main()
