#!/usr/bin/env node
// Самопроверка на price-history-proof.mjs върху синтетични снимки (временни SQLite файлове).
// Не докосва production и не ползва мрежа:  node check-price-history-proof.mjs
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { evaluate, probeDatabase, selectSnapshots, stampToIso } from './price-history-proof.mjs'

let failed = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  PASS  ${label}`)
  else { failed += 1; console.error(`  FAIL  ${label} ${detail}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'proof-check-'))
const SCHEMA = `
  CREATE TABLE coin_packages (package_id TEXT, package_key TEXT, title TEXT, price_cents INTEGER, currency TEXT, yellow_coins_amount INTEGER, status TEXT, updated_at TEXT);
  CREATE TABLE shop_bundle_packages (package_id TEXT, package_key TEXT, title TEXT, price_cents INTEGER, currency TEXT, yellow_coins_amount INTEGER, vip_days INTEGER, status TEXT, updated_at TEXT);
  CREATE TABLE admin_settings (setting_key TEXT, setting_value TEXT, updated_at TEXT);`

function makeSnapshot(name, { coins = [], bundles = [], vip = {} }) {
  const path = join(dir, name)
  const db = new DatabaseSync(path)
  db.exec(SCHEMA)
  for (const c of coins) db.prepare(`INSERT INTO coin_packages VALUES (?,?,?,?,'EUR',?,'active',?)`).run(c.id, c.id, c.id, c.price, c.coins, c.u)
  for (const b of bundles) db.prepare(`INSERT INTO shop_bundle_packages VALUES (?,?,?,?,'EUR',?,?,'active',?)`).run(b.id, b.id, b.id, b.price, b.coins, b.vipDays, b.u)
  for (const [key, v] of Object.entries(vip)) db.prepare(`INSERT INTO admin_settings VALUES (?,?,?)`).run(key, String(v.price), v.u)
  db.close()
  return path
}

const VIP_KEYS = { vip_30: 'vip_price_30_days_cents', vip_180: 'vip_price_180_days_cents', vip_365: 'vip_price_365_days_cents' }
const vipAt = (u, price = 789) => Object.fromEntries(Object.values(VIP_KEYS).map((k) => [k, { price, u }]))

// Кампания: 24.12.2026 00:00 (София, +02:00) → прозорец от 2026-11-23T22:00Z
const CAMPAIGN = '2026-12-24T00:00:00+02:00'

try {
  // ── снимки ──
  // S_W: 22.11 23:41 (преди промяната на жълтиците)
  const sW = probeDatabase(makeSnapshot('sw.sqlite', {
    coins: [
      { id: 'A', price: 499, coins: 100, u: '2026-08-01 10:00:00' },     // ще се промени 23.11 (само количество)
      { id: 'D', price: 999, coins: 50, u: '2026-08-01 10:00:00' },      // противоречие
      { id: 'G', price: 199, coins: 10, u: '2026-08-01 10:00:00' },      // голяма дупка
    ],
    bundles: [{ id: 'B', price: 1500, coins: 700, vipDays: 20, u: '2026-09-25 09:00:00' }],
    vip: vipAt('2026-08-02 12:00:00'),
  }), { stamp: stampToIso('20261122T234100Z'), label: 'sw' })
  // S_C: 23.11 23:41 (след промяната)
  const sC = probeDatabase(makeSnapshot('sc.sqlite', {
    coins: [
      { id: 'A', price: 499, coins: 120, u: '2026-11-23 15:00:00' },
      { id: 'D', price: 888, coins: 50, u: '2026-08-01 10:00:00' },      // същото U, различна цена → противоречие
      { id: 'G', price: 199, coins: 10, u: '2026-08-01 10:00:00' },
    ],
    bundles: [{ id: 'B', price: 1500, coins: 700, vipDays: 20, u: '2026-09-25 09:00:00' }],
    vip: vipAt('2026-08-02 12:00:00'),
  }), { stamp: stampToIso('20261123T234100Z'), label: 'sc' })
  // S_V: 13.12 05:41 (преди VIP записа в 11:20)
  const sV = probeDatabase(makeSnapshot('sv.sqlite', {
    coins: [
      { id: 'A', price: 499, coins: 120, u: '2026-11-23 15:00:00' },
      { id: 'D', price: 888, coins: 50, u: '2026-08-01 10:00:00' },
      { id: 'G', price: 199, coins: 10, u: '2026-08-01 10:00:00' },
    ],
    bundles: [{ id: 'B', price: 1500, coins: 700, vipDays: 20, u: '2026-09-25 09:00:00' }],
    vip: vipAt('2026-08-02 12:00:00'),
  }), { stamp: stampToIso('20261213T054100Z'), label: 'sv' })
  // Сега (20.12 10:00): VIP записани 13.12 11:20 (дупка ≈ 5,6 ч), G променена 15.12 (голяма дупка 7 дни без снимка)
  const current = probeDatabase(makeSnapshot('now.sqlite', {
    coins: [
      { id: 'A', price: 499, coins: 120, u: '2026-11-23 15:00:00' },
      { id: 'D', price: 888, coins: 50, u: '2026-08-01 10:00:00' },
      { id: 'G', price: 249, coins: 10, u: '2026-12-15 08:00:00' },
    ],
    bundles: [{ id: 'B', price: 1500, coins: 700, vipDays: 20, u: '2026-09-25 09:00:00' }],
    vip: vipAt('2026-12-13 11:20:00'),
  }), { stamp: '2026-12-20T10:00:00.000Z', label: 'current' })

  const result = evaluate({ current, probes: [sW, sC, sV], campaignStart: CAMPAIGN, maxGapHours: 6 })
  const by = (key) => result.products.find((p) => p.key === key)

  check('прозорецът е 30 дни преди старта (24.12 00:00 София)', result.windowStart === '2026-11-23T22:00:00.000Z', result.windowStart)
  check('пакет (непипан от 25.09): ДОКАЗАН, без дупки', by('bundle/B').level === 'PROVEN' && by('bundle/B').holes.length === 0, JSON.stringify(by('bundle/B')))
  check('жълтици A: промяната от 23.11 15:00 е ИЗВЪН прозореца → ДОКАЗАН и сървърът потвърждава', by('coins/A').level === 'PROVEN' && by('coins/A').serverWouldConfirm === true && by('coins/A').contentChangedAt === null, JSON.stringify(by('coins/A')))
  check('жълтици A: най-ранен старт (строго) = 23.12 15:00Z', by('coins/A').earliestStartStrict === '2026-12-23T15:00:00.000Z', String(by('coins/A').earliestStartStrict))
  check('VIP: дупка ≈ 5,6 ч (05:41→11:20) в прозореца → ДОКАЗАН С ОГРАНИЧЕНА ДУПКА', by('vip/vip_30').level === 'PROVEN_BOUNDED_GAP' && by('vip/vip_30').holes.length === 1 && by('vip/vip_30').holes[0].hours < 6, JSON.stringify(by('vip/vip_30').holes))
  check('VIP: при лимит 3 ч → НЕДОКАЗАН', evaluate({ current, probes: [sW, sC, sV], campaignStart: CAMPAIGN, maxGapHours: 3 }).products.find((p) => p.key === 'vip/vip_30').level === 'UNPROVEN')
  check('VIP: без снимката преди записа → НЕДОКАЗАН (дупка преди първото наблюдение)', evaluate({ current, probes: [], campaignStart: CAMPAIGN }).products.find((p) => p.key === 'vip/vip_30').level === 'UNPROVEN')
  check('жълтици D: еднакво updated_at, различна цена → ПРОТИВОРЕЧИЕ (допускането се срива)', by('coins/D').level === 'CONTRADICTION' && by('coins/D').problems.length >= 1, JSON.stringify(by('coins/D').problems))
  check('жълтици G: промяна 15.12 без снимка около нея (7 дни дупка) → НЕДОКАЗАН', by('coins/G').level === 'UNPROVEN')
  check('жълтици D/G: сървърът НЕ потвърждава', !by('coins/D').serverWouldConfirm && !by('coins/G').serverWouldConfirm)
  check('най-ниска цена в прозореца за A = 499', by('coins/A').lowestPriceInWindowCents === 499)

  // Ако редакцията на жълтиците е в прозореца (кампания по-рано) → смяна на съдържание
  const early = evaluate({ current, probes: [sW, sC, sV], campaignStart: '2026-12-10T00:00:00+02:00' })
  check('кампания 10.12: смяната на количество 23.11 е ВЪТРЕ в прозореца → сървърът не потвърждава A', early.products.find((p) => p.key === 'coins/A').contentChangedAt === '2026-11-23T15:00:00.000Z' && !early.products.find((p) => p.key === 'coins/A').serverWouldConfirm)

  // plan
  const listing = [
    '2026-11-21/belot-v2-20261121T234100Z.sqlite.zst', '2026-11-22/belot-v2-20261122T234100Z.sqlite.zst',
    '2026-11-23/belot-v2-20261123T234100Z.sqlite.zst', '2026-12-13/belot-v2-20261213T054100Z.sqlite.zst',
    '2026-12-13/belot-v2-20261213T114100Z.sqlite.zst', '2026-12-13/belot-v2-20261213T174100Z.sqlite.zst',
  ].map((path) => ({ path, bytes: 200_000_000 }))
  const plan = selectSnapshots({ listing, current, campaignStart: CAMPAIGN, now: Date.parse(current.stamp) })
  const names = plan.picks.map((p) => p.name)
  check('план: котва = 22.11 23:41 (най-новата ПРЕДИ 23.11 22:00Z), задължителна', plan.picks.find((p) => p.name.includes('20261122T234100Z'))?.mandatory === true)
  check('план: не се теглят снимки преди котвата (напр. 21.11)', !names.some((n) => n.includes('20261121')), JSON.stringify(names))
  check('план: VIP „преди промяната“ = 13.12 05:41 (задължителна); „след“ = 13.12 11:41 (по избор)',
    plan.picks.find((p) => p.name.includes('20261213T054100Z'))?.mandatory === true && plan.picks.find((p) => p.name.includes('20261213T114100Z'))?.mandatory === false)
  check('план: проверка след промяната на жълтиците = 23.11 23:41 (по избор)', plan.picks.find((p) => p.name.includes('20261123T234100Z'))?.mandatory === false)
  check('план: в теста (има и промяна на G на 15.12) снимките са ≤ 5; без допълнителните промени са 4 (виж реалния сценарий)', plan.picks.length <= 5, JSON.stringify(names))
  const realistic = selectSnapshots({ listing, current: { ...current, products: current.products.filter((p) => p.key !== 'coins/G') }, campaignStart: CAMPAIGN, now: Date.parse(current.stamp) })
  check('реалистичен сценарий (жълтици 23.11 + VIP 13.12): точно 4 снимки, от които 2 задължителни', realistic.picks.length === 4 && realistic.picks.filter((p) => p.mandatory).length === 2, JSON.stringify(realistic.picks.map((p) => [p.name, p.mandatory])))
} finally {
  rmSync(dir, { recursive: true, force: true })
}
console.log(failed === 0 ? '\nВсички проверки минават.' : `\n${failed} неуспешни.`)
process.exit(failed === 0 ? 0 : 1)
