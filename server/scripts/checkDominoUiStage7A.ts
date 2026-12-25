/**
 * checkDominoUiStage7A — Етап 7А на Домино: сървърната страна на лобито-екран (достъп и опции за формата) + изолация + документация.
 *
 *   [1] Опциите на формата идват от общия каталог match_rooms: само активни нива, минимално ниво, наградата за 2 и 4 играча = общата формула (computePrizeBreakdown, една награда за победителя);
 *       времето за реакция 5/10/15/20/30 s (по подразбиране 15)
 *   [2] GET /api/games/domino/access: 404 при изключен флаг (за всички, вкл. admin), 401 без сесия, 403 без роля, 200 за допустима роля; 405 за друг метод; кеш забранен; точният набор от полета
 *   [3] Каталогът с грешка → 503 без детайли; маршрутът не засяга другите пътища
 *   [4] Сигналът в сесията (dominoTestAccess) = флаг + роля (същото решение като съобщенията на лобито); публичен режим няма
 *   [5] Свързване в index.ts: сигналът и маршрутът са регистрирани веднъж; Домино не е в публичния каталог (GAME_PRIZE_FORMATS, GET /api/rooms); преградата за платени мачове не е пипана (остава затворена) и не се подава
 *   [6] Визуалният тест е изолиран: преградата се отваря САМО в копие във временна папка; оригиналният код остава затворен; нищо не се пише във входните папки на сървъра
 *   [7] Документация: раздел 48 (Етап 7А) и записът за одобрението на Етап 6
 *
 * Пускане: npm run check:domino-ui-stage7a (от папка server). Без база и без мрежа.
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GAME_PRIZE_FORMATS } from '../src/economy/entryLevelCatalog.js'
import { buildPublicEntryCatalogPayload, createEntryLevelCatalogReader } from '../src/economy/entryLevelCatalogReader.js'
import { computePrizeBreakdown } from '../src/economy/prizeFormula.js'
import { DOMINO_ACCESS_PATH, buildDominoCreationOptions, handleDominoHttpRequest } from '../src/games/domino/integration/dominoHttp.js'
import { DOMINO_PAID_MATCHES_AVAILABLE, DOMINO_PRIZE_FORMATS, DOMINO_TURN_SECONDS_OPTIONS, canSessionAccessDomino, type DominoAccessSession } from '../src/games/domino/tables/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(here, '..')
const repoRoot = resolve(serverRoot, '..')
const read = (...parts: string[]): string => readFileSync(join(repoRoot, ...parts), 'utf8')

let passed = 0
let failed = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}

const ROWS = [
  { stakeAmount: 5000, minLevel: 1, isEnabled: true },
  { stakeAmount: 8000, minLevel: 3, isEnabled: true },
  { stakeAmount: 10000, minLevel: 1, isEnabled: false },
]
const reader = createEntryLevelCatalogReader({ listRooms: () => ROWS } as never)

type FakeResponse = { status: number; headers: Record<string, string>; body: any }
function call(method: string, pathname: string, session: DominoAccessSession, options: { flag?: boolean; catalog?: Parameters<typeof handleDominoHttpRequest>[3]['catalog'] } = {}): { handled: boolean; response: FakeResponse | null } {
  let response: FakeResponse | null = null
  const handled = handleDominoHttpRequest({ method, headers: {} } as unknown as IncomingMessage, {} as ServerResponse, pathname, {
    getSessionFromRequest: () => session,
    sendJsonResponse: (_res, status, payload, headers) => { response = { status, headers: headers ?? {}, body: payload } },
    catalog: options.catalog ?? reader,
    isFeatureEnabled: () => options.flag ?? true,
  })
  return { handled, response }
}
const session = (role: string): DominoAccessSession => ({ account: { role }, profile: { profileId: `p-${role}` } })

await check('[1] опциите на формата: активни нива от каталога, награда по общата формула, време за реакция 5–30 s', () => {
  const options = buildDominoCreationOptions(reader)
  assert.deepEqual(options.entries.map((entry) => entry.entryFee), [5000, 8000], 'само активните нива')
  assert.deepEqual(options.entries.map((entry) => entry.minLevel), [1, 3])
  for (const entry of options.entries) {
    for (const capacity of [2, 4] as const) {
      const expected = computePrizeBreakdown({ entryFee: entry.entryFee, paidEntries: capacity, winners: 1, siteCommissionBps: 2000 })
      assert.ok(expected.ok, 'формулата е валидна')
      assert.equal(entry.prizeByCapacity[capacity], expected.ok ? expected.breakdown.totalPrize : -1, `${entry.entryFee}/${capacity}`)
    }
  }
  assert.deepEqual(options.entries[0]!.prizeByCapacity, { 2: 8000, 4: 16000 }, 'пример: вход 5 000 → 8 000 / 16 000 (комисиона 20 %)')
  assert.deepEqual(options.turnSeconds.options, [...DOMINO_TURN_SECONDS_OPTIONS])
  assert.equal(options.turnSeconds.default, 15)
  assert.deepEqual(Object.keys(options).sort(), ['entries', 'turnSeconds'])
  assert.equal(JSON.stringify(options).includes('commission'), false, 'без вътрешни данни за комисиони')
  assert.equal(DOMINO_PRIZE_FORMATS.length, 2)
})

await check('[2] GET /api/games/domino/access: 404 / 401 / 403 / 200 / 405, без кеш, точен набор от полета', () => {
  const off = call('GET', DOMINO_ACCESS_PATH, session('admin'), { flag: false })
  assert.equal(off.response?.status, 404, 'флагът е първи — и администраторът получава 404')
  assert.deepEqual(off.response?.body, { ok: false, message: 'Not found.' }, 'неразличим от непознат маршрут')
  assert.equal(call('GET', DOMINO_ACCESS_PATH, null).response?.status, 401)
  assert.equal(call('GET', DOMINO_ACCESS_PATH, { account: { role: 'admin' }, profile: { profileId: null } }).response?.status, 401)
  for (const role of ['user', 'vip', 'player']) assert.equal(call('GET', DOMINO_ACCESS_PATH, session(role)).response?.status, 403, role)
  for (const role of ['admin', 'subadmin', 'pika_team', 'marketing', 'top_chat_admin']) {
    const ok = call('GET', DOMINO_ACCESS_PATH, session(role))
    assert.equal(ok.response?.status, 200, role)
    assert.deepEqual(Object.keys(ok.response!.body).sort(), ['access', 'creationOptions', 'ok'])
    assert.equal(ok.response!.body.access, 'granted')
    assert.equal(ok.response!.headers['Cache-Control'], 'no-store')
  }
  const post = call('POST', DOMINO_ACCESS_PATH, session('admin'))
  assert.equal(post.response?.status, 405)
  assert.equal(post.response?.headers.Allow, 'GET')
  for (const denied of [call('GET', DOMINO_ACCESS_PATH, null), call('GET', DOMINO_ACCESS_PATH, session('user'))]) assert.equal(denied.response?.headers['Cache-Control'], 'no-store')
})

await check('[3] каталог с грешка → 503 без детайли; другите пътища не се засягат', () => {
  const broken = { getCatalog: () => { throw new Error('secret internal failure') } }
  const failedCatalog = call('GET', DOMINO_ACCESS_PATH, session('admin'), { catalog: broken })
  assert.equal(failedCatalog.response?.status, 503)
  assert.equal(JSON.stringify(failedCatalog.response?.body).includes('secret'), false)
  for (const other of ['/api/games/svara/access', '/api/games/domino', '/api/games/domino/access/extra', '/api/rooms']) {
    const result = call('GET', other, session('admin'))
    assert.equal(result.handled, false, other)
    assert.equal(result.response, null)
  }
})

await check('[4] сигналът в сесията = флаг + роля (същото решение като на лобито); публичен режим няма', () => {
  const previous = process.env.DOMINO_TEST_ENABLED
  try {
    process.env.DOMINO_TEST_ENABLED = '1'
    for (const role of ['admin', 'subadmin', 'pika_team', 'marketing', 'top_chat_admin']) assert.equal(canSessionAccessDomino(session(role)), true, role)
    for (const role of ['user', 'vip', 'player']) assert.equal(canSessionAccessDomino(session(role)), false, role)
    assert.equal(canSessionAccessDomino(null), false)
    process.env.DOMINO_TEST_ENABLED = '0'
    assert.equal(canSessionAccessDomino(session('admin')), false, 'изключен флаг → никой')
    delete process.env.DOMINO_TEST_ENABLED
    assert.equal(canSessionAccessDomino(session('admin')), false, 'без флаг → никой')
  } finally {
    if (previous === undefined) delete process.env.DOMINO_TEST_ENABLED
    else process.env.DOMINO_TEST_ENABLED = previous
  }
})

await check('[5] index.ts: сигналът и маршрутът са регистрирани веднъж; Домино не е публично; преградата не е пипана', () => {
  const index = read('server', 'src', 'index.ts')
  assert.equal(index.split('dominoTestAccess: canSessionAccessDomino(session)').length - 1, 1, 'сигналът в сесията — веднъж')
  assert.equal(index.split('handleDominoHttpRequest(req, res, requestUrl.pathname').length - 1, 1, 'маршрутът — веднъж')
  assert.ok(index.indexOf('handleSvaraHttpRequest(req, res, requestUrl.pathname') < index.indexOf('handleDominoHttpRequest(req, res, requestUrl.pathname'), 'маршрутът е след този на „Свара“')
  assert.equal(/paidMatchesAvailable\s*:/.test(index), false, 'шевът на преградата не се подава от index.ts')
  assert.equal(DOMINO_PAID_MATCHES_AVAILABLE, false, 'преградата за платени мачове остава ЗАТВОРЕНА')
  assert.equal(GAME_PRIZE_FORMATS.some((format) => String(format.gameKey).includes('domino')), false, 'Домино не е в публичния каталог')
  const publicPayload = JSON.stringify(buildPublicEntryCatalogPayload(reader.getCatalog()))
  assert.equal(/domino/i.test(publicPayload), false, 'публичният entryCatalog не споменава Домино')
  const gate = read('server', 'src', 'games', 'domino', 'tables', 'dominoPaidMatchGate.ts')
  assert.ok(gate.includes('export const DOMINO_PAID_MATCHES_AVAILABLE = false as boolean'), 'константата в оригиналния файл е false')
})

await check('[6] визуалният тест е изолиран: преградата се отваря само в копие; нищо не се пише във входните папки', () => {
  const launcher = read('server', 'scripts', 'dominoLobbyVisualTest.ts')
  assert.ok(launcher.includes("join(serverDir, 'src', 'games', 'domino', 'tables', 'dominoPaidMatchGate.ts')"), 'преградата се променя в копието във временната папка')
  assert.ok(launcher.includes('mkdtemp(join(tmpdir(), '), 'временна папка')
  for (const line of launcher.split('\n')) {
    if (/^\s*\/\//.test(line) || /^\s*\*/.test(line) || line.includes('import ')) continue
    if (/\bwriteFile\(/.test(line)) assert.ok(/gateFile/.test(line), `единственият запис е в копието на преградата: ${line.trim()}`)
    if (/\brm\(/.test(line)) assert.ok(/isolated\.root/.test(line), `трие се само изолираната папка: ${line.trim()}`)
  }
  assert.ok(launcher.includes('const API_PORT = 3001'), 'порт 3001 (клиентът е свързан към него)')
  assert.ok(launcher.includes("DOMINO_TEST_ENABLED: '1'"), 'флагът се включва само за изолирания сървър')
  const pkg = JSON.parse(read('server', 'package.json')) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts['visual:domino-lobby'], 'tsx scripts/dominoLobbyVisualTest.ts')
  assert.equal(Object.values(pkg.scripts).some((script) => /DOMINO_PAID|paidMatches/.test(script)), false, 'никой npm скрипт не отваря преградата')
})

await check('[7] документация: раздел 48 (Етап 7А) и записът за одобрението на Етап 6', () => {
  const doc = read('docs', 'domino-architecture.md')
  assert.ok(/## 48\. Етап 7А/.test(doc), 'раздел 48')
  assert.ok(/финансов(ият)? одит[^\n]*APPROVED/i.test(doc), 'одобрението на Етап 6 е записано')
  assert.ok(doc.includes('visual:domino-lobby'), 'визуалният тест е описан')
})

await check('[8] банерите на Домино: WebP със същите размери като на „Свара“/„Човече“, без деформация, свързани в dominoBanners.ts', async () => {
  const sharp = (await import('sharp')).default
  const expected = [
    { file: 'domino-banner.webp', width: 1587, height: 548, like: 'svara-banner.webp', constant: 'DOMINO_CARD_BANNER_SRC' },
    { file: 'domino-lobby-banner.webp', width: 1643, height: 458, like: 'svara-lobby-banner.webp', constant: 'DOMINO_LOBBY_BANNER_SRC' },
  ]
  const banners = read('src', 'app', 'games', 'domino', 'dominoBanners.ts')
  for (const item of expected) {
    const path = join(repoRoot, 'public', 'images', 'games', item.file)
    const meta = await sharp(path).metadata()
    assert.equal(meta.format, 'webp', `${item.file}: формат`)
    assert.deepEqual([meta.width, meta.height], [item.width, item.height], `${item.file}: размери`)
    const reference = await sharp(join(repoRoot, 'public', 'images', 'games', item.like)).metadata()
    assert.deepEqual([meta.width, meta.height], [reference.width, reference.height], `${item.file}: същите размери като ${item.like} (без промяна на подредбата)`)
    assert.equal(meta.hasAlpha, false, `${item.file}: без alpha`)
    const size = readFileSync(path).length
    assert.ok(size > 20_000 && size <= 250_000, `${item.file}: оптимизиран (${Math.round(size / 1024)} KB)`)
    assert.ok(banners.includes(`export const ${item.constant}: string | null = '/images/games/${item.file}'`), `${item.file}: свързан в dominoBanners.ts`)
  }
})

console.log(`\nDomino UI Stage 7A (check:domino-ui-stage7a): ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
