/**
 * checkDominoGuestBanner — банерът на „Домино“ в „Игри“ за ГОСТИ (30.12.2026), по образеца на „Свара“ и „Човече“.
 *
 * Чисти проверки (без браузър):
 *   [1] сървърният сигнал isDominoOpenToAllRegistered: флагът И „Достъпно за всички“; всяко от двете изключено → false; грешка при четене → false (fail-closed)
 *   [2] сигналът НЕ дава достъп: гост (без сесия) остава отказан от evaluateDominoAccess дори при „достъпно за всички“; ролите/регистрираните — непроменени
 *   [3] „Игри“ за гост: без сигнала — никаква следа от „Домино“ и изходът е същият като преди; със сигнала — карта СЛЕД „Свара“, само data-lobby-guest-game="domino" (без бутон за игра), банер-изображение;
 *       регистриран: сигналът за гости не променя нищо (картата следва само dominoTestAccess)
 *   [4] окабеляване: GET /api/settings/public връща dominoOpenToAll (само булево, без настройките за достъп); main.ts го чете строго (=== true; стар сървър → false); контролерът подава сигнала на рендера
 * Реален браузър (Chromium през гост harness-а на лобито, РЕАЛНИЯТ createLobbyFlowController + renderLobbyScreen):
 *   [5] десктоп 1280×800 и телефон 390×844: със сигнала — картата се вижда за гост; натискането отваря прозореца с банера на „Домино“, описание за 2 или 4 играчи и „Влез“ / „Регистрирай се“;
 *       „Влез“/„Регистрирай се“ отварят формите, X / фонът / Escape затварят; играта не се отваря и към сървъра не отива заявка за Домино
 *   [6] без сигнала (стар сървър / не е достъпно за всички) — гостът не вижда картата на десктоп и телефон
 *   [7] прозорците на „Свара“ и „Човече“ са непроменени (банер и текст)
 *   [8] директен адрес /games/domino за гост: същото поведение като /games/ludo — не се монтира лоби на Домино, никаква заявка за достъп, гостът остава в „Игри“ със същото съобщение
 *
 * Пускане (от корена): npm run check:domino-guest-banner   (по избор: --screenshots=ПАПКА записва изгледите за преглед)
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync } from 'node:fs'
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { renderMoreGamesScreen } from '../src/app/games/ludo/renderMoreGamesScreen'
import { evaluateDominoAccess, isDominoOpenToAllRegistered } from '../server/src/games/domino/tables/dominoAccess'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = (...parts: string[]): string => readFileSync(join(root, ...parts), 'utf8')
const shotsArg = process.argv.find((arg) => arg.startsWith('--screenshots='))
const shotsDir = shotsArg ? shotsArg.slice('--screenshots='.length) : null
if (shotsDir) mkdirSync(shotsDir, { recursive: true })
let passed = 0
let failed = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function findFreePort(): Promise<number> {
  return new Promise((resolveFree, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      if (address === null || typeof address === 'string') { reject(new Error('no port')); return }
      const { port } = address
      srv.close(() => resolveFree(port))
    })
  })
}

// ── Чисти проверки ──────────────────────────────────────────────────────────────────────────────────────────────────────
await check('[1] isDominoOpenToAllRegistered: флагът И „Достъпно за всички“; грешка → false', () => {
  const yes = () => true
  const no = () => false
  const boom = (): boolean => { throw new Error('boom') }
  assert.equal(isDominoOpenToAllRegistered(yes, yes), true)
  assert.equal(isDominoOpenToAllRegistered(yes, no), false, 'само за служебните роли')
  assert.equal(isDominoOpenToAllRegistered(no, yes), false, 'флагът е изключен → никой не вижда')
  assert.equal(isDominoOpenToAllRegistered(no, no), false)
  assert.equal(isDominoOpenToAllRegistered(boom, yes), false)
  assert.equal(isDominoOpenToAllRegistered(yes, boom), false)
  assert.equal(isDominoOpenToAllRegistered(() => 1 as unknown as boolean, yes), false, 'само точно true')
})

await check('[2] сигналът за гости не дава достъп: гостът остава отказан; регистрираните/ролите — непроменени', () => {
  const yes = () => true
  const no = () => false
  assert.deepEqual(evaluateDominoAccess(null, yes, yes), { allowed: false, reason: 'unauthenticated' }, 'гост (без сесия) дори при достъпно за всички')
  assert.deepEqual(evaluateDominoAccess({ account: { role: 'player' }, profile: { profileId: null } }, yes, yes), { allowed: false, reason: 'unauthenticated' }, 'сесия без профил')
  assert.deepEqual(evaluateDominoAccess({ account: { role: 'player' }, profile: { profileId: 'p1' } }, yes, yes), { allowed: true }, 'регистриран при достъпно за всички')
  assert.deepEqual(evaluateDominoAccess({ account: { role: 'player' }, profile: { profileId: 'p1' } }, yes, no), { allowed: false, reason: 'forbidden_role' })
  assert.deepEqual(evaluateDominoAccess({ account: { role: 'admin' }, profile: { profileId: 'p1' } }, yes, no), { allowed: true })
  assert.deepEqual(evaluateDominoAccess({ account: { role: 'admin' }, profile: { profileId: 'p1' } }, no, yes), { allowed: false, reason: 'feature_disabled' })
})

await check('[3] „Игри“ за гост: без сигнала нищо; със сигнала карта след „Свара“, само вход към прозореца; регистриран непроменен', () => {
  for (const [mobile, light] of [[true, true], [false, false], [true, false]] as const) {
    const label = `mobile=${mobile}, light=${light}`
    // Гост без публичния сигнал: същият изход като преди промяната (без 7-ия параметър) и без следа.
    const guestOff = renderMoreGamesScreen(mobile, true, false, light, false, false, false)
    assert.equal(/domino/i.test(guestOff), false, `гост без сигнал — без следа (${label})`)
    assert.equal(guestOff, renderMoreGamesScreen(mobile, true, false, light, false, false), `изходът е същият като със стария извикване (${label})`)
    assert.equal(renderMoreGamesScreen(mobile, true, false, light, false, true), guestOff, `сигналът за регистрирани не важи за гост (${label})`)
    // Гост със сигнала.
    const guestOn = renderMoreGamesScreen(mobile, true, false, light, false, false, true)
    assert.ok(guestOn.includes('data-domino-play-card="1"'), `картата се вижда (${label})`)
    assert.equal(guestOn.split('data-lobby-guest-game="domino"').length - 1, 1, `точно един вход към прозореца (${label})`)
    assert.equal(guestOn.includes('data-domino-play-button'), false, `без бутон за игра (${label})`)
    assert.ok(guestOn.includes('/images/games/domino-banner.webp'), `банер-изображението на Домино (${label})`)
    assert.ok(guestOn.indexOf('data-ludo-play-card') < guestOn.indexOf('data-svara-play-card') && guestOn.indexOf('data-svara-play-card') < guestOn.indexOf('data-domino-play-card'), `редът „Човече“ → „Свара“ → „Домино“ (${label})`)
    // Свара и Човече не са пипани: без картата на Домино изходът е байт-идентичен.
    assert.equal(guestOn.replace(/\s*<div\s+data-domino-play-card[\s\S]*?<\/div>/, ''), guestOff, `без картата на Домино страницата е байт-идентична (${label})`)
    // Регистриран: следва само собствения сигнал за достъп, не публичния.
    const memberNoAccess = renderMoreGamesScreen(mobile, true, true, light, true, false, true)
    assert.equal(/domino/i.test(memberNoAccess), false, `регистриран без достъп не вижда картата, дори при публичен сигнал (${label})`)
    const memberAccess = renderMoreGamesScreen(mobile, true, true, light, true, true, false)
    assert.equal(memberAccess.split('data-domino-play-button').length - 1, 1, `регистриран с достъп — бутон за игра (${label})`)
    assert.equal(memberAccess.includes('data-lobby-guest-game="domino"'), false, `регистриран — не е вход за гост (${label})`)
  }
})

await check('[4] окабеляване: /api/settings/public → dominoOpenToAll (само булево); main.ts строго; контролерът → рендерът', () => {
  const server = source('server', 'src', 'index.ts')
  const handler = server.slice(server.indexOf('async function handlePublicSettingsRequest('), server.indexOf('async function handleShopPackagesRequest('))
  assert.ok(handler.includes('dominoOpenToAll: isDominoOpenToAllRegistered()'), 'полето е в публичния отговор')
  assert.equal(/dominoPublicAccess|domino_public_access|dominoPaidMatches|dominoNewMatches|dominoTargetScore|adminSettingsStore\.getSettings\(\)\.domino/.test(handler), false, 'никакви други настройки на Домино в публичния отговор')
  const access = source('server', 'src', 'games', 'domino', 'tables', 'dominoAccess.ts')
  assert.ok(/export function isDominoOpenToAllRegistered\([\s\S]*?readFeatureFlag\(isFeatureEnabled\) && readFeatureFlag\(isPublicAccess\)/.test(access), 'флагът е първи, и двете fail-closed')
  const main = source('src', 'main.ts')
  assert.ok(main.includes('publicDominoOpenToAll = data.settings?.dominoOpenToAll === true'), 'строго === true (стар сървър → false)')
  assert.ok(main.includes('getDominoOpenToAll: () => publicDominoOpenToAll'), 'подава се към лобито')
  const flow = source('src', 'app', 'lobby', 'createLobbyFlowController.ts')
  assert.ok(flow.includes('dominoOpenToAll: options.getDominoOpenToAll?.() === true'), 'контролерът подава строго булево на рендера')
  assert.ok(flow.includes('isGuestGameAuthModalMode(state.authModalMode)'), 'Escape затваря прозореца и за Домино')
  const lobby = source('src', 'app', 'lobby', 'renderLobbyScreen.ts')
  assert.ok(lobby.includes("game === 'svara' || game === 'ludo' || game === 'domino'"), 'вход към прозореца за трите игри')
})

// ── Реален браузър ──────────────────────────────────────────────────────────────────────────────────────────────────────
const HARNESS = '/scripts/fixtures/guestMobileLobbyPreview.html'
let vite: ViteDevServer | null = null
let browser: Browser | null = null
let baseUrl = ''

type Opened = { page: Page; requests: string[]; errors: string[] }
async function openGuest(width: number, height: number, touch: boolean, query: string): Promise<Opened> {
  const context = await browser!.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch && width < 900, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const requests: string[] = []
  const errors: string[] = []
  page.on('request', (request) => requests.push(request.url()))
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`${baseUrl}${HARNESS}?${query}`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(500)
  return { page, requests, errors }
}
const screenOf = (page: Page): Promise<string> => page.evaluate(() => (window as unknown as { __guestMobileLobbyPreview: { controller: { getCurrentScreen: () => string } } }).__guestMobileLobbyPreview.controller.getCurrentScreen())
const authModeOf = (page: Page): Promise<string> => page.evaluate(() => {
  if (!document.querySelector('[data-lobby-auth-modal-root="1"]')) return 'closed'
  if (document.querySelector('[data-lobby-guest-game-modal]')) return `game:${document.querySelector('[data-lobby-guest-game-modal]')!.getAttribute('data-lobby-guest-game-modal')}`
  if (document.querySelector('[data-name-check-input="register"]')) return 'register'
  if (document.querySelector('[data-lobby-auth-modal-root="1"] input[name="password"]')) return 'login'
  return 'other'
})
async function openGamesScreen(page: Page, touch: boolean): Promise<void> {
  if (touch) {
    await page.locator('[data-lobby-guest-bottom-nav="1"] [data-lobby-nav-games="1"]').first().click()
    await page.waitForTimeout(300)
  }
  assert.equal(await screenOf(page), 'more-games', 'екранът „Игри“')
}
async function openGamePopup(page: Page, game: 'svara' | 'ludo' | 'domino'): Promise<void> {
  await page.locator(`[data-${game}-play-card="1"]`).first().click()
  await page.waitForTimeout(250)
}

try {
  const port = await findFreePort()
  vite = await createViteServer({ server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  baseUrl = `http://127.0.0.1:${port}`
  browser = await chromium.launch()

  const VIEWPORTS = [
    { name: 'десктоп 1280×800', width: 1280, height: 800, touch: false, query: 'path=/games&routing=1&domino=public' },
    { name: 'телефон 390×844', width: 390, height: 844, touch: true, query: 'domino=public' },
  ]

  for (const vp of VIEWPORTS) {
    await check(`[5] ${vp.name}: картата за гост → прозорец с банер, описание за 2 или 4 играчи, „Влез“ / „Регистрирай се“`, async () => {
      const { page, requests, errors } = await openGuest(vp.width, vp.height, vp.touch, vp.query)
      await openGamesScreen(page, vp.touch)
      assert.equal(await page.locator('[data-domino-play-card="1"]').count(), 1, 'картата на Домино е видима')
      const order = await page.evaluate(() => Array.from(document.querySelectorAll('[data-more-games-grid="1"] > [data-ludo-play-card],[data-more-games-grid="1"] > [data-svara-play-card],[data-more-games-grid="1"] > [data-domino-play-card]')).map((el) => el.getAttributeNames().find((name) => name.endsWith('-play-card'))))
      assert.deepEqual(order, ['data-ludo-play-card', 'data-svara-play-card', 'data-domino-play-card'], 'редът на картите')
      const card = page.locator('[data-domino-play-card="1"]').first()
      const box = await card.boundingBox()
      const svaraBox = await page.locator('[data-svara-play-card="1"]').first().boundingBox()
      assert.ok(box !== null && svaraBox !== null && box.width > 100 && Math.abs(box.width - svaraBox.width) < 2, 'картата е с размера на останалите')
      assert.equal(await card.locator('img').first().getAttribute('src'), '/images/games/domino-banner.webp', 'банерът на картата')
      assert.equal(await page.locator('[data-domino-play-button]').count(), 0, 'за гост няма бутон за игра')
      const bannerLoaded = await card.locator('img').first().evaluate((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0)
      assert.ok(bannerLoaded, 'изображението на банера е заредено')

      if (shotsDir) await page.screenshot({ path: join(shotsDir, `igri-${vp.width}x${vp.height}.png`), fullPage: true })
      await openGamePopup(page, 'domino')
      if (shotsDir) await page.screenshot({ path: join(shotsDir, `popup-domino-${vp.width}x${vp.height}.png`) })
      assert.equal(await authModeOf(page), 'game:domino', 'прозорецът „нужен е профил“ за Домино')
      const modal = page.locator('[data-lobby-guest-game-modal="domino"]')
      const modalBanner = modal.locator('[data-lobby-guest-game-banner="domino"] img')
      assert.equal(await modalBanner.getAttribute('src'), '/images/games/domino-banner.webp', 'банерът в прозореца')
      assert.ok(await modalBanner.evaluate((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0), 'банерът в прозореца е зареден')
      const text = (await modal.textContent() ?? '').replace(/\s+/g, ' ')
      assert.ok(text.includes('За да играете „Домино“, е необходим регистриран профил'), `заглавие: ${text.slice(0, 120)}`)
      assert.ok(text.includes('за 2 или 4 играчи'), 'описание за 2 или 4 играчи')
      assert.equal(await modal.locator('[data-lobby-auth-login-button="1"]').innerText(), 'Влез')
      assert.equal(await modal.locator('[data-lobby-auth-register-button="1"]').innerText(), 'Регистрирай се')
      const dialog = await modal.locator('[role="dialog"]').boundingBox()
      assert.ok(dialog !== null && dialog.x >= 0 && dialog.x + dialog.width <= vp.width + 1 && dialog.y >= 0 && dialog.y + dialog.height <= vp.height + 1, `прозорецът се побира във viewport-а (${JSON.stringify(dialog)})`)
      assert.equal(await screenOf(page), 'more-games', 'играта не се отваря')

      // „Влез“ → форма за вход; „Регистрирай се“ → форма за регистрация; X / фон / Escape → затваряне.
      await modal.locator('[data-lobby-auth-login-button="1"]').click()
      await page.waitForTimeout(250)
      assert.equal(await authModeOf(page), 'login', '„Влез“ отваря входа')
      await page.locator('[data-lobby-auth-modal-close="1"]').first().click()
      await page.waitForTimeout(200)
      assert.equal(await authModeOf(page), 'closed')
      await openGamePopup(page, 'domino')
      await page.locator('[data-lobby-guest-game-modal="domino"] [data-lobby-auth-register-button="1"]').click()
      await page.waitForTimeout(250)
      assert.equal(await authModeOf(page), 'register', '„Регистрирай се“ отваря регистрацията')
      await page.locator('[data-lobby-auth-modal-close="1"]').first().click()
      await page.waitForTimeout(200)
      await openGamePopup(page, 'domino')
      await page.locator('[data-lobby-auth-modal-backdrop="1"]').first().click({ position: { x: 4, y: 4 }, force: true })
      await page.waitForTimeout(200)
      assert.equal(await authModeOf(page), 'closed', 'фонът затваря')
      await openGamePopup(page, 'domino')
      await page.keyboard.press('Escape')
      await page.waitForTimeout(200)
      assert.equal(await authModeOf(page), 'closed', 'Escape затваря')
      // Клавиатура върху картата (Enter) също отваря прозореца.
      await page.locator('[data-domino-play-card="1"]').first().focus()
      await page.keyboard.press('Enter')
      await page.waitForTimeout(200)
      assert.equal(await authModeOf(page), 'game:domino', 'Enter върху картата')

      assert.deepEqual(requests.filter((url) => /^\/api\//.test(new URL(url).pathname) && /domino/i.test(new URL(url).pathname)), [], 'към сървъра (/api/…) не отива заявка за Домино')
      assert.deepEqual(errors, [], 'без грешки в страницата')
      await page.context().close()
    })

    await check(`[6] ${vp.name}: без публичния сигнал (стар сървър / не е достъпно за всички) гостът не вижда картата`, async () => {
      const query = vp.query.replace('&domino=public', '').replace('domino=public', '')
      const { page, errors } = await openGuest(vp.width, vp.height, vp.touch, query)
      await openGamesScreen(page, vp.touch)
      assert.equal(await page.locator('[data-svara-play-card="1"]').count(), 1, '„Свара“ се вижда както преди')
      assert.equal(await page.locator('[data-ludo-play-card="1"]').count(), 1, '„Човече“ се вижда както преди')
      assert.equal(await page.locator('[data-domino-play-card], [data-lobby-guest-game="domino"]').count(), 0, 'без карта на Домино')
      assert.equal(/домино/i.test(await page.locator('[data-more-games-grid="1"]').innerText()), false, 'без текст за Домино')
      assert.deepEqual(errors, [], 'без грешки в страницата')
      await page.context().close()
    })

    await check(`[7] ${vp.name}: прозорците на „Свара“ и „Човече“ са непроменени`, async () => {
      const { page } = await openGuest(vp.width, vp.height, vp.touch, vp.query)
      await openGamesScreen(page, vp.touch)
      await openGamePopup(page, 'svara')
      assert.equal(await authModeOf(page), 'game:svara')
      const svara = page.locator('[data-lobby-guest-game-modal="svara"]')
      assert.equal(await svara.locator('img').first().getAttribute('src'), '/images/games/svara-banner.webp')
      const svaraText = (await svara.textContent() ?? '').replace(/\s+/g, ' ')
      assert.ok(svaraText.includes('За да играете „Свара“, е необходим регистриран профил') && svaraText.includes('Игра с виртуални чипове за 2–4 играчи'), svaraText.slice(0, 160))
      await page.keyboard.press('Escape')
      await page.waitForTimeout(200)
      await openGamePopup(page, 'ludo')
      assert.equal(await authModeOf(page), 'game:ludo')
      const ludo = page.locator('[data-lobby-guest-game-modal="ludo"]')
      assert.equal(await ludo.locator('img').first().getAttribute('src'), '/images/games/ludo-banner.webp')
      const ludoText = (await ludo.textContent() ?? '').replace(/\s+/g, ' ')
      assert.ok(ludoText.includes('За да играете „Не се сърди човече“, е необходим регистриран профил') && ludoText.includes('Класическата игра за 2 или 4 играчи'), ludoText.slice(0, 160))
      assert.equal(await page.locator('[data-lobby-guest-game-banner]').count(), 0, 'банерната обвивка е само за Домино')
      await page.context().close()
    })
  }

  // Директен адрес: същото поведение като при „Човече“ — гостът не получава игра и не се монтира лоби.
  async function directUrl(game: 'ludo' | 'domino', withSignal: boolean, width: number, height: number, touch: boolean): Promise<{ screen: string; mounted: number; accessRequests: string[]; text: string; errors: string[] }> {
    const { page, requests, errors } = await openGuest(width, height, touch, `path=/games/${game}&routing=1${withSignal ? '&domino=public' : ''}`)
    await page.waitForTimeout(600)
    const screen = await screenOf(page)
    const mounted = await page.locator('[data-ludo-lobby-mount="1"] > *, [data-domino-lobby-mount="1"] > *').count()
    const text = (await page.locator('[data-lobby-screen-root="1"]').innerText()).replace(/\s+/g, ' ')
    await page.context().close()
    return { screen, mounted, accessRequests: requests.filter((url) => /\/api\/games\//.test(new URL(url).pathname)), text, errors }
  }
  for (const [name, width, height, touch] of [['десктоп 1280×800', 1280, 800, false], ['телефон 390×844', 390, 844, true]] as const) {
    for (const withSignal of [true, false]) {
      await check(`[8] ${name}, директен адрес, ${withSignal ? 'със' : 'без'} публичния сигнал: Домино = Човече (гост → „Игри“, без лоби и без заявка за достъп)`, async () => {
        const ludo = await directUrl('ludo', withSignal, width, height, touch)
        const domino = await directUrl('domino', withSignal, width, height, touch)
        assert.equal(ludo.screen, 'more-games', `„Човече“ (еталонът) връща госта в „Игри“: ${ludo.screen}`)
        assert.equal(domino.screen, ludo.screen, `Домино води към същия екран като „Човече“ (${domino.screen} / ${ludo.screen})`)
        assert.equal(domino.mounted, 0, 'не е монтирано лоби на Домино')
        assert.equal(ludo.mounted, 0)
        assert.deepEqual(domino.accessRequests, [], 'без заявка за достъп към Домино от гост')
        assert.ok(domino.text.includes('Трябва да влезеш в профила си.') === ludo.text.includes('Трябва да влезеш в профила си.'), 'същото съобщение като при „Човече“')
        assert.equal(/Създай маса|Чакащи|Играят|Приключили/.test(domino.text), false, 'никакъв игрови интерфейс на Домино')
        assert.deepEqual(domino.errors, [], 'без грешки в страницата')
        assert.equal(domino.text.includes('Домино') && !withSignal, false, 'без публичния сигнал в „Игри“ няма и дума за Домино')
      })
    }
  }
} catch (error) {
  failed += 1
  console.error(`  FAIL  harness: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
} finally {
  await browser?.close()
  await vite?.close()
}

console.log(`\nDomino guest banner (checkDominoGuestBanner): ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
