/**
 * checkVipCommunicationClient.ts — „VIP ограничения за общуване“ в клиента.
 *
 * Реален браузър (Playwright) + реален production код (createLobbyFlowController + renderTopicsScreen), през същата
 * сглобка като checkTopicsComposerVipGate (scripts/fixtures/topicsComposerVipGateHarness.ts): мрежовите callback-ове са
 * stub-нати, WS съобщенията се подават директно в controller.handleServerMessage().
 *
 * [C1] non-VIP, общуването ОТВОРЕНО (сървърно решение): composer без readonly/vip-lock; тап не отваря VIP popup; изпраща
 * [C2] non-VIP, ограниченията ДЕЙСТВАТ: readonly + vip-lock + popup (непроменено)
 * [C3] WS vip_communication_policy_updated: отключване и заключване БЕЗ презареждане; гласът се известява
 * [C4] сървърен vip_required при кеширано „отворено“: popup + повторно заключване (сървърът е авторитет)
 * [C5] VIP потребителят не е засегнат в двете състояния
 * [C6] „Гледай“ (споделеният topicsVipGate.isActive) остава само по VIP — проверка на кода
 * [C7] подканата за микрофона: същият вариант като при VIP („speak“) при отворено общуване; след възстановяване — без подкана
 * [C8] няма JS грешки в конзолата
 */

import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { readFile } from 'node:fs/promises'
import { resolveVoiceJoinOffer } from '../src/app/voice/ui/voiceJoinOffer'
import { sofiaLocalInputToUtcIso, utcIsoToSofiaLocalInput } from '../src/app/adminCampaigns/campaignSofiaDateTime'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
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
function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
  }
}
function findFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      if (address === null || typeof address === 'string') { reject(new Error('Няма свободен порт.')); return }
      const { port } = address
      srv.close(() => resolvePort(port))
    })
  })
}

const H = '__topicsComposerVipGateHarness'
const call = <T>(page: Page, fn: string, ...args: unknown[]): Promise<T> =>
  page.evaluate(([name, rest]) => (window as any).__topicsComposerVipGateHarness[name as string](...(rest as unknown[])), [fn, args] as [string, unknown[]]) as Promise<T>

async function openTopics(page: Page, opts: { isActive: boolean; communicationOpen: boolean }): Promise<void> {
  await call(page, 'setVipGate', opts.isActive, true, 30, opts.communicationOpen)
  await call(page, 'setNextMessagesResult', [])
  await call(page, 'openTopicsScreen')
  await page.waitForSelector('[data-topics-composer-form="1"]', { state: 'attached' })
  await page.waitForTimeout(80)
}
const isReadonly = (page: Page): Promise<boolean | null> => call(page, 'isComposerReadonly')
const isLocked = (page: Page): Promise<boolean> => call(page, 'isComposerVipLocked')
const isPopupOpen = (page: Page): Promise<boolean> => call(page, 'isVipPopupOpen')

console.log('\ncheckVipCommunicationClient\n')

let vite: ViteDevServer | null = null
let browser: Browser | null = null
try {
  const port = await findFreePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 900, height: 700 }, timezoneId: 'America/Los_Angeles' })
  const page = await context.newPage()
  const consoleErrors: string[] = []
  page.on('pageerror', (error) => consoleErrors.push(error.message))
  await page.goto(`http://127.0.0.1:${port}/scripts/fixtures/topicsComposerVipGateHarness.html`)
  await page.waitForFunction((name) => (window as any)[name as string] !== undefined, H, { timeout: 15_000 })

  await check('[C1] non-VIP, общуването отворено: composer без readonly/vip-lock; тап не отваря VIP popup; изпраща', async () => {
    await openTopics(page, { isActive: false, communicationOpen: true })
    assertEqual(await isReadonly(page), false, 'textarea не е readonly')
    assertEqual(await isLocked(page), false, 'form не е vip-locked')
    await call(page, 'clickComposerTextarea')
    await page.waitForTimeout(40)
    assertEqual(await isPopupOpen(page), false, 'без VIP popup')
    await call(page, 'setComposerValue', 'Здравей без VIP')
    await call(page, 'submitComposerForm')
    await page.waitForTimeout(60)
    const sendLog = await call<Array<{ topicId: string; body: string }>>(page, 'getSendLog')
    assert(sendLog.some((entry) => entry.body === 'Здравей без VIP'), `изпратено: ${JSON.stringify(sendLog)}`)
  })

  await check('[C2] non-VIP, ограниченията действат: readonly + vip-lock + popup (непроменено)', async () => {
    await openTopics(page, { isActive: false, communicationOpen: false })
    assertEqual(await isReadonly(page), true, 'readonly')
    assertEqual(await isLocked(page), true, 'vip-locked')
    await call(page, 'clickComposerTextarea')
    await page.waitForTimeout(40)
    assertEqual(await isPopupOpen(page), true, 'VIP popup')
    await call(page, 'clickVipPopupClose')
  })

  await check('[C3] WS vip_communication_policy_updated: отключва и заключва БЕЗ презареждане; гласът се известява', async () => {
    await openTopics(page, { isActive: false, communicationOpen: false })
    assertEqual(await isLocked(page), true, 'предусловие: заключен')
    const gateCallsBefore = await call<number>(page, 'getVipGateCallCount')
    await call(page, 'simulateServerMessage', { type: 'vip_communication_policy_updated', open: true })
    await page.waitForTimeout(60)
    assertEqual(await isLocked(page), false, 'отключен след open=true')
    assertEqual(await isReadonly(page), false, 'не е readonly')
    await call(page, 'simulateServerMessage', { type: 'vip_communication_policy_updated', open: false })
    await page.waitForTimeout(60)
    assertEqual(await isLocked(page), true, 'заключен след open=false')
    assertEqual(await call<boolean[]>(page, 'getPolicyUpdateLog'), [true, false], 'гласовият интерфейс е известен и за двете промени')
    assertEqual(await call<number>(page, 'getVipGateCallCount'), gateCallsBefore, 'без излишно зареждане на статуса (само сигнал)')
  })

  await check('[C4] сървърен vip_required при кеширано „отворено“: popup + повторно заключване (сървърът е авторитет)', async () => {
    await openTopics(page, { isActive: false, communicationOpen: true })
    assertEqual(await isLocked(page), false, 'предусловие: отворен')
    // Сървърът вече е възстановил ограниченията; отговорът на /api/vip/status (stub) също е „затворено“.
    await call(page, 'setVipGate', false, true, 30, false)
    await call(page, 'setComposerValue', 'Опит след възстановяване')
    await call(page, 'submitComposerForm')
    await page.waitForTimeout(60)
    const sendLog = await call<Array<{ requestId: string; body: string }>>(page, 'getSendLog')
    const last = sendLog[sendLog.length - 1]!
    await call(page, 'simulateServerMessage', { type: 'topic_message_error', code: 'vip_required', message: 'Писането в „Теми“ изисква активен VIP.', requestId: last.requestId, topicId: 'topic-general' })
    await page.waitForTimeout(120)
    assertEqual(await isPopupOpen(page), true, 'VIP popup след отказ')
    assertEqual(await isLocked(page), true, 'composer е заключен отново')
    await call(page, 'clickVipPopupClose')
  })

  await check('[C5] VIP потребителят не е засегнат в двете състояния', async () => {
    for (const communicationOpen of [false, true]) {
      await openTopics(page, { isActive: true, communicationOpen })
      assertEqual(await isLocked(page), false, `VIP не е заключен (open=${communicationOpen})`)
      assertEqual(await isReadonly(page), false, `VIP не е readonly (open=${communicationOpen})`)
    }
    await call(page, 'simulateServerMessage', { type: 'vip_communication_policy_updated', open: false })
    await page.waitForTimeout(40)
    assertEqual(await isLocked(page), false, 'VIP остава отключен след възстановяване')
  })

  // ─── Админ панел: превключвател + дата по Europe/Sofia ────────────────────────────────────────────────────────
  const FORM = '[data-lobby-admin-settings-form="1"]'
  const SELECT = `${FORM} select[name="vipCommunicationRestrictionsEnabled"]`
  const DATE = `${FORM} input[name="vipCommunicationRestoreAt"]`
  async function openAdminSettings(): Promise<void> {
    await call(page, 'setAuthRole', 'admin')
    await call(page, 'render')
    await page.waitForSelector('[data-lobby-nav-admin="1"]', { state: 'attached', timeout: 8000 })
    await page.evaluate(() => {
      const nav = document.querySelector<HTMLButtonElement>('[data-lobby-nav-admin="1"]')
      if (nav === null) throw new Error('Няма бутон „Админ“ в лобито')
      nav.click()
    })
    await page.waitForSelector(FORM, { state: 'attached', timeout: 8000 })
    await page.waitForTimeout(80)
  }
  async function submitAdminForm(): Promise<void> {
    const invalid = await page.evaluate((selector) => {
      const form = document.querySelector(selector) as HTMLFormElement
      return Array.from(form.elements).filter((el) => (el as HTMLInputElement).willValidate && !(el as HTMLInputElement).validity.valid).map((el) => `${(el as HTMLInputElement).name}=${(el as HTMLInputElement).value}`)
    }, FORM)
    if (invalid.length > 0) throw new Error(`Невалидни полета във формата: ${invalid.join(', ')}`)
    await page.evaluate((selector) => (document.querySelector(selector) as HTMLFormElement).requestSubmit(), FORM)
    await page.waitForTimeout(150)
  }

  await check('[C10] админ панел: превключвател ВКЛ./ИЗКЛ. и дата; по подразбиране ВКЛ. без дата', async () => {
    await page.reload()
    await page.waitForFunction((name) => (window as any)[name as string] !== undefined, H, { timeout: 15_000 })
    await openAdminSettings()
    assertEqual(await page.inputValue(SELECT), '1', 'по подразбиране ВКЛ.')
    assertEqual(await page.inputValue(DATE), '', 'без дата')
    const text = (await page.textContent('[data-admin-vip-communication-section="1"]')) ?? ''
    assert(text.includes('ДЕЙСТВАТ'), `статус „ограниченията действат“: ${text.slice(0, 200)}`)
    assert(text.includes('сами създават гласови маси в Белот, „Свара“ и „Не се сърди човече“'), 'пояснението: обикновените профили създават гласови маси')
    assert(text.includes('Създаването на нова тема, „Гледай“ и останалите VIP привилегии остават само за VIP'), 'пояснението за непроменените привилегии')
    assert(text.includes('лимитът на гласовите маси (LiveKit)') && text.includes('вече създадените маси и игри продължават'), 'пояснението: лимит и поведение при възстановяване')
  })

  await check('[C11] изключване с дата 28.12.2026 00:00 (Europe/Sofia) праща точно 2026-12-27T22:00:00.000Z; формата показва същия час след записа', async () => {
    await page.selectOption(SELECT, '0')
    await page.fill(DATE, '2026-12-28T00:00')
    await submitAdminForm()
    const log = await call<Array<Record<string, unknown>>>(page, 'getAdminSubmitLog')
    const last = log[log.length - 1]!
    assertEqual(last.vipCommunicationRestrictionsEnabled, false, 'флаг ИЗКЛ.')
    assertEqual(last.vipCommunicationRestoreAt, '2026-12-27T22:00:00.000Z', 'дата в UTC')
    assertEqual(await page.inputValue(SELECT), '0', 'след записа: ИЗКЛ.')
    assertEqual(await page.inputValue(DATE), '2026-12-28T00:00', 'след записа: същият час по София')
    const text = (await page.textContent('[data-admin-vip-communication-section="1"]')) ?? ''
    assert(text.includes('ИЗКЛЮЧЕНИ до') && text.includes('Europe/Sofia'), `статус с дата: ${text.slice(0, 220)}`)
  })

  await check('[C12] изключване без дата -> false/null; включване винаги праща null дата (дата в полето се игнорира)', async () => {
    await page.selectOption(SELECT, '0')
    await page.fill(DATE, '')
    await submitAdminForm()
    let log = await call<Array<Record<string, unknown>>>(page, 'getAdminSubmitLog')
    assertEqual([log[log.length - 1]!.vipCommunicationRestrictionsEnabled, log[log.length - 1]!.vipCommunicationRestoreAt], [false, null], 'до ръчно включване')
    const text = (await page.textContent('[data-admin-vip-communication-section="1"]')) ?? ''
    assert(text.includes('до ръчно включване'), `статус без дата: ${text.slice(0, 200)}`)
    await page.fill(DATE, '2026-12-28T00:00')
    await page.selectOption(SELECT, '1')
    await submitAdminForm()
    log = await call<Array<Record<string, unknown>>>(page, 'getAdminSubmitLog')
    assertEqual([log[log.length - 1]!.vipCommunicationRestrictionsEnabled, log[log.length - 1]!.vipCommunicationRestoreAt], [true, null], 'ВКЛ. без дата')
    assertEqual(await page.inputValue(DATE), '', 'полето за дата е празно при ВКЛ.')
  })

  await check('[C8] няма JS грешки в конзолата', () => {
    assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join(' | ')}`)
  })
} finally {
  if (browser) await browser.close()
  if (vite) await vite.close()
}

await check('[C6] „Гледай“ остава само по VIP: споделеният gate не се променя, новото поле е отделно (проверка на кода)', async () => {
  const controller = await readFile('src/app/lobby/createLobbyFlowController.ts', 'utf8')
  const start = controller.indexOf('async function handleWatchBelotRoomClick')
  const end = controller.indexOf('function openBelotSpectatorVipPopup')
  assert(start > 0 && end > start, 'намерени функциите за „Гледай“')
  const spectator = controller.slice(start, end)
  // Полето се кешира от същото зареждане, но НЕ участва в нито едно решение за „Гледай“.
  assert(!spectator.includes('canWriteInTopicsSection'), '„Гледай“ не ползва проверката за писане')
  const decisionLines = spectator.split('\n').filter((line) => /\b(return|if)\b/.test(line) && line.includes('vipCommunicationOpen'))
  assertEqual(decisionLines, [], '„Гледай“ не комбинира временното право в решение')
  assert(spectator.includes('state.topicsVipGate?.isActive') && spectator.includes('return result.isActive'), '„Гледай“ решава само по истинския VIP статус')
  const gateType = controller.match(/topicsVipGate: \{ isActive: boolean; hasClaimedLaunchGift: boolean; launchGiftDays: number \} \| null/)
  assert(gateType !== null, 'topicsVipGate е със същата форма (isActive остава истинският VIP статус)')
  const writeGates = controller.match(/canWriteInTopicsSection\(\)/g) ?? []
  assertEqual(writeGates.length, 3, 'дефиниция + две места за писане (отговор и публикация)')
  const createStart = controller.indexOf('function handleTopicCreateClick')
  const createClick = controller.slice(createStart, createStart + 700)
  assert(createStart > 0 && createClick.includes('state.topicsVipGate?.isActive') && !createClick.includes('canWriteInTopicsSection'), 'нова тема остава само за VIP (по истинския статус)')
})

await check('[C7] подканата за микрофона: същият вариант като при VIP при отворено общуване; след възстановяване — без подкана', () => {
  // Сървърно решение (snapshot) — като при VIP: canSpeak=true -> „Включи микрофона“ + „Само слушай“; без автоматично включване.
  assertEqual(resolveVoiceJoinOffer({ canSpeak: true, blockedReason: null }, 'inactive'), 'speak', 'snapshot canSpeak=true, без VIP')
  assertEqual(resolveVoiceJoinOffer({ canSpeak: true, blockedReason: null }, 'active'), 'speak', 'VIP (непроменено)')
  // Без snapshot: /api/vip/status носи „активен или общуването е отворено“ -> същият вариант.
  assertEqual(resolveVoiceJoinOffer(null, 'active'), 'speak', 'без snapshot, статус „отворено/VIP“')
  assertEqual(resolveVoiceJoinOffer(null, 'unknown'), 'pending', 'статусът още се зарежда')
  // След възстановяване: сървърът праща canSpeak=false/vip_required и статусът е „inactive“ -> без подкана за микрофон.
  assertEqual(resolveVoiceJoinOffer({ canSpeak: false, blockedReason: 'vip_required' }, 'inactive'), 'listen_vip', 'след възстановяване')
  assertEqual(resolveVoiceJoinOffer({ canSpeak: false, blockedReason: 'muted' }, 'active'), 'muted', 'мутът има приоритет')
})

await check('[C13] смяната стига до клиента и по време на активна игра: main.ts маршрутизира съобщението към лобито безусловно (не само без активна стая)', async () => {
  const main = await readFile('src/main.ts', 'utf8')
  const index = main.indexOf("message.type === 'vip_communication_policy_updated'")
  assert(index > 0, 'има изрична маршрутизация')
  const block = main.slice(index, index + 220)
  assert(block.includes('lobby.handleServerMessage(message)') && block.includes('return'), 'препраща към лобито и връща')
  // Преди общия път, който пропуска лобито при активна стая.
  const genericPath = main.indexOf('if (!activeRoom.hasActiveRoom() && !_isStandaloneDedicatedPath) {\n      lobby.handleServerMessage(message)')
  assert(genericPath > index, 'изричната маршрутизация е преди общия път')
  const loader = main.slice(main.indexOf('async function loadVoiceOwnVipStatus'), main.indexOf('function scheduleVoiceUiRefresh'))
  assert(loader.includes('data.communicationOpen === true'), 'гласовият статус отчита отворено общуване')
  assert(main.includes('onVipCommunicationPolicyUpdated: () => voiceOwnVipStatus?.refresh()'), 'гласовият статус се обновява при смяна')
})

await check('[C9] датата за възстановяване е по Europe/Sofia (независимо от зоната на браузъра): 28.12.2026 00:00 -> 27.12.2026 22:00 UTC; лятно време +3; кръгово преобразуване', () => {
  assertEqual(sofiaLocalInputToUtcIso('2026-12-28T00:00'), '2026-12-27T22:00:00.000Z', '28.12.2026 00:00 (зимно, UTC+2)')
  assertEqual(sofiaLocalInputToUtcIso('2027-07-01T00:00'), '2027-06-30T21:00:00.000Z', 'лятно време (UTC+3)')
  assertEqual(utcIsoToSofiaLocalInput('2026-12-27T22:00:00.000Z'), '2026-12-28T00:00', 'обратно за показване в полето')
  assertEqual(sofiaLocalInputToUtcIso(''), null, 'празно поле -> без дата')
  assertEqual(sofiaLocalInputToUtcIso('garbage'), null, 'невалидно -> null')
})

console.log(`\n${passed} passed, ${failed} failed\n`)
if (failed > 0) process.exit(1)
