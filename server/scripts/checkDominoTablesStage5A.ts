/**
 * checkDominoTablesStage5A — Етап 5А на Домино: основа на масите (достъп, флаг, конфигурация, каталог само за четене, преграда за платени мачове).
 *
 *   [1] Достъп: флагът DOMINO_TEST_ENABLED е първи (при OFF — отказ за всички, вкл. admin); затворен достъп по роли admin, subadmin, pika_team, marketing, top_chat_admin; без публичен режим
 *   [2] Валидна конфигурация: 2 и 4 играча, ръчен/автоматичен старт, 5/10/15/20/30 s (по подразбиране 15), срок 5/10/15/30 min, заключване, глас; резултатът е замразен нов обект
 *   [3] Невалидна конфигурация (таблично): никога тихо коригиране; точен код и поле; входът не се променя
 *   [4] Без отбори и без случайни маси; начален брой само 2 или 4; недоверена структура (Proxy, аксесор, наследени полета) без изпълнение на чужд код
 *   [5] Каталог match_rooms САМО ЗА ЧЕТЕНЕ (реален matchRoomsStore върху временна база): нива, минимално ниво, комисиона, награда за 2 и 4 играча = общата формула; публичният каталог на другите игри не показва Домино
 *   [6] Приемане: преградата за платени мачове е ПЪРВА (до Етап 6 всеки вход е платен → отказ); общата проверка ниво/баланс; строг каталог; ред на проверките
 *   [7] Извлечената обща проверка вход/ниво/баланс е ДИФЕРЕНЦИАЛНО еднаква със старата реализация от index.ts (непроменено поведение за Белот, „Свара“ и „Човече“)
 *   [8] Общите регистри: идентификаторът на играта е валиден и непрекъснат; нищо не е свързано със сървъра (регистър на масите, покани, известия, глас, index.ts)
 *   [9] Изолация и документация: само чисти модули в `tables/`, без база/WebSocket/runtime/store; нови папки адаптирани; без миграции; раздел 39
 *
 * Пускане: npm run check:domino-tables-stage5a (от папка server). Само временни бази; нищо не се пише в реалната база.
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createMatchRoomsStore } from '../src/db/matchRoomsStore.js'
import { buildEntryLevelCatalog, ENTRY_FEE_TECHNICAL_MAX, ENTRY_FEE_TECHNICAL_MIN, GAME_PRIZE_FORMATS } from '../src/economy/entryLevelCatalog.js'
import { buildPublicEntryCatalogPayload, createEntryLevelCatalogReader } from '../src/economy/entryLevelCatalogReader.js'
import { computePrizeBreakdown } from '../src/economy/prizeFormula.js'
import { evaluatePrivateRoomStakeEligibility, type PrivateRoomStakeEligibilityResult } from '../src/economy/privateRoomStakeEligibility.js'
import { isGameTableGameId } from '../src/tables/gameTableRegistry.js'
import { TABLE_WAIT_MINUTES } from '../src/tables/tableWaitTimeout.js'
import * as accessModule from '../src/games/domino/tables/dominoAccess.js'
import {
  DOMINO_ALLOWED_ROLES,
  DOMINO_DEFAULT_TURN_SECONDS,
  DOMINO_GAME_ID,
  DOMINO_PAID_MATCHES_AVAILABLE,
  DOMINO_PAID_MATCHES_UNAVAILABLE_MESSAGE,
  DOMINO_PRIZE_FORMATS,
  DOMINO_START_MODES,
  DOMINO_TABLE_CAPACITIES,
  DOMINO_TABLE_REQUEST_FIELDS,
  DOMINO_TABLE_REQUEST_MAX_KEYS,
  DOMINO_TURN_SECONDS_OPTIONS,
  canSessionAccessDomino,
  describeDominoEntryLevels,
  evaluateDominoAccess,
  evaluateDominoPaidMatchGate,
  evaluateDominoTableAdmission,
  isDominoTestFeatureEnabled,
  parseDominoTableRequest,
  type DominoAccessSession,
} from '../src/games/domino/tables/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()

// ── Рамка ───────────────────────────────────────────────────────────────────

let passedChecks = 0
let failedChecks = 0
let assertions = 0

async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const checkStartedAt = Date.now()
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - checkStartedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

function ok(condition: unknown, message = 'assertion'): void {
  assertions += 1
  assert.ok(condition, message)
}

function eq(actual: unknown, expected: unknown, message?: string): void {
  assertions += 1
  assert.deepStrictEqual(actual, expected, message)
}

const FLAG = 'DOMINO_TEST_ENABLED'

/** Изпълнява функция с определена стойност на флага в околната среда и я възстановява. */
function withFlag<T>(value: string | undefined, fn: () => T): T {
  const previous = process.env[FLAG]
  if (value === undefined) delete process.env[FLAG]
  else process.env[FLAG] = value
  try {
    return fn()
  } finally {
    if (previous === undefined) delete process.env[FLAG]
    else process.env[FLAG] = previous
  }
}

const session = (role: string, profileId: string | null = 'p1'): DominoAccessSession => ({ account: { role }, profile: { profileId } })

const BASE = { capacity: 2, entryFee: 5000, startMode: 'manual', waitMinutes: 15 } as const

const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const srcDir = resolve(__dirname, '../src')
const tablesDir = resolve(srcDir, 'games/domino/tables')
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]))

// ── [1] Достъп ──────────────────────────────────────────────────────────────

await check('[1] достъп: флагът е първи (OFF → отказ за всички, вкл. admin); затворен достъп по роли; без публичен режим', () => {
  // По подразбиране (без променлива) и при всяка стойност, различна от точно "1" — изключен.
  for (const value of [undefined, '', '0', 'true', 'TRUE', ' 1', '1 ', '11', 'yes', 'on']) {
    eq(withFlag(value, () => isDominoTestFeatureEnabled()), false, `flag value ${JSON.stringify(value)} is OFF`)
    for (const role of ['admin', 'subadmin', 'pika_team', 'marketing', 'top_chat_admin', 'user']) {
      eq(withFlag(value, () => evaluateDominoAccess(session(role))), { allowed: false, reason: 'feature_disabled' }, `OFF denies ${role}`)
    }
    eq(withFlag(value, () => evaluateDominoAccess(null)), { allowed: false, reason: 'feature_disabled' }, 'OFF denies a missing session the same way')
  }
  eq(withFlag('1', () => isDominoTestFeatureEnabled()), true)
  // ON: служебните роли са допуснати, всички останали — не.
  eq([...DOMINO_ALLOWED_ROLES], ['admin', 'subadmin', 'pika_team', 'marketing', 'top_chat_admin'], 'the closed-test roles of section 1')
  withFlag('1', () => {
    for (const role of DOMINO_ALLOWED_ROLES) eq(evaluateDominoAccess(session(role)), { allowed: true }, `${role} is allowed`)
    for (const role of ['user', 'player', 'vip', 'moderator', 'guest', 'Admin', 'ADMIN', ' admin', 'admin ', 'administrator', 'top_chat', '', 'subadmin2', 'null', 'undefined']) {
      eq(evaluateDominoAccess(session(role)), { allowed: false, reason: 'forbidden_role' }, `role ${JSON.stringify(role)} is denied`)
    }
    eq(evaluateDominoAccess(null), { allowed: false, reason: 'unauthenticated' })
    eq(evaluateDominoAccess(session('admin', null)), { allowed: false, reason: 'unauthenticated' }, 'a session without a profile is unauthenticated')
    eq(evaluateDominoAccess({ account: { role: 7 as unknown as string }, profile: { profileId: 'p1' } }), { allowed: false, reason: 'forbidden_role' }, 'a non-string role is denied')
    eq(canSessionAccessDomino(session('admin')), true)
    eq(canSessionAccessDomino(session('user')), false)
    eq(canSessionAccessDomino(null), false)
  })
  // Флагът се чете при всяко извикване (не се кешира).
  eq(withFlag('1', () => canSessionAccessDomino(session('admin'))), true)
  eq(withFlag('0', () => canSessionAccessDomino(session('admin'))), false)
  eq(withFlag('1', () => canSessionAccessDomino(session('admin'))), true)
  // Грешка при четене на флага → изключен (fail-closed).
  eq(evaluateDominoAccess(session('admin'), () => { throw new Error('flag store down') }), { allowed: false, reason: 'feature_disabled' })
  eq(evaluateDominoAccess(session('admin'), () => 'yes' as unknown as boolean), { allowed: false, reason: 'feature_disabled' }, 'only a real true enables')
  // Етап 9А: публичният режим е САМО доставчик (кеш от админ настройката), по подразбиране ЗАТВОРЕН; единственият износ с „public“ е този доставчик и четецът му — няма параметър, който го включва безусловно.
  eq(Object.keys(accessModule).filter((name) => /public/i.test(name)).sort(), ['isDominoPublicAccessEnabled', 'setDominoPublicAccessProvider'], 'the only public-access exports are the provider and its reader')
  ok(!accessModule.isDominoPublicAccessEnabled(), 'the public mode is closed by default')
  eq(evaluateDominoAccess(session('user'), () => true), { allowed: false, reason: 'forbidden_role' }, 'an enabled flag alone never admits an ordinary role')
})

// ── [2] Валидна конфигурация ────────────────────────────────────────────────

await check('[2] валидна конфигурация: 2 и 4 играча, ръчен/автоматичен старт, 5/10/15/20/30 s (по подразбиране 15), срок, заключване, глас; замразен нов обект', () => {
  eq([...DOMINO_TABLE_CAPACITIES], [2, 4])
  eq([...DOMINO_START_MODES], ['manual', 'auto'])
  eq([...DOMINO_TURN_SECONDS_OPTIONS], [5, 10, 15, 20, 30])
  eq(DOMINO_DEFAULT_TURN_SECONDS, 15)
  eq([...TABLE_WAIT_MINUTES], [5, 10, 15, 30], 'the shared wait options are reused')
  // Минимална заявка: подразбиращи се стойности (срокът е задължителен — решение на собственика от 25.12.2026: няма маси без краен срок).
  const minimal = parseDominoTableRequest({ ...BASE })
  eq(minimal, { ok: true, request: { capacity: 2, entryFee: 5000, startMode: 'manual', turnSeconds: 15, waitMinutes: 15, locked: false, voiceEnabled: false } })
  ok(minimal.ok && Object.isFrozen(minimal.request), 'the result is frozen')
  // Пълна комбинация.
  let combinations = 0
  for (const capacity of [2, 4]) {
    for (const startMode of ['manual', 'auto']) {
      for (const turnSeconds of [undefined, 5, 10, 15, 20, 30]) {
        for (const waitMinutes of [5, 10, 15, 30]) {
          for (const locked of [undefined, true, false]) {
            for (const voiceEnabled of [undefined, true, false]) {
              const input: Record<string, unknown> = { capacity, entryFee: 10_000, startMode, waitMinutes }
              if (turnSeconds !== undefined) input.turnSeconds = turnSeconds
              if (locked !== undefined) input.locked = locked
              if (voiceEnabled !== undefined) input.voiceEnabled = voiceEnabled
              const before = JSON.stringify(input)
              const result = parseDominoTableRequest(input)
              eq(result, {
                ok: true,
                request: { capacity, entryFee: 10_000, startMode, turnSeconds: turnSeconds ?? 15, waitMinutes, locked: locked === true, voiceEnabled: voiceEnabled === true },
              })
              eq(JSON.stringify(input), before, 'the input is not modified')
              if (result.ok) ok((result.request as unknown) !== input, 'a new object, not the input')
              combinations += 1
            }
          }
        }
      }
    }
  }
  eq(combinations, 2 * 2 * 6 * 4 * 3 * 3)
  // Граници на входа (структурна валидност; активен вход от каталога се решава в [6]).
  for (const entryFee of [ENTRY_FEE_TECHNICAL_MIN, 101, 5000, 20_000, ENTRY_FEE_TECHNICAL_MAX]) eq(parseDominoTableRequest({ ...BASE, entryFee }).ok, true, `entryFee ${entryFee}`)
  // Обект с null прототип (напр. от JSON парсер) е допустим; JSON.parse е основният вход.
  const nullProto = Object.assign(Object.create(null), { ...BASE }) as Record<string, unknown>
  eq(parseDominoTableRequest(nullProto).ok, true)
  eq(parseDominoTableRequest(JSON.parse('{"capacity":4,"entryFee":8000,"startMode":"auto","turnSeconds":5,"waitMinutes":30,"locked":true,"voiceEnabled":true}')),
    { ok: true, request: { capacity: 4, entryFee: 8000, startMode: 'auto', turnSeconds: 5, waitMinutes: 30, locked: true, voiceEnabled: true } })
})

// ── [3] Невалидна конфигурация ──────────────────────────────────────────────

await check('[3] невалидна конфигурация (таблично): никога тихо коригиране; точен код и поле; входът не се променя', () => {
  type Case = [label: string, patch: Record<string, unknown>, code: string, field: string | null, remove?: string]
  const cases: Case[] = []
  const show = (value: unknown): string => (typeof value === 'bigint' ? `${value}n` : typeof value === 'number' ? String(value) : JSON.stringify(value) ?? 'undefined')
  const add = (field: string, code: string, values: unknown[]): void => { for (const value of values) cases.push([`${field}=${show(value)}`, { [field]: value }, code, field]) }
  add('capacity', 'invalid_capacity', [0, 1, 3, 5, 6, 8, -2, 2.5, 4.0000001, NaN, Infinity, '2', '4', null, true, false, [2], { v: 2 }, 2n])
  add('entryFee', 'invalid_entry_fee', [0, -1, -5000, 1, 99, 100.5, 5000.5, NaN, Infinity, -Infinity, ENTRY_FEE_TECHNICAL_MAX + 1, 1e13, Number.MAX_SAFE_INTEGER + 2, '5000', '', null, true, [5000], { v: 5000 }, 5000n])
  add('startMode', 'invalid_start_mode', ['Manual', 'AUTO', 'semi', 'random', '', ' manual', 'auto ', null, 0, 1, true, ['manual']])
  add('turnSeconds', 'invalid_turn_seconds', [0, 1, 3, 4, 6, 9, 12, 14, 16, 25, 31, 45, 60, 300, -15, 15.5, NaN, Infinity, '15', '5', '', null, true, [15]])
  add('waitMinutes', 'invalid_wait_minutes', [0, 1, 4, 6, 20, 25, 45, 60, -5, 5.5, NaN, Infinity, '15', '', null, true, [15]])
  add('locked', 'invalid_locked', ['true', 'false', 1, 0, null, '', [true], {}])
  add('voiceEnabled', 'invalid_voice_enabled', ['true', 'false', 1, 0, null, '', [true], {}])
  // Липсващи задължителни полета.
  cases.push(['capacity missing', {}, 'invalid_capacity', 'capacity', 'capacity'])
  cases.push(['entryFee missing', {}, 'invalid_entry_fee', 'entryFee', 'entryFee'])
  cases.push(['startMode missing', {}, 'invalid_start_mode', 'startMode', 'startMode'])
  cases.push(['waitMinutes missing (a table without a deadline is refused)', {}, 'invalid_wait_minutes', 'waitMinutes', 'waitMinutes'])
  cases.push(['waitMinutes undefined', { waitMinutes: undefined }, 'invalid_wait_minutes', 'waitMinutes'])
  for (const [label, patch, code, field, remove] of cases) {
    const input: Record<string, unknown> = { ...BASE, ...patch }
    if (remove !== undefined) delete input[remove]
    const snapshot = Object.entries(input).map(([key, value]) => [key, typeof value === 'bigint' ? `${value}n` : value])
    eq(parseDominoTableRequest(input), { ok: false, code: code as 'invalid_capacity', field }, label)
    eq(Object.entries(input).map(([key, value]) => [key, typeof value === 'bigint' ? `${value}n` : value]), snapshot, `${label}: the input is unchanged`)
  }
  ok(cases.length >= 100, `table size ${cases.length}`)
  // Редът на проверките е твърд: при няколко грешки се връща първата (capacity → entryFee → startMode → turnSeconds → waitMinutes → locked → voiceEnabled).
  const all = { capacity: 3, entryFee: 1, startMode: 'x', turnSeconds: 1, waitMinutes: 1, locked: 1, voiceEnabled: 1 }
  const order = ['invalid_capacity', 'invalid_entry_fee', 'invalid_start_mode', 'invalid_turn_seconds', 'invalid_wait_minutes', 'invalid_locked', 'invalid_voice_enabled']
  const progressive: Record<string, unknown> = { ...all }
  const fixes: Array<[string, unknown]> = [['capacity', 2], ['entryFee', 5000], ['startMode', 'auto'], ['turnSeconds', 15], ['waitMinutes', 15], ['locked', true], ['voiceEnabled', true]]
  for (const [index, [field, value]] of fixes.entries()) {
    const result = parseDominoTableRequest(progressive)
    eq(result.ok === false ? result.code : null, order[index], `error #${index} is reported first`)
    progressive[field] = value
  }
  eq(parseDominoTableRequest(progressive).ok, true, 'after all fixes the request is valid')
  // Явна стойност undefined за НЕзадължително поле = липса (JSON не може да го съдържа; вътрешни извикващи могат); срокът е задължителен.
  eq(parseDominoTableRequest({ ...BASE, turnSeconds: undefined, locked: undefined, voiceEnabled: undefined }).ok, true)
  eq(parseDominoTableRequest({ ...BASE, waitMinutes: undefined }), { ok: false, code: 'invalid_wait_minutes', field: 'waitMinutes' }, 'the deadline is mandatory')
})

// ── [4] Без отбори и без случайни маси ──────────────────────────────────────

await check('[4] без отбори и без случайни маси; недоверена структура без изпълнение на чужд код', () => {
  eq([...DOMINO_TABLE_CAPACITIES], [2, 4], 'starting players: only 2 or 4')
  eq(parseDominoTableRequest({ ...BASE, capacity: 3 }), { ok: false, code: 'invalid_capacity', field: 'capacity' }, '3 players are not a choice at creation')
  ok(DOMINO_TABLE_REQUEST_FIELDS.every((field) => !/team|random|queue|match(making)?|mode$/i.test(field) || field === 'startMode'), 'no team/random/queue field exists')
  for (const field of ['teams', 'teamMode', 'team', 'teamSize', 'partner', 'random', 'randomTable', 'matchmaking', 'queue', 'quickMatch', 'public', 'mode', 'players', 'playerCount', 'botCount', 'bots', 'prizeAmount', 'commission', 'siteCommissionBps', 'targetScore', 'gameId', 'type', 'tableId', 'matchId', 'creatorProfileId', 'manualStart', 'stake', 'constructor', 'toString', 'hasOwnProperty']) {
    eq(parseDominoTableRequest({ ...BASE, [field]: 1 }), { ok: false, code: 'unknown_field', field }, `unknown field ${field}`)
  }
  // __proto__ като собствен ключ (JSON.parse) — непознато поле, не замърсяване.
  eq(parseDominoTableRequest(JSON.parse('{"capacity":2,"entryFee":5000,"startMode":"manual","__proto__":{"capacity":4}}')), { ok: false, code: 'unknown_field', field: '__proto__' })
  // Символен ключ; прекалено дълго име не се повтаря пълно.
  eq(parseDominoTableRequest({ ...BASE, [Symbol('x')]: 1 }), { ok: false, code: 'unknown_field', field: null })
  const echoed = parseDominoTableRequest({ ...BASE, ['x'.repeat(500)]: 1 })
  ok(!echoed.ok && echoed.code === 'unknown_field' && echoed.field !== null && echoed.field.length === 64, 'the echoed field name is bounded')
  // Прекалено много ключове (структурна граница).
  const many: Record<string, unknown> = { ...BASE }
  for (let index = 0; many && Object.keys(many).length <= DOMINO_TABLE_REQUEST_MAX_KEYS; index += 1) many[`extra${index}`] = index
  eq(parseDominoTableRequest(many), { ok: false, code: 'invalid_request', field: null }, 'more own keys than the bound')
  // Не е обикновен обект.
  class Holder { capacity = 2; entryFee = 5000; startMode = 'manual' }
  for (const [label, value] of [['null', null], ['undefined', undefined], ['string', 'x'], ['number', 5], ['boolean', true], ['array', [2, 5000, 'manual']], ['Map', new Map()], ['class instance', new Holder()], ['function', () => ({ ...BASE })], ['inherited fields', Object.create({ ...BASE })], ['Date', new Date()]] as Array<[string, unknown]>) {
    eq(parseDominoTableRequest(value), { ok: false, code: 'invalid_request', field: null }, label)
  }
  // Proxy: нито един капан не се задейства.
  let traps = 0
  const hit = (): never => { traps += 1; throw new Error('trap') }
  const proxy = new Proxy({ ...BASE }, { get: hit, has: hit, ownKeys: hit, getOwnPropertyDescriptor: hit, getPrototypeOf: hit, set: hit, defineProperty: hit, deleteProperty: hit })
  eq(parseDominoTableRequest(proxy), { ok: false, code: 'invalid_request', field: null })
  eq(traps, 0, 'no proxy trap ran')
  // Аксесор: геттерът не се вика.
  let reads = 0
  const accessor: Record<string, unknown> = { entryFee: 5000, startMode: 'manual' }
  Object.defineProperty(accessor, 'capacity', { enumerable: true, get() { reads += 1; return 2 } })
  eq(parseDominoTableRequest(accessor), { ok: false, code: 'invalid_request', field: null })
  eq(reads, 0, 'no getter ran')
  // Невалидната заявка не оставя следа: следваща валидна заявка е независима.
  eq(parseDominoTableRequest({ ...BASE }).ok, true)
})

// ── Общ стенд за каталога: реален matchRoomsStore върху временна база ───────

const MIGRATIONS = resolve(__dirname, '../database/migrations')
const CREATE_SQL = readFileSync(join(MIGRATIONS, '20260520_002_create_match_rooms.sql'), 'utf8')
const COMMISSION_SQL = readFileSync(join(MIGRATIONS, '20261126_001_match_rooms_site_commission_bps.sql'), 'utf8')

type Catalog = { dir: string; path: string; rows: () => Array<Record<string, unknown>>; dispose(): void }

/** Временна база с реалните миграции на match_rooms; нива: 5000 (NULL комисиона), 8000 (3000), 10000 (2500), 15000 (изключено), 20000 (ниво 5, NULL). */
function makeCatalog(): Catalog {
  const dir = mkdtempSync(join(tmpdir(), 'domino-5a-'))
  const path = join(dir, 'catalog.sqlite')
  const seed = new DatabaseSync(path)
  seed.exec(CREATE_SQL)
  seed.exec(COMMISSION_SQL)
  seed.exec('UPDATE match_rooms SET is_enabled = 0 WHERE stake_amount = 15000')
  seed.exec('UPDATE match_rooms SET min_level = 5 WHERE stake_amount = 20000')
  seed.exec('UPDATE match_rooms SET site_commission_bps = 3000 WHERE stake_amount = 8000')
  seed.exec('UPDATE match_rooms SET site_commission_bps = 2500 WHERE stake_amount = 10000')
  seed.close()
  const rows = (): Array<Record<string, unknown>> => {
    const reader = new DatabaseSync(path, { readOnly: true })
    try {
      return reader.prepare('SELECT stake_amount, min_level, prize_amount, is_enabled, site_commission_bps, created_at, updated_at FROM match_rooms ORDER BY stake_amount').all() as Array<Record<string, unknown>>
    } finally {
      reader.close()
    }
  }
  return { dir, path, rows, dispose() { try { rmSync(dir, { recursive: true, force: true }) } catch { /* отворена WAL връзка на Windows — временна папка */ } } }
}

// ── [5] Каталог само за четене ──────────────────────────────────────────────

await check('[5] каталог match_rooms САМО ЗА ЧЕТЕНЕ: нива, минимално ниво, комисиона, награда за 2 и 4 играча = общата формула; публичният каталог не показва Домино', async () => {
  const catalog = makeCatalog()
  try {
    const store = await createMatchRoomsStore(catalog.path)
    const reader = createEntryLevelCatalogReader(store)
    const before = catalog.rows()
    const levels = describeDominoEntryLevels(reader)
    eq(levels.map((level) => level.entryFee), [5000, 8000, 10000, 20000], 'only the enabled levels (15000 is disabled)')
    eq(levels.map((level) => level.minLevel), [1, 1, 1, 5], 'the minimum level comes from match_rooms')
    eq(levels.map((level) => [level.siteCommissionBps, level.commissionConfigured]), [[2000, false], [3000, true], [2500, true], [2000, false]], 'configured commission vs the assumed default (as in the public catalog)')
    ok(levels.every((level) => level.illustrative === true && Object.isFrozen(level)), 'previews are illustrative and frozen')
    // Наградата за 2 и 4 играча е ТОЧНО общата формула (един победител взема цялата награда) и съвпада с Човече при същия брой платени входове.
    const generic = buildEntryLevelCatalog(store.listRooms().map((room) => ({ stake_amount: room.stakeAmount, min_level: room.minLevel, is_enabled: room.isEnabled ? 1 : 0 })),
      { commissionBpsByEntryFee: new Map([[8000, 3000], [10000, 2500]]) })
    for (const level of levels) {
      eq(level.previews.map((preview) => preview.capacity), [2, 4])
      for (const preview of level.previews) {
        const expected = computePrizeBreakdown({ entryFee: level.entryFee, paidEntries: preview.capacity, winners: 1, siteCommissionBps: level.siteCommissionBps })
        ok(expected.ok && preview.status === 'ok', `level ${level.entryFee} x${preview.capacity}: a preview exists`)
        if (expected.ok && preview.status === 'ok') {
          eq([preview.pot, preview.prizePerWinner, preview.totalPrize, preview.siteCommission], [expected.breakdown.pot, expected.breakdown.prizePerWinner, expected.breakdown.totalPrize, expected.breakdown.siteCommission], 'the common formula')
          eq(preview.pot, level.entryFee * preview.capacity, 'the pot is the paid entries')
          const ludo = generic.previewPrizes(level.entryFee)?.find((item) => item.format.gameKey === 'ludo' && item.format.paidEntries === preview.capacity)
          ok(ludo !== undefined && ludo.status === 'ok' && ludo.breakdown.prizePerWinner === preview.prizePerWinner, 'identical to the same-shape format of another game')
        }
      }
    }
    // Публичният каталог и общите формати на другите игри НЕ съдържат Домино.
    ok(!GAME_PRIZE_FORMATS.some((format) => format.gameKey === DOMINO_GAME_ID), 'GAME_PRIZE_FORMATS is unchanged')
    ok(!JSON.stringify(buildPublicEntryCatalogPayload(reader.getCatalog())).toLowerCase().includes('domino'), 'the public entry catalog of /api/rooms does not mention Domino')
    ok(!JSON.stringify(reader.getCatalog().previewPrizes(5000)).toLowerCase().includes('domino'), 'default previews do not include Domino')
    eq(DOMINO_PRIZE_FORMATS.map((format) => [format.gameKey, format.paidEntries, format.winners]), [[DOMINO_GAME_ID, 2, 1], [DOMINO_GAME_ID, 4, 1]])
    // Невалидни/недопустими редове не влизат (fail-closed решава общият каталог).
    const fake = { listRooms: () => [{ stakeAmount: 50, minLevel: 1, isEnabled: true }, { stakeAmount: 5000, minLevel: 1, isEnabled: true }, { stakeAmount: 7000, minLevel: 0, isEnabled: true }] }
    eq(describeDominoEntryLevels(createEntryLevelCatalogReader(fake)).map((level) => level.entryFee), [5000], 'a below-minimum fee and a bad minimum level are excluded')
    // Само четене: редовете на match_rooms са байт за байт същите.
    eq(catalog.rows(), before, 'match_rooms is unchanged after reading')
    eq(store.listRooms().map((room) => room.stakeAmount), [5000, 8000, 10000, 15000, 20000], 'the shared store still has every row')
  } finally {
    catalog.dispose()
  }
})

// ── [6] Приемане ────────────────────────────────────────────────────────────

type Rig = {
  calls: string[]
  deps: Parameters<typeof evaluateDominoTableAdmission>[0]
}

function rig(options: { rooms?: Record<number, { minLevel: number; isEnabled: boolean }>; strictLevel?: 'same' | 'null'; balance?: boolean; paid?: boolean } = {}): Rig {
  const rooms = options.rooms ?? { 5000: { minLevel: 1, isEnabled: true }, 20000: { minLevel: 5, isEnabled: true }, 15000: { minLevel: 1, isEnabled: false } }
  const calls: string[] = []
  return {
    calls,
    deps: {
      catalog: {
        getActiveLevel: (fee) => {
          calls.push(`level:${fee}`)
          const room = rooms[fee]
          return options.strictLevel === 'null' || room === undefined || !room.isEnabled ? null : { entryFee: fee, minLevel: room.minLevel, isEnabled: true, siteCommissionBps: 2500, commissionSource: 'override' }
        },
      },
      eligibility: {
        getRoom: (fee) => { calls.push(`room:${fee}`); const room = rooms[fee]; return room === undefined ? null : { stakeAmount: fee, minLevel: room.minLevel, isEnabled: room.isEnabled } },
        hasEnoughBalance: (profileId, fee) => { calls.push(`balance:${profileId}:${fee}`); return options.balance !== false },
      },
      ...(options.paid === undefined ? {} : { paidMatchesAvailable: options.paid }),
    },
  }
}

await check('[6] приемане: преградата за платени мачове е ПЪРВА; после обща проверка ниво/баланс; строг каталог; реален каталог', async () => {
  eq(DOMINO_PAID_MATCHES_AVAILABLE, false, 'real paid matches are not available before Stage 6')
  // (а) По подразбиране всеки вход е платен → отказ още преди каквото и да е четене на каталога, нивото и баланса.
  const closed = rig()
  const refusal = evaluateDominoTableAdmission(closed.deps, { profileId: 'p1', playerLevel: 10, entryFee: 5000 })
  eq(refusal, { ok: false, code: 'domino_paid_matches_unavailable', message: DOMINO_PAID_MATCHES_UNAVAILABLE_MESSAGE })
  eq(closed.calls, [], 'the gate is first: nothing else was consulted')
  for (const entryFee of [5000, 20000, 15000, 7777, 100, 0.5, -1, NaN, Infinity, '5000' as unknown as number, null as unknown as number, undefined as unknown as number]) {
    const result = evaluateDominoTableAdmission(rig().deps, { profileId: 'p1', playerLevel: 10, entryFee })
    eq(result.ok === false ? result.code : 'ok', 'domino_paid_matches_unavailable', `default gate refuses ${String(entryFee)}`)
  }
  eq(evaluateDominoPaidMatchGate(5000), { ok: false, code: 'domino_paid_matches_unavailable', message: DOMINO_PAID_MATCHES_UNAVAILABLE_MESSAGE })
  eq(evaluateDominoPaidMatchGate(0), { ok: true }, 'an entry of exactly 0 is not a paid match')
  eq(evaluateDominoPaidMatchGate(5000, true), { ok: true }, 'the isolated-test seam')
  eq(evaluateDominoPaidMatchGate(5000, 'true' as unknown as boolean), { ok: false, code: 'domino_paid_matches_unavailable', message: DOMINO_PAID_MATCHES_UNAVAILABLE_MESSAGE }, 'only a real true opens the seam')
  // (б) С изолирания шев (само тестове): общата проверка, същият ред и същите съобщения като другите игри.
  const open = (options: Parameters<typeof rig>[0] = {}): Rig => rig({ ...options, paid: true })
  const success = open()
  const accepted = evaluateDominoTableAdmission(success.deps, { profileId: 'p1', playerLevel: 1, entryFee: 5000 })
  eq(accepted, { ok: true, level: { entryFee: 5000, minLevel: 1, isEnabled: true, siteCommissionBps: 2500, commissionSource: 'override' } })
  eq(success.calls, ['room:5000', 'balance:p1:5000', 'level:5000'], 'order: catalog row, balance, strict level (level check is inside the shared function)')
  for (const [fee, label] of [[7777, 'unknown'], [15000, 'disabled']] as const) {
    const r = open()
    eq(evaluateDominoTableAdmission(r.deps, { profileId: 'p1', playerLevel: 10, entryFee: fee }), { ok: false, code: 'private_room_stake_unavailable', message: 'Този залог вече не е наличен. Изберете друг залог.' }, label)
    ok(!r.calls.some((call) => call.startsWith('balance:')), `${label}: the balance is not consulted`)
  }
  const lowLevel = open()
  eq(evaluateDominoTableAdmission(lowLevel.deps, { profileId: 'p1', playerLevel: 2, entryFee: 20000 }), { ok: false, code: 'private_room_level_required', message: 'За залог 20000 се изисква ниво 5. Вашето ниво е 2.' })
  ok(!lowLevel.calls.some((call) => call.startsWith('balance:')), 'a level refusal comes before the balance')
  eq(evaluateDominoTableAdmission(open().deps, { profileId: 'p1', playerLevel: null, entryFee: 20000 }), { ok: false, code: 'private_room_level_required', message: 'За залог 20000 се изисква ниво 5. Вашето ниво е 1.' }, 'an unknown level counts as level 1')
  eq(evaluateDominoTableAdmission(open().deps, { profileId: 'p1', playerLevel: 5, entryFee: 20000 }).ok, true, 'exactly the minimum level is enough')
  eq(evaluateDominoTableAdmission(open({ balance: false }).deps, { profileId: 'p1', playerLevel: 10, entryFee: 5000 }), { ok: false, code: 'private_room_insufficient_balance', message: 'Недостатъчен баланс за маса със залог 5000 жълтици.' })
  // Строгият каталог е допълнителна защита: ред, който общата проверка приема, но каталогът отхвърля (напр. невалидна комисиона) → fail-closed.
  eq(evaluateDominoTableAdmission(open({ strictLevel: 'null' }).deps, { profileId: 'p1', playerLevel: 10, entryFee: 5000 }), { ok: false, code: 'private_room_stake_unavailable', message: 'Този залог вече не е наличен. Изберете друг залог.' })
  // (в) Реалният каталог (временна база) + шева: нивата и комисионите идват от match_rooms; нищо не се променя.
  const catalog = makeCatalog()
  try {
    const store = await createMatchRoomsStore(catalog.path)
    const reader = createEntryLevelCatalogReader(store)
    const before = catalog.rows()
    const real = { catalog: reader, eligibility: { getRoom: (fee: number) => store.getRoom(fee), hasEnoughBalance: () => true }, paidMatchesAvailable: true }
    const level10 = evaluateDominoTableAdmission(real, { profileId: 'p1', playerLevel: 3, entryFee: 10_000 })
    ok(level10.ok && level10.level.siteCommissionBps === 2500 && level10.level.minLevel === 1, 'the commission and the minimum level come from match_rooms')
    eq(evaluateDominoTableAdmission(real, { profileId: 'p1', playerLevel: 3, entryFee: 20_000 }).ok, false, 'level 5 is required for 20000')
    eq(evaluateDominoTableAdmission(real, { profileId: 'p1', playerLevel: 5, entryFee: 20_000 }).ok, true)
    eq(evaluateDominoTableAdmission(real, { profileId: 'p1', playerLevel: 9, entryFee: 15_000 }).ok, false, 'a disabled level is refused')
    eq(evaluateDominoTableAdmission({ ...real, paidMatchesAvailable: undefined }, { profileId: 'p1', playerLevel: 9, entryFee: 10_000 }).ok, false, 'the production wiring (no seam) refuses every level')
    eq(catalog.rows(), before, 'admission never writes to match_rooms')
  } finally {
    catalog.dispose()
  }
  // (г) Продукционният код не отваря шева: нищо извън папката tables/ не го подава или ползва.
  for (const file of walk(srcDir).filter((path) => path.endsWith('.ts') && !path.startsWith(tablesDir))) {
    const code = stripComments(readFileSync(file, 'utf8'))
    ok(!/paidMatchesAvailable|DOMINO_PAID_MATCHES_AVAILABLE|evaluateDominoTableAdmission|evaluateDominoPaidMatchGate/.test(code), `${file.slice(srcDir.length + 1)}: does not open the paid-match seam`)
  }
})

// ── [7] Диференциален тест на извлечената обща проверка ─────────────────────

/** Дословно копие на СТАРАТА реализация от index.ts (преди извличането), параметризирана с хранилищата. */
function legacyCheckPrivateRoomStakeEligibility(
  matchRoomsStore: { getRoom: (stake: number) => { stakeAmount: number; minLevel: number; isEnabled: boolean } | null },
  matchEconomyStore: { hasEnoughBalance: (profileId: string, stake: number) => boolean },
  profileId: string,
  playerLevel: number | null,
  stake: number,
): PrivateRoomStakeEligibilityResult {
  const room = matchRoomsStore.getRoom(stake)
  if (!room || !room.isEnabled) {
    return {
      ok: false,
      code: 'private_room_stake_unavailable',
      message: 'Този залог вече не е наличен. Изберете друг залог.',
    }
  }

  const currentLevel = playerLevel ?? 1
  if (currentLevel < room.minLevel) {
    return {
      ok: false,
      code: 'private_room_level_required',
      message: `За залог ${room.stakeAmount} се изисква ниво ${room.minLevel}. Вашето ниво е ${currentLevel}.`,
    }
  }

  if (!matchEconomyStore.hasEnoughBalance(profileId, stake)) {
    return {
      ok: false,
      code: 'private_room_insufficient_balance',
      message: `Недостатъчен баланс за маса със залог ${room.stakeAmount} жълтици.`,
    }
  }

  return { ok: true }
}

await check('[7] общата проверка вход/ниво/баланс е ДИФЕРЕНЦИАЛНО еднаква със старата реализация от index.ts; index.ts само я делегира', () => {
  const rooms: Record<number, { stakeAmount: number; minLevel: number; isEnabled: boolean }> = {
    1000: { stakeAmount: 1000, minLevel: 1, isEnabled: true },
    5000: { stakeAmount: 5000, minLevel: 1, isEnabled: true },
    20000: { stakeAmount: 20000, minLevel: 5, isEnabled: true },
    50000: { stakeAmount: 50000, minLevel: 10, isEnabled: true },
    15000: { stakeAmount: 15000, minLevel: 1, isEnabled: false },
    99000: { stakeAmount: 99000, minLevel: 99, isEnabled: false },
  }
  let compared = 0
  for (const stake of [1000, 5000, 20000, 50000, 15000, 99000, 7777, 0, -1, 1.5, NaN]) {
    for (const level of [null, 0, 1, 2, 4, 5, 9, 10, 11, 99, 100]) {
      for (const funded of [true, false]) {
        const getRoom = (value: number) => rooms[value] ?? null
        const hasEnoughBalance = () => funded
        eq(evaluatePrivateRoomStakeEligibility({ getRoom, hasEnoughBalance }, 'p1', level, stake), legacyCheckPrivateRoomStakeEligibility({ getRoom }, { hasEnoughBalance }, 'p1', level, stake), `stake ${stake} level ${String(level)} funded ${funded}`)
        compared += 1
      }
    }
  }
  eq(compared, 11 * 11 * 2)
  // Балансът се пита само след успешна проверка на реда и нивото (както преди).
  const asked: string[] = []
  evaluatePrivateRoomStakeEligibility({ getRoom: (value) => rooms[value] ?? null, hasEnoughBalance: (profileId, stake) => { asked.push(`${profileId}:${stake}`); return true } }, 'p1', 1, 20000)
  eq(asked, [], 'no balance query when the level is too low')
  // index.ts: функцията е само обвивка към общия модул; съобщенията живеят на едно място; всички места за повикване са запазени.
  const index = readFileSync(resolve(srcDir, 'index.ts'), 'utf8')
  ok(/import \{ evaluatePrivateRoomStakeEligibility, type PrivateRoomStakeEligibilityResult \} from '\.\/economy\/privateRoomStakeEligibility\.js'/.test(index), 'index.ts imports the shared check')
  ok(/function checkPrivateRoomStakeEligibility\(\s*profileId: string,\s*playerLevel: number \| null,\s*stake: number,\s*\): PrivateRoomStakeEligibilityResult \{\s*return evaluatePrivateRoomStakeEligibility\(/.test(index), 'the wrapper keeps its signature and delegates')
  ok(!index.includes('Недостатъчен баланс за маса със залог') && !index.includes('се изисква ниво ${room.minLevel}'), 'the messages are no longer duplicated in index.ts')
  ok((index.match(/checkPrivateRoomStakeEligibility\(/g) ?? []).length >= 7, 'the call sites are unchanged (definition + at least six uses)')
  const shared = readFileSync(resolve(srcDir, 'economy/privateRoomStakeEligibility.ts'), 'utf8')
  ok((shared.match(/Недостатъчен баланс за маса със залог/g) ?? []).length === 1, 'one copy of the balance message')
  ok(!/\b(domino|Domino)\b/.test(stripComments(shared)), 'the shared module knows nothing about Domino')
})

// ── [8] Общите регистри ─────────────────────────────────────────────────────

await check('[8] общите регистри: идентификаторът на играта е валиден и непрекъснат; нищо не е свързано със сървъра (регистър на масите, покани, известия, глас)', () => {
  eq(DOMINO_GAME_ID, 'domino')
  ok(isGameTableGameId(DOMINO_GAME_ID), 'a valid shared game id')
  ok(!['belot', 'svara', 'ludo'].includes(DOMINO_GAME_ID), 'does not clash with the registered games')
  // 5А не регистрира нищо в общите услуги (това е 5В–5Е): нито един файл извън Домино не споменава играта.
  const outside = walk(srcDir).filter((path) => path.endsWith('.ts') && !path.includes(`${join('games', 'domino')}`))
  const mentions = outside.filter((file) => /domino/i.test(stripComments(readFileSync(file, 'utf8'))))
  eq(mentions.map((file) => file.slice(srcDir.length + 1).replace(/\\/g, '/')).sort(),['campaigns/campaignAdminStore.ts', 'campaigns/campaignArchiveStore.ts', 'campaigns/campaignCreditStore.ts', 'campaigns/campaignEarnHint.ts', 'campaigns/campaignEarnRuleSet.ts', 'campaigns/campaignGameHooks.ts', 'campaigns/campaignTableKind.ts', 'campaigns/campaignsStore.ts', 'core/serverTypes.ts', 'db/adminSettingsStore.ts', 'db/playerProgressStore.ts', 'db/profileDeletionExecutor.ts', 'db/profileDeletionParticipationChecks.ts', 'db/profileHardDeleteService.ts', 'diagnostics/netDiagSummary.ts', 'index.ts', 'monitoring/httpRouteClassifier.ts', 'protocol/messageTypes.ts', 'protocol/parseClientMessage.ts'], 'since 5V (and 5E: the net-flag catalogue name `dominoCtx` in the diagnostics whitelist) only the server entry, the two protocol hooks and the diagnostics whitelist mention Domino (no shared registry, service, notice or voice module)')
})

// ── [9] Изолация и документация ─────────────────────────────────────────────

await check('[9] изолация и документация: само чисти модули в tables/; без база, WebSocket, runtime, store; без миграции; раздел 39', () => {
  // 5А добавя първите шест файла; 5Б добавя още три (dominoParticipation, dominoWaitingRoomViews, dominoWaitingRoomsStore) — всички подлежат на същите правила по-долу.
  eq(readdirSync(tablesDir).sort(), ['dominoAccess.ts', 'dominoEntryCatalog.ts', 'dominoFeatureFlag.ts', 'dominoPaidMatchGate.ts', 'dominoParticipation.ts', 'dominoTableConfig.ts', 'dominoWaitingRoomViews.ts', 'dominoWaitingRoomsStore.ts', 'index.ts'])
  eq(readdirSync(resolve(srcDir, 'games/domino')).sort(), ['engine', 'finance', 'integration', 'persistence', 'protocol', 'recovery', 'runtime', 'shutdown', 'store', 'tables'])
  const allowedImports = new Set([
    'node:util', '../../../economy/entryLevelCatalog.js', '../../../economy/entryLevelCatalogReader.js', '../../../economy/privateRoomStakeEligibility.js', '../../../economy/prizeFormula.js', '../../../economy/entryLevelPolicy.js',
    '../../../tables/tableWaitTimeout.js', '../engine/index.js',
  ])
  for (const file of readdirSync(tablesDir)) {
    const source = readFileSync(join(tablesDir, file), 'utf8')
    const code = stripComments(source)
    const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.every((specifier) => allowedImports.has(specifier) || (specifier.startsWith('./') && specifier.endsWith('.js'))), `${file}: allowed imports only (${imports.join(', ')})`)
    ok(!/\b(setTimeout|setInterval|setImmediate|Math\.random|console\.|WebSocket|require\(|node:sqlite|better-sqlite3|\.prepare\(|\bINSERT\b|\bUPDATE\b|\bDELETE\b|upsertRoom|deleteRoom)/.test(code), `${file}: no timers, randomness, logging, sockets, database access or writes`)
    ok(!/(Belot|Svara|Ludo|belot|svara|ludo)\b/.test(code.replace(/GAME_PRIZE_FORMATS|PrivateRoom/g, '')), `${file}: no other game`)
    ok(!/\.\.\/(store|runtime|recovery|shutdown|persistence)\//.test(code), `${file}: not tied to the store, runtime, recovery or shutdown`)
    if (file === 'dominoFeatureFlag.ts') ok(/process\.env\[ENV_FLAG_NAME\]/.test(code) && code.includes("'DOMINO_TEST_ENABLED'"), 'the flag is the only environment read')
    else ok(!/process\.env/.test(code), `${file}: no environment access`)
  }
  // Етап 9А: подготвена е ЕДНА миграция — първата за Домино (точно свежата схема; check:domino-cancel-notice-stage9a [9]); изпълнението върху production е по нареждане.
  eq(readdirSync(resolve(__dirname, '../database/migrations')).filter((name) => /domino/i.test(name)), ['20261226_001_create_domino_store.sql', '20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql'], 'only the prepared Domino migrations exist (9A store; 9B statistics counters and campaigns)')
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-tables-stage5a'], 'tsx scripts/checkDominoTablesStage5A.ts')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    '## 39. Етап 5А', 'check:domino-tables-stage5a', 'dominoAccess', 'dominoTableConfig', 'dominoEntryCatalog', 'dominoPaidMatchGate', 'privateRoomStakeEligibility',
    'DOMINO_TEST_ENABLED', 'DOMINO_PRIZE_FORMATS', 'GAME_PRIZE_FORMATS', 'domino_paid_matches_unavailable', 'D1', 'D5', 'Етап 5Б НЕ е започнат',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino tables Stage 5A (check:domino-tables-stage5a): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exitCode = 1
