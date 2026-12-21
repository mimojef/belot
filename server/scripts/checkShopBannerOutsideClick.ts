/**
 * checkShopBannerOutsideClick.ts
 *
 * Банер офертата („Празнични оферти“): ръчно затваряне САМО с ✕. Клик/докосване извън банера не прави нищо
 * и не стига до лобито отдолу; клик върху банера отваря потвърждението (както досега); „Назад“ в потвърждението.
 *
 * Реалните модули render/attach се зареждат през Vite в Chromium; под попъпа има „лоби“ с брояч на кликовете
 * (бутон, делегиран обработчик на document и обработчик на body). Десктоп (мишка) и мобилен (touch, tap).
 * Автоматичното скриване при прекратяване/изтичане е логика на контролера и е покрито от
 * checkShopBannerOffersRealtimeBrowser / checkShopBannerOffersReconnectBrowser (не се повтаря тук).
 *
 *   O1. десктоп: клик извън банера (тъмния фон и полето около банера) → нищо; без клик в лобито
 *   O2. десктоп: клик върху банера → onOpen; ✕ → onClose; потвърждение: фонът не прави нищо, „Назад“ → onBack
 *   O3. мобилен (touch): tap извън банера → нищо, без „призрачен“ клик в лобито; tap върху банера → onOpen; tap ✕ → onClose
 *   O4. попъпът блокира скрол/докосвания отдолу (touch-action:none) и покрива целия екран
 *
 * Изисква свободен порт 5173.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { resolve } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOutsideClick')
const WEB_PORT = 5173
const WEB = `http://localhost:${WEB_PORT}`
const repoRoot = resolve(process.cwd(), '..')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const vite: ChildProcess = spawn(process.execPath, [resolve(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(WEB_PORT), '--strictPort', '--host', 'localhost'], {
  cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'],
})
let viteOutput = ''
vite.stdout?.on('data', (chunk) => { viteOutput += String(chunk) })
vite.stderr?.on('data', (chunk) => { viteOutput += String(chunk) })
{
  const deadline = Date.now() + 60_000
  let ready = false
  while (Date.now() < deadline && !ready) {
    try { ready = (await fetch(`${WEB}/`)).status === 200 } catch { await sleep(300) }
  }
  if (!ready) throw new Error(`Vite не стартира: ${viteOutput.slice(-800)}`)
}

const browser: Browser = await chromium.launch({ headless: true })

/** Банер като прозрачно изображение, SVG data URL (достатъчно за разметката). */
const IMAGE = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><rect width="900" height="450" rx="40" fill="#7f1d1d"/></svg>')}`

type Counters = { open: number; buy: number; back: number; close: number; lobbyButton: number; lobbyBody: number; lobbyDocument: number }

/** Подготвя страница: „лоби“ отдолу + попъп (реалните render/attach). Низови изрази — tsx инжектира __name във функциите. */
async function mount(page: Page, phase: 'banner' | 'confirm'): Promise<void> {
  await page.goto(`${WEB}/`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  await page.evaluate(`(async function () {
    var mod = await import('/src/app/lobby/renderShopBannerOfferPopup.ts');
    document.body.innerHTML = '';
    document.body.style.margin = '0';
    document.body.style.height = '3000px';
    var lobby = document.createElement('div');
    lobby.id = 'fake-lobby';
    lobby.style.cssText = 'position:fixed;inset:0;';
    lobby.innerHTML = '<button id="lobby-btn" style="position:absolute;inset:0;width:100%;height:100%;opacity:.01">лоби</button>';
    document.body.appendChild(lobby);
    window.__c = { open: 0, buy: 0, back: 0, close: 0, lobbyButton: 0, lobbyBody: 0, lobbyDocument: 0 };
    document.getElementById('lobby-btn').addEventListener('click', function () { window.__c.lobbyButton++; });
    document.body.addEventListener('click', function () { window.__c.lobbyBody++; });
    document.addEventListener('click', function () { window.__c.lobbyDocument++; });
    var host = document.createElement('div');
    host.id = 'popup-host';
    document.body.appendChild(host);
    var offer = { offerId: 'o1', imageUrl: ${JSON.stringify(IMAGE)}, coinsAmount: 500000, vipDays: 7, priceCents: 999, currency: 'EUR', isPreview: false };
    host.innerHTML = mod.renderShopBannerOfferPopup({ offerId: 'o1', phase: ${JSON.stringify(phase)}, busy: false, message: null, blocked: false }, [offer], false);
    mod.attachShopBannerOfferPopupEventListeners(host, {
      onOpen: function () { window.__c.open++; },
      onBuy: function () { window.__c.buy++; },
      onBack: function () { window.__c.back++; },
      onClose: function () { window.__c.close++; }
    });
  })()`)
  await page.locator('[data-banner-offer-root]').waitFor()
  if (phase === 'banner') {
    await page.evaluate(`new Promise(function (resolve) {
      var img = document.querySelector('[data-banner-offer-image]');
      if (img.complete) resolve(); else img.addEventListener('load', function () { resolve(); });
    })`)
  }
}
const counters = (page: Page) => page.evaluate('window.__c') as Promise<Counters>
const ZERO: Counters = { open: 0, buy: 0, back: 0, close: 0, lobbyButton: 0, lobbyBody: 0, lobbyDocument: 0 }

type Profile = { name: string; width: number; height: number; touch: boolean }
const profiles: Profile[] = [
  { name: 'десктоп 1280×800', width: 1280, height: 800, touch: false },
  { name: 'мобилен 360×642', width: 360, height: 642, touch: true },
]

async function newPage(profile: Profile): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: profile.width, height: profile.height }, hasTouch: profile.touch, isMobile: profile.touch })
  return context.newPage()
}
/** Натиска точка (мишка или touch tap). */
async function press(page: Page, profile: Profile, x: number, y: number): Promise<void> {
  if (profile.touch) await page.touchscreen.tap(x, y)
  else await page.mouse.click(x, y)
  await sleep(250)
}
async function rectOf(page: Page, selector: string): Promise<{ left: number; top: number; right: number; bottom: number; width: number; height: number }> {
  return page.evaluate(`(function () { var r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; })()`) as Promise<{ left: number; top: number; right: number; bottom: number; width: number; height: number }>
}

for (const profile of profiles) {
  await t.check(`[${profile.touch ? 'O3' : 'O1'}] ${profile.name}: клик/докосване извън банера → нищо, без клик към лобито; върху банера → потвърждение; ✕ → затваряне`, async () => {
    const page = await newPage(profile)
    await mount(page, 'banner')
    const banner = await rectOf(page, '[data-banner-offer-open]')
    // Извън банера: ъгли на екрана, поле над/вляво от банера, непосредствено до ръба на банера.
    const outside: Array<[string, number, number]> = [
      ['горен ляв ъгъл', 4, 4],
      ['долен десен ъгъл', profile.width - 4, profile.height - 4],
      ['над банера', profile.width / 2, Math.max(2, banner.top - 20)],
      ['под банера', profile.width / 2, Math.min(profile.height - 2, banner.bottom + 20)],
    ]
    for (const [label, x, y] of outside) {
      await press(page, profile, x, y)
      t.assertEqual(await counters(page), ZERO, `${label}: нищо — без затваряне, отваряне и клик към лобито`)
    }
    t.assertEqual(await page.locator('[data-banner-offer-root]').count(), 1, 'банерът остава на екрана')
    // Върху банера → потвърждение (onOpen); без клик към лобито.
    await press(page, profile, banner.left + banner.width / 2, banner.top + banner.height / 2)
    t.assertEqual(await counters(page), { ...ZERO, open: 1 }, 'клик върху банера отваря потвърждението')
    // ✕ → onClose; без клик към лобито.
    const close = await rectOf(page, '[data-banner-offer-close]')
    await press(page, profile, close.left + close.width / 2, close.top + close.height / 2)
    t.assertEqual(await counters(page), { ...ZERO, open: 1, close: 1 }, '✕ затваря')
    await page.context().close()
  })
}

await t.check('[O2] десктоп: в потвърждението клик на фона не прави нищо; „Назад“ работи; без клик към лобито', async () => {
  const profile = profiles[0]!
  const page = await newPage(profile)
  await mount(page, 'confirm')
  await press(page, profile, 6, 6)
  await press(page, profile, profile.width - 6, profile.height - 6)
  t.assertEqual(await counters(page), ZERO, 'фонът на потвърждението не прави нищо')
  const back = await rectOf(page, '[data-banner-offer-back]')
  await press(page, profile, back.left + back.width / 2, back.top + back.height / 2)
  t.assertEqual(await counters(page), { ...ZERO, back: 1 }, '„Назад“ работи')
  await page.context().close()
})

await t.check('[O4] попъпът покрива целия екран и блокира скрола/докосванията отдолу (touch-action:none)', async () => {
  const profile = profiles[1]!
  const page = await newPage(profile)
  await mount(page, 'banner')
  const root = await rectOf(page, '[data-banner-offer-root]')
  t.assertEqual([root.left, root.top, root.width, root.height], [0, 0, profile.width, profile.height], 'корен на попъпа = целият екран')
  t.assertEqual(await page.evaluate(`getComputedStyle(document.querySelector('[data-banner-offer-root]')).touchAction`), 'none', 'touch-action: none')
  t.assertEqual(await page.evaluate(`getComputedStyle(document.querySelector('[data-banner-offer-root]')).overscrollBehavior`), 'contain', 'overscroll-behavior: contain')
  // Горният елемент във всяка точка е попъпът, не лобито.
  const topmostIsPopup = await page.evaluate(`(function () {
    var pts = [[2,2],[${profile.width - 2},2],[2,${profile.height - 2}],[${profile.width - 2},${profile.height - 2}],[${profile.width / 2},${profile.height / 2}]];
    return pts.every(function (p) { var el = document.elementFromPoint(p[0], p[1]); return !!el && !!el.closest('[data-banner-offer-root]'); });
  })()`)
  t.assertEqual(topmostIsPopup, true, 'във всяка точка отгоре е попъпът')
  await page.context().close()
})

await browser.close()
vite.kill()
t.finish()
