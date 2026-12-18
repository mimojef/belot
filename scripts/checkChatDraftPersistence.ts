/**
 * checkChatDraftPersistence.ts — S1В-1 (net-recovery, D8): чернови на личния и лоби чата в реален браузър.
 *
 * Реалният createLobbyFlowController + renderLobbyScreen (Vite dev server, без jsdom) + РЕАЛЕН sessionStorage;
 * мрежата е подменена (виж scripts/fixtures/chatDraftPersistenceHarness.ts). Покрива T-DR1, T-DR2, T-DR4…T-DR11:
 *   [E1]  T-DR1  reload с неизпратен текст в личния чат (след debounce И веднага — pagehide flush)
 *   [E2]  превключване между разговори: чернови без кръстосване; reload ги връща поотделно
 *   [E3]  T-DR1  лоби чат: reload връща текста
 *   [E4]  T-DR2  смяна на профил: нищо от стария не се вижда; хранилището е изчистено; същият friendshipId е различен профил
 *   [E5]  logout при чакащ debounce: нищо не се записва след изхода; чернови не оцеляват повторния вход
 *   [E6]  T-DR6  закъснял отговор (личен и лоби чат) след смяна на профил → новият профил е недокоснат
 *   [E7]  успешно/неуспешно изпращане — личен и лоби чат (UI + хранилище + reload); без автоматично изпращане
 *   [E8]  T-DR4  нов текст по време на изпращане остава (личен чат; лоби чат с реално писане)
 *   [E9]  няколко таба: sessionStorage е по таб; изход в един таб не пипа другия
 *   [E10] T-DR9  TTL и лимит 20 записа в реалното хранилище
 *   [E11] T-DR8  недостъпен sessionStorage, изчерпана квота, повредени данни → чатът работи без грешки
 *   [E12] профилът е от ПОТВЪРДЕНАТА сесия (кеширана сесия не отключва чужди чернови)
 *   [E13] в хранилището има само текст `{ t, at }`
 *   [E14] мобилен layout: reload връща текста (личен и лоби чат)
 *   [E15] без JS грешки
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkChatDraftPersistence.ts
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 900) : String(error)}`) }
}
function assert(condition: unknown, message: string): void { if (!condition) throw new Error(message) }
function equal<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: очаквах ${JSON.stringify(expected)}, получих ${JSON.stringify(actual)}`)
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      if (address === null || typeof address === 'string') { reject(new Error('няма свободен порт')); return }
      const { port } = address
      srv.close(() => resolve(port))
    })
  })
}

const CHAT_INPUT = '[data-lobby-chat-message-input="1"]'
const CHAT_SUBMIT = '[data-lobby-chat-form] button[type="submit"]'
const LOBBY_INPUT = '[data-lobby-livechat-input="1"]'
const LOBBY_SEND = '[data-lobby-livechat-send="1"]'
const KEY_PREFIX = 'pika.draft.v1:'
const DEBOUNCE_WAIT = 650

let baseUrl = ''
const urlFor = (query = 'profile=p1') => `${baseUrl}?${query}`

type H = Record<string, (...args: any[]) => any>
async function loadHarness(page: Page, query = 'profile=p1'): Promise<void> {
  await page.goto(urlFor(query))
  await page.waitForFunction(() => (window as any).__draftHarness !== undefined, undefined, { timeout: 15_000 })
}
const call = <T>(page: Page, name: string, ...args: unknown[]): Promise<T> =>
  page.evaluate(({ name, args }) => (window as any).__draftHarness[name](...args), { name, args }) as Promise<T>

async function openConv(page: Page, friendshipId: string): Promise<void> {
  await call(page, 'openConversation', friendshipId)
  await page.waitForSelector(CHAT_INPUT, { state: 'attached', timeout: 10_000 })
  // отварянето е асинхронно (показване на панела → зареждане): изчакваме да е активният разговор
  await page.waitForFunction((fid) => document.querySelector(`[data-lobby-chat-form="${fid}"]`) !== null, friendshipId, { timeout: 10_000 })
}
async function openLobby(page: Page): Promise<void> {
  await call(page, 'openLobbyChat')
  await page.waitForSelector(LOBBY_INPUT, { state: 'attached', timeout: 10_000 })
}
async function typeInto(page: Page, selector: string, text: string): Promise<void> {
  const input = page.locator(selector).first()
  await input.click()
  await input.type(text, { delay: 3 })
}
const value = (page: Page, selector: string): Promise<string> => page.locator(selector).first().inputValue()
const storageDump = (page: Page): Promise<Record<string, string>> =>
  page.evaluate((prefix) => {
    const out: Record<string, string> = {}
    try { for (let i = 0; i < sessionStorage.length; i++) { const k = sessionStorage.key(i)!; if (k.startsWith(prefix)) out[k] = sessionStorage.getItem(k)! } } catch { /* недостъпно */ }
    return out
  }, KEY_PREFIX)
const keyFor = (profile: string, kind: 'personal' | 'lobby', id: string): string => `${KEY_PREFIX}${encodeURIComponent(profile)}:${kind}:${encodeURIComponent(id)}`
const storedText = async (page: Page, key: string): Promise<string | null> => {
  const raw = (await storageDump(page))[key]
  return raw === undefined ? null : (JSON.parse(raw) as { t: string }).t
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

async function newPage(browser: Browser, errors: string[], mobile = false, init?: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext(mobile ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1400, height: 900 } })
  if (init !== undefined) await context.addInitScript(init)
  const page = await context.newPage()
  page.on('pageerror', (error) => errors.push(error.message))
  return { context, page }
}

console.log('\ncheckChatDraftPersistence\n')

let vite: ViteDevServer | null = null
let browser: Browser | null = null
const pageErrors: string[] = []

try {
  const port = await findFreePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  baseUrl = `http://127.0.0.1:${port}/scripts/fixtures/chatDraftPersistenceHarness.html`
  browser = await chromium.launch()

  const { context: ctx, page } = await newPage(browser, pageErrors)
  await loadHarness(page)

  // ── E1: reload с неизпратен текст ────────────────────────────────────────────────────
  await check('[E1] T-DR1 личен чат: reload с неизпратен текст → текстът се връща (след debounce и веднага — pagehide flush)', async () => {
    await openConv(page, 'friendship-a')
    await typeInto(page, CHAT_INPUT, 'Недовършено съобщение до Anna')
    await sleep(DEBOUNCE_WAIT)
    equal(await storedText(page, keyFor('p1', 'personal', 'friendship-a')), 'Недовършено съобщение до Anna', 'записано след debounce')
    await page.reload()
    await page.waitForFunction(() => (window as any).__draftHarness !== undefined)
    await openConv(page, 'friendship-a')
    equal(await value(page, CHAT_INPUT), 'Недовършено съобщение до Anna', 'възстановено след reload')
    equal((await call<unknown[]>(page, 'personalSent')).length, 0, 'без автоматично изпращане')
    // веднага след писане (по-рано от debounce) → flush при pagehide
    await page.locator(CHAT_INPUT).fill('')
    await typeInto(page, CHAT_INPUT, 'бърз reload')
    await page.reload()
    await page.waitForFunction(() => (window as any).__draftHarness !== undefined)
    await openConv(page, 'friendship-a')
    equal(await value(page, CHAT_INPUT), 'бърз reload', 'pagehide flush запазва текста преди изтичане на debounce')
    await page.locator(CHAT_INPUT).fill('')
    await sleep(DEBOUNCE_WAIT)
    equal(await storedText(page, keyFor('p1', 'personal', 'friendship-a')), null, 'празното поле изтрива записа')
  })

  // ── E2: превключване между разговори ─────────────────────────────────────────────────
  await check('[E2] превключване между разговори: чернови без кръстосване; reload ги връща поотделно', async () => {
    await openConv(page, 'friendship-a')
    await typeInto(page, CHAT_INPUT, 'за Anna')
    await openConv(page, 'friendship-b')
    equal(await value(page, CHAT_INPUT), '', 'нов разговор не наследява чернова')
    await typeInto(page, CHAT_INPUT, 'за Boris')
    await openConv(page, 'friendship-a')
    equal(await value(page, CHAT_INPUT), 'за Anna', 'връщане към първия')
    await page.reload()
    await page.waitForFunction(() => (window as any).__draftHarness !== undefined)
    await openConv(page, 'friendship-b')
    equal(await value(page, CHAT_INPUT), 'за Boris', 'reload: чернова на Boris')
    await openConv(page, 'friendship-a')
    equal(await value(page, CHAT_INPUT), 'за Anna', 'reload: чернова на Anna')
    for (const id of ['friendship-a', 'friendship-b']) { await openConv(page, id); await page.locator(CHAT_INPUT).fill('') }
    await sleep(DEBOUNCE_WAIT)
  })

  // ── E3: лоби чат ────────────────────────────────────────────────────────────────────
  await check('[E3] T-DR1 лоби чат: reload връща текста; без автоматично изпращане', async () => {
    await openLobby(page)
    await typeInto(page, LOBBY_INPUT, 'Здравейте на всички')
    await sleep(DEBOUNCE_WAIT)
    equal(await storedText(page, keyFor('p1', 'lobby', 'lobby')), 'Здравейте на всички', 'записано')
    await page.reload()
    await page.waitForFunction(() => (window as any).__draftHarness !== undefined)
    await openLobby(page)
    equal(await value(page, LOBBY_INPUT), 'Здравейте на всички', 'възстановено след reload')
    equal((await call<unknown[]>(page, 'lobbySent')).length, 0, 'без автоматично изпращане')
    await page.locator(LOBBY_INPUT).fill('')
    await sleep(DEBOUNCE_WAIT)
  })

  // ── E4: смяна на профил ─────────────────────────────────────────────────────────────
  await check('[E4] T-DR2 смяна на профил: нищо от стария профил не се вижда; хранилището е изчистено', async () => {
    await openConv(page, 'friendship-a')
    await typeInto(page, CHAT_INPUT, 'чернова на p1')
    await openLobby(page)
    await typeInto(page, LOBBY_INPUT, 'лоби на p1')
    await sleep(DEBOUNCE_WAIT)
    assert(Object.keys(await storageDump(page)).length === 2, 'две чернови на p1 в хранилището')
    await call(page, 'switchProfile', 'p2')
    await page.waitForSelector(LOBBY_INPUT, { state: 'attached' })
    equal(await value(page, LOBBY_INPUT), '', 'лобито на p2 е празно')
    assert(Object.keys(await storageDump(page)).every((k) => !k.includes(`${KEY_PREFIX}p1:`)), 'записите на p1 са изтрити')
    await openConv(page, 'friendship-a') // същият friendshipId, друг профил
    equal(await value(page, CHAT_INPUT), '', 'p2 не вижда черновата на p1 в същия friendshipId')
    await typeInto(page, CHAT_INPUT, 'чернова на p2')
    await sleep(DEBOUNCE_WAIT)
    equal(await storedText(page, keyFor('p2', 'personal', 'friendship-a')), 'чернова на p2', 'записано под p2')
    await call(page, 'switchProfile', 'p1')
    await openConv(page, 'friendship-a')
    equal(await value(page, CHAT_INPUT), '', 'обратно към p1: нищо (изтрито при смяната)')
    assert(Object.keys(await storageDump(page)).every((k) => !k.includes(`${KEY_PREFIX}p2:`)), 'записите на p2 са изтрити')
    // reload като p2 (нов boot): запис на p1, оставен в хранилището, се изтрива
    await page.evaluate(([key]) => sessionStorage.setItem(key!, JSON.stringify({ t: 'чужд', at: Date.now() })), [keyFor('p1', 'personal', 'friendship-a')])
    await loadHarness(page, 'profile=p2')
    await openConv(page, 'friendship-a')
    equal(await value(page, CHAT_INPUT), '', 'boot като p2: чужд запис не се показва')
    assert(!(keyFor('p1', 'personal', 'friendship-a') in (await storageDump(page))), 'чужд запис е изтрит при boot')
    await loadHarness(page, 'profile=p1')
  })

  // ── E5: logout при чакащ debounce ───────────────────────────────────────────────────
  await check('[E5] logout при чакащ debounce: нищо не се записва след изхода; повторният вход е без чернови', async () => {
    await openConv(page, 'friendship-a')
    await typeInto(page, CHAT_INPUT, 'ще изчезне при изход')
    await call(page, 'switchProfile', null) // веднага (< debounce)
    await sleep(DEBOUNCE_WAIT + 400)
    equal(Object.keys(await storageDump(page)).length, 0, 'след изхода хранилището е празно — закъснелият запис е анулиран')
    await call(page, 'switchProfile', 'p1')
    await openConv(page, 'friendship-a')
    equal(await value(page, CHAT_INPUT), '', 'след повторен вход няма чернова')
    await sleep(DEBOUNCE_WAIT)
    equal(Object.keys(await storageDump(page)).length, 0, 'и хранилището остава празно')
  })

  // ── E6: закъснял callback след смяна на профил ──────────────────────────────────────
  await check('[E6] T-DR6 закъснял отговор (личен и лоби чат) след смяна на профил → новият профил е недокоснат', async () => {
    // личен чат
    await openConv(page, 'friendship-a')
    await typeInto(page, CHAT_INPUT, 'съобщение на p1')
    await call(page, 'holdNextPersonalSend')
    await page.locator(CHAT_SUBMIT).click()
    await page.waitForFunction(() => (window as any).__draftHarness.personalSent().length === 1)
    // чернова на p2 в СЪЩИЯ friendshipId (записана преди смяната; полето е заключено, докато чака изпращането на p1)
    await page.evaluate(([key]) => sessionStorage.setItem(key!, JSON.stringify({ t: 'чернова на p2', at: Date.now() })), [keyFor('p2', 'personal', 'friendship-a')])
    await call(page, 'switchProfile', 'p2')
    await openConv(page, 'friendship-a')
    equal(await value(page, CHAT_INPUT), 'чернова на p2', 'p2 вижда собствената си чернова')
    await call(page, 'releasePersonalSend', false) // закъснелият успех на p1
    await sleep(400)
    equal(await value(page, CHAT_INPUT), 'чернова на p2', 'полето на p2 е недокоснато')
    equal(await storedText(page, keyFor('p2', 'personal', 'friendship-a')), 'чернова на p2', 'записът на p2 е недокоснат')
    // лоби чат
    await call(page, 'switchProfile', 'p1')
    await openLobby(page)
    await typeInto(page, LOBBY_INPUT, 'лоби на p1')
    await page.locator(LOBBY_SEND).click()
    await page.waitForFunction(() => (window as any).__draftHarness.lobbySent().length === 1)
    await call(page, 'switchProfile', 'p2')
    await openLobby(page)
    await typeInto(page, LOBBY_INPUT, 'лоби на p2')
    await sleep(DEBOUNCE_WAIT)
    await call(page, 'deliverLobbyChatSuccess') // закъснелият отговор (requestId на p1)
    await sleep(300)
    equal(await value(page, LOBBY_INPUT), 'лоби на p2', 'лоби полето на p2 е недокоснато')
    equal(await storedText(page, keyFor('p2', 'lobby', 'lobby')), 'лоби на p2', 'записът на p2 е недокоснат')
    await page.locator(LOBBY_INPUT).fill('')
    await call(page, 'switchProfile', 'p1')
    await sleep(DEBOUNCE_WAIT)
  })

  // ── E7: успешно / неуспешно изпращане ───────────────────────────────────────────────
  await check('[E7] успешно и неуспешно изпращане (личен и лоби чат): UI + хранилище + reload; без автоматично изпращане', async () => {
    await loadHarness(page)
    // личен — успех
    await openConv(page, 'friendship-a')
    await typeInto(page, CHAT_INPUT, 'изпратено съобщение')
    await sleep(DEBOUNCE_WAIT)
    await page.locator(CHAT_SUBMIT).click()
    await page.waitForFunction(() => (document.querySelector('[data-chat-messages-scroll="1"]')?.textContent ?? '').includes('изпратено съобщение'))
    equal(await value(page, CHAT_INPUT), '', 'успех → полето е празно')
    equal(await storedText(page, keyFor('p1', 'personal', 'friendship-a')), null, 'успех → записът е изтрит')
    // личен — неуспех
    await typeInto(page, CHAT_INPUT, 'грешка __FAIL_SEND__')
    await page.locator(CHAT_SUBMIT).click()
    await page.waitForFunction(() => document.body.textContent?.includes('Симулирана грешка при изпращане.') ?? false)
    equal(await value(page, CHAT_INPUT), 'грешка __FAIL_SEND__', 'неуспех → полето остава')
    await sleep(DEBOUNCE_WAIT)
    equal(await storedText(page, keyFor('p1', 'personal', 'friendship-a')), 'грешка __FAIL_SEND__', 'неуспех → записът остава')
    const sentBefore = (await call<unknown[]>(page, 'personalSent')).length
    await page.reload()
    await page.waitForFunction(() => (window as any).__draftHarness !== undefined)
    await openConv(page, 'friendship-a')
    equal(await value(page, CHAT_INPUT), 'грешка __FAIL_SEND__', 'неуспешното се възстановява след reload')
    equal((await call<unknown[]>(page, 'personalSent')).length, 0, 'възстановената чернова не се изпраща сама')
    void sentBefore
    await page.locator(CHAT_INPUT).fill('')
    // лоби — неуспех, после успех
    await openLobby(page)
    await typeInto(page, LOBBY_INPUT, 'лоби текст')
    await page.locator(LOBBY_SEND).click()
    await page.waitForFunction(() => (window as any).__draftHarness.lobbySent().length === 1)
    await call(page, 'deliverLobbyChatError')
    equal(await value(page, LOBBY_INPUT), 'лоби текст', 'неуспех (lobby_chat_error) → черновата остава')
    await sleep(DEBOUNCE_WAIT)
    equal(await storedText(page, keyFor('p1', 'lobby', 'lobby')), 'лоби текст', 'неуспех → записът остава')
    await page.locator(LOBBY_SEND).click()
    await page.waitForFunction(() => (window as any).__draftHarness.lobbySent().length === 2)
    await call(page, 'deliverLobbyChatSuccess')
    await page.waitForFunction((sel) => (document.querySelector(sel) as HTMLInputElement | null)?.value === '', LOBBY_INPUT)
    equal(await storedText(page, keyFor('p1', 'lobby', 'lobby')), null, 'успех → записът е изтрит')
    await page.reload()
    await page.waitForFunction(() => (window as any).__draftHarness !== undefined)
    await openLobby(page)
    equal(await value(page, LOBBY_INPUT), '', 'след успех reload не връща нищо')
  })

  // ── E8: нов текст по време на изпращане ─────────────────────────────────────────────
  await check('[E8] T-DR4 нов текст по време на изпращане остава (личен чат; лоби чат с реално писане)', async () => {
    // личен чат — полето е заключено при изпращане → промяната е програмна (input събитие), както от paste/IME
    await openConv(page, 'friendship-a')
    await typeInto(page, CHAT_INPUT, 'първо')
    await call(page, 'holdNextPersonalSend')
    await page.locator(CHAT_SUBMIT).click()
    await page.waitForFunction(() => (window as any).__draftHarness.personalSent().length >= 1)
    await page.evaluate((sel) => { const el = document.querySelector(sel) as HTMLInputElement; el.value = 'първо и ново'; el.dispatchEvent(new Event('input', { bubbles: true })) }, CHAT_INPUT)
    await call(page, 'releasePersonalSend', false)
    await page.waitForFunction((sel) => (document.querySelector(sel) as HTMLInputElement | null)?.disabled === false, CHAT_INPUT)
    equal(await value(page, CHAT_INPUT), 'първо и ново', 'новият текст остава след успеха')
    await sleep(DEBOUNCE_WAIT)
    equal(await storedText(page, keyFor('p1', 'personal', 'friendship-a')), 'първо и ново', 'и в хранилището')
    await page.locator(CHAT_INPUT).fill('')
    await sleep(DEBOUNCE_WAIT)
    // лоби чат — полето НЕ е заключено при изпращане
    const sentBefore = (await call<unknown[]>(page, 'lobbySent')).length
    await openLobby(page)
    await typeInto(page, LOBBY_INPUT, 'пръв текст')
    await page.locator(LOBBY_SEND).click()
    await page.waitForFunction((n) => (window as any).__draftHarness.lobbySent().length === n + 1, sentBefore)
    await typeInto(page, LOBBY_INPUT, ' и още')
    await call(page, 'deliverLobbyChatSuccess')
    await sleep(200)
    equal(await value(page, LOBBY_INPUT), 'пръв текст и още', 'новият текст остава след успеха на лоби изпращането')
    await sleep(DEBOUNCE_WAIT)
    equal(await storedText(page, keyFor('p1', 'lobby', 'lobby')), 'пръв текст и още', 'и в хранилището')
    await page.locator(LOBBY_INPUT).fill('')
    await sleep(DEBOUNCE_WAIT)
  })

  // ── E9: няколко таба ────────────────────────────────────────────────────────────────
  await check('[E9] няколко таба: sessionStorage е по таб; изход в един таб не пипа другия', async () => {
    await openConv(page, 'friendship-a')
    await typeInto(page, CHAT_INPUT, 'таб едно')
    await sleep(DEBOUNCE_WAIT)
    const second = await ctx.newPage()
    second.on('pageerror', (error) => pageErrors.push(error.message))
    await loadHarness(second)
    await openConv(second, 'friendship-a')
    equal(await value(second, CHAT_INPUT), '', 'вторият таб не вижда черновата на първия')
    await typeInto(second, CHAT_INPUT, 'таб две')
    await sleep(DEBOUNCE_WAIT)
    await page.reload()
    await page.waitForFunction(() => (window as any).__draftHarness !== undefined)
    await openConv(page, 'friendship-a')
    equal(await value(page, CHAT_INPUT), 'таб едно', 'първият таб връща своята чернова, не тази на втория')
    await call(page, 'switchProfile', null) // изход в първия таб
    await sleep(300)
    equal(Object.keys(await storageDump(page)).length, 0, 'хранилището на първия таб е изчистено')
    equal(await storedText(second, keyFor('p1', 'personal', 'friendship-a')), 'таб две', 'хранилището на втория таб е недокоснато')
    await second.reload()
    await second.waitForFunction(() => (window as any).__draftHarness !== undefined)
    await openConv(second, 'friendship-a')
    equal(await value(second, CHAT_INPUT), 'таб две', 'вторият таб си връща чернова след reload')
    await second.close()
    await call(page, 'switchProfile', 'p1')
  })

  // ── E10: TTL и лимити ───────────────────────────────────────────────────────────────
  await check('[E10] T-DR9 TTL 24 ч и лимит 20 записа в реалното хранилище', async () => {
    await loadHarness(page)
    const key = (id: string) => keyFor('p1', 'personal', id)
    await page.evaluate(([expired, fresh, now]) => {
      sessionStorage.setItem(expired!, JSON.stringify({ t: 'просрочена', at: Number(now) - 25 * 3600_000 }))
      sessionStorage.setItem(fresh!, JSON.stringify({ t: 'още валидна', at: Number(now) - 23 * 3600_000 }))
    }, [key('friendship-a'), key('friendship-b'), String(Date.now())])
    await openConv(page, 'friendship-a')
    equal(await value(page, CHAT_INPUT), '', 'просрочена (25 ч) не се възстановява')
    assert(!(key('friendship-a') in (await storageDump(page))), 'просроченият запис е изтрит')
    await openConv(page, 'friendship-b')
    equal(await value(page, CHAT_INPUT), 'още валидна', 'в рамките на TTL (23 ч) се възстановява')
    // лимит 20: 20 чужди слота (по-стари) + един нов → най-старият се изхвърля
    await page.evaluate(([prefix, now]) => {
      for (let i = 1; i <= 20; i++) sessionStorage.setItem(`${prefix}p1:personal:seed-${i}`, JSON.stringify({ t: `семе ${i}`, at: Number(now) - (30 - i) * 60_000 }))
    }, [KEY_PREFIX, String(Date.now())])
    await page.locator(CHAT_INPUT).fill('')
    await typeInto(page, CHAT_INPUT, 'нова чернова')
    await sleep(DEBOUNCE_WAIT)
    const dump = await storageDump(page)
    assert(Object.keys(dump).length <= 20, `най-много 20 записа (${Object.keys(dump).length})`)
    assert(key('friendship-b') in dump, 'новият запис е записан')
    assert(!(`${KEY_PREFIX}p1:personal:seed-1` in dump), 'най-старият е изхвърлен')
    await page.locator(CHAT_INPUT).fill('')
    await sleep(DEBOUNCE_WAIT)
    await page.evaluate(() => sessionStorage.clear()) // сеитата не бива да влизат в следващите сценарии
  })

  // ── E11: деградиране ────────────────────────────────────────────────────────────────
  await check('[E11] T-DR8 недостъпен sessionStorage / изчерпана квота / повредени данни → чатът работи без грешки', async () => {
    const errors: string[] = []
    // (а) недостъпен sessionStorage (SecurityError при достъп)
    const blocked = await newPage(browser!, errors, false, "Object.defineProperty(window, 'sessionStorage', { configurable: true, get() { throw new DOMException('denied', 'SecurityError') } })")
    await loadHarness(blocked.page)
    await openConv(blocked.page, 'friendship-a')
    await typeInto(blocked.page, CHAT_INPUT, 'без хранилище')
    await sleep(DEBOUNCE_WAIT)
    await openConv(blocked.page, 'friendship-b')
    await openConv(blocked.page, 'friendship-a')
    equal(await value(blocked.page, CHAT_INPUT), 'без хранилище', 'чернова в паметта продължава да работи между разговорите')
    await blocked.page.locator(CHAT_SUBMIT).click()
    await blocked.page.waitForFunction(() => (document.querySelector('[data-chat-messages-scroll="1"]')?.textContent ?? '').includes('без хранилище'))
    equal(await value(blocked.page, CHAT_INPUT), '', 'изпращането работи нормално')
    await openLobby(blocked.page)
    await typeInto(blocked.page, LOBBY_INPUT, 'лоби без хранилище')
    await blocked.page.reload()
    await blocked.page.waitForFunction(() => (window as any).__draftHarness !== undefined)
    await openLobby(blocked.page)
    equal(await value(blocked.page, LOBBY_INPUT), '', 'без хранилище няма възстановяване, но и няма срив')
    await blocked.context.close()
    // (б) изчерпана квота
    const quota = await newPage(browser!, errors, false, "Storage.prototype.setItem = function () { throw new DOMException('quota', 'QuotaExceededError') }")
    await loadHarness(quota.page)
    await openConv(quota.page, 'friendship-a')
    await typeInto(quota.page, CHAT_INPUT, 'квота')
    await sleep(DEBOUNCE_WAIT)
    await quota.page.locator(CHAT_SUBMIT).click()
    await quota.page.waitForFunction(() => (document.querySelector('[data-chat-messages-scroll="1"]')?.textContent ?? '').includes('квота'))
    await quota.page.reload()
    await quota.page.waitForFunction(() => (window as any).__draftHarness !== undefined)
    await openConv(quota.page, 'friendship-a')
    equal(await value(quota.page, CHAT_INPUT), '', 'при квота няма запис, но чатът работи')
    await quota.context.close()
    // (в) повредени данни — засети ПРЕДИ зареждането (boot чете и чисти; лениво се четат при отваряне)
    await loadHarness(page)
    await page.evaluate(([a, b, c]) => {
      sessionStorage.setItem(a!, '{не е json')
      sessionStorage.setItem(b!, JSON.stringify({ t: 42, at: 'вчера' }))
      sessionStorage.setItem(c!, 'null')
    }, [keyFor('p1', 'personal', 'friendship-a'), keyFor('p1', 'personal', 'friendship-b'), keyFor('p1', 'lobby', 'lobby')])
    await page.reload()
    await page.waitForFunction(() => (window as any).__draftHarness !== undefined)
    await openConv(page, 'friendship-a')
    equal(await value(page, CHAT_INPUT), '', 'повреден запис → празно поле')
    await openConv(page, 'friendship-b')
    equal(await value(page, CHAT_INPUT), '', 'неочакван тип → празно поле')
    await openLobby(page)
    equal(await value(page, LOBBY_INPUT), '', 'null → празно поле')
    const leftover = await storageDump(page)
    assert(Object.keys(leftover).length === 0, `повредените записи са изтрити; останали: ${JSON.stringify(leftover)}`)
    await typeInto(page, LOBBY_INPUT, 'пак работи')
    await sleep(DEBOUNCE_WAIT)
    equal(await storedText(page, keyFor('p1', 'lobby', 'lobby')), 'пак работи', 'след повредата записът пак работи')
    await page.locator(LOBBY_INPUT).fill('')
    await sleep(DEBOUNCE_WAIT)
    equal(errors.length, 0, `без JS грешки: ${errors.join(' | ')}`)
  })

  // ── E12: непотвърдена (кеширана) сесия ──────────────────────────────────────────────
  await check('[E12] профилът е от потвърдената сесия: кеширана сесия не чете/пише чернови; потвърждение на друг профил изтрива чуждите', async () => {
    await loadHarness(page, 'profile=p1&confirmed=0')
    await page.evaluate(([key]) => sessionStorage.setItem(key!, JSON.stringify({ t: 'чужда чернова', at: Date.now() })), [keyFor('p1', 'lobby', 'lobby')])
    await openLobby(page)
    equal(await value(page, LOBBY_INPUT), '', 'непотвърдена сесия → не се чете')
    await typeInto(page, LOBBY_INPUT, 'преди потвърждение')
    await sleep(DEBOUNCE_WAIT)
    equal(await storedText(page, keyFor('p1', 'lobby', 'lobby')), 'чужда чернова', 'непотвърдена сесия → не се пише')
    // сървърът потвърждава ДРУГ профил (p2) → чужд запис се изтрива, чужда чернова не се показва
    await page.locator(LOBBY_INPUT).fill('')
    await call(page, 'confirmSession', 'p2')
    await openLobby(page)
    equal(await value(page, LOBBY_INPUT), '', 'потвърден p2 → не вижда записа на кеширания p1')
    assert(!(keyFor('p1', 'lobby', 'lobby') in (await storageDump(page))), 'записът на p1 е изтрит')
    await typeInto(page, LOBBY_INPUT, 'след потвърждение')
    await sleep(DEBOUNCE_WAIT)
    equal(await storedText(page, keyFor('p2', 'lobby', 'lobby')), 'след потвърждение', 'потвърдената сесия пише')
    await page.locator(LOBBY_INPUT).fill('')
    await sleep(DEBOUNCE_WAIT)
  })

  // ── E13: само текст ─────────────────────────────────────────────────────────────────
  await check('[E13] в хранилището има само текст { t, at } (без снимки/токени/други полета)', async () => {
    await loadHarness(page)
    await openConv(page, 'friendship-a')
    await typeInto(page, CHAT_INPUT, 'само текст')
    await openLobby(page)
    await typeInto(page, LOBBY_INPUT, 'и лоби')
    await sleep(DEBOUNCE_WAIT)
    const dump = await storageDump(page)
    assert(Object.keys(dump).length === 2, 'два записа')
    for (const [key, raw] of Object.entries(dump)) {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      equal(Object.keys(parsed).sort().join(','), 'at,t', `полета на ${key}`)
      equal(typeof parsed.t, 'string', 'текст')
    }
    const all = await page.evaluate(() => JSON.stringify(Object.fromEntries(Object.keys(sessionStorage).map((k) => [k, sessionStorage.getItem(k)]))))
    assert(!/data:image|token|password|cookie/i.test(all), 'без снимки/токени')
    await page.locator(LOBBY_INPUT).fill('')
    await openConv(page, 'friendship-a')
    await page.locator(CHAT_INPUT).fill('')
    await sleep(DEBOUNCE_WAIT)
  })

  // ── E14: мобилен layout ─────────────────────────────────────────────────────────────
  await check('[E14] мобилен layout: reload връща текста (личен и лоби чат)', async () => {
    const mobile = await newPage(browser!, pageErrors, true)
    await loadHarness(mobile.page)
    await openConv(mobile.page, 'friendship-a')
    await typeInto(mobile.page, CHAT_INPUT, 'мобилна чернова')
    await openLobby(mobile.page)
    await typeInto(mobile.page, LOBBY_INPUT, 'мобилно лоби')
    await mobile.page.reload()
    await mobile.page.waitForFunction(() => (window as any).__draftHarness !== undefined)
    await openConv(mobile.page, 'friendship-a')
    equal(await value(mobile.page, CHAT_INPUT), 'мобилна чернова', 'личен чат (мобилен)')
    await openLobby(mobile.page)
    equal(await value(mobile.page, LOBBY_INPUT), 'мобилно лоби', 'лоби чат (мобилен)')
    await mobile.context.close()
  })

  await check('[E15] без JS грешки по време на сценариите', async () => { equal(pageErrors.length, 0, `JS грешки: ${pageErrors.join(' | ')}`) })
  await ctx.close()
} finally {
  if (browser) await browser.close().catch(() => undefined)
  if (vite) await vite.close().catch(() => undefined)
}

console.log(`\n${passed} passed, ${failed} failed\n`)
if (failed > 0) process.exit(1)
