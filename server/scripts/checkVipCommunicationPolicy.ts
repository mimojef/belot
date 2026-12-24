/**
 * checkVipCommunicationPolicy.ts — „VIP ограничения за общуване“: политика + настройка (без мрежа).
 *
 *   node node_modules/tsx/dist/cli.mjs scripts/checkVipCommunicationPolicy.ts   (от server/)
 *
 * Секция A — чиста логика (core/vipCommunicationPolicy.ts):
 *   [A1] липсваща/непозната стойност -> ограниченията ДЕЙСТВАТ (само точно '0' ги изключва)
 *   [A2] изключени без дата -> отворено до ръчно включване
 *   [A3] изключени с бъдеща дата -> отворено; на самата дата и след нея -> ограниченията действат
 *   [A4] невалидна/нечетима дата или по-далеч от 365 дни -> ограниченията действат (fail-closed)
 *   [A5] валидация на задаваната дата: бъдеще, най-много 365 дни, строг UTC ISO
 *
 * Секция S — настройката в реална SQLite (adminSettingsStore):
 *   [S1] по подразбиране (празна таблица): ВКЛ., без дата
 *   [S2] изключване без дата -> отворено; ВКЛ. изчиства датата
 *   [S3] изключване с дата -> и двата реда в ЕДНА транзакция; невалидна дата не оставя частичен запис
 *   [S4] контрадикторни/непълни входове се отказват и нищо не се променя
 *   [S5] автоматично изтичане: ефективно ВКЛ. без запис/таймер; ред в базата е непроменен
 *   [S6] рестарт (нова връзка към същия файл): настройката остава
 *   [S7] втора връзка (друга инстанция) вижда промяната веднага
 *   [S8] повредени редове -> ВКЛ.
 *   [S9] другите настройки и VIP цените не се променят
 *   [S10] горната граница е точно 365 дни
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { createAdminSettingsStore } from '../src/db/adminSettingsStore.js'
import {
  resolveVipCommunicationPolicy,
  validateVipCommunicationRestoreAt,
  VIP_COMMUNICATION_RESTORE_AT_KEY,
  VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY,
} from '../src/core/vipCommunicationPolicy.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`  PASS  ${label}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}
function assertEqual(actual: unknown, expected: unknown, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: очаквано ${JSON.stringify(expected)}, получено ${JSON.stringify(actual)}`)
  }
}

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0)
const iso = (ms: number): string => new Date(ms).toISOString()
// 28.12.2026 00:00 Europe/Sofia = 27.12.2026 22:00 UTC (зимно време, UTC+2)
const RESTORE_28_12_SOFIA = '2026-12-27T22:00:00.000Z'

console.log('\n=== Секция A — чиста логика ===\n')

await check('[A1] липсваща/непозната стойност -> ограниченията действат (само точно "0" ги изключва)', () => {
  for (const enabledRaw of [undefined, '', '1', 'true', 'false', 'off', '00', ' 0', '0 ', 'null']) {
    const policy = resolveVipCommunicationPolicy({ enabledRaw, restoreAtRaw: undefined, nowMs: NOW })
    assertEqual([policy.restrictionsEnabled, policy.open], [true, false], `enabledRaw=${JSON.stringify(enabledRaw)}`)
  }
})

await check('[A2] изключени без дата -> отворено до ръчно включване (празна или липсваща дата)', () => {
  for (const restoreAtRaw of [undefined, '']) {
    const policy = resolveVipCommunicationPolicy({ enabledRaw: '0', restoreAtRaw, nowMs: NOW })
    assertEqual(policy, { restrictionsEnabled: false, open: true, restoreAt: null }, `restoreAtRaw=${JSON.stringify(restoreAtRaw)}`)
  }
})

await check('[A3] изключени с бъдеща дата -> отворено; на самата дата и след нея -> ограниченията действат', () => {
  const before = resolveVipCommunicationPolicy({ enabledRaw: '0', restoreAtRaw: RESTORE_28_12_SOFIA, nowMs: Date.parse(RESTORE_28_12_SOFIA) - 1 })
  assertEqual(before, { restrictionsEnabled: false, open: true, restoreAt: RESTORE_28_12_SOFIA }, 'милисекунда преди датата')
  for (const delta of [0, 1, 60_000, DAY]) {
    const after = resolveVipCommunicationPolicy({ enabledRaw: '0', restoreAtRaw: RESTORE_28_12_SOFIA, nowMs: Date.parse(RESTORE_28_12_SOFIA) + delta })
    assertEqual([after.restrictionsEnabled, after.open, after.restoreAt], [true, false, null], `delta=${delta}`)
  }
})

await check('[A4] невалидна дата или по-далеч от 365 дни -> ограниченията действат (fail-closed)', () => {
  for (const restoreAtRaw of ['garbage', '2026-12-28', '2026-12-28T00:00', '2026-12-28 00:00:00', '2026-12-28T00:00:00+02:00', 'NaN', '0', '2026-13-45T25:61:61Z']) {
    const policy = resolveVipCommunicationPolicy({ enabledRaw: '0', restoreAtRaw, nowMs: NOW })
    assertEqual([policy.restrictionsEnabled, policy.open], [true, false], `restoreAtRaw=${JSON.stringify(restoreAtRaw)}`)
  }
  const tooFar = resolveVipCommunicationPolicy({ enabledRaw: '0', restoreAtRaw: iso(NOW + 366 * DAY), nowMs: NOW })
  assertEqual(tooFar.open, false, 'по-далеч от 365 дни (ръчна редакция)')
  const edge = resolveVipCommunicationPolicy({ enabledRaw: '0', restoreAtRaw: iso(NOW + 365 * DAY), nowMs: NOW })
  assertEqual(edge.open, true, 'точно 365 дни е допустимо')
})

await check('[A5] валидация на задаваната дата: бъдеще, най-много 365 дни, строг UTC ISO', () => {
  assertEqual(validateVipCommunicationRestoreAt(RESTORE_28_12_SOFIA, NOW), { ok: true, restoreAt: RESTORE_28_12_SOFIA }, 'валидна дата')
  assertEqual(validateVipCommunicationRestoreAt('2026-12-27T22:00:00Z', NOW), { ok: true, restoreAt: RESTORE_28_12_SOFIA }, 'без милисекунди -> каноничен вид')
  for (const bad of [iso(NOW), iso(NOW - 1), iso(NOW - DAY), iso(NOW + 365 * DAY + 1), iso(NOW + 500 * DAY), 'garbage', '2026-12-28T00:00', '', 42, null, undefined, {}]) {
    const result = validateVipCommunicationRestoreAt(bad, NOW)
    assert(!result.ok, `трябва да се отхвърли: ${JSON.stringify(bad)}`)
  }
  assertEqual(validateVipCommunicationRestoreAt(iso(NOW + 365 * DAY), NOW).ok, true, 'точно 365 дни')
  assertEqual(validateVipCommunicationRestoreAt(iso(NOW + 1), NOW).ok, true, 'в бъдещето с 1 ms')
})

console.log('\n=== Секция S — настройката в реална SQLite ===\n')

function buildSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `)
}
function rawRow(path: string, key: string): string | null {
  const db = new DatabaseSync(path)
  try {
    const row = db.prepare('SELECT setting_value FROM admin_settings WHERE setting_key = ?').get(key) as { setting_value: string } | undefined
    return row?.setting_value ?? null
  } finally {
    db.close()
  }
}
function writeRaw(path: string, key: string, value: string | null): void {
  const db = new DatabaseSync(path)
  try {
    if (value === null) db.prepare('DELETE FROM admin_settings WHERE setting_key = ?').run(key)
    else db.prepare('INSERT INTO admin_settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value').run(key, value)
  } finally {
    db.close()
  }
}

const dir = await mkdtemp(join(tmpdir(), 'belot-vip-communication-policy-'))
try {
  const dbPath = join(dir, 'settings.sqlite')
  const seed = new DatabaseSync(dbPath)
  buildSchema(seed)
  seed.close()

  let store = await createAdminSettingsStore(dbPath)
  const now = () => Date.now()

  await check('[S1] по подразбиране (празна таблица, без ред): ВКЛ., без дата — и в snapshot-а, и в политиката', () => {
    const settings = store.getSettings()
    assertEqual([settings.vipCommunicationRestrictionsEnabled, settings.vipCommunicationRestoreAt], [true, null], 'snapshot')
    assertEqual(store.getVipCommunicationPolicy(), { restrictionsEnabled: true, open: false, restoreAt: null }, 'политика')
    assertEqual(rawRow(dbPath, VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY), null, 'без записан ред (не е нужна миграция)')
  })

  await check('[S2] изключване без дата -> отворено; включване изчиства датата', () => {
    const off = store.updateSettings({ vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: null })
    assert(off.ok, `изключване: ${JSON.stringify(off)}`)
    assertEqual(store.getVipCommunicationPolicy(), { restrictionsEnabled: false, open: true, restoreAt: null }, 'отворено до ръчно включване')
    assertEqual(rawRow(dbPath, VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY), '0', 'флаг 0')
    const offNoDateKey = store.updateSettings({ vipCommunicationRestrictionsEnabled: false })
    assert(offNoDateKey.ok, 'изключване без поле за дата')
    const on = store.updateSettings({ vipCommunicationRestrictionsEnabled: true, vipCommunicationRestoreAt: null })
    assert(on.ok, `включване: ${JSON.stringify(on)}`)
    assertEqual(store.getVipCommunicationPolicy(), { restrictionsEnabled: true, open: false, restoreAt: null }, 'ВКЛ.')
    assertEqual(rawRow(dbPath, VIP_COMMUNICATION_RESTORE_AT_KEY), '', 'датата е изчистена')
  })

  await check('[S3] изключване с дата: двата реда заедно; невалидна дата не оставя частичен запис', () => {
    const base = Date.now()
    const date = iso(base + 3 * DAY)
    const ok = store.updateSettings({ vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: date })
    assert(ok.ok, `изключване с дата: ${JSON.stringify(ok)}`)
    assertEqual([rawRow(dbPath, VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY), rawRow(dbPath, VIP_COMMUNICATION_RESTORE_AT_KEY)], ['0', date], 'двата реда')
    assertEqual(store.getVipCommunicationPolicy().restoreAt, date, 'политика с дата')
    // Върху вече изключено състояние: ВКЛ. + невалидна дата -> отказ; всичко остава
    const bad = store.updateSettings({ vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: iso(base - DAY) })
    assert(!bad.ok, 'минала дата')
    assertEqual([rawRow(dbPath, VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY), rawRow(dbPath, VIP_COMMUNICATION_RESTORE_AT_KEY)], ['0', date], 'нищо не е променено при отказа')
    const back = store.updateSettings({ vipCommunicationRestrictionsEnabled: true, vipCommunicationRestoreAt: null })
    assert(back.ok, 'връщане към ВКЛ.')
  })

  await check('[S4] контрадикторни и непълни входове се отказват (нищо не се променя)', () => {
    const before = [rawRow(dbPath, VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY), rawRow(dbPath, VIP_COMMUNICATION_RESTORE_AT_KEY)]
    const future = iso(Date.now() + DAY)
    const cases: Array<Record<string, unknown>> = [
      { vipCommunicationRestoreAt: future }, // дата без превключвател
      { vipCommunicationRestrictionsEnabled: true, vipCommunicationRestoreAt: future }, // ВКЛ. с дата
      { vipCommunicationRestrictionsEnabled: 'false' }, // не е boolean
      { vipCommunicationRestrictionsEnabled: 0 },
      { vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: 'garbage' },
      { vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: iso(Date.now() + 366 * DAY) },
      { vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: 12345 },
    ]
    for (const input of cases) {
      const result = store.updateSettings(input as never)
      assert(!result.ok, `трябва да се откаже: ${JSON.stringify(input)}`)
    }
    assertEqual([rawRow(dbPath, VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY), rawRow(dbPath, VIP_COMMUNICATION_RESTORE_AT_KEY)], before, 'без промяна')
  })

  await check('[S5] автоматично изтичане: ефективно ВКЛ. без запис/таймер; редовете в базата са непроменени', () => {
    const base = Date.now()
    const date = iso(base + 60_000)
    assert(store.updateSettings({ vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: date }).ok, 'настройка')
    assertEqual(store.getVipCommunicationPolicy(base + 59_999).open, true, 'преди датата: отворено')
    const at = store.getVipCommunicationPolicy(base + 60_000)
    assertEqual([at.open, at.restrictionsEnabled, at.restoreAt], [false, true, null], 'на датата: ограниченията действат')
    assertEqual(store.getVipCommunicationPolicy(base + 10 * DAY).open, false, 'след датата')
    assertEqual([rawRow(dbPath, VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY), rawRow(dbPath, VIP_COMMUNICATION_RESTORE_AT_KEY)], ['0', date], 'записът не е променен (изчислява се при четене)')
  })

  await check('[S6] рестарт: нова връзка към същия файл — настройката (флаг + дата) остава в сила', async () => {
    const date = iso(Date.now() + 5 * DAY)
    assert(store.updateSettings({ vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: date }).ok, 'настройка')
    store.close()
    store = await createAdminSettingsStore(dbPath)
    assertEqual(store.getVipCommunicationPolicy(), { restrictionsEnabled: false, open: true, restoreAt: date }, 'след рестарт')
    const settings = store.getSettings()
    assertEqual([settings.vipCommunicationRestrictionsEnabled, settings.vipCommunicationRestoreAt], [false, date], 'snapshot след рестарт')
  })

  await check('[S7] втора връзка (друга инстанция) вижда промяната веднага — без кеш', async () => {
    const other = await createAdminSettingsStore(dbPath)
    try {
      assertEqual(other.getVipCommunicationPolicy().open, true, 'вижда изключеното')
      assert(store.updateSettings({ vipCommunicationRestrictionsEnabled: true, vipCommunicationRestoreAt: null }).ok, 'ВКЛ. през първата')
      assertEqual(other.getVipCommunicationPolicy().open, false, 'втората вижда ВКЛ. веднага')
    } finally {
      other.close()
    }
  })

  await check('[S8] повредени или липсващи редове -> ВКЛ. (fail-closed)', () => {
    const cases: Array<[string | null, string | null]> = [
      ['0', 'garbage'],
      ['0', '2026-12-28'],
      ['0', iso(Date.now() + 400 * DAY)],
      ['yes', null],
      ['', ''],
      [null, iso(Date.now() + DAY)],
      ['1', iso(Date.now() + DAY)],
    ]
    for (const [flag, restoreAt] of cases) {
      writeRaw(dbPath, VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY, flag)
      writeRaw(dbPath, VIP_COMMUNICATION_RESTORE_AT_KEY, restoreAt)
      const policy = store.getVipCommunicationPolicy()
      assertEqual([policy.open, policy.restrictionsEnabled], [false, true], `флаг=${JSON.stringify(flag)} дата=${JSON.stringify(restoreAt)}`)
      const settings = store.getSettings()
      assertEqual([settings.vipCommunicationRestrictionsEnabled, settings.vipCommunicationRestoreAt], [true, null], 'snapshot')
    }
    writeRaw(dbPath, VIP_COMMUNICATION_RESTRICTIONS_ENABLED_KEY, null)
    writeRaw(dbPath, VIP_COMMUNICATION_RESTORE_AT_KEY, null)
    assertEqual(store.getVipCommunicationPolicy().open, false, 'липсващи редове -> ВКЛ. (състояние след deploy)')
  })

  await check('[S9] другите настройки и VIP цените не се променят от превключвателя', () => {
    const before = store.getSettings()
    assert(store.updateSettings({ vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: null }).ok, 'изключване')
    const after = store.getSettings()
    for (const key of Object.keys(before) as Array<keyof typeof before>) {
      if (key === 'vipCommunicationRestrictionsEnabled' || key === 'vipCommunicationRestoreAt') continue
      assertEqual(after[key], before[key], `настройка ${key}`)
    }
    const price = store.updateSettings({ vipPrice30DaysCents: 849 })
    assert(price.ok, 'промяна на цена')
    assertEqual(store.getVipCommunicationPolicy().open, true, 'цената не пипа превключвателя')
    assert(store.updateSettings({ vipCommunicationRestrictionsEnabled: true, vipCommunicationRestoreAt: null }).ok, 'ВКЛ.')
    assertEqual(store.getSettings().vipPrice30DaysCents, 849, 'превключвателят не пипа цената')
  })

  await check('[S10] горната граница е точно 365 дни (по часовник на извикването)', () => {
    const base = Date.now()
    const atLimit = store.updateSettings({ vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: iso(base + 365 * DAY) }, { nowMs: base })
    assert(atLimit.ok, `365 дни: ${JSON.stringify(atLimit)}`)
    const over = store.updateSettings({ vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: iso(base + 365 * DAY + 1) }, { nowMs: base })
    assert(!over.ok, '365 дни + 1 ms')
    assert(store.updateSettings({ vipCommunicationRestrictionsEnabled: true, vipCommunicationRestoreAt: null }).ok, 'ВКЛ.')
    void now
  })

  store.close()
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
