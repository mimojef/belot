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

console.log(`\nPassed: ${passed}, Failed: ${failed}`)
if (failed > 0) {
  process.exit(1)
}
