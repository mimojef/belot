/**
 * checkVoiceIndicatorsRealLiveKitE2E.ts — гласовите индикации в „Свара“ и „Не се
 * сърди човече“, същите като в Белот: (1) знакът „гласова маса“ (виолетов pill с
 * микрофон) в списъците; (2) зеленото микрофонче „говори“ върху аватара.
 *
 * ИСТИНСКИ локален LiveKit (livekit-server, ключове, генерирани при пускане — нищо
 * в Git), реални Chromium процеси с виртуални микрофони (тон), изолиран backend и
 * база (svaraRealIntegrationHarness). Никакъв production. Говоренето идва от
 * сървърното ActiveSpeakers на LiveKit → общия гласов контролер.
 *
 * За всяка игра (Човече, Свара):
 *  [*1] списък „Чакащи“ (desktop тъмен + mobile светъл): гласова маса — знакът; обикновена — без
 *  [*2] чакалня: A и B (VIP) с включен микрофон → зелено микрофонче при другия
 *  [*3] игра: зеленото микрофонче върху аватара на говорещия (desktop A / mobile B), ~19px
 *  [*4] списък „Играещи“: гласов мач — знакът; обикновен — без
 *  [*5] A изключва микрофона → индикаторът на A изчезва при B (спрял да говори); B остава
 *  [*6] B напуска гласа → при B всички индикатори изчезват; индикаторът на B изчезва при A
 *  [*7] зрител (VIP) на гласовия мач: нито един слот, без гласов бутон, без заявка за токен;
 *       участник в обикновен мач: нито един слот
 *
 * Пускане: LIVEKIT_SERVER_BIN=D:\tmp\livekit-1.13.11\bin\livekit-server.exe \
 *   node server/node_modules/tsx/dist/cli.mjs scripts/checkVoiceIndicatorsRealLiveKitE2E.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

console.log('\ncheckVoiceIndicatorsRealLiveKitE2E\n')
const LIVEKIT_BIN = process.env.LIVEKIT_SERVER_BIN ?? 'D:\\tmp\\livekit-1.13.11\\bin\\livekit-server.exe'
if (!existsSync(LIVEKIT_BIN)) {
  console.log(`  SKIP  няма livekit-server (${LIVEKIT_BIN}); задай LIVEKIT_SERVER_BIN`)
  process.exit(0)
}
const root = process.cwd(), host = 'svara-integration.localhost'
const SHOT_DIR = process.env.SHOT_DIR ?? null
let passed = 0, failed = 0
async function check(label: string, run: () => Promise<void>) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1500) : String(error)}`) }
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const port = (server.address() as { port: number }).port; server.close(() => resolve(port)) })
  })
}
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// ─── Локален LiveKit ─────────────────────────────────────────────────────────
const workDir = await mkdtemp(join(tmpdir(), 'pika-voice-ind-'))
const lkPort = await freePort(), lkTcpPort = await freePort()
const udpStart = 54_000 + Math.floor(Math.random() * 400) * 10
const apiKey = 'e2eind'
const apiSecret = `${randomUUID()}${randomUUID()}`.replace(/-/g, '')
const lkConfigPath = join(workDir, 'livekit.yaml')
await writeFile(lkConfigPath, [
  `port: ${lkPort}`, 'bind_addresses: ["127.0.0.1"]', 'rtc:', `  tcp_port: ${lkTcpPort}`,
  `  port_range_start: ${udpStart}`, `  port_range_end: ${udpStart + 200}`, '  use_external_ip: false', '  node_ip: 127.0.0.1',
  'keys:', `  ${apiKey}: ${apiSecret}`, 'room:', '  auto_create: false', '  empty_timeout: 120', '  departure_timeout: 120', 'logging:', '  level: warn', '',
].join('\n'))
const lkLog: string[] = []
const liveKit: ChildProcess = spawn(LIVEKIT_BIN, ['--config', lkConfigPath], { stdio: ['ignore', 'pipe', 'pipe'] })
liveKit.stdout?.on('data', (c) => { lkLog.push(String(c)); if (lkLog.length > 200) lkLog.shift() })
liveKit.stderr?.on('data', (c) => { lkLog.push(String(c)); if (lkLog.length > 200) lkLog.shift() })
await wait('livekit ready', async () => { try { return (await fetch(`http://127.0.0.1:${lkPort}/`)).ok } catch { return false } }, 20_000)
const { RoomServiceClient } = await import('../server/node_modules/livekit-server-sdk/dist/index.js' as string) as typeof import('livekit-server-sdk')
const roomService = new RoomServiceClient(`http://127.0.0.1:${lkPort}`, apiKey, apiSecret)

async function writeToneWav(path: string, frequency: number): Promise<void> {
  const sampleRate = 48_000, samples = sampleRate * 4, data = Buffer.alloc(samples * 2)
  for (let index = 0; index < samples; index += 1) {
    const t = index / sampleRate
    data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * frequency * t) * 0.45 * 32_767), index * 2)
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8); header.write('fmt ', 12)
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(data.length, 40)
  await writeFile(path, Buffer.concat([header, data]))
}

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  LIVEKIT_API_URL: `http://127.0.0.1:${lkPort}`, LIVEKIT_WS_URL: `ws://127.0.0.1:${lkPort}`,
  LIVEKIT_API_KEY: apiKey, LIVEKIT_API_SECRET: apiSecret, VOICE_ROOM_NAMESPACE: 'e2eind',
} })
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())
db((d) => d.prepare(`INSERT INTO voice_chat_admin_changes (change_id, setting, new_value, previous_value, changed_by_profile_id, changed_at) VALUES (?, 'mode', 'public', 'off', NULL, ?)`).run(randomUUID(), new Date().toISOString()))

const INIT_SCRIPT = `globalThis.__name = (t) => t;
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}
const W = { sockets: [], received: [] }; globalThis.__w = W;
const NativeWs = WebSocket;
globalThis.WebSocket = new Proxy(NativeWs, { construct(target, args) {
  const socket = new target(...args);
  if (String(args[0]).includes('/ws')) { W.sockets.push(socket); socket.addEventListener('message', (e) => { try { const f = JSON.parse(e.data); if (/ludo_room_updated|ludo_game_started|svara_table_updated|svara_match_snapshot/.test(f.type)) W.received.push(f); } catch {} }); }
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (s) s.send(JSON.stringify(m)); };`

/**
 * „Свара“: в теста никой не играе ръчно — без ходове мачът свършва „поради
 * продължително отсъствие“ (и гласът с него) преди проверките. Участникът на ход
 * изпраща реален ход (поглед / плащане / без залог) — както в checkSvaraSpectatorReal.
 */
function startSvaraKeepAlive(players: Peer[], matchId: string): () => void {
  let busy = false
  const timer = setInterval(() => {
    if (busy) return
    busy = true
    void (async () => {
      for (const p of players) {
        try {
          const snap = await p.page.evaluate(`(() => { const s = __w.received.filter((m) => m.type === 'svara_match_snapshot' && m.matchId === ${JSON.stringify(matchId)}).at(-1); return s ? { revision: s.revision, toActId: s.toActId } : null })()`) as { revision: number; toActId: string | null } | null
          if (!snap || snap.toActId !== p.id) continue
          for (const command of [{ type: 'look' }, { type: 'act', action: { kind: 'call' } }, { type: 'act', action: { kind: 'no-bet' } }]) {
            await p.page.evaluate(`__sendLive(${JSON.stringify({ type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: snap.revision, command })})`)
          }
        } catch { /* страницата се пререндерира — следващ опит */ }
      }
    })().finally(() => { busy = false })
  }, 1_500)
  return () => clearInterval(timer)
}

type Peer = { tag: string; id: string; browser: Browser | null; context: BrowserContext; page: Page; tokens: number[] }
const plainBrowser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const peers: Peer[] = []
async function peer(tag: string, opts: { vip: boolean; viewport: { width: number; height: number }; tone?: number; path: string }): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `vind-${tag.toLowerCase()}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'VoiceInd1!', displayName: `VI${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  db((d) => d.prepare("UPDATE accounts SET role='admin' WHERE email=?").run(email)) // достъп до „Свара“ (само тестовата база)
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  if (opts.vip) {
    const until = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 19).replace('T', ' ')
    db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)').run(id, until))
  }
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  let browser: Browser | null = null
  if (opts.tone !== undefined) {
    const wav = join(workDir, `tone-${tag}.wav`)
    await writeToneWav(wav, opts.tone)
    browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server',
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`,
      '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'] })
  }
  const mobile = opts.viewport.width < 500
  const context = await (browser ?? plainBrowser).newContext(mobile ? { viewport: opts.viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : { viewport: opts.viewport })
  if (browser) await context.grantPermissions(['microphone'], { origin })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.addInitScript(INIT_SCRIPT)
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    return url.origin === origin || (url.hostname === '127.0.0.1' && url.port === String(lkPort)) ? route.continue() : route.abort()
  })
  const tokens: number[] = []
  context.on('response', (r) => { if (r.url().includes('/api/voice/token')) tokens.push(r.status()) })
  const page = await context.newPage()
  page.on('pageerror', (e) => console.error(`    [pageerror ${tag}] ${e.message}`))
  await page.goto(`${origin}${opts.path}`, { waitUntil: 'domcontentloaded' })
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await wait(`${tag} socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
  const p = { tag, id, browser, context, page, tokens }
  peers.push(p)
  return p
}
async function promptAction(p: Peer, action: string) {
  const button = p.page.locator(`[data-voice-prompt-layer="1"] [data-voice-action="${action}"]`).first()
  await button.waitFor({ timeout: 15_000 })
  await button.click()
}
async function voicePanelAction(p: Peer, action: string) {
  // Масата се пререндерира често (таймерът на хода) — кликовете са през DOM-а, с повторен опит.
  const actionSel = `[data-voice-panel-layer="1"] [data-voice-action="${action}"]`
  let done = false
  for (let attempt = 0; attempt < 4 && !done; attempt++) {
    if (await p.page.locator('[data-voice-panel-layer="1"]').count() === 0) {
      await p.page.evaluate(() => (document.querySelector('[data-voice-waiting-strip] .pvs, [data-voice-game-toggle]') as HTMLElement | null)?.click())
    }
    const found = await p.page.locator(actionSel).first().waitFor({ timeout: 3_000 }).then(() => true, () => false)
    if (found) done = await p.page.evaluate((sel) => { const el = document.querySelector(sel) as HTMLElement | null; el?.click(); return el !== null }, actionSel)
  }
  if (!done) {
    const diag = await p.page.evaluate(() => ({
      toggle: document.querySelectorAll('[data-voice-game-toggle]').length,
      toggleLabel: document.querySelector('[data-voice-game-toggle]')?.getAttribute('aria-label') ?? null,
      layer: document.querySelectorAll('[data-voice-panel-layer]').length,
      actions: [...document.querySelectorAll('[data-voice-panel-layer] [data-voice-action]')].map((el) => el.getAttribute('data-voice-action')),
      table: document.querySelectorAll('[data-svara-table="1"], [data-ludo-overlay-root="1"]').length,
      text: (document.querySelector('[role="dialog"]')?.textContent ?? '').replace(/\s+/g, ' ').slice(0, 160),
    }))
    assert.fail(`${p.tag}: действието „${action}“ в гласовия панел — ${JSON.stringify(diag)}`)
  }
  await p.page.mouse.click(3, 3)
  await p.page.locator('[data-voice-panel-layer="1"]').waitFor({ state: 'detached', timeout: 5_000 }).catch(() => {})
  // Бутонът за глас отразява новото състояние на микрофона.
  if (action === 'mic-on' || action === 'mic-off') {
    await wait(`${p.tag} ${action}`, async () => {
      const label = await p.page.evaluate(() => document.querySelector('[data-voice-game-toggle]')?.getAttribute('aria-label') ?? '')
      return action === 'mic-off' ? /изключен/.test(label) : label !== '' && !/изключен/.test(label)
    }, 15_000)
  }
}
const shot = async (p: Peer, name: string) => { if (SHOT_DIR) await p.page.screenshot({ path: join(SHOT_DIR, `${name}.png`) }) }

/** Слотът на профила в обхвата: видим (opacity 1), размер на екрана и дали е горе вдясно в аватара. */
const slotState = (p: Peer, scope: string, profileId: string) => p.page.evaluate(([sc, id]) => {
  const el = document.querySelector(`${sc} .pika-voice-speaking[data-voice-speaking-profile="${id}"]`) as HTMLElement | null
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { opacity: Number(getComputedStyle(el).opacity), w: Math.round(r.width), h: Math.round(r.height), bg: getComputedStyle(el).backgroundColor }
}, [scope, profileId] as const)
const slotCount = (p: Peer, scope: string) => p.page.locator(`${scope} .pika-voice-speaking`).count()
async function waitSpeaking(p: Peer, scope: string, profileId: string, visible: boolean, label: string, timeoutMs = 20_000) {
  await wait(label, async () => { const s = await slotState(p, scope, profileId); return visible ? s !== null && s.opacity > 0.95 : s === null || s.opacity < 0.05 }, timeoutMs)
}
const assertBadge = async (p: Peer, card: string, attr: string, expected: boolean, label: string) => {
  await p.page.locator(card).first().waitFor({ timeout: 15_000 })
  const n = await p.page.locator(`${card} [${attr}="1"] svg`).count()
  assert.equal(n > 0, expected, `${label}: знак ${expected ? 'липсва' : 'не трябва да има'} (${n})`)
  if (expected) {
    // CSS размерът (30×19/20 като в Белот); на десктоп лобито е под zoom — и знакът на Белот е мащабиран еднакво.
    const css = await p.page.locator(`${card} [${attr}="1"]`).first().evaluate((el) => [getComputedStyle(el).width, getComputedStyle(el).height, getComputedStyle(el).backgroundColor])
    assert(Math.abs(parseFloat(css[0]) - 30) < 0.6 && parseFloat(css[1]) > 18.5 && parseFloat(css[1]) < 20.5, `${label}: размер на знака ${css}`)
    assert(css[2] === 'rgb(121, 80, 232)' || css[2] === 'rgb(139, 92, 246)', `${label}: цвят ${css[2]}`)
  }
}

const DESKTOP = { width: 1366, height: 900 }, MOBILE = { width: 390, height: 844 }
try {
  // Публичен режим на „Свара“ (само тестовата база).
  {
    const adm = await peer('ADM', { vip: false, viewport: DESKTOP, path: '/games/svara' })
    await adm.page.waitForSelector('[data-svara-lobby="1"]', { timeout: 15_000 })
    assert.equal(await adm.page.evaluate(async () => (await fetch('/api/admin/settings', { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ svaraPublicAccessEnabled: true }) })).status), 200)
  }
  const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
  const stake = String(rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount)

  for (const game of (process.env.GAMES ?? 'ludo,svara').split(',') as Array<'ludo' | 'svara'>) {
    const L = game === 'ludo' ? 'L' : 'S'
    const path = game === 'ludo' ? '/games/ludo' : '/games/svara'
    const A = await peer(`${L}A`, { vip: true, viewport: DESKTOP, tone: 450, path })
    const B = await peer(`${L}B`, { vip: true, viewport: MOBILE, tone: 650, path })
    const E = await peer(`${L}E`, { vip: false, viewport: DESKTOP, path })
    const F = await peer(`${L}F`, { vip: false, viewport: DESKTOP, path })
    const C = await peer(`${L}C`, { vip: true, viewport: DESKTOP, path }) // наблюдател/зрител (desktop)
    const D = await peer(`${L}D`, { vip: false, viewport: MOBILE, path }) // наблюдател (mobile)
    const lobbySel = game === 'ludo' ? '[data-ludo-lobby="1"]' : '[data-svara-lobby="1"]'
    for (const p of [A, B, E, F, C, D]) await p.page.waitForSelector(lobbySel, { timeout: 15_000 })
    const badgeAttr = game === 'ludo' ? 'data-ludo-voice-badge' : 'data-svara-voice-badge'
    let voiceId = '', plainId = '' // чакаща маса: id на стаята (Човече) / matchId (Свара)

    // A: гласова маса; E: обикновена маса.
    if (game === 'ludo') {
      for (const [p, voice] of [[A, true], [E, false]] as const) {
        const form = '[data-ludo-create-form]'
        await p.page.locator('[data-ludo-create-open]').first().click()
        await p.page.locator(form).waitFor({ timeout: 10_000 })
        await p.page.locator(`${form} [name="stake"]`).selectOption(stake)
        await p.page.locator(`${form} [name="playerCount"]`).selectOption('2')
        await p.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
        if (voice) await p.page.locator(`${form} input[name="voiceEnabled"]`).check({ force: true })
        await p.page.locator(form).evaluate((f: HTMLFormElement) => f.requestSubmit())
        await p.page.locator('[data-ludo-waiting="1"]').waitFor({ timeout: 10_000 })
        const id = (await p.page.evaluate(`__w.received.filter((m) => m.type === 'ludo_room_updated').at(-1).room.id`)) as string
        if (voice) voiceId = id; else plainId = id
      }
    } else {
      for (const [p, voice] of [[A, true], [E, false]] as const) {
        const form = '[data-svara-create-form]'
        await p.page.locator('[data-svara-create-open]').first().click()
        await p.page.locator(form).waitFor({ timeout: 10_000 })
        await p.page.locator(`${form} [name="capacity"]`).selectOption('2')
        await p.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
        // 30 s за ход — повече време между ходовете на поддръжката (startSvaraKeepAlive).
        await p.page.locator(`${form} [name="turnSeconds"]`).selectOption('30')
        if (voice) await p.page.locator(`${form} input[name="voiceEnabled"]`).check({ force: true })
        await p.page.locator(form).evaluate((f: HTMLFormElement) => f.requestSubmit())
        await p.page.locator('[data-table-waiting][data-svara-waiting="1"]').waitFor({ timeout: 10_000 })
        const id = (await p.page.evaluate(`__w.received.filter((m) => m.type === 'svara_table_updated').at(-1).table.matchId`)) as string
        if (voice) voiceId = id; else plainId = id
      }
    }
    const waitingCard = (id: string) => game === 'ludo' ? `article:not(:has(article)):has([data-ludo-room-join="${id}"])` : `article:not(:has(article)):has([data-svara-seat-join^="${id}:"])`

    await check(`[${L}1] „Чакащи“ (desktop + mobile): гласова маса — знакът (като Белот); обикновена — без`, async () => {
      for (const p of [C, D]) {
        await assertBadge(p, waitingCard(voiceId), badgeAttr, true, `${p.tag} гласова`)
        await assertBadge(p, waitingCard(plainId), badgeAttr, false, `${p.tag} обикновена`)
        assert.equal(await p.page.locator(`${waitingCard(voiceId)} [${badgeAttr}="1"]`).first().getAttribute('aria-label'), 'Гласов чат')
      }
      await shot(C, `${game}-list-waiting-desktop`); await shot(D, `${game}-list-waiting-mobile`)
    })

    // B сяда при A (двамата с микрофон); F — при E.
    if (game === 'ludo') {
      await B.page.locator(`[data-ludo-room-join="${voiceId}"]`).first().click({ timeout: 10_000 })
      await F.page.locator(`[data-ludo-room-join="${plainId}"]`).first().click({ timeout: 10_000 })
    } else {
      await B.page.locator(`[data-svara-seat-join="${voiceId}:1"]`).click({ timeout: 10_000 })
      await F.page.locator(`[data-svara-seat-join="${plainId}:1"]`).click({ timeout: 10_000 })
    }
    await promptAction(A, 'join-mic')
    await promptAction(B, 'join-mic')

    await check(`[${L}2] чакалня: реално говорене → зелено микрофонче при другия`, async () => {
      await waitSpeaking(B, '[data-table-waiting]', A.id, true, 'B вижда A да говори', 30_000)
      await waitSpeaking(A, '[data-table-waiting]', B.id, true, 'A вижда B да говори', 30_000)
    })

    // Старт на двата мача.
    for (const p of [A, E]) await p.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
    const gameScope = game === 'ludo' ? '[data-ludo-overlay-root="1"]' : '[data-svara-table="1"]'
    for (const p of [A, B, E, F]) await p.page.locator(gameScope).first().waitFor({ timeout: 30_000 })
    const stopKeepAlive = game === 'svara' ? [startSvaraKeepAlive([A, B], voiceId), startSvaraKeepAlive([E, F], plainId)] : []
    await sleep(game === 'svara' ? 4_000 : 1_500) // раздаване (Свара)

    await check(`[${L}3] игра: зеленото микрофонче върху аватара на говорещия (desktop A, mobile B), ~19px, зелено`, async () => {
      await waitSpeaking(B, gameScope, A.id, true, 'B (mobile) вижда A', 30_000)
      await waitSpeaking(A, gameScope, B.id, true, 'A (desktop) вижда B', 30_000)
      for (const [p, other] of [[A, B], [B, A]] as const) {
        const s = (await slotState(p, gameScope, other.id))!
        assert(s.w >= 17 && s.w <= 21 && s.h >= 17 && s.h <= 21, `${p.tag}: размер ${s.w}x${s.h}`)
        assert.equal(s.bg, 'rgb(34, 197, 94)', `${p.tag}: цвят`)
      }
      await shot(A, `${game}-speaking-desktop`); await shot(B, `${game}-speaking-mobile`)
    })

    await check(`[${L}5] A изключва микрофона → индикаторът на A изчезва при B; B продължава да се вижда при A`, async () => {
      await voicePanelAction(A, 'mic-off')
      await waitSpeaking(B, gameScope, A.id, false, 'A изчезва при B', 15_000)
      await waitSpeaking(A, gameScope, A.id, false, 'A изчезва и при самия A', 15_000)
      const s = await slotState(A, gameScope, B.id)
      assert(s !== null && s.opacity > 0.95, 'B все още говори при A')
      await voicePanelAction(A, 'mic-on')
      await waitSpeaking(B, gameScope, A.id, true, 'A отново говори при B', 30_000)
    })

    await check(`[${L}6] B напуска гласа → при B всички индикатори изчезват; индикаторът на B изчезва при A`, async () => {
      await voicePanelAction(B, 'leave')
      await wait('при B няма видими индикатори', async () => (await B.page.evaluate(() => [...document.querySelectorAll('.pika-voice-speaking')].filter((el) => Number(getComputedStyle(el).opacity) > 0.05).length)) === 0, 15_000)
      await waitSpeaking(A, gameScope, B.id, false, 'B изчезва при A', 15_000).catch(async (error) => { const rooms = await roomService.listRooms(); const parts = await Promise.all(rooms.map(async (r) => ({ room: r.name.slice(-12), ids: (await roomService.listParticipants(r.name)).map((x) => ({ id: x.identity.slice(2, 10), tracks: x.tracks.map((t) => (t.muted ? 'muted' : 'live')) })) }))); throw new Error(String(error).slice(0, 80) + ' DIAG B=' + B.id.slice(0, 8) + ' ' + JSON.stringify(parts)) })
      await waitSpeaking(A, gameScope, A.id, true, 'A продължава да се вижда при A', 15_000).catch(async (error) => { throw new Error(String(error).slice(0, 120) + ' DIAG ' + JSON.stringify(await A.page.evaluate(`(() => { const s = __w.received.filter((m) => m.type === 'svara_match_snapshot').at(-1); return { dialog: (document.querySelector('[role="dialog"]')?.textContent ?? '').replace(/s+/g, ' ').slice(0, 160), phase: s?.phase ?? s?.state ?? null, finished: s?.result?.finished ?? null, seats: (s?.seats ?? []).map((x) => x.status), toggle: document.querySelectorAll('[data-voice-game-toggle]').length, slot: !!document.querySelector('.pika-voice-speaking[data-voice-speaking-profile="' + '${A.id}' + '"]') } })()`))) })
    })
    await check(`[${L}4] „Играещи“: гласов мач — знакът; обикновен — без`, async () => {
      for (const p of [C, D]) {
        await p.page.locator(game === 'ludo' ? '[data-ludo-lifecycle-tab="playing"]' : '[data-svara-lifecycle-tab="playing"]').first().click()
        const voiceMatch = game === 'ludo'
          ? (await A.page.evaluate(`__w.received.filter((m) => m.type === 'ludo_game_started').at(-1).snapshot.matchId`)) as string
          : voiceId
        const plainMatch = game === 'ludo'
          ? (await E.page.evaluate(`__w.received.filter((m) => m.type === 'ludo_game_started').at(-1).snapshot.matchId`)) as string
          : plainId
        const card = (id: string) => game === 'ludo' ? `article:not(:has(article)):has([data-ludo-watch-match="${id}"])` : `article:not(:has(article)):has([data-svara-watch-match="${id}"])`
        await assertBadge(p, card(voiceMatch), badgeAttr, true, `${p.tag} гласов мач`)
        await assertBadge(p, card(plainMatch), badgeAttr, false, `${p.tag} обикновен мач`)
      }
      await shot(C, `${game}-list-playing-desktop`); await shot(D, `${game}-list-playing-mobile`)
    })

    await check(`[${L}7] зрител (VIP) на гласовия мач: без слотове, без гласов бутон, без токен; обикновен мач — без слотове`, async () => {
      const watchSel = game === 'ludo' ? '[data-ludo-watch-match]' : '[data-svara-watch-match]'
      const voiceMatch = game === 'ludo'
        ? (await A.page.evaluate(`__w.received.filter((m) => m.type === 'ludo_game_started').at(-1).snapshot.matchId`)) as string
        : voiceId
      await C.page.locator(`${watchSel.slice(0, -1)}="${voiceMatch}"]`).click({ timeout: 10_000 })
      await C.page.locator(game === 'ludo' ? '[data-ludo-screen="1"]' : '[data-svara-spectator-bar="1"]').waitFor({ timeout: 15_000 })
      await sleep(3_000) // A и B говорят през цялото време
      assert.equal(await C.page.locator('.pika-voice-speaking').count(), 0, 'зрителят: без слотове')
      assert.equal(await C.page.locator('[data-voice-game-toggle]').count(), 0, 'зрителят: без гласов бутон')
      assert.equal(C.tokens.length, 0, `зрителят: без заявка за токен (${C.tokens})`)
      assert.equal(await slotCount(E, gameScope), 0, 'обикновен мач: без слотове')
      assert.equal(E.tokens.length + F.tokens.length, 0, 'обикновен мач: без токени')
    })
    for (const stop of stopKeepAlive) stop()
    // По-малко натоварване за следващата игра: участниците на тази игра се затварят.
    for (const p of [A, B, E, F, C, D]) { await p.context.close().catch(() => {}); await p.browser?.close().catch(() => {}) }
  }
} finally {
  for (const p of peers) { await p.context.close().catch(() => {}); await p.browser?.close().catch(() => {}) }
  await plainBrowser.close().catch(() => {})
  await gateway.close().catch(() => {})
  await backend.stop().catch(() => {})
  await isolated.cleanup().catch(() => {})
  liveKit.kill()
  await rm(workDir, { recursive: true, force: true }).catch(() => {})
}
if (failed > 0) console.error(lkLog.join('').slice(-1500))
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
