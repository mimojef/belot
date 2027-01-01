/**
 * checkNativePlatform.ts
 *
 * Проверки за платформения слой на native (Capacitor) прототипа — Етап 1А:
 *
 *  A) Поведенчески тестове на чистите модули: защитата „без реални плащания“
 *     (кои заявки се отказват, отговорът, прозрачното пропускане на останалото)
 *     и преобразуването origin → WebSocket адрес.
 *  B) Конфигурация на build-а през реалния vite resolveConfig: native режимът
 *     изисква https origin, отказва production и не включва vite-plugin-pwa;
 *     уеб режимът остава непроменен (PWA включен, native константи изключени).
 *  C) Source-text проверки за wiring-а (адресите, PWA, реклами/Pixel).
 *
 * Изпълнява се в Node.js чрез tsx, без build и без мрежа.
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { resolveConfig } from 'vite'
import {
  NATIVE_PAYMENTS_DISABLED_CODE,
  createNativePaymentsGuardedFetch,
  isPaymentInitiationPath,
  shouldBlockPaymentRequest,
} from '../src/platform/nativePaymentsGuard'
import {
  IS_NATIVE_APP,
  deriveWebSocketUrl,
  getNativeServerOrigin,
  getNativeServerWebSocketUrl,
} from '../src/platform/runtimeConfig'
import { absolutizeServerMediaUrlsInJson, createNativeMediaUrlFetch } from '../src/platform/nativeMediaUrls'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..')

let passed = 0
let failed = 0

function pass(label: string): void {
  passed++
  console.log(`  PASS  ${label}`)
}
function fail(label: string, reason: string): void {
  failed++
  console.error(`  FAIL  ${label}: ${reason}`)
}
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    pass(label)
  } catch (err) {
    fail(label, err instanceof Error ? err.message : String(err))
  }
}
function assert(condition: boolean, msg: string): void {
  if (!condition) throw new Error(msg)
}

const BASE = 'https://app.pika.bg/lobby'
const PAYMENT_PATHS = [
  '/api/shop/checkout',
  '/api/vip/checkout',
  '/api/shop/offer-checkout',
  '/api/shop/bundle-checkout',
  '/api/shop/purchases/6f1c2d9e-0000-4000-8000-000000000001/resume-checkout',
  '/api/profile-customization/checkout',
]
const NON_PAYMENT_PATHS = [
  '/api/shop/purchases',
  '/api/shop/offer-purchases',
  '/api/shop/bundle-purchases',
  '/api/profile-customization',
  '/api/auth/login',
  '/api/voice/token',
  '/health',
  '/api/checkout-history-not-a-checkout/list',
]

// ─── A) Защитата „без реални плащания“ ─────────────────────────────────────

await check('[A1] всички 6 маршрута, започващи плащане, се разпознават', () => {
  for (const path of PAYMENT_PATHS) assert(isPaymentInitiationPath(path), `не е разпознат: ${path}`)
})

await check('[A2] неплатежните маршрути (вкл. списъци на покупки) не се разпознават', () => {
  for (const path of NON_PAYMENT_PATHS) assert(!isPaymentInitiationPath(path), `разпознат погрешно: ${path}`)
})

await check('[A3] блокира само POST; относителен, абсолютен, URL и Request вход', () => {
  for (const path of PAYMENT_PATHS) {
    assert(shouldBlockPaymentRequest(path, { method: 'POST' }, BASE), `POST ${path} (относителен) трябва да е блокиран`)
    assert(shouldBlockPaymentRequest(`https://mobile-test.pika.bg${path}`, { method: 'post' }, BASE), `POST ${path} (абсолютен) трябва да е блокиран`)
    assert(shouldBlockPaymentRequest(new URL(`https://mobile-test.pika.bg${path}`), { method: 'POST' }, BASE), `POST ${path} (URL) трябва да е блокиран`)
    assert(shouldBlockPaymentRequest(new Request(`https://mobile-test.pika.bg${path}`, { method: 'POST' }), undefined, BASE), `POST ${path} (Request) трябва да е блокиран`)
    assert(!shouldBlockPaymentRequest(path, { method: 'GET' }, BASE), `GET ${path} не трябва да е блокиран`)
    assert(!shouldBlockPaymentRequest(path, undefined, BASE), `подразбиращ се GET ${path} не трябва да е блокиран`)
  }
  assert(!shouldBlockPaymentRequest('/api/auth/login', { method: 'POST' }, BASE), 'POST към вход не се блокира')
  assert(!shouldBlockPaymentRequest('/api/shop/purchases', { method: 'POST' }, BASE), 'POST към списъка покупки не се блокира')
})

await check('[A4] обвитият fetch връща { ok:false, code, message } със статус 403 и НЕ вика истинския fetch', async () => {
  let calls = 0
  const real: typeof fetch = async () => {
    calls++
    return new Response('real')
  }
  const guarded = createNativePaymentsGuardedFetch(real, BASE)
  const response = await guarded('https://mobile-test.pika.bg/api/shop/checkout', { method: 'POST', body: '{}' })
  assert(calls === 0, 'истинският fetch е извикан за блокирана заявка')
  assert(response.status === 403, `статус ${response.status}`)
  const body = await response.json() as { ok?: boolean; code?: string; message?: string }
  assert(body.ok === false && body.code === NATIVE_PAYMENTS_DISABLED_CODE, 'грешен код/ok')
  assert(typeof body.message === 'string' && body.message.length > 0, 'липсва съобщение към потребителя')
})

await check('[A5] обвитият fetch пропуска останалите заявки непроменени (същите аргументи)', async () => {
  const seen: Array<{ input: unknown; init: unknown }> = []
  const real: typeof fetch = async (input, init) => {
    seen.push({ input, init })
    return new Response('ok')
  }
  const guarded = createNativePaymentsGuardedFetch(real, BASE)
  const init = { method: 'POST', credentials: 'include' as const, body: '{"a":1}' }
  const response = await guarded('https://mobile-test.pika.bg/api/auth/login', init)
  assert(await response.text() === 'ok', 'отговорът не е предаден')
  assert(seen.length === 1 && seen[0]!.input === 'https://mobile-test.pika.bg/api/auth/login' && seen[0]!.init === init, 'аргументите са променени')
})

await check('[A6] deriveWebSocketUrl: https→wss, http→ws, път /ws', () => {
  assert(deriveWebSocketUrl('https://mobile-test.pika.bg') === 'wss://mobile-test.pika.bg/ws', 'https')
  assert(deriveWebSocketUrl('http://10.0.2.2:3001') === 'ws://10.0.2.2:3001/ws', 'http с порт')
})

await check('[A7] извън native билд (този процес) слоят е изключен: IS_NATIVE_APP=false, без адреси', () => {
  assert(IS_NATIVE_APP === false, 'IS_NATIVE_APP')
  assert(getNativeServerOrigin() === null, 'origin')
  assert(getNativeServerWebSocketUrl() === null, 'ws url')
})

// ─── A2) Абсолютни адреси на медията (аватари/галерия/подаръци) ─────────────

const ORIGIN = 'https://mobile-test.pika.bg'

await check('[A8] absolutizeServerMediaUrlsInJson: /uploads/ и галерия стават абсолютни; /assets/ и абсолютните — не', () => {
  const input = JSON.stringify({
    avatarUrl: '/uploads/avatars/a%20b.webp',
    imageUrl: '/api/profiles/p-1/gallery/img-2',
    giftImageUrl: '/uploads/gift-items/x.webp',
    preset: '/assets/avatars/male/1.png',
    absolute: 'https://cdn.example.com/uploads/x.png',
    nested: { list: ['/uploads/campaign-themes/c1/archive/t.webp', '/assets/x.png'], n: 5, ok: true, nothing: null },
    other: '/api/shop/purchases',
    galleryWrongShape: '/api/profiles/p-1/avatar',
  })
  const out = JSON.parse(absolutizeServerMediaUrlsInJson(input, ORIGIN)) as Record<string, any>
  assert(out.avatarUrl === `${ORIGIN}/uploads/avatars/a%20b.webp`, `avatarUrl=${out.avatarUrl}`)
  assert(out.imageUrl === `${ORIGIN}/api/profiles/p-1/gallery/img-2`, `imageUrl=${out.imageUrl}`)
  assert(out.giftImageUrl === `${ORIGIN}/uploads/gift-items/x.webp`, 'gift-items')
  assert(out.nested.list[0] === `${ORIGIN}/uploads/campaign-themes/c1/archive/t.webp`, 'елемент на масив')
  assert(out.preset === '/assets/avatars/male/1.png', 'пакетираните /assets/ не се пипат')
  assert(out.nested.list[1] === '/assets/x.png', 'масив с /assets/ не се пипа')
  assert(out.absolute === 'https://cdn.example.com/uploads/x.png', 'абсолютните адреси не се пипат')
  assert(out.other === '/api/shop/purchases' && out.galleryWrongShape === '/api/profiles/p-1/avatar', 'други /api/ пътища не се пипат')
  assert(out.nested.n === 5 && out.nested.ok === true && out.nested.nothing === null, 'другите типове са непроменени')
})

await check('[A9] absolutizeServerMediaUrlsInJson: ключове, вградени/ескейпнати низове и съобщения без медия остават байт по байт', () => {
  const keyLike = '{"/uploads/x":1,"k":"v"}'
  assert(absolutizeServerMediaUrlsInJson(keyLike, ORIGIN) === keyLike, 'ключ, започващ с /uploads/, не бива да се пипа')
  const embedded = '{"text":"виж \\"/uploads/x.webp\\" тук","url2":"see /uploads/x.webp"}'
  assert(absolutizeServerMediaUrlsInJson(embedded, ORIGIN) === embedded, 'вграден път в по-дълъг текст не се пипа')
  const none = '{"type":"room_snapshot","seats":[1,2,3],"avatarUrl":null}'
  assert(absolutizeServerMediaUrlsInJson(none, ORIGIN) === none, 'съобщение без медия трябва да е идентично')
  const out = absolutizeServerMediaUrlsInJson('{"a":"/uploads/a.webp","b":"/uploads/b.webp"}', ORIGIN)
  assert(out === `{"a":"${ORIGIN}/uploads/a.webp","b":"${ORIGIN}/uploads/b.webp"}`, `повече от един низ: ${out}`)
})

function fakeResponse(body: string | null, url: string, init: ResponseInit = { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } }): Response {
  const response = new Response(body, init)
  Object.defineProperty(response, 'url', { value: url })
  return response
}

await check('[A10] createNativeMediaUrlFetch: пренаписва JSON от game сървъра, запазва status/headers, подава същите аргументи', async () => {
  const seen: Array<{ input: unknown; init: unknown }> = []
  const real: typeof fetch = async (input, init) => {
    seen.push({ input, init })
    return fakeResponse('{"ok":true,"session":{"profile":{"avatarUrl":"/uploads/avatars/me.webp"}}}', `${ORIGIN}/api/auth/me`, {
      status: 200,
      statusText: 'OK',
      headers: { 'Content-Type': 'application/json', 'Content-Length': '999', 'X-Test': 'yes' },
    })
  }
  const wrapped = createNativeMediaUrlFetch(real, ORIGIN)
  const init = { credentials: 'include' as const }
  const response = await wrapped(`${ORIGIN}/api/auth/me`, init)
  assert(seen.length === 1 && seen[0]!.input === `${ORIGIN}/api/auth/me` && seen[0]!.init === init, 'аргументите са променени')
  assert(response.status === 200 && response.statusText === 'OK' && response.headers.get('x-test') === 'yes', 'status/headers не са запазени')
  assert(response.headers.get('content-length') === null, 'content-length трябва да е премахнат след промяната на тялото')
  const body = await response.json() as { session: { profile: { avatarUrl: string } } }
  assert(body.session.profile.avatarUrl === `${ORIGIN}/uploads/avatars/me.webp`, `avatarUrl=${body.session.profile.avatarUrl}`)
})

await check('[A11] createNativeMediaUrlFetch: непроменени отговори се връщат САМИТЕ (същият обект); не-JSON, 204, чужд url и грешки — също', async () => {
  const cases: Array<{ label: string; response: Response }> = [
    { label: 'JSON без медия', response: fakeResponse('{"ok":true}', `${ORIGIN}/api/x`) },
    { label: 'не-JSON', response: fakeResponse('/uploads/a.webp', `${ORIGIN}/uploads/a.webp`, { status: 200, headers: { 'Content-Type': 'text/plain' } }) },
    { label: 'чужд url', response: fakeResponse('{"a":"/uploads/a.webp"}', 'https://other.example.com/api/x') },
    { label: 'синтетичен (без url)', response: fakeResponse('{"a":"/uploads/a.webp"}', '') },
    { label: '204', response: fakeResponse(null, `${ORIGIN}/api/x`, { status: 204, headers: { 'Content-Type': 'application/json' } }) },
    { label: 'грешка 401 без медия', response: fakeResponse('{"ok":false,"message":"x"}', `${ORIGIN}/api/auth/me`, { status: 401, headers: { 'Content-Type': 'application/json' } }) },
  ]
  for (const { label, response } of cases) {
    const wrapped = createNativeMediaUrlFetch(async () => response, ORIGIN)
    assert(await wrapped(`${ORIGIN}/api/x`) === response, `${label}: трябва да се върне оригиналният Response`)
  }
  const error401 = createNativeMediaUrlFetch(async () => fakeResponse('{"avatarUrl":"/uploads/a.webp"}', `${ORIGIN}/api/x`, { status: 401, headers: { 'Content-Type': 'application/json' } }), ORIGIN)
  assert((await error401(`${ORIGIN}/api/x`)).status === 401, 'статус 401 трябва да се запази при промяна на тялото')
})

// ─── B) Build конфигурация през реалния vite resolveConfig ─────────────────

async function resolveWith(mode: string, origin: string | undefined, extra: Record<string, string> = {}) {
  const saved = { ...process.env }
  try {
    delete process.env.PIKA_NATIVE_SERVER_ORIGIN
    delete process.env.PIKA_NATIVE_ALLOW_PRODUCTION
    if (origin !== undefined) process.env.PIKA_NATIVE_SERVER_ORIGIN = origin
    Object.assign(process.env, extra)
    return await resolveConfig({ root: REPO_ROOT, configFile: join(REPO_ROOT, 'vite.config.ts'), mode }, 'build', 'production')
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  }
}

async function expectRejected(origin: string | undefined, extra: Record<string, string>, pattern: RegExp): Promise<void> {
  let message: string | null = null
  try {
    await resolveWith('native', origin, extra)
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  assert(message !== null, `очаквано е отхвърляне за ${String(origin)}`)
  assert(pattern.test(message), `грешно съобщение за ${String(origin)}: ${message}`)
}

await check('[B1] native без PIKA_NATIVE_SERVER_ORIGIN → build грешка (няма мълчалив сървър по подразбиране)', async () => {
  await expectRejected(undefined, {}, /задължителна/)
})

await check('[B2] native отказва http://, адрес с път и невалиден адрес', async () => {
  await expectRejected('http://mobile-test.pika.bg', {}, /https/)
  await expectRejected('https://mobile-test.pika.bg/api', {}, /чист origin/)
  await expectRejected('https://mobile-test.pika.bg/?x=1', {}, /чист origin/)
  await expectRejected('не е адрес', {}, /валиден адрес/)
})

await check('[B3] native отказва production (pika.bg / www.pika.bg), освен с изричен флаг', async () => {
  await expectRejected('https://www.pika.bg', {}, /production/)
  await expectRejected('https://pika.bg', {}, /production/)
  const override = await resolveWith('native', 'https://www.pika.bg', { PIKA_NATIVE_ALLOW_PRODUCTION: '1' })
  assert(override.define?.__PIKA_NATIVE_SERVER_ORIGIN__ === JSON.stringify('https://www.pika.bg'), 'изричният флаг не е уважен')
})

await check('[B4] валиден native режим: константи, отделна папка, без vite-plugin-pwa, заместен virtual:pwa-register', async () => {
  const config = await resolveWith('native', 'https://mobile-test.pika.bg/')
  assert(config.define?.__PIKA_NATIVE__ === 'true', `__PIKA_NATIVE__=${String(config.define?.__PIKA_NATIVE__)}`)
  assert(config.define?.__PIKA_NATIVE_SERVER_ORIGIN__ === JSON.stringify('https://mobile-test.pika.bg'), 'origin не е нормализиран')
  assert(config.build.outDir.replace(/\\/g, '/').endsWith('/dist-native') || config.build.outDir === 'dist-native', `outDir=${config.build.outDir}`)
  assert(!config.plugins.some((plugin) => plugin.name.startsWith('vite-plugin-pwa')), 'vite-plugin-pwa не бива да е включен в native')
  const aliases = JSON.stringify(config.resolve.alias)
  assert(aliases.includes('virtual:pwa-register') && aliases.includes('pwaRegisterNativeStub'), 'липсва заместителят на virtual:pwa-register')
})

await check('[B5] уеб режимът е непроменен: PWA включен, native изключен, папка dist', async () => {
  const config = await resolveWith('production', 'https://mobile-test.pika.bg')
  assert(config.define?.__PIKA_NATIVE__ === 'false', `__PIKA_NATIVE__=${String(config.define?.__PIKA_NATIVE__)}`)
  assert(config.define?.__PIKA_NATIVE_SERVER_ORIGIN__ === 'null', 'origin трябва да е null в уеб билд')
  assert(config.build.outDir === 'dist', `outDir=${config.build.outDir}`)
  assert(config.plugins.some((plugin) => plugin.name.startsWith('vite-plugin-pwa')), 'vite-plugin-pwa липсва в уеб билд')
  assert(!JSON.stringify(config.resolve.alias).includes('pwaRegisterNativeStub'), 'заместителят не бива да е активен в уеб билд')
})

await check('[B6] viewport-fit=cover само в native: плъгинът добавя мета стойността (веднъж), в уеб го няма, index.html е непроменен', async () => {
  const nativeConfig = await resolveWith('native', 'https://mobile-test.pika.bg')
  const plugin = nativeConfig.plugins.find((p) => p.name === 'pika-native-viewport-fit-cover')
  assert(plugin !== undefined, 'плъгинът липсва в native')
  const hook = plugin!.transformIndexHtml as unknown as { handler: (html: string) => string }
  const html = '<head><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head>'
  const once = hook.handler(html)
  assert(once.includes('content="width=device-width, initial-scale=1.0, viewport-fit=cover"'), `резултат: ${once}`)
  assert(hook.handler(once) === once, 'повторно прилагане не бива да дублира viewport-fit')
  assert(hook.handler('<head></head>') === '<head></head>', 'без viewport мета HTML-ът не се променя')
  const webConfig = await resolveWith('production', undefined)
  assert(!webConfig.plugins.some((p) => p.name === 'pika-native-viewport-fit-cover'), 'плъгинът не бива да е в уеб билд')
  const indexHtml = await readFile(join(REPO_ROOT, 'index.html'), 'utf8')
  assert(!indexHtml.includes('viewport-fit'), 'index.html (уеб) не бива да съдържа viewport-fit')
})

// ─── C) Source-text wiring ─────────────────────────────────────────────────

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}
async function readSource(...parts: string[]): Promise<string> {
  return stripComments((await readFile(join(REPO_ROOT, ...parts), 'utf8')).replace(/\r\n/g, '\n'))
}

await check('[C1] main.ts: bootstrap е първи страничен ефект след стилове; getApiBaseUrl ползва native origin', async () => {
  const raw = (await readFile(join(REPO_ROOT, 'src', 'main.ts'), 'utf8')).replace(/\r\n/g, '\n')
  const imports = raw.split('\n').filter((line) => line.startsWith('import '))
  assert(imports[0] === "import './style.css'", 'първи import трябва да е стиловете')
  assert(imports[1] === "import './platform/nativeBootstrap'", 'втори import трябва да е nativeBootstrap')
  const main = stripComments(raw)
  const body = main.slice(main.indexOf('function getApiBaseUrl()'), main.indexOf('async function readAuthResponse'))
  assert(body.includes('getNativeServerOrigin()'), 'getApiBaseUrl не ползва getNativeServerOrigin')
  assert(body.indexOf('getNativeServerOrigin()') < body.indexOf("'localhost'"), 'native проверката трябва да е преди localhost логиката')
})

await check('[C2] createGameServerClient: подразбиращият се WS адрес е native-aware, уеб логиката е запазена', async () => {
  const src = await readSource('src', 'app', 'network', 'createGameServerClient.ts')
  const body = src.slice(src.indexOf('function getDefaultServerUrl()'), src.indexOf('function tableCreateSettingsFields'))
  assert(body.includes('getNativeServerWebSocketUrl()'), 'няма native WS адрес')
  assert(body.includes("window.location.host}/ws"), 'уеб пътят е променен')
})

await check('[C3] pwa.ts: initPwa излиза в native преди registerSW; standalone е true в native', async () => {
  const src = await readSource('src', 'pwa.ts')
  const init = src.slice(src.indexOf('export function initPwa'), src.indexOf('registerSW({'))
  assert(/if \(IS_NATIVE_APP\) return/.test(init), 'initPwa няма native изход преди registerSW')
  assert(/isRunningAsStandalone\(\): boolean \{\n\s*if \(IS_NATIVE_APP\) return true/.test(src), 'isRunningAsStandalone не е true в native')
})

await check('[C4] AdSense и Meta Pixel: защита във входната точка и във всеки инжектор', async () => {
  const analytics = await readSource('src', 'app', 'analytics', 'initializeAnalytics.ts')
  assert(/export function initializeAnalytics\(\): void \{\n\s*if \(IS_NATIVE_APP\) return/.test(analytics), 'initializeAnalytics')
  const adsense = await readSource('src', 'app', 'analytics', 'loadAdSense.ts')
  assert(/export function enableAdSenseIfConsented\(\): void \{\n\s*if \(IS_NATIVE_APP\) return/.test(adsense), 'enableAdSenseIfConsented')
  const pixel = await readSource('src', 'app', 'analytics', 'metaPixel.ts')
  assert(/export function initMetaPixelIfConsented\(\): void \{\n\s*if \(IS_NATIVE_APP\) return/.test(pixel), 'initMetaPixelIfConsented')
})

await check('[C5] native wrapper-ът не съдържа бизнес логика и Capacitor не е импортиран от клиентския код', async () => {
  const { readdir } = await import('node:fs/promises')
  async function walk(dir: string): Promise<string[]> {
    const out: string[] = []
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...await walk(full))
      else if (full.endsWith('.ts')) out.push(full)
    }
    return out
  }
  for (const file of await walk(join(REPO_ROOT, 'src'))) {
    const text = await readFile(file, 'utf8')
    assert(!/from ['"]@capacitor\//.test(text), `${file} импортира @capacitor (Етап 1А не добавя native плъгини в клиента)`)
  }
})

await check('[C6] медийни адреси: WS съобщенията и HTTP JSON минават през нормализацията само в native; bootstrap-ът я слага след защитата на плащанията', async () => {
  const client = await readSource('src', 'app', 'network', 'createGameServerClient.ts')
  const normalize = client.slice(client.indexOf('function normalizeServerMessageText'), client.indexOf('function safeParseServerMessage'))
  assert(/if \(!IS_NATIVE_APP\) return rawText/.test(normalize), 'normalizeServerMessageText няма уеб изход')
  assert(normalize.includes('absolutizeServerMediaUrlsInJson(rawText, serverOrigin)'), 'няма абсолютизиране')
  const parse = client.slice(client.indexOf('function safeParseServerMessage'), client.indexOf('export function createGameServerClient'))
  assert(parse.includes('JSON.parse(normalizeServerMessageText(rawText))'), 'safeParseServerMessage не ползва нормализацията')
  const bootstrap = await readSource('src', 'platform', 'nativeBootstrap.ts')
  assert(bootstrap.indexOf('installNativePaymentsGuard(window)') > -1 && bootstrap.indexOf('installNativePaymentsGuard(window)') < bootstrap.indexOf('installNativeMediaUrlFetch(window'), 'медийният fetch трябва да е след защитата на плащанията')
  assert(/if \(IS_NATIVE_APP\) \{/.test(bootstrap), 'bootstrap-ът не е под IS_NATIVE_APP')
})

await check('[C7] мобилен polish: име Pika.bg, splash и икони в ресурсите, SystemBars конфигурация; оригиналните PWA иконите не се пишат от генератора', async () => {
  const res = (...parts: string[]) => join(REPO_ROOT, 'mobile', 'android', 'app', 'src', 'main', 'res', ...parts)
  const { access, readdir } = await import('node:fs/promises')
  const strings = await readFile(res('values', 'strings.xml'), 'utf8')
  assert(/<string name="app_name">Pika\.bg<\/string>/.test(strings), 'app_name трябва да е Pika.bg')
  const manifest = await readFile(join(REPO_ROOT, 'mobile', 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8')
  assert(manifest.includes('android:label="@string/app_name"'), 'лаунчър етикетът не ползва app_name')
  const styles = await readFile(res('values', 'styles.xml'), 'utf8')
  assert(styles.includes('windowSplashScreenBackground') && styles.includes('windowSplashScreenAnimatedIcon') && styles.includes('@drawable/splash_icon'), 'launch темата няма splash атрибути')
  const splash = await readFile(res('drawable', 'splash.xml'), 'utf8')
  assert(splash.includes('@color/pika_background') && splash.includes('@drawable/splash_icon'), 'drawable/splash.xml')
  for (const dir of await readdir(res())) {
    assert(!(await readdir(res(dir))).includes('splash.png'), `остатъчен splash.png в ${dir} (дублира splash.xml)`)
  }
  await access(res('drawable-xxhdpi', 'splash_icon.png'))
  for (const density of ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) {
    for (const name of ['ic_launcher.png', 'ic_launcher_round.png', 'ic_launcher_foreground.png']) await access(res(`mipmap-${density}`, name))
  }
  const config = JSON.parse(await readFile(join(REPO_ROOT, 'mobile', 'capacitor.config.json'), 'utf8')) as { appName?: string; plugins?: { SystemBars?: { style?: string; initialViewportFitValueHint?: string } } }
  assert(config.appName === 'Pika.bg', 'capacitor appName')
  assert(config.plugins?.SystemBars?.style === 'DARK' && config.plugins.SystemBars.initialViewportFitValueHint === 'cover', 'SystemBars конфигурацията')
  const generator = await readFile(join(REPO_ROOT, 'mobile', 'tools', 'generate-android-assets.mjs'), 'utf8')
  assert(!/writeFile\([^)]*SOURCE_ICON/.test(generator) && /const target = join\(RES_DIR, relativePath\)/.test(generator), 'генераторът не бива да пише по изходния PWA файл')
})

console.log(`\nPassed: ${passed}, Failed: ${failed}`)
if (failed > 0) {
  process.exit(1)
}
