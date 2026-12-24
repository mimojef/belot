/**
 * checkVipCommunicationBrowserReal.ts — „VIP ограничения за общуване“ в РЕАЛЕН браузър (Playwright) с истинския клиент
 * (Vite) срещу РЕАЛЕН изолиран сървър, с обикновен профил (без VIP). Проследява реалните WS команди от интерфейса.
 *
 *   npx tsx scripts/checkVipCommunicationBrowserReal.ts   (от корена на проекта)
 *
 * При ВКЛЮЧЕНИ ограничения (съществуващото поведение):
 *  [B1] тап върху полето за писане в „Общи“ и „Лафче“ отваря VIP попъпа с подаръка „Вземи N дни безплатно“ (N = 5)
 *  [B2] „Вземи 5 дни безплатно“ дава реален VIP за 5 дни, полето се отключва и публикацията се изпраща
 * При ИЗКЛЮЧЕНИ ограничения (втори обикновен профил; страницата е отворена ПРЕДИ промяната — без презареждане):
 *  [B3] смяната стига до отворената страница; тап върху полето в „Общи“ НЕ показва попъп; публикацията се изпраща
 *  [B4] същото в „Лафче“
 *  [B5] отговор на съществуваща публикация (бутон „Отговори“): без попъп, отговорът се изпраща
 *  [B6] реалните WS команди от интерфейса: send_topic_message ×2 (общи, лафче) и send_topic_reply; БЕЗ create_topic;
 *       няма отказ vip_required; профилът остава без VIP
 *  [B7] свежо зареждане на страницата при ИЗКЛ.: полето е отключено още от началото
 *
 * Нова маса — опцията „Гласов чат“ (Белот, „Свара“, „Не се сърди човече“; реален клиент + fake LiveKit):
 *  [B8]  Белот: ВКЛ. — заключен ред с текст „VIP привилегия“; ИЗКЛ. — отключен ред, ИДЕНТИЧЕН на този за VIP потребител
 *        (без текст за VIP привилегия); превключването ВКЛ./ИЗКЛ. работи НА ЖИВО при отворен попъп (без презареждане);
 *        създаване с глас от обикновен профил
 *  [B9]  „Свара“: същото (заключване/отключване на живо) и създаване с глас
 *  [B10] „Човече“: същото и създаване с глас
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createServer as createViteServer } from 'vite'
import { TEST_REGISTRATION_SECRET, configureDirectRegistrationForTest, prepareDirectRegistration } from '../server/scripts/fixtures/directRegistrationTestEnv'

const projectRoot = process.cwd()
const serverRoot = resolve(projectRoot, 'server')
const PASSWORD = 'VipCommBrowser1!'
const DAY = 86_400_000
const GIFT_DAYS = 5

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void>): Promise<void> {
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
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      if (address === null || typeof address === 'string') { srv.close(() => reject(new Error('Няма порт'))); return }
      const { port } = address
      srv.close(() => resolvePort(port))
    })
  })
}

// ─── Изолиран сървър ────────────────────────────────────────────────────────────────────────────────────────────────
async function createIsolated(): Promise<{ serverDir: string; dbFile: string; cleanup: () => Promise<void> }> {
  const tmp = await mkdtemp(join(tmpdir(), 'belot-vip-comm-browser-'))
  const serverDir = join(tmp, 'server')
  await mkdir(serverDir, { recursive: true })
  await cp(join(serverRoot, 'src'), join(serverDir, 'src'), { recursive: true, preserveTimestamps: true })
  await cp(join(serverRoot, 'dist'), join(serverDir, 'dist'), { recursive: true, preserveTimestamps: true })
  await mkdir(join(serverDir, 'database', 'data'), { recursive: true })
  await cp(join(serverRoot, 'database', 'migrations'), join(serverDir, 'database', 'migrations'), { recursive: true, preserveTimestamps: true })
  await cp(join(serverRoot, 'package.json'), join(serverDir, 'package.json'), { preserveTimestamps: true })
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(join(serverRoot, 'node_modules'), join(serverDir, 'node_modules'), linkType)
  await symlink(join(projectRoot, 'node_modules'), join(tmp, 'node_modules'), linkType)
  return {
    serverDir,
    dbFile: join(serverDir, 'database', 'data', 'belot-v2.sqlite'),
    cleanup: async () => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try { await rm(tmp, { recursive: true, force: true }); return } catch { await sleep(250) }
      }
    },
  }
}
// ─── Fake LiveKit (само за резервацията/създаването на гласови маси; Authorization се проверява) ─────────────────────
const LK_API_KEY = `APIbr${randomUUID().slice(0, 8)}`
const LK_API_SECRET = randomUUID() + randomUUID()
const fakeRooms = new Map<string, Set<string>>()
const fakeLiveKit = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = ''
  req.on('data', (c: Buffer) => { raw += c.toString('utf8') })
  req.on('end', () => {
    const reply = (status: number, payload: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)) }
    const header = req.headers.authorization
    const [h, pl, sig] = header?.startsWith('Bearer ') ? header.slice(7).split('.') : []
    if (!h || !pl || !sig || createHmac('sha256', LK_API_SECRET).update(`${h}.${pl}`).digest('base64url') !== sig) return reply(401, { code: 'unauthenticated', msg: 'bad' })
    const method = (req.url ?? '').split('/').pop() ?? ''
    const body = (raw === '' ? {} : JSON.parse(raw)) as Record<string, unknown>
    const room = String(body.room ?? body.name ?? '')
    if (method === 'CreateRoom') { if (!fakeRooms.has(room)) fakeRooms.set(room, new Set()); return reply(200, { name: room, sid: 'RM_x', maxParticipants: body.maxParticipants }) }
    if (method === 'DeleteRoom') return fakeRooms.delete(room) ? reply(200, {}) : reply(404, { code: 'not_found', msg: 'nf' })
    if (method === 'ListRooms') return reply(200, { rooms: [...fakeRooms.keys()].map((name) => ({ name, sid: 'RM_x' })) })
    return reply(404, { code: 'not_found', msg: 'nf' })
  })
})

type Srv = { child: ChildProcessWithoutNullStreams; output: () => string }
function startServer(serverDir: string, port: number, fakeLiveKitPort: number): Srv {
  const chunks: string[] = []
  const child = spawn(process.execPath, [join('node_modules', 'tsx', 'dist', 'cli.mjs'), join('src', 'index.ts')], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: String(port),
      PASSWORD_RESET_RATE_LIMIT_SECRET: TEST_REGISTRATION_SECRET,
      BELOT_GAME_WORKER_TICK_MODE: 'worker-candidate',
      BELOT_GAME_WORKER_COUNT: '1',
      LIVEKIT_API_URL: `http://127.0.0.1:${fakeLiveKitPort}`,
      LIVEKIT_WS_URL: `ws://127.0.0.1:${fakeLiveKitPort}`,
      LIVEKIT_API_KEY: LK_API_KEY,
      LIVEKIT_API_SECRET: LK_API_SECRET,
      VOICE_ROOM_NAMESPACE: 'brit',
      VOICE_CHAT_ENABLED: '',
      SVARA_TEST_ENABLED: '1',
      SVARA_PAID_MATCHES_ENABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (c: string) => chunks.push(c))
  child.stderr.on('data', (c: string) => chunks.push(c))
  return { child, output: () => chunks.join('') }
}
async function stopServer(server: Srv | null): Promise<void> {
  if (!server || server.child.exitCode !== null) return
  server.child.kill('SIGTERM')
  await new Promise<void>((r) => {
    const t = setTimeout(() => { server.child.kill('SIGKILL'); r() }, 15_000)
    server.child.once('exit', () => { clearTimeout(t); r() })
  })
}
async function http(port: number, method: string, pathname: string, cookie?: string, body?: unknown): Promise<{ status: number; body: any; cookie: string | null }> {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  let parsed: any = null
  try { parsed = await res.json() } catch { /* празно тяло */ }
  const h = res.headers as Headers & { getSetCookie?: () => string[] }
  const setCookie = (h.getSetCookie?.()[0] ?? res.headers.get('set-cookie'))?.split(';')[0] ?? null
  return { status: res.status, body: parsed, cookie: setCookie }
}
async function waitForHealth(port: number): Promise<void> {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    try {
      const r = await http(port, 'GET', '/health')
      if (r.status === 200 && r.body?.ok === true && r.body?.gameWorkerPool?.state === 'ready') return
    } catch { /* още не слуша */ }
    await sleep(200)
  }
  throw new Error('сървърът не стана готов')
}
type User = { cookie: string; profileId: string; email: string }
async function registerUser(port: number, tag: string): Promise<User> {
  const email = `vcb-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.test`
  const reg = await http(port, 'POST', '/api/auth/register', undefined, { email, password: PASSWORD, displayName: `Vcb${tag}`, gender: 'male', ...prepareDirectRegistration() })
  if (reg.status !== 200) throw new Error(`register ${tag}: ${reg.status} ${JSON.stringify(reg.body)}`)
  return loginUser(port, email)
}
async function loginUser(port: number, email: string): Promise<User> {
  const login = await http(port, 'POST', '/api/auth/login', undefined, { email, password: PASSWORD })
  if (login.cookie === null) throw new Error(`login ${email}: ${login.status}`)
  const me = await http(port, 'GET', '/api/auth/me', login.cookie)
  const profileId = me.body?.session?.profile?.profileId as string | undefined
  if (!profileId) throw new Error('profileId')
  return { cookie: login.cookie, profileId, email }
}

/** Сеене на корен публикация от VIP потребител през браузърен WS (потвърждението идва само за абонирана тема). */
async function seedRootPost(browser: Browser, backendOrigin: string, user: User, topicId: string, body: string): Promise<string> {
  const context = await browser.newContext()
  try {
    const [name, ...rest] = user.cookie.split('=')
    await context.addCookies([{ name: name!, value: rest.join('='), url: backendOrigin }])
    const page = await context.newPage()
    await page.goto(`${backendOrigin}/health`)
    return await page.evaluate(
      ([origin, topic, text]) => new Promise<string>((resolveSeed, reject) => {
        const ws = new WebSocket(origin.replace('http', 'ws') + '/ws')
        const requestId = 'seed-' + Math.random().toString(36).slice(2, 8)
        const timer = setTimeout(() => { ws.close(); reject(new Error('seed timeout')) }, 10_000)
        ws.onerror = () => { clearTimeout(timer); reject(new Error('seed ws error')) }
        ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe_topic_messages', topicId: topic, afterSeq: 0 }))
        ws.onmessage = (event) => {
          const m = JSON.parse(String(event.data))
          if (m.type === 'topic_message_catchup' && m.topicId === topic) ws.send(JSON.stringify({ type: 'send_topic_message', topicId: topic, body: text, requestId }))
          if (m.type === 'topic_message' && m.requestId === requestId) { clearTimeout(timer); ws.close(); resolveSeed(String(m.messageId)) }
          if (m.type === 'topic_message_error' && m.requestId === requestId) { clearTimeout(timer); ws.close(); reject(new Error('seed refused: ' + m.code)) }
        }
      }),
      [backendOrigin, topicId, body] as [string, string, string],
    )
  } finally {
    await context.close()
  }
}

// ─── Браузър ─────────────────────────────────────────────────────────────────────────────────────────────────────
type Trace = { sent: Array<Record<string, any>>; received: Array<Record<string, any>> }
async function openApp(browser: Browser, appOrigin: string, backendOrigin: string, user: User, startPath = '/lobby'): Promise<{ page: Page; context: BrowserContext; trace: Trace }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const [name, ...rest] = user.cookie.split('=')
  await context.addCookies([{ name: name!, value: rest.join('='), url: backendOrigin }])
  const page = await context.newPage()
  const trace: Trace = { sent: [], received: [] }
  page.on('websocket', (ws) => {
    const decode = (payload: string | Buffer): Record<string, any> | null => {
      try { return JSON.parse(typeof payload === 'string' ? payload : payload.toString('utf8')) } catch { return null }
    }
    ws.on('framesent', (frame) => { const m = decode(frame.payload); if (m) trace.sent.push(m) })
    ws.on('framereceived', (frame) => { const m = decode(frame.payload); if (m) trace.received.push(m) })
  })
  await page.goto(`${appOrigin}${startPath}`)
  const consent = page.locator('[data-consent-accept-all="1"]')
  if (await consent.isVisible().catch(() => false)) await consent.click()
  return { page, context, trace }
}
async function openTopics(page: Page): Promise<void> {
  await page.locator('[data-lobby-nav-topics="1"]').first().waitFor({ state: 'attached', timeout: 20_000 })
  await page.evaluate(() => { (document.querySelector('[data-lobby-nav-topics="1"]') as HTMLElement).click() })
  await page.locator('[data-topics-composer-text="1"]').waitFor({ state: 'attached', timeout: 15_000 })
  await page.waitForTimeout(400)
}
const POPUP = '[data-topics-vip-popup-backdrop="1"]'
const COMPOSER = '[data-topics-composer-text="1"]'
async function popupVisible(page: Page): Promise<boolean> {
  return (await page.locator(POPUP).count()) > 0
}
async function closePopup(page: Page): Promise<void> {
  await page.locator('[data-topics-vip-popup-close="1"]').click()
  await page.locator(POPUP).waitFor({ state: 'detached', timeout: 3000 })
}
async function tapComposer(page: Page): Promise<void> {
  await page.locator(COMPOSER).click()
  await page.waitForTimeout(350)
}
async function writeAndSend(page: Page, text: string): Promise<void> {
  await page.locator(COMPOSER).fill(text)
  await page.locator('[data-topics-composer-send="1"]').click()
  await page.locator('[data-topic-message]', { hasText: text }).first().waitFor({ state: 'attached', timeout: 8000 })
}
async function showGeneral(page: Page): Promise<void> {
  await page.locator('[data-topics-header-actions="1"] button', { hasText: 'Общи' }).first().click()
  await page.locator(COMPOSER).waitFor({ state: 'attached', timeout: 8000 })
  await page.waitForTimeout(400)
}
async function showLafche(page: Page): Promise<void> {
  await page.locator('[data-topics-lafche-open="1"]').first().click()
  await page.locator(COMPOSER).waitFor({ state: 'attached', timeout: 8000 })
  await page.waitForTimeout(400)
}

console.log('\ncheckVipCommunicationBrowserReal\n')

const isolated = await createIsolated()
let server: Srv | null = null
let vite: Awaited<ReturnType<typeof createViteServer>> | null = null
let browser: Browser | null = null
try {
  const backendPort = await freePort()
  await new Promise<void>((r) => fakeLiveKit.listen(0, '127.0.0.1', () => r()))
  const fakeLiveKitPort = (fakeLiveKit.address() as { port: number }).port
  server = startServer(isolated.serverDir, backendPort, fakeLiveKitPort)
  console.log(`  Чакам сървъра на порт ${backendPort}…`)
  await waitForHealth(backendPort)
  configureDirectRegistrationForTest(isolated.dbFile)

  const vitePort = await freePort()
  vite = await createViteServer({
    root: projectRoot,
    server: { host: '127.0.0.1', port: vitePort, strictPort: true },
    logLevel: 'error',
    plugins: [{
      name: 'vip-comm-isolated-backend',
      enforce: 'pre',
      transform(code, id) {
        if (!id.includes('/src/') && !id.includes('\\src\\')) return null
        return code.includes(':3001') ? code.replaceAll(':3001', `:${backendPort}`) : null
      },
    }],
  })
  await vite.listen()
  const appOrigin = `http://127.0.0.1:${vitePort}`
  const backendOrigin = `http://127.0.0.1:${backendPort}`
  browser = await chromium.launch({ headless: true })

  // Потребители: администратор (само за настройката), VIP (сее корени), два ОБИКНОВЕНИ профила без VIP.
  const owner = await registerUser(backendPort, 'owner')
  const vipUser = await registerUser(backendPort, 'vip')
  const plain1 = await registerUser(backendPort, 'plainone')
  const plain2 = await registerUser(backendPort, 'plaintwo')
  const db = new DatabaseSync(isolated.dbFile)
  db.exec('PRAGMA journal_mode = WAL;')
  db.prepare(`UPDATE accounts SET role = 'admin' WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)`).run(owner.profileId)
  db.close()
  const admin = await loginUser(backendPort, owner.email)
  const patch = (body: unknown) => http(backendPort, 'PATCH', '/api/admin/settings', admin.cookie, body)
  assert((await patch({ freeTopicsVipDays: GIFT_DAYS })).status === 200, 'подаръкът е настроен на 5 дни')
  assert((await patch({ svaraPublicAccessEnabled: true })).status === 200, '„Свара“ е достъпна за всички (за теста)')
  assert((await http(backendPort, 'POST', '/api/admin/voice-chat/mode', admin.cookie, { mode: 'public', confirm: true })).status === 200, 'гласов режим public')
  assert((await http(backendPort, 'POST', '/api/vip/claim-launch-gift', vipUser.cookie, {})).status === 200, 'VIP потребителят взема подаръка си')
  const generalRoot = await seedRootPost(browser, backendOrigin, vipUser, 'topic-general', 'Корен публикация от VIP за отговори')
  const lafcheRoot = await seedRootPost(browser, backendOrigin, vipUser, 'topic-lafche', 'Корен публикация в Лафче от VIP')

  // ═══ ВКЛЮЧЕНИ ограничения ═════════════════════════════════════════════════════════════════════════════════════════
  const first = await openApp(browser, appOrigin, backendOrigin, plain1)
  await openTopics(first.page)

  await check('[B1] ВКЛ.: тап върху полето в „Общи“ и „Лафче“ отваря VIP попъпа с подаръка „Вземи 5 дни безплатно“', async () => {
    await showGeneral(first.page)
    await tapComposer(first.page)
    assert(await popupVisible(first.page), 'попъп в „Общи“')
    const text = (await first.page.locator('[data-topics-vip-popup-card="1"]').textContent()) ?? ''
    assert(text.includes(`Вземи ${GIFT_DAYS} дни безплатно`), `текст на попъпа: ${text.slice(0, 200)}`)
    await closePopup(first.page)
    await showLafche(first.page)
    await tapComposer(first.page)
    assert(await popupVisible(first.page), 'попъп в „Лафче“')
    await closePopup(first.page)
    assert(!first.trace.sent.some((m) => m.type === 'send_topic_message'), 'без изпратена публикация преди VIP')
  })

  await check('[B2] ВКЛ.: подаръкът „Вземи 5 дни безплатно“ дава реален 5-дневен VIP; полето се отключва и публикацията се изпраща', async () => {
    await showGeneral(first.page)
    await tapComposer(first.page)
    assert(await popupVisible(first.page), 'попъп преди подаръка')
    await first.page.locator('[data-topics-vip-popup-claim="1"]').click()
    await first.page.locator(POPUP).waitFor({ state: 'detached', timeout: 8000 })
    const status = await http(backendPort, 'GET', '/api/vip/status', plain1.cookie)
    assert(status.body.status.isActive === true, 'VIP е активен')
    const days = (Date.parse(status.body.status.activeUntil) - Date.now()) / DAY
    assert(days > GIFT_DAYS - 0.1 && days <= GIFT_DAYS + 0.1, `~${GIFT_DAYS} дни VIP, получени ${days.toFixed(2)}`)
    await writeAndSend(first.page, 'Първа публикация след подаръка')
    assert(first.trace.sent.some((m) => m.type === 'send_topic_message' && m.topicId === 'topic-general'), 'send_topic_message е изпратен')
  })

  // ═══ ИЗКЛЮЧЕНИ ограничения ═══════════════════════════════════════════════════════════════════════════════════════
  const second = await openApp(browser, appOrigin, backendOrigin, plain2)
  await openTopics(second.page)
  await showGeneral(second.page)
  assert((await second.page.locator(COMPOSER).evaluate((el) => (el as HTMLTextAreaElement).readOnly)) === true, 'предусловие: при ВКЛ. полето е заключено (readonly)')
  await tapComposer(second.page)
  assert(await popupVisible(second.page), 'предусловие: при ВКЛ. попъпът се показва')
  await closePopup(second.page)

  const off = await patch({ vipCommunicationRestrictionsEnabled: false, vipCommunicationRestoreAt: null })
  assert(off.status === 200, `изключване: ${off.status}`)

  await check('[B3] ИЗКЛ.: смяната стига до отворената страница без презареждане; „Общи“ — без попъп, публикацията се изпраща', async () => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && !second.trace.received.some((m) => m.type === 'vip_communication_policy_updated' && m.open === true)) await sleep(50)
    assert(second.trace.received.some((m) => m.type === 'vip_communication_policy_updated' && m.open === true), 'WS известието е получено')
    await showGeneral(second.page)
    assert((await second.page.locator(COMPOSER).evaluate((el) => (el as HTMLTextAreaElement).readOnly)) === false, 'полето не е readonly')
    await tapComposer(second.page)
    assert(!(await popupVisible(second.page)), 'без VIP попъп при тап')
    assert(await second.page.locator(COMPOSER).evaluate((el) => el === document.activeElement), 'полето е във фокус (може да се пише)')
    await writeAndSend(second.page, 'Публикация в Общи от обикновен профил')
    assert(second.trace.sent.some((m) => m.type === 'send_topic_message' && m.topicId === 'topic-general'), 'send_topic_message (общи)')
  })

  await check('[B4] ИЗКЛ.: „Лафче“ — без попъп, публикацията се изпраща', async () => {
    await showLafche(second.page)
    await tapComposer(second.page)
    assert(!(await popupVisible(second.page)), 'без VIP попъп при тап')
    await writeAndSend(second.page, 'Публикация в Лафче от обикновен профил')
    assert(second.trace.sent.some((m) => m.type === 'send_topic_message' && m.topicId === 'topic-lafche'), 'send_topic_message (лафче)')
  })

  let replyInLafche: 'tested' | 'no-reply-button' = 'no-reply-button'
  await check('[B5] ИЗКЛ.: отговор на съществуваща публикация — без попъп, отговорът се изпраща', async () => {
    await showGeneral(second.page)
    const replyButton = second.page.locator(`[data-topic-message-reply="${generalRoot}"]`)
    await replyButton.waitFor({ state: 'attached', timeout: 8000 })
    await replyButton.click()
    assert(!(await popupVisible(second.page)), 'без VIP попъп при „Отговори“')
    const replyText = second.page.locator(`[data-topics-reply-composer-form][data-topics-reply-composer-root-id="${generalRoot}"] [data-topics-reply-composer-text="1"]`)
    await replyText.waitFor({ state: 'attached', timeout: 8000 })
    await replyText.fill('Отговор от обикновен профил')
    await second.page.locator(`[data-topics-reply-composer-form][data-topics-reply-composer-root-id="${generalRoot}"] [data-topics-reply-composer-send="1"]`).click()
    await second.page.locator('[data-topic-reply]', { hasText: 'Отговор от обикновен профил' }).first().waitFor({ state: 'attached', timeout: 8000 })
    assert(second.trace.sent.some((m) => m.type === 'send_topic_reply' && m.parentMessageId === generalRoot), 'send_topic_reply')
    // Лафче: има ли „Отговори“ в интерфейса (само информативно) — първо назад от нишката.
    await second.page.locator('[data-topic-thread-back="1"]').first().click()
    await showLafche(second.page)
    if ((await second.page.locator(`[data-topic-message-reply="${lafcheRoot}"]`).count()) > 0) replyInLafche = 'tested'
  })

  await check('[B6] реалните WS команди от интерфейса: send_topic_message ×2 + send_topic_reply; БЕЗ create_topic; няма vip_required; профилът остава без VIP', async () => {
    const commands = second.trace.sent.map((m) => m.type as string)
    const writes = commands.filter((t) => t === 'send_topic_message' || t === 'send_topic_reply' || t === 'create_topic')
    console.log(`        публикации (тема): ${JSON.stringify(second.trace.sent.filter((m) => m.type === 'send_topic_message').map((m) => m.topicId))}; отговор към: ${JSON.stringify(second.trace.sent.filter((m) => m.type === 'send_topic_reply').map((m) => m.parentMessageId === generalRoot ? 'general-root' : m.parentMessageId))}`)
    console.log(`        команди от интерфейса (писане): ${JSON.stringify(writes)}; всички различни: ${JSON.stringify([...new Set(commands)])}`)
    assert(writes.filter((t) => t === 'send_topic_message').length === 2, `две публикации, получени: ${JSON.stringify(writes)}`)
    assert(writes.filter((t) => t === 'send_topic_reply').length === 1, 'един отговор')
    assert(!commands.includes('create_topic'), 'create_topic не е нужен за този поток')
    const denied = second.trace.received.filter((m) => /_error$/.test(String(m.type)) && m.code === 'vip_required')
    assert(denied.length === 0, `получени отказ vip_required: ${JSON.stringify(denied)}`)
    const status = await http(backendPort, 'GET', '/api/vip/status', plain2.cookie)
    assert(status.body.status.isActive === false && status.body.communicationOpen === true, 'без VIP, но с отворено общуване')
    console.log(`        „Отговори“ в Лафче: ${replyInLafche === 'tested' ? 'има бутон' : 'няма бутон (само „Общи“)'}`)
  })

  await check('[B7] ИЗКЛ.: свежо зареждане на страницата — полето е отключено още от началото (без попъп)', async () => {
    await second.page.reload()
    const consent = second.page.locator('[data-consent-accept-all="1"]')
    if (await consent.isVisible().catch(() => false)) await consent.click()
    await openTopics(second.page)
    assert((await second.page.locator(COMPOSER).evaluate((el) => (el as HTMLTextAreaElement).readOnly)) === false, 'полето не е readonly')
    await tapComposer(second.page)
    assert(!(await popupVisible(second.page)), 'без VIP попъп след презареждане')
  })

  // ═══ Нова маса: опцията „Гласов чат“ (Белот, „Свара“, „Човече“) ═══════════════════════════════════════════════════
  type Game = 'belot' | 'svara' | 'ludo'
  const ROWS: Record<Game, { unlocked: string; locked: string; form: string; startPath: string }> = {
    belot: { unlocked: '[data-private-room-voice-checkbox="1"]', locked: '[data-private-room-voice-vip="1"]', form: '[data-private-room-create-form="1"]', startPath: '/lobby' },
    svara: { unlocked: '[data-table-create-voice="available"]', locked: '[data-table-create-voice="vip-required"]', form: '[data-svara-create-form="1"]', startPath: '/games/svara' },
    ludo: { unlocked: '[data-table-create-voice="available"]', locked: '[data-table-create-voice="vip-required"]', form: '[data-ludo-create-form="1"]', startPath: '/games/ludo' },
  }
  const LOCK_TEXT = 'Създаването на гласова маса е VIP привилегия.'
  /** open=true — общуването е ОТВОРЕНО (ограниченията са изключени); open=false — ограниченията ДЕЙСТВАТ. */
  const setOpen = async (open: boolean): Promise<void> => {
    const result = await patch({ vipCommunicationRestrictionsEnabled: !open, vipCommunicationRestoreAt: null })
    assert(result.status === 200, `PATCH ${result.status}`)
  }
  const fundWallet = (profileId: string): void => {
    const wallet = new DatabaseSync(isolated.dbFile)
    wallet.exec('PRAGMA journal_mode = WAL;')
    const changed = wallet.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(profileId)
    if (Number(changed.changes) === 0) wallet.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 100000)').run(profileId)
    wallet.close()
  }
  const openCreatePopup = async (page: Page, game: Game): Promise<void> => {
    const click = (selector: string) => page.evaluate((s) => { (document.querySelector(s) as HTMLElement).click() }, selector)
    if (game === 'belot') {
      await page.locator('[data-lobby-private-rooms-card="1"]').first().waitFor({ state: 'attached', timeout: 20_000 })
      await click('[data-lobby-private-rooms-card="1"]')
      await page.locator('[data-private-rooms-create-open="1"]').first().waitFor({ state: 'attached', timeout: 15_000 })
      await click('[data-private-rooms-create-open="1"]')
    } else {
      const opener = game === 'svara' ? '[data-svara-create-open]' : '[data-ludo-create-open="1"]'
      await page.locator(opener).first().waitFor({ state: 'attached', timeout: 25_000 })
      await click(opener)
    }
    await page.locator(ROWS[game].form).waitFor({ state: 'attached', timeout: 10_000 })
  }
  const rowState = async (page: Page, game: Game): Promise<'unlocked' | 'locked' | 'absent'> => {
    if ((await page.locator(ROWS[game].unlocked).count()) > 0) return 'unlocked'
    if ((await page.locator(ROWS[game].locked).count()) > 0) return 'locked'
    return 'absent'
  }
  const waitRow = async (page: Page, game: Game, want: 'unlocked' | 'locked'): Promise<void> => {
    const deadline = Date.now() + 9000
    while (Date.now() < deadline && (await rowState(page, game)) !== want) await sleep(80)
    assert((await rowState(page, game)) === want, `${game}: очаквах ред „${want}“, получих „${await rowState(page, game)}“`)
  }
  const formText = async (page: Page, game: Game): Promise<string> => (await page.locator(ROWS[game].form).textContent()) ?? ''
  const unlockedRowHtml = async (page: Page, game: Game): Promise<string> =>
    page.locator(ROWS[game].unlocked).first().evaluate((el) => ((el.closest('.mcf-row') ?? el.parentElement) as HTMLElement).outerHTML.replace(/\s+/g, ' ').replace(/ checked=""/g, ''))

  async function exerciseCreatePopup(game: Game, label: string): Promise<void> {
    const user = await registerUser(backendPort, label)
    fundWallet(user.profileId)
    await setOpen(false) // ограниченията ДЕЙСТВАТ
    const app = await openApp(browser!, appOrigin, backendOrigin, user, ROWS[game].startPath)
    await app.page.evaluate(() => { (window as any).__vcNoReload = 1 })
    await openCreatePopup(app.page, game)
    // ВКЛ. ограничения -> заключен ред с текста за VIP.
    await waitRow(app.page, game, 'locked')
    assert((await formText(app.page, game)).includes(LOCK_TEXT), `${game}: заключеният ред показва текста за VIP привилегия`)
    // ИЗКЛ. НА ЖИВО при отворен попъп (без презареждане): отключен ред, без текст и заключване.
    await setOpen(true)
    await waitRow(app.page, game, 'unlocked')
    assert(!(await formText(app.page, game)).includes(LOCK_TEXT), `${game}: без текст „VIP привилегия“ при отворено общуване`)
    assert((await app.page.locator(ROWS[game].locked).count()) === 0, `${game}: без заключен ред`)
    // ВКЛ. НА ЖИВО: опцията се заключва отново.
    await setOpen(false)
    await waitRow(app.page, game, 'locked')
    assert((await formText(app.page, game)).includes(LOCK_TEXT), `${game}: пак заключен`)
    // ИЗКЛ. и създаване с глас.
    await setOpen(true)
    await waitRow(app.page, game, 'unlocked')
    assert((await app.page.evaluate(() => (window as any).__vcNoReload)) === 1, `${game}: страницата не е презареждана`)
    assert((await app.page.locator(ROWS[game].form).count()) > 0, `${game}: попъпът е същият (не е затварян)`)
    await app.page.evaluate((selector) => { const input = document.querySelector(selector) as HTMLInputElement; if (!input.checked) input.click() }, ROWS[game].unlocked)
    assert(await app.page.locator(ROWS[game].unlocked).first().isChecked(), `${game}: „Гласов чат“ е избран`)
    const submit = game === 'belot' ? `${ROWS.belot.form} button[type="submit"]` : '[data-table-create-submit="1"]:not([disabled])'
    await app.page.locator(submit).first().waitFor({ state: 'attached', timeout: 15_000 })
    await app.page.evaluate((selector) => { (document.querySelector(selector) as HTMLElement).click() }, submit)
    const command = game === 'belot' ? 'create_private_room' : game === 'svara' ? 'create_svara_table' : 'create_ludo_room'
    const deadline = Date.now() + 12_000
    const hasVoiceTable = (): boolean => app.trace.received.some((m) => /"voiceTableId":"[0-9a-f-]{36}"/.test(JSON.stringify(m)))
    while (Date.now() < deadline && !hasVoiceTable()) await sleep(100)
    const sentCreate = app.trace.sent.filter((m) => m.type === command)
    console.log(`        ${game}: команда ${command} -> ${JSON.stringify(sentCreate.map((m) => ({ voiceEnabled: m.voiceEnabled })))}`)
    assert(sentCreate.length === 1 && sentCreate[0]!.voiceEnabled === true, `${game}: ${command} с voiceEnabled=true`)
    assert(hasVoiceTable(), `${game}: сървърът създаде масата с гласова маса; грешки: ${JSON.stringify(app.trace.received.filter((m) => /error/.test(String(m.type)) || typeof m.code === 'string').slice(0, 3))}`)
    const vipRows = new DatabaseSync(isolated.dbFile)
    const count = (vipRows.prepare('SELECT COUNT(*) AS c FROM vip_status WHERE profile_id = ?').get(user.profileId) as { c: number }).c
    vipRows.close()
    assert(count === 0, `${game}: създателят остава без VIP статус`)
  }

  await check('[B8] Белот „Нова маса“: ВКЛ. — заключен ред; ИЗКЛ. — отключен ред ИДЕНТИЧЕН на този за VIP, без текст за VIP; превключване на живо; създаване с глас', async () => {
    // Еталон: как изглежда редът за VIP потребител.
    const vipApp = await openApp(browser!, appOrigin, backendOrigin, vipUser, '/lobby')
    await openCreatePopup(vipApp.page, 'belot')
    await waitRow(vipApp.page, 'belot', 'unlocked')
    const vipHtml = await unlockedRowHtml(vipApp.page, 'belot')
    await vipApp.context.close()
    // Обикновен профил при изключени ограничения: същият ред.
    await setOpen(true)
    const probeUser = await registerUser(backendPort, 'b8probe')
    const probe = await openApp(browser!, appOrigin, backendOrigin, probeUser, '/lobby')
    await openCreatePopup(probe.page, 'belot')
    await waitRow(probe.page, 'belot', 'unlocked')
    const plainHtml = await unlockedRowHtml(probe.page, 'belot')
    assert(plainHtml === vipHtml, `редът не е идентичен с този за VIP:\nVIP:   ${vipHtml.slice(0, 400)}\nPlain: ${plainHtml.slice(0, 400)}`)
    await probe.context.close()
    await exerciseCreatePopup('belot', 'b8belot')
  })

  await check('[B9] „Свара“ „Нова маса“: ВКЛ. — заключен ред; ИЗКЛ. — отключен, без текст за VIP; превключване на живо; създаване с глас', async () => {
    await exerciseCreatePopup('svara', 'b9svara')
  })

  await check('[B10] „Човече“ „Нова маса“: ВКЛ. — заключен ред; ИЗКЛ. — отключен, без текст за VIP; превключване на живо; създаване с глас', async () => {
    await exerciseCreatePopup('ludo', 'b10ludo')
  })
} catch (error) {
  failed += 1
  console.error('  Неочаквана грешка в теста:', error)
  if (server) console.error('  --- край на изхода на сървъра ---\n' + server.output().slice(-2500))
} finally {
  if (browser) await browser.close().catch(() => undefined)
  if (vite) await vite.close().catch(() => undefined)
  await stopServer(server)
  await new Promise<void>((r) => fakeLiveKit.close(() => r()))
  await isolated.cleanup()
}

console.log(`\n${passed} passed, ${failed} failed\n`)
if (failed > 0) process.exit(1)
