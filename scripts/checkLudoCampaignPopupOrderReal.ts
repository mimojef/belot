/**
 * checkLudoCampaignPopupOrderReal.ts — при победа в „Не се сърди човече“ финалният попъп е ПЪРВИ и се потвърждава с „OK“, ПРЕДИ да се покаже кампанийният „Поздравления“; кампанийният никога не е в DOM
 * (нито отворен под играта, нито за миг видим) докато играта е активна — при различен ред на пристигане на сървърните съобщения и при презареждане.
 *
 * РЕАЛЕН изолиран сървър (копие на сървъра във временна папка) + реален клиент (Vite) + два реални браузъра; вход 20 000, двама играчи; кампания с общо правило „1 ботуш за победа“ и праг „1 ботуш = 11 000 жълтици“,
 * създадена през истинските store-ове. САМО в тестовото копие на сървъра мачът е „близо до победа“ със зададени зарове (като checkLudoEndGameNavigationReal) — икономиката, кампаниите и клиентът са непроменени.
 * Кадрите към победителя се пренареждат/забавят през routeWebSocket.
 *
 *  [S1] естествен ред (известието пристига ~60 ms ПРЕДИ финалния кадър)
 *  [S2] известието пристига ПРЕДИ финалното състояние (финалният кадър се задържа 2 s)
 *  [S3] известието закъснява и пристига, докато крайният попъп е отворен
 *  [S4] известието пристига СЛЕД „OK“ на крайния попъп
 *  [S6] ЗАБАВЕНО възстановяване (> 3 s): след презареждането кадърът със състоянието на играта се задържа 5 s — кампанийният НЕ се показва нито за миг (чака сигнала на възстановяването, не 3 s); после играта се монтира и редът е краен попъп → OK → кампанийният
 *  [S7] няма игра за възстановяване: известие, чакащо на сървъра, се показва до ~2 s след свързването (отговорът ludo_match_not_found го освобождава), а не след фиксирано изчакване
 *  [S5] презареждане при отворен краен попъп: flush при връзката пристига преди играта да е възстановена — без проблясване; след излизане от играта кампанийният се показва
 *
 * Във всеки сценарий: (а) кампанийният не е в DOM, докато крайният попъп още не е потвърден; (б) след „OK“ се показва; (в) балансът = преди − 20 000 + 32 000 + 11 000 (еднократно).
 * Пускане (от корена): npm run check:ludo-campaign-popup-order-real   (≈ 5–6 мин; ONLY=S2 пуска един сценарий)
 */
import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createServer as createViteServer } from 'vite'

const ONLY = process.env.ONLY ?? ''
let passed = 0
let failed = 0
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const assert = (condition: unknown, message: string): asserts condition => { if (!condition) throw new Error(message) }
const freePort = () => new Promise<number>((done, fail) => { const s = createNetServer().once('error', fail).listen(0, '127.0.0.1', () => { const a = s.address(); if (!a || typeof a === 'string') return fail(new Error('port')); s.close(() => done(a.port)) }) })
async function waitFor(predicate: () => Promise<boolean>, label: string, timeout = 30_000): Promise<void> { const end = Date.now() + timeout; while (Date.now() < end) { if (await predicate()) return; await sleep(60) } throw new Error(`Timeout: ${label}`) }

const projectRoot = process.cwd()
const tempRoot = await mkdtemp(join(tmpdir(), 'belot-ludo-popup-order-'))
const serverDir = join(tempRoot, 'server')
let child: ChildProcessWithoutNullStreams | null = null
const browser = await chromium.launch({ headless: true })
let vite: Awaited<ReturnType<typeof createViteServer>> | null = null
async function startServer(): Promise<number> {
  const port = await freePort()
  child = spawn(process.execPath, [join('node_modules', 'tsx', 'dist', 'cli.mjs'), join('src', 'index.ts')], { cwd: serverDir, env: { ...process.env, PORT: String(port), NODE_ENV: 'development', PASSWORD_RESET_RATE_LIMIT_SECRET: 'ludo-popup-order-secret-0123456789abcdef', BELOT_GAME_WORKER_COUNT: '1', CAMPAIGNS_FEATURE_ENABLED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', () => undefined); child.stderr.on('data', () => undefined)
  await waitFor(() => fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false), 'backend', 90_000)
  return port
}
async function stopServer(): Promise<void> { if (!child) return; const p = child; child = null; p.kill(); await sleep(1500) }
async function dbFile(): Promise<string> { const f = (await readdir(join(serverDir, 'database/data'))).filter((n) => n.endsWith('.sqlite')); return join(serverDir, 'database/data', f[0]!) }
async function register(port: number, name: string) {
  const raw = new DatabaseSync(await dbFile()); raw.prepare('DELETE FROM registration_rate_limit_events').run(); raw.close() // само изолираната база на теста
  const unique = `${Date.now()}${Math.random().toString(36).slice(2, 8)}`
  const response = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `ludo-order-${name}-${unique}@example.test`, password: 'LudoOrder1!', displayName: `LO ${name} ${unique}`, gender: 'male', visitorId: randomUUID() }) })
  const body: any = await response.json()
  assert(response.ok, `Registration failed: ${JSON.stringify(body)}`)
  const cookie = (response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie'))?.split(';')[0]
  return { profileId: body.session.profile.profileId as string, cookie: cookie!.split('=')[1]! }
}

/** Вграден наблюдател: кога всеки попъп е в DOM и кой е най-отгоре в центъра (на всеки 40 ms и при всяка промяна на DOM). */
const RECORDER = `(() => {
  const tl = []; window.__tl = tl
  const t0 = performance.now(); let last = ''
  const snap = () => {
    const end = document.querySelector('[data-ludo-game-end-backdrop="1"]') !== null
    const congrats = document.querySelector('[data-campaign-reward-congratulations-backdrop="1"]') !== null
    const top = document.elementFromPoint(innerWidth / 2, innerHeight / 2)
    const topIs = !top ? 'none' : top.closest('[data-campaign-reward-congratulations-backdrop]') ? 'congrats' : top.closest('[data-ludo-game-end-backdrop]') ? 'end' : 'other'
    const key = end + '|' + congrats + '|' + topIs
    if (key !== last) { last = key; tl.push({ t: Math.round(performance.now() - t0), end, congrats, top: topIs }) }
  }
  const start = () => { new MutationObserver(snap).observe(document.documentElement, { subtree: true, childList: true, attributes: true }); setInterval(snap, 40) }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start()
})()`
type Held = { type: string; msg: string | Buffer }
type Cfg = { holdFinal?: boolean; holdNotification?: boolean }
const flushTimes: number[] = [] // кога кадърът с известието е предаден на клиента (за S7)
type Tl = Array<{ t: number; end: boolean; congrats: boolean; top: string }>

try {
  await mkdir(serverDir, { recursive: true })
  await cp(resolve(projectRoot, 'server/src'), join(serverDir, 'src'), { recursive: true })
  await cp(resolve(projectRoot, 'server/dist'), join(serverDir, 'dist'), { recursive: true })
  await cp(resolve(projectRoot, 'server/database/migrations'), join(serverDir, 'database/migrations'), { recursive: true })
  await cp(resolve(projectRoot, 'server/package.json'), join(serverDir, 'package.json'))
  await mkdir(join(serverDir, 'database/data'), { recursive: true })
  await symlink(resolve(projectRoot, 'server/node_modules'), join(serverDir, 'node_modules'), 'junction')
  await symlink(resolve(projectRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'junction')
  const runtimePath = join(serverDir, 'src/game/ludoMatchRuntime.ts')
  let src = await readFile(runtimePath, 'utf8')
  src = src.replace('export function createLudoMatchRuntime(options: Options) {', `function createRealBrowserNearWinState(turnOrder: readonly LudoColor[]): LudoGameState {
  const state = createLudoAuthoritativeInitialState(turnOrder)
  const target = turnOrder[0]!
  return { ...state, pieces: state.pieces.map((piece) => piece.color === target ? { ...piece, position: { kind: 'finish' as const, finishIndex: piece.slot === 0 ? 4 : 5 } } : piece) }
}

export function createLudoMatchRuntime(options: Options) {`)
    .replace('const randomDie = options.randomDie ?? (() => (Math.floor(Math.random() * 6) + 1) as LudoDiceValue)', 'const randomDie = options.randomDie ?? (() => 1 as LudoDiceValue)')
    .replace('options.initialStateFactory?.(turnOrder) ?? createLudoAuthoritativeInitialState(turnOrder)', 'options.initialStateFactory?.(turnOrder) ?? createRealBrowserNearWinState(turnOrder)')
  assert(src.includes('createRealBrowserNearWinState(turnOrder)') && src.includes('() => 1 as LudoDiceValue'), 'runtime patch failed')
  await writeFile(runtimePath, src, 'utf8')

  // 1) пускане + администратор, 2) кампания през истинските store-ове, 3) същинско пускане.
  let backendPort = await startServer()
  { const r = new DatabaseSync(await dbFile()); r.prepare("UPDATE admin_settings SET setting_value = 'direct' WHERE setting_key = 'registration_verification_mode'").run(); r.close() }
  const admin = await register(backendPort, 'Admin')
  await stopServer()
  { const { createCampaignsStore } = await import('../server/src/campaigns/campaignsStore.js')
    const store = await createCampaignsStore(await dbFile())
    const actor = { type: 'admin' as const, profileId: admin.profileId }
    const draft = store.createDraftCampaign({ name: 'Коледа (модел)', startsAt: new Date(Date.now() - 3_600_000).toISOString(), endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), unitNameSingular: 'ботуш', unitNamePlural: 'ботуши', giftSenderProfileId: null }, actor)
    assert(draft.ok, 'draft')
    const id = draft.campaign.campaignId
    const r = new DatabaseSync(await dbFile())
    r.prepare('UPDATE campaigns SET default_rule_enabled = 1, default_rule_ludo = 1, default_rule_units_per_win = 1, include_private_tables = 1, include_random_tables = 0 WHERE campaign_id = ?').run(id)
    const tier = randomUUID()
    r.prepare('INSERT INTO campaign_reward_tiers (tier_id, campaign_id, threshold_units) VALUES (?, ?, 1)').run(tier, id)
    r.prepare("INSERT INTO campaign_tier_rewards (tier_reward_id, tier_id, reward_type, reward_payload_json) VALUES (?, ?, 'yellow_coins', ?)").run(randomUUID(), tier, JSON.stringify({ amount: 11000 }))
    r.close()
    assert(store.scheduleCampaign(id, actor).ok && store.activateCampaign(id, new Date(), actor).ok, 'activate')
    store.close() }
  backendPort = await startServer()
  const vitePort = await freePort()
  vite = await createViteServer({ root: projectRoot, server: { host: '127.0.0.1', port: vitePort, strictPort: true }, logLevel: 'error', plugins: [{ name: 'isolated-backend', enforce: 'pre', transform(code, id) { if (!id.includes('/src/') && !id.includes('\\src\\')) return null; return code.includes(':3001') ? code.replaceAll(':3001', `:${backendPort}`) : null } }] })
  await vite.listen()
  const appOrigin = `http://127.0.0.1:${vitePort}`, backendOrigin = `http://127.0.0.1:${backendPort}`

  async function openWinner(profile: { cookie: string }, cfg: Cfg, held: Held[], forward: { fn: ((m: Held) => void) | null }, frames: string[]): Promise<{ context: BrowserContext; page: Page }> {
    const context = await browser.newContext({ viewport: { width: 1280, height: 850 } })
    await context.addCookies([{ name: 'belot_session', value: profile.cookie, url: backendOrigin }])
    await context.addInitScript('globalThis.__name = (f) => f')
    await context.addInitScript(RECORDER)
    await context.routeWebSocket(/\/ws(\?.*)?$/, (ws) => {
      const server = ws.connectToServer()
      ws.onMessage((m) => server.send(m))
      forward.fn = (h) => ws.send(h.msg)
      server.onMessage((m) => {
        let type = '?'; let finished = false
        try { const f = JSON.parse(typeof m === 'string' ? m : m.toString('utf8')); type = f.type; finished = f.type === 'ludo_game_state' && (f.snapshot?.state?.status === 'finished' || f.snapshot?.status === 'finished') } catch { /* не е JSON */ }
        if (type === 'pending_campaign_reward_notifications' || finished) frames.push(type + (finished ? ' (finished)' : ''))
        if (type === 'pending_campaign_reward_notifications' && !cfg.holdNotification) flushTimes.push(Date.now())
        if (cfg.holdFinal && (finished || (type === 'ludo_game_state' && held.some((h) => h.type === 'final')))) { held.push({ type: 'final', msg: m }); return }
        if (cfg.holdNotification && type === 'pending_campaign_reward_notifications') { held.push({ type: 'notification', msg: m }); return }
        ws.send(m)
      })
      ws.onClose(() => server.close()); server.onClose(() => { try { ws.close() } catch { /* затворена */ } })
    })
    const page = await context.newPage()
    await page.goto(`${appOrigin}/games/ludo`)
    const consent = page.locator('[data-consent-accept-all="1"]')
    if (await consent.isVisible()) { await consent.evaluate((b: HTMLButtonElement) => b.click()); await page.locator('[data-consent-banner="1"]').waitFor({ state: 'hidden' }) }
    await page.locator('[data-ludo-lobby="1"]').waitFor({ state: 'visible', timeout: 30_000 })
    return { context, page }
  }
  const endPopup = (p: Page) => p.locator('[data-ludo-game-end-backdrop="1"]')
  const congrats = (p: Page) => p.locator('[data-campaign-reward-congratulations-backdrop="1"]')
  const timeline = (p: Page): Promise<Tl> => p.evaluate(() => (window as any).__tl)

  /** Общите твърдения: (а) кампанийният не е в DOM, докато крайният попъп не е потвърден; (б) крайният е първи; (в) след „OK“ кампанийният е отгоре. */
  function assertOrder(tl: Tl): void {
    const firstEnd = tl.findIndex((e) => e.end)
    assert(firstEnd >= 0, 'the final popup never appeared')
    const endOff = tl.findIndex((e, i) => i > firstEnd && !e.end)
    assert(endOff > firstEnd, 'the final popup was never confirmed with OK')
    const early = tl.slice(0, endOff).filter((e) => e.congrats)
    assert(early.length === 0, `the campaign popup must NOT be in the DOM before the final popup is confirmed: ${JSON.stringify(early)}`)
    const after = tl.slice(endOff).find((e) => e.congrats && e.top === 'congrats')
    assert(after !== undefined, `the campaign popup must show on top after OK: ${JSON.stringify(tl.slice(endOff))}`)
  }

  async function scenario(name: string, cfg: Cfg, drive: (c: { winner: Page; held: Held[]; release: (t: string) => void; frames: string[]; cfg: Cfg }) => Promise<void>, after?: (c: { winner: Page; tl: Tl; balance: () => number; before: number }) => Promise<void>): Promise<void> {
    if (ONLY !== '' && !name.startsWith(ONLY)) return
    const started = Date.now()
    try {
      const raw = new DatabaseSync(await dbFile())
      const w = await register(backendPort, 'Winner'); const l = await register(backendPort, 'Loser')
      for (const p of [w, l]) raw.prepare('UPDATE profile_wallets SET yellow_coins_balance = 100000 WHERE profile_id = ?').run(p.profileId)
      const balance = () => (raw.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(w.profileId) as { b: number }).b
      const before = balance()
      const held: Held[] = []; const forward: { fn: ((m: Held) => void) | null } = { fn: null }; const frames: string[] = []
      const winner = await openWinner(w, cfg, held, forward, frames)
      const loserCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
      await loserCtx.addCookies([{ name: 'belot_session', value: l.cookie, url: backendOrigin }])
      const loser = await loserCtx.newPage()
      await loser.goto(`${appOrigin}/games/ludo`)
      const consent = loser.locator('[data-consent-accept-all="1"]'); if (await consent.isVisible()) await consent.evaluate((b: HTMLButtonElement) => b.click())
      await loser.locator('[data-ludo-lobby="1"]').waitFor({ state: 'visible', timeout: 30_000 })
      await winner.page.locator('[data-ludo-create-open="1"]').click()
      await winner.page.locator('[data-ludo-create-form="1"] select[name="playerCount"]').selectOption('2')
      await winner.page.locator('[data-ludo-create-form="1"] select[name="stake"]').selectOption('20000')
      await winner.page.locator('[data-ludo-create-form="1"]').evaluate((f: HTMLFormElement) => f.requestSubmit())
      await loser.locator('[data-ludo-room-join]').waitFor({ state: 'visible' })
      await loser.locator('[data-ludo-room-join]').first().click()
      await Promise.all([winner.page, loser].map((p) => p.locator('[data-ludo-overlay-root="1"] [data-ludo-board="1"]').waitFor({ state: 'visible', timeout: 20_000 })))
      await winner.page.locator('[data-ludo-dice-roll-button="1"]').click()
      await winner.page.locator('[data-ludo-piece-selectable="1"]').first().waitFor({ state: 'visible', timeout: 10_000 })
      const release = (type: string) => { for (const h of held.filter((x) => x.type === type)) forward.fn?.(h); const rest = held.filter((x) => x.type !== type); held.length = 0; held.push(...rest) }
      await winner.page.locator('[data-ludo-piece-selectable="1"]').first().click()
      await drive({ winner: winner.page, held, release, frames, cfg })
      const tl = await timeline(winner.page)
      if (after) await after({ winner: winner.page, tl, balance, before })
      else assertOrder(tl)
      await sleep(600)
      assert(balance() === before - 20000 + 32000 + 11000, `balance ${before} → ${balance()}, expected ${before + 23000} (the tier reward is credited exactly once)`)
      raw.close(); await winner.context.close(); await loserCtx.close()
      passed++; console.log(`  PASS  ${name} (${Math.round((Date.now() - started) / 1000)} s)`)
    } catch (error) { failed++; console.error(`  FAIL  ${name}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 900) : String(error)}`) }
  }
  const clickOk = (p: Page) => endPopup(p).locator('[data-ludo-game-end-dismiss="1"]').click({ timeout: 5_000 })

  console.log('\ncheckLudoCampaignPopupOrderReal\n')
  await scenario('[S1] естествен ред: краен попъп → OK → кампанийният', {}, async ({ winner }) => {
    await endPopup(winner).waitFor({ state: 'visible', timeout: 20_000 })
    await winner.waitForTimeout(8_000) // ботушът (до ~10 s) и евентуалното закъсняло известие
    assert((await endPopup(winner).innerText()).includes('+1 ботуш'), 'the final popup shows the boot line')
    await clickOk(winner)
    await congrats(winner).waitFor({ state: 'visible', timeout: 8_000 })
    await winner.waitForTimeout(400)
  })
  await scenario('[S2] известието пристига ПРЕДИ финалното състояние', { holdFinal: true }, async ({ winner, release, frames }) => {
    await waitFor(async () => frames.includes('pending_campaign_reward_notifications'), 'notification frame', 25_000)
    await winner.waitForTimeout(2_000) // известието е вече в клиента, а финалният кадър още не
    assert((await congrats(winner).count()) === 0, 'the campaign popup must not be in the DOM while the game is active and the final state has not arrived')
    release('final')
    await endPopup(winner).waitFor({ state: 'visible', timeout: 20_000 })
    await winner.waitForTimeout(3_000)
    await clickOk(winner)
    await congrats(winner).waitFor({ state: 'visible', timeout: 8_000 })
    await winner.waitForTimeout(400)
  })
  await scenario('[S3] известието закъснява и пристига, докато крайният попъп е отворен', { holdNotification: true }, async ({ winner, release }) => {
    await endPopup(winner).waitFor({ state: 'visible', timeout: 20_000 })
    await winner.waitForTimeout(1_500)
    release('notification')
    await winner.waitForTimeout(3_000)
    assert((await congrats(winner).count()) === 0, 'the campaign popup must not be in the DOM while the final popup is open')
    await clickOk(winner)
    await congrats(winner).waitFor({ state: 'visible', timeout: 8_000 })
    await winner.waitForTimeout(400)
  })
  await scenario('[S4] известието пристига СЛЕД „OK“', { holdNotification: true }, async ({ winner, release }) => {
    await endPopup(winner).waitFor({ state: 'visible', timeout: 20_000 })
    await winner.waitForTimeout(2_000)
    await clickOk(winner)
    await winner.waitForTimeout(1_000)
    release('notification')
    await congrats(winner).waitFor({ state: 'visible', timeout: 8_000 })
    await winner.waitForTimeout(400)
  })
  await scenario('[S5] презареждане при отворен краен попъп: без проблясване; след излизане от играта — кампанийният', {}, async ({ winner }) => {
    await endPopup(winner).waitFor({ state: 'visible', timeout: 20_000 })
    await winner.waitForTimeout(2_500)
    await winner.reload()
    await winner.waitForTimeout(7_000) // flush при връзката + възстановяване на финалния мач; прозорецът за изчакване е 3 s
  }, async ({ winner }) => {
    // След презареждането (нов JS контекст): играта е възстановена и кампанийният НЕ е в DOM нито за миг, докато играта е активна.
    const tl = await timeline(winner)
    assert(tl.every((e) => !e.congrats), `the campaign popup must never be in the DOM while the restored game is active (no flash): ${JSON.stringify(tl)}`)
    assert((await winner.locator('[data-ludo-overlay-root="1"]').count()) === 1, 'the finished game is restored')
    // Изход от възстановения приключил мач: бутонът „Изход“ там е без ефект (съществуващо поведение), изходът е системното „Назад“ — то показва финалния прозорец (OK = изричното потвърждение), после — кампанийният.
    await winner.goBack()
    await endPopup(winner).waitFor({ state: 'visible', timeout: 10_000 })
    assert((await congrats(winner).count()) === 0, 'the campaign popup must wait until the final popup is confirmed')
    await clickOk(winner)
    await congrats(winner).waitFor({ state: 'visible', timeout: 10_000 })
  })
  await scenario('[S6] ЗАБАВЕНО възстановяване (> 3 s): кампанийният не проблясва; после краен попъп → OK → кампанийният', {}, async ({ winner, release, cfg }) => {
    await endPopup(winner).waitFor({ state: 'visible', timeout: 20_000 })
    await winner.waitForTimeout(2_500)
    cfg.holdFinal = true // след презареждането кадърът със състоянието на играта (отговорът на пробата) се задържа
    await winner.reload()
    await winner.waitForTimeout(5_000) // по-дълго от старото фиксирано изчакване от 3 s; известието (flush) вече е в клиента
    assert((await congrats(winner).count()) === 0, 'the campaign popup must NOT be in the DOM while the game restore is still in progress (> 3 s)')
    assert((await winner.locator('[data-ludo-overlay-root="1"]').count()) === 0, 'precondition: the game is not restored yet')
    release('final') // възстановяването приключи
    await winner.locator('[data-ludo-overlay-root="1"]').waitFor({ state: 'attached', timeout: 10_000 })
    await winner.waitForTimeout(1_500)
    assert((await congrats(winner).count()) === 0, 'the campaign popup must stay out of the DOM after the game is restored')
    await winner.goBack()
    await endPopup(winner).waitFor({ state: 'visible', timeout: 10_000 })
    assert((await congrats(winner).count()) === 0, 'the campaign popup waits until the final popup is confirmed')
    await clickOk(winner)
    await congrats(winner).waitFor({ state: 'visible', timeout: 10_000 })
  }, async ({ winner, tl }) => {
    assert(tl.every((e) => !e.congrats || e.end === false), 'the campaign popup is never in the DOM together with the final popup')
    void winner
  })
  await scenario('[S7] няма игра за възстановяване: известието се показва до ~2 s след свързването, не след фиксирано изчакване', { holdNotification: true }, async ({ winner, cfg, frames }) => {
    await endPopup(winner).waitFor({ state: 'visible', timeout: 20_000 })
    await winner.waitForTimeout(1_500)
    await clickOk(winner) // мачът е напуснат; живото известие е задържано и не е стигнало до клиента → остава чакащо на сървъра
    await winner.waitForTimeout(1_500)
    assert(!frames.includes('pending_campaign_reward_notifications') || flushTimes.length === 0, 'precondition: the live notification was held (nothing was delivered to the client)')
    cfg.holdNotification = false
    const before = flushTimes.length
    await winner.reload() // ново свързване: flush на чакащото известие; няма мач за възстановяване
    await congrats(winner).waitFor({ state: 'visible', timeout: 10_000 })
    const shownAt = Date.now()
    assert(flushTimes.length > before, 'the pending notification was flushed at the connect')
    const delay = shownAt - flushTimes[flushTimes.length - 1]!
    assert(delay < 2_500, `with no game to restore the popup must show right after the connect (${delay} ms after the flush; the old fixed wait was 3000 ms)`)
  }, async () => { /* без твърдението за реда (крайният попъп е затворен преди известието) */ })
  console.log(`\nLudo campaign popup order (real): ${passed} passed, ${failed} failed`)
} finally {
  await vite?.close().catch(() => undefined)
  await stopServer()
  await browser.close().catch(() => undefined)
  await sleep(500)
  for (const junction of [join(serverDir, 'node_modules'), join(tempRoot, 'node_modules')]) { try { execFileSync('cmd', ['/c', 'rmdir', junction]) } catch { /* няма */ } }
  await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
}
process.exit(failed === 0 ? 0 : 1)
