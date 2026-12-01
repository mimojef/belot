/**
 * checkSvaraCampaignUnitsBrowser.ts — Етап 3 на кампаниите: спечелените
 * тематични единици в края на мач в „Свара“ (реалният
 * createSvaraLobbyController в Chromium, synthetic snapshot-и; без сървър).
 *
 *  [U1] победител с изплатена награда → ЕДНА заявка (повторни рендерирания — без нови)
 *  [U2] отговор за чужд мач / null → без ред; правилният → „+3 тикви“ в прозореца
 *  [U3] без отговор → ограничени повторни опити (1,5 s → втора заявка); след
 *       отговор — без нови; destroy() спира опитите
 *  [U4] решава действително начисленото за профила, не изходът: загубил/отпаднал
 *       с единици → ред; без единици → без ред; още неприключил или неизплатен
 *       мач → без заявка; зрител → без заявка и без ред
 *
 *   npx tsx scripts/checkSvaraCampaignUnitsBrowser.ts
 */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const vite = await createServer({
  configFile: false, root: resolve('.'), logLevel: 'error',
  optimizeDeps: { noDiscovery: true, entries: [] },
  server: { host: '127.0.0.1', port: 0, strictPort: false },
  plugins: [{
    name: 'svara-campaign-units-page',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url !== '/__svara_campaign_units') return next()
        res.setHeader('Content-Type', 'text/html')
        res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div>')
      })
    },
  }],
})
await vite.listen()
const address = vite.httpServer!.address()
assert(address && typeof address !== 'string')
const browser = await chromium.launch({ headless: true })
const errors: string[] = []
let passed = 0
let failed = 0
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  await page.addInitScript('globalThis.__name = (target) => target')
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${address.port}/__svara_campaign_units`)
  const results = await page.evaluate(async () => {
    const { createSvaraLobbyController } = await import('/src/app/games/svara/createSvaraLobbyController.ts' as string)
    const { svaraResultFixture } = await import('/scripts/fixtures/svaraResultFixtures.ts' as string)
    const root = document.querySelector<HTMLElement>('#root')!
    const out: Array<{ label: string; ok: boolean; detail?: string }> = []
    const ok = (condition: unknown, label: string, detail?: unknown) => out.push({ label, ok: Boolean(condition), detail: condition ? undefined : JSON.stringify(detail) })
    const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
    const frame = () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    const credit = { campaignId: 'c1', campaignName: 'Хелоуин', unitNameSingular: 'тиква', unitNamePlural: 'тикви', unitIconUrl: null, unitsAmount: 3 }

    function finished(winnerId: string, payoutStatus: 'paid' | 'pending') {
      const input = svaraResultFixture()
      input.table.phase = 'finished'
      ;(input.table as any).paid = true
      ;(input.table as any).payout = payoutStatus === 'paid' ? { status: 'paid', winnerId, amount: 32_000 } : { status: 'pending', winnerId: null, amount: null }
      const snapshot = input.snapshot as any
      snapshot.phase = 'finished'
      snapshot.round = null
      snapshot.result = { finished: true, closed: false, winnerId, aborted: false, reason: null, message: null }
      return input
    }
    function mount(requests: string[]) {
      return createSvaraLobbyController({
        root, localProfileId: 'alice', onRefresh() {}, onCreate() {}, onJoin() {}, onLeave() {}, onStart() {}, onRequestTableState() {}, onSubmitCommand() {},
        onCampaignMatchCreditRequest: (matchId: string) => { requests.push(matchId) },
      })
    }
    const line = () => root.querySelector('[data-svara-campaign-unit-line]')

    // [U1]/[U2]
    {
      const requests: string[] = []
      const controller = mount(requests)
      const input = finished('alice', 'paid')
      controller.setMyTable(input.table)
      controller.setSnapshot(input.snapshot)
      controller.setTiming(input.timing)
      controller.setSnapshot(input.snapshot)
      await frame()
      ok(root.querySelector('[data-svara-match-end="winner"]') !== null, '[U1] прозорецът за победа е показан')
      ok(JSON.stringify(requests) === JSON.stringify(['result-test']), '[U1] една заявка за мача', requests)
      controller.applyCampaignMatchCreditResult('other-match', credit)
      controller.applyCampaignMatchCreditResult('result-test', null)
      await frame()
      ok(line() === null, '[U2] чужд мач / null → без ред')
      controller.applyCampaignMatchCreditResult('result-test', credit)
      await frame()
      ok(line()?.textContent?.includes('+3 тикви') === true && line()?.getAttribute('data-svara-campaign-unit-line') === '3', '[U2] „+3 тикви“ в прозореца', line()?.outerHTML)
      ok(root.querySelector('[data-svara-match-end-prize="32000"]') !== null, '[U2] наградата в жълтици остава')
      await wait(1_700)
      ok(requests.length === 1, '[U3] след отговор — без повторни опити', requests)
      controller.destroy()
    }
    // [U3] без отговор → повторен опит; destroy спира
    {
      const requests: string[] = []
      const controller = mount(requests)
      const input = finished('alice', 'paid')
      controller.setMyTable(input.table)
      controller.setSnapshot(input.snapshot)
      await frame()
      await wait(1_700)
      ok(requests.length === 2, '[U3] без отговор → втори опит след 1,5 s', requests)
      controller.destroy()
      await wait(3_200)
      ok(requests.length === 2, '[U3] destroy() спира опитите', requests)
    }
    // [U4] загуба / неизплатено
    {
      const requests: string[] = []
      const controller = mount(requests)
      const lost = finished('bob', 'paid')
      controller.setMyTable(lost.table)
      controller.setSnapshot(lost.snapshot)
      await frame()
      ok(root.querySelector('[data-svara-match-end="loss"]') !== null && JSON.stringify(requests) === JSON.stringify(['result-test']), '[U4] загуба → заявка', requests)
      controller.applyCampaignMatchCreditResult('result-test', null)
      await frame()
      ok(line() === null, '[U4] загубил без единици („Само при победа“) → без ред')
      controller.applyCampaignMatchCreditResult('result-test', credit)
      await frame()
      ok(root.querySelector('[data-svara-match-end="loss"] [data-svara-campaign-unit-line="3"]') !== null, '[U4] загубил с начислени единици → „+3 тикви“')
      controller.destroy()

      const requestsE: string[] = []
      const controllerE = mount(requestsE)
      const running = svaraResultFixture()
      ;(running.snapshot as any).you.status = 'eliminated'
      ;(running.snapshot as any).round = null
      controllerE.setMyTable(running.table)
      controllerE.setSnapshot(running.snapshot)
      await frame()
      ok(root.querySelector('[data-svara-match-end="eliminated"]') !== null && requestsE.length === 0, '[U4] отпаднал, мачът продължава → без заявка', requestsE)
      const ended = finished('bob', 'paid')
      ;(ended.snapshot as any).you.status = 'eliminated'
      ;(ended.snapshot as any).revision = 21
      controllerE.setMyTable(ended.table)
      controllerE.setSnapshot(ended.snapshot)
      await frame()
      controllerE.applyCampaignMatchCreditResult('result-test', credit)
      await frame()
      ok(requestsE.length === 1 && root.querySelector('[data-svara-match-end="eliminated"] [data-svara-campaign-unit-line="3"]') !== null, '[U4] отпаднал, мачът приключи → заявка и „+3 тикви“', requestsE)
      controllerE.destroy()
      sessionStorage.clear()

      const requestsS: string[] = []
      const controllerS = createSvaraLobbyController({
        root, localProfileId: 'watcher', onRefresh() {}, onCreate() {}, onJoin() {}, onLeave() {}, onStart() {}, onRequestTableState() {}, onSubmitCommand() {},
        canWatch: () => true, onWatch: () => true, onCampaignMatchCreditRequest: (matchId: string) => { requestsS.push(matchId) },
      })
      const live = svaraResultFixture()
      controllerS.setTables([live.table])
      ;(root.querySelector('[data-svara-lifecycle-tab="playing"]') as HTMLElement).click()
      ;(root.querySelector('[data-svara-watch-match="result-test"]') as HTMLElement).click()
      const { you: _you, ...spectatorSnapshot } = live.snapshot as any
      controllerS.setSpectatorUpdate(live.table, spectatorSnapshot)
      await frame()
      ok(root.querySelector('[data-svara-spectator-bar="1"]') !== null, '[U4] контрола: зрителят наистина гледа масата')
      const watched = finished('bob', 'paid')
      const { you: _you2, ...endedSpectator } = watched.snapshot as any
      controllerS.setSpectatorUpdate(watched.table, { ...endedSpectator, revision: 21 })
      await frame()
      controllerS.applyCampaignMatchCreditResult('result-test', credit)
      await frame()
      ok(requestsS.length === 0 && line() === null, '[U4] зрител → без заявка и без ред', requestsS)
      controllerS.destroy()
      const requests2: string[] = []
      const controller2 = mount(requests2)
      const pending = finished('alice', 'pending')
      controller2.setMyTable(pending.table)
      controller2.setSnapshot(pending.snapshot)
      await frame()
      ok(requests2.length === 0, '[U4] неизплатена награда → без заявка', requests2)
      const paid = finished('alice', 'paid')
      controller2.setMyTable(paid.table)
      await frame()
      ok(JSON.stringify(requests2) === JSON.stringify(['result-test']), '[U4] след изплащането → заявка', requests2)
      controller2.destroy()
    }
    return out
  })
  for (const result of results) {
    if (result.ok) { passed++; console.log(`  PASS  ${result.label}`) } else { failed++; console.log(`  FAIL  ${result.label}${result.detail ? ` — ${result.detail}` : ''}`) }
  }
  if (errors.length > 0) { failed++; console.log(`  FAIL  page errors: ${errors.join(' | ')}`) }
} finally {
  await browser.close()
  await vite.close()
}
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
