/**
 * checkSvaraVoiceRealLiveKitE2E.ts — Етап 6: VIP гласов чат в „Свара“ с
 * ИСТИНСКИ локален LiveKit (livekit-server, тестови ключове, генерирани при
 * всяко пускане — нищо в Git) и реални Chromium процеси с виртуални микрофони
 * (--use-file-for-fake-audio-capture: всеки играч „говори“ със собствен тон).
 * Изолиран backend и база (svaraRealIntegrationHarness). Никакъв production.
 *
 * Три отделни нива на доказателство:
 *   (С) сигнализация — LiveKit участници, публикувани писти, права (RoomService);
 *   (R) RTP — getStats(): outbound-rtp при говорителя и inbound-rtp при слушателя
 *       (растящи packetsReceived/bytesReceived за audio);
 *   (D) декодиран звук — честотен анализ (WebAudio) на получения поток: тонът
 *       на говорителя присъства в аудиото, което стига до <audio> елемента.
 *   Действително чуване през високоговорител НЕ се проверява (headless, без изход).
 *
 *  [A1] VIP маса (3 места): A (VIP) „Включи микрофона“, B (без VIP) „Само слушай“ — една LiveKit стая
 *  [A2] A публикува аудио; B получава RTP и декодира тона на A; B няма право да публикува
 *  [A3] mute на A (изключен микрофон): пистата е muted в LiveKit, тонът изчезва при B; включване → пак
 *  [A4] старт на мача: същата стая (без ротация), аудиото продължава
 *  [A5] reconnect (презареждане на B): без дублиран LiveKit участник; аудиото се връща
 *  [A6] отпадане (всичко срещу всичко): отпадналият е изваден от LiveKit стаята, другият остава
 *  [A7] край на мача: гласовата маса е освободена, LiveKit стаята е изтрита
 *
 * Пускане: LIVEKIT_SERVER_BIN=D:\tmp\livekit-1.13.11\bin\livekit-server.exe \
 *   node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraVoiceRealLiveKitE2E.ts [--skip-build]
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

console.log('\ncheckSvaraVoiceRealLiveKitE2E\n')
const LIVEKIT_BIN = process.env.LIVEKIT_SERVER_BIN ?? 'D:\\tmp\\livekit-1.13.11\\bin\\livekit-server.exe'
if (!existsSync(LIVEKIT_BIN)) {
  console.log(`  SKIP  няма livekit-server (${LIVEKIT_BIN}); задай LIVEKIT_SERVER_BIN`)
  process.exit(0)
}
const root = process.cwd(), host = 'svara-integration.localhost'
let passed = 0, failed = 0
async function check(label: string, run: () => Promise<void>) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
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

// ─── Локален LiveKit (ключовете се генерират тук, само в паметта/временна папка) ──
const workDir = await mkdtemp(join(tmpdir(), 'pika-svara-livekit-'))
const lkPort = await freePort()
const lkTcpPort = await freePort()
const udpStart = 53_000 + Math.floor(Math.random() * 400) * 10
const apiKey = 'e2esvara'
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
console.log(`LiveKit на 127.0.0.1:${lkPort} (UDP ${udpStart}-${udpStart + 200})`)
const { RoomServiceClient } = await import('../server/node_modules/livekit-server-sdk/dist/index.js' as string) as typeof import('livekit-server-sdk')
const roomService = new RoomServiceClient(`http://127.0.0.1:${lkPort}`, apiKey, apiSecret)

// ─── Тонове (пулсиращи 300/100 ms) ──
async function writeToneWav(path: string, frequency: number): Promise<void> {
  const sampleRate = 48_000, samples = sampleRate * 4, data = Buffer.alloc(samples * 2)
  for (let index = 0; index < samples; index += 1) {
    const t = index / sampleRate, phase = t % 0.4, on = phase < 0.3
    const envelope = on ? Math.min(1, phase / 0.01) * Math.min(1, (0.3 - phase) / 0.01) : 0
    data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * frequency * t) * 0.45 * envelope * 32_767), index * 2)
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8); header.write('fmt ', 12)
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(data.length, 40)
  await writeFile(path, Buffer.concat([header, data]))
}
const TONES = { A: 450, B: 650, C: 950 } as const

// ─── Изолиран backend на „Свара“ с локалния LiveKit ──
const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  LIVEKIT_API_URL: `http://127.0.0.1:${lkPort}`, LIVEKIT_WS_URL: `ws://127.0.0.1:${lkPort}`,
  LIVEKIT_API_KEY: apiKey, LIVEKIT_API_SECRET: apiSecret, VOICE_ROOM_NAMESPACE: 'e2esvara',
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
  if (String(args[0]).includes('/ws')) { W.sockets.push(socket); socket.addEventListener('message', (e) => { try { const f = JSON.parse(e.data); if (/svara_table|svara_match_snapshot|svara_command|voice_/.test(f.type)) W.received.push(f); } catch {} }); }
  return socket;
} });
globalThis.__sendLive = (m) => { const s = W.sockets.findLast((x) => x.readyState === 1); if (!s) throw new Error('no live socket'); s.send(JSON.stringify(m)); };
// RTP: всички RTCPeerConnection (livekit-client) — само четене на getStats().
const NativePc = RTCPeerConnection; globalThis.__pcs = [];
globalThis.RTCPeerConnection = new Proxy(NativePc, { construct(target, args) { const pc = new target(...args); globalThis.__pcs.push(pc); return pc; } });
globalThis.__rtp = async () => { let inP = 0, inB = 0, outP = 0, outB = 0;
  for (const pc of globalThis.__pcs) { if (pc.connectionState === 'closed') continue; const stats = await pc.getStats();
    stats.forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'audio') { inP += r.packetsReceived || 0; inB += r.bytesReceived || 0 }
      if (r.type === 'outbound-rtp' && r.kind === 'audio') { outP += r.packetsSent || 0; outB += r.bytesSent || 0 } }) }
  return { inP, inB, outP, outB } };
// Декодиран звук: честотен анализ на всеки отдалечен <audio> (последното засичане на всеки тон).
(() => { const TONES = ${JSON.stringify(Object.values(TONES))}; const last = {}; let ctx = null; const analysers = new Map();
  setInterval(() => { try { if (ctx === null) ctx = new AudioContext(); if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    for (const el of document.querySelectorAll('[data-voice-audio-sink] audio')) { if (analysers.has(el) || !el.srcObject) continue;
      const a = ctx.createAnalyser(); a.fftSize = 4096; a.smoothingTimeConstant = 0; ctx.createMediaStreamSource(el.srcObject).connect(a); analysers.set(el, a) }
    for (const [el, a] of analysers) { if (!el.isConnected) { analysers.delete(el); continue }
      const data = new Float32Array(a.frequencyBinCount); a.getFloatFrequencyData(data); const binHz = ctx.sampleRate / a.fftSize;
      for (const f of TONES) { const bin = Math.round(f / binHz); let peak = -Infinity; for (let i = bin - 2; i <= bin + 2; i++) peak = Math.max(peak, data[i]); if (peak > -62) last[f] = performance.now() } } } catch {} }, 40);
  globalThis.__heardAgo = (f) => last[f] === undefined ? null : Math.round(performance.now() - last[f]);
  globalThis.__audioEls = () => [...document.querySelectorAll('[data-voice-audio-sink] audio')].map((el) => ({ paused: el.paused, t: el.currentTime, muted: el.muted }));
})();`

type Party = { tag: keyof typeof TONES; id: string; browser: Browser; context: BrowserContext; page: Page; tokens: number[] }
async function register(tag: string, vip: boolean): Promise<{ id: string; cookie: string }> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `svara-lk-${tag.toLowerCase()}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraLive1!', displayName: `LK${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  db((d) => d.prepare("UPDATE accounts SET role='admin' WHERE email=?").run(email)) // достъп до „Свара“ (тестова база)
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  if (vip) {
    const until = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
    db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)').run(id, until))
  }
  const cookieValue = response.headers.getSetCookie()[0]!.split(';')[0]!
  const access = await fetch(`${api}/api/games/svara/access`, { headers: { cookie: cookieValue } })
  if (access.status !== 200) console.error('    access', access.status, (await access.text()).slice(0, 300))
  return { id, cookie: cookieValue }
}
async function party(tag: keyof typeof TONES, vip: boolean, viewport: { width: number; height: number }): Promise<Party> {
  const { id, cookie } = await register(tag, vip)
  const wav = join(workDir, `tone-${tag}.wav`)
  await writeToneWav(wav, TONES[tag])
  const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`,
    '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'] })
  const context = await browser.newContext(viewport.width < 500 ? { viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : { viewport })
  await context.grantPermissions(['microphone'], { origin })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.addInitScript(INIT_SCRIPT)
  // Само играта (gateway) и локалният LiveKit — без външни заявки.
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    return url.origin === origin || (url.hostname === '127.0.0.1' && url.port === String(lkPort)) ? route.continue() : route.abort()
  })
  const tokens: number[] = []
  context.on('response', (response) => { if (response.status() >= 400) console.error('    [http', response.status(), response.url().slice(0, 160) + ']') })
  context.on('response', (response) => { if (response.url().includes('/api/voice/token')) tokens.push(response.status()) })
  const page = await context.newPage()
  page.on('pageerror', (e) => console.error(`    [pageerror ${tag}] ${e.message}`))
  await page.goto(`${origin}/games/svara`, { waitUntil: 'domcontentloaded' })
  page.on('console', (m) => { if (m.type() === 'error') console.error(`    [console ${tag}] ${m.text().slice(0, 300)}`) })
  await page.waitForSelector('[data-svara-lobby="1"]').catch(async (error) => { console.error('    url', page.url(), (await page.content()).slice(0, 600)); throw error })
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await wait(`${tag} socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
  return { tag, id, browser, context, page, tokens }
}
const ev = <T>(p: Party, expr: string) => p.page.evaluate(expr) as Promise<T>
const rtp = (p: Party) => ev<{ inP: number; inB: number; outP: number; outB: number }>(p, '__rtp()')
const heardAgo = (p: Party, tone: number) => ev<number | null>(p, `__heardAgo(${tone})`)
const hears = async (p: Party, tone: number, freshMs = 1_500) => { const ago = await heardAgo(p, tone); return ago !== null && ago <= freshMs }
async function rtpDelta(p: Party, ms = 2_000) { const a = await rtp(p); await sleep(ms); const b = await rtp(p); return { inP: b.inP - a.inP, inB: b.inB - a.inB, outP: b.outP - a.outP, outB: b.outB - a.outB } }
const voiceRow = (matchId: string) => db((d) => d.prepare("SELECT voice_table_id AS id, status, phase FROM voice_tables WHERE game_id='svara' AND (private_room_id=? OR server_room_id=?) ORDER BY created_at DESC").get(matchId, matchId) as { id: string; status: string; phase: string } | undefined)
const generations = (voiceTableId: string) => db((d) => d.prepare('SELECT generation, status, retire_reason, livekit_room_name AS room FROM voice_room_generations WHERE voice_table_id=? ORDER BY generation').all(voiceTableId) as Array<{ generation: number; status: string; retire_reason: string | null; room: string }>)
const liveRoom = (voiceTableId: string) => generations(voiceTableId).filter((g) => g.retire_reason === null).at(-1)?.room ?? null
async function participants(room: string) { try { return await roomService.listParticipants(room) } catch { return [] } }
const profileOf = (identity: string) => /^p_(.+)_\d+$/.exec(identity)?.[1] ?? identity
async function clickVoiceAction(p: Party, action: string) {
  // Лентата (чакалня) или бутонът (игра) → панелът → действието.
  const opener = p.page.locator('[data-voice-waiting-strip] .pvs, [data-voice-game-toggle]').first()
  if (await p.page.locator('[data-voice-panel-layer="1"]').count() === 0) await opener.click()
  await p.page.locator(`[data-voice-panel-layer="1"] [data-voice-action="${action}"]`).first().click({ timeout: 10_000 })
  await p.page.mouse.click(3, 3) // затваряне на панела (фон)
  await p.page.locator('[data-voice-panel-layer="1"]').waitFor({ state: 'detached', timeout: 5_000 }).catch(() => {})
}
async function promptAction(p: Party, action: string) {
  const button = p.page.locator(`[data-voice-prompt-layer="1"] [data-voice-action="${action}"]`).first()
  await button.waitFor({ timeout: 15_000 })
  await button.click()
}

let A!: Party, B!: Party, C!: Party
let matchId = '', voiceTableId = '', room = ''
try {
  A = await party('A', true, { width: 1366, height: 900 })
  B = await party('B', false, { width: 390, height: 844 })
  C = await party('C', false, { width: 1366, height: 900 })

  await check('[A1] VIP маса: A „Включи микрофона“, B „Само слушай“ → (С) двамата в ЕДНА LiveKit стая', async () => {
    await A.page.locator('[data-svara-create-open]').first().click()
    await A.page.locator('[data-svara-create-form] input[name="voiceEnabled"]').waitFor({ state: 'attached', timeout: 10_000 })
    await A.page.locator('[data-svara-create-form] [name="capacity"]').selectOption('3')
    await A.page.locator('[data-svara-create-form] [name="startMode"][value="manual"]').check({ force: true })
    await A.page.locator('[data-svara-create-form] input[name="voiceEnabled"]').check({ force: true })
    await A.page.locator('[data-svara-create-form]').evaluate((f: HTMLFormElement) => f.requestSubmit())
    await A.page.locator('[data-table-waiting][data-svara-waiting="1"]').waitFor({ timeout: 10_000 })
    const table = (await ev<Array<{ table: { matchId: string; voiceTableId?: string } }>>(A, `__w.received.filter((m) => m.type === 'svara_table_updated')`)).at(-1)!.table
    matchId = table.matchId
    voiceTableId = table.voiceTableId!
    assert(voiceTableId, 'voiceTableId')
    await B.page.locator(`[data-svara-seat-join="${matchId}:1"]`).click({ timeout: 10_000 })
    await C.page.locator(`[data-svara-seat-join="${matchId}:2"]`).click({ timeout: 10_000 })
    await promptAction(C, 'not-now')
    await promptAction(A, 'join-mic')
    await promptAction(B, 'join-listen')
    await wait('LiveKit стая с A и B', async () => {
      const name = liveRoom(voiceTableId)
      if (name === null) return false
      const list = await participants(name)
      return [A.id, B.id].every((id) => list.some((p) => profileOf(p.identity) === id))
    }, 30_000)
    room = liveRoom(voiceTableId)!
    const list = await participants(room)
    assert.equal(list.length, 2, `само A и B: ${list.map((p) => p.identity).join(',')}`)
    assert(A.tokens.includes(200) && B.tokens.includes(200), `токени A=${A.tokens} B=${B.tokens}`)
  })

  await check('[A2] A публикува; (R) B получава RTP; (D) B декодира тона на A; B без право да публикува', async () => {
    await wait('A публикува аудио писта', async () => (await participants(room)).find((p) => profileOf(p.identity) === A.id)?.tracks.some((t) => t.type === 0 && !t.muted) ?? false, 20_000)
    await wait('(D) B чува тона на A', () => hears(B, TONES.A), 20_000)
    const dA = await rtpDelta(A), dB = await rtpDelta(B)
    console.log(`    RTP за 2 s: A outbound ${dA.outP} пакета/${dA.outB} B; B inbound ${dB.inP} пакета/${dB.inB} B; B outbound ${dB.outP}`)
    assert(dA.outP > 30 && dA.outB > 1_000, `(R) A изпраща: ${JSON.stringify(dA)}`)
    assert(dB.inP > 30 && dB.inB > 1_000, `(R) B получава: ${JSON.stringify(dB)}`)
    assert.equal(dB.outP, 0, '(R) B не изпраща аудио')
    const pB = (await participants(room)).find((p) => profileOf(p.identity) === B.id)!
    assert.equal(pB.permission?.canPublish, false, '(С) B: canPublish=false')
    assert.equal(pB.tracks.length, 0, '(С) B няма публикувани писти')
    assert.equal(await heardAgo(A, TONES.B), null, '(D) A никога не е получил тона на B')
    const els = await ev<Array<{ paused: boolean; t: number; muted: boolean }>>(B, '__audioEls()')
    await sleep(1_000)
    const later = await ev<Array<{ paused: boolean; t: number }>>(B, '__audioEls()')
    console.log(`    <audio> при B: ${JSON.stringify(els)} → ${JSON.stringify(later)}`)
    assert(els.length === 1 && !els[0]!.paused && later[0]!.t > els[0]!.t, '<audio> при B възпроизвежда (не е на пауза, времето тече)')
  })

  await check('[A3] mute: A изключва микрофона → пистата е muted, тонът изчезва при B; включване → пак се чува', async () => {
    await clickVoiceAction(A, 'mic-off')
    await wait('(С) пистата на A е muted', async () => (await participants(room)).find((p) => profileOf(p.identity) === A.id)?.tracks.every((t) => t.muted) ?? false, 10_000)
    await sleep(2_500)
    const ago = await heardAgo(B, TONES.A)
    const d = await rtpDelta(B)
    console.log(`    след mute: последно чут тон преди ${ago} ms; B inbound за 2 s: ${d.inP} пакета/${d.inB} B`)
    assert(ago !== null && ago > 2_000, `(D) тонът на A не стига до B след mute (преди ${ago} ms)`)
    await clickVoiceAction(A, 'mic-on')
    await wait('(D) B чува A след включване', () => hears(B, TONES.A), 15_000)
  })

  let generationsBefore = 0
  await check('[A4] старт на мача: същата LiveKit стая (без ротация), аудиото продължава', async () => {
    generationsBefore = generations(voiceTableId).length
    await A.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
    for (const p of [A, B, C]) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
    await sleep(3_000)
    assert.equal(generations(voiceTableId).length, generationsBefore, 'без нова генерация (ротация)')
    assert.equal(liveRoom(voiceTableId), room, 'същата стая')
    assert.equal(voiceRow(matchId)?.phase, 'in_game')
    assert(await hears(B, TONES.A), '(D) B чува A в играта')
    const d = await rtpDelta(B)
    assert(d.inP > 30, `(R) B получава в играта: ${JSON.stringify(d)}`)
  })

  await check('[A5] reconnect: презареждане на B → без дублиран участник; аудиото се връща', async () => {
    await B.page.reload({ waitUntil: 'domcontentloaded' })
    await B.page.locator('[data-svara-table="1"]').waitFor({ timeout: 30_000 })
    let maxPerProfile = 0
    const sample = async () => { const counts = new Map<string, number>(); for (const p of await participants(liveRoom(voiceTableId) ?? room)) counts.set(profileOf(p.identity), (counts.get(profileOf(p.identity)) ?? 0) + 1); maxPerProfile = Math.max(maxPerProfile, ...counts.values(), 0) }
    const resumed = await wait('B автоматично обратно в гласа', async () => { await sample(); return hears(B, TONES.A) }, 20_000).then(() => true, () => false)
    if (!resumed) {
      // Няма автоматично възстановяване → изрично „Само слушай“ от бутона в играта.
      await clickVoiceAction(B, 'join-listen')
      await wait('(D) B чува A след reconnect', async () => { await sample(); return hears(B, TONES.A) }, 20_000)
    }
    for (let i = 0; i < 5; i++) { await sample(); await sleep(300) }
    console.log(`    reconnect: ${resumed ? 'автоматично' : 'с изрично включване'}; най-много ${maxPerProfile} LiveKit участник(а) на профил`)
    assert.equal(maxPerProfile, 1, 'без дублирана аудиосесия')
    room = liveRoom(voiceTableId)!
  })

  let eliminated: Party | null = null
  await check('[A6] отпадане: отпадналият е изваден от LiveKit стаята; другият остава', async () => {
    const byId = new Map([A, B, C].map((p) => [p.id, p]))
    const snapshotOf = (p: Party) => ev<{ revision: number; toActId: string | null; you: { status: string }; phase: string } | undefined>(p, `__w.received.filter((m) => m.type === 'svara_match_snapshot').at(-1)`)
    const act = async (p: Party, command: Record<string, unknown>) => {
      const snap = await snapshotOf(p)
      const commandId = randomUUID()
      await ev(p, `__sendLive(${JSON.stringify({ type: 'submit_svara_command', matchId, commandId, expectedRevision: snap?.revision ?? 0, command })})`)
      await wait('отговор', async () => (await ev<number>(p, `__w.received.filter((m) => (m.type === 'svara_command_result' || m.type === 'svara_command_error') && m.commandId === ${JSON.stringify(commandId)}).length`)) > 0, 5_000).catch(() => {})
      return ev<boolean>(p, `__w.received.some((m) => m.type === 'svara_command_result' && m.commandId === ${JSON.stringify(commandId)} && m.status === 'applied')`)
    }
    const deadline = Date.now() + 240_000
    while (Date.now() < deadline && eliminated === null) {
      const snap = await snapshotOf(A)
      for (const p of [A, B]) if ((await snapshotOf(p))?.you.status === 'eliminated') eliminated = p
      if (eliminated || snap?.phase !== 'in-progress') break
      const mover = snap.toActId ? byId.get(snap.toActId) : undefined
      if (!mover) { await sleep(250); continue }
      const order = mover === C ? ['fold', 'no-bet', 'call'] : ['all-in', 'call', 'no-bet']
      let done = false
      for (const kind of order) if (await act(mover, { type: 'act', action: { kind } })) { done = true; break }
      if (!done) { await act(mover, { type: 'look' }); for (const kind of order) if (await act(mover, { type: 'act', action: { kind } })) break }
      await sleep(150)
    }
    assert(eliminated !== null, 'някой от A/B отпадна, мачът продължава')
    const out = eliminated!
    const stay = out === A ? B : A
    await wait('(С) отпадналият е изваден от LiveKit', async () => !(await participants(liveRoom(voiceTableId) ?? room)).some((p) => profileOf(p.identity) === out.id), 15_000)
    await wait('без гласов бутон при отпадналия', async () => (await out.page.locator('[data-voice-game-toggle]').count()) === 0, 15_000)
    await sleep(1_500)
    const d = await rtpDelta(out)
    console.log(`    отпадна ${out.tag}; RTP при него след това за 2 s: in ${d.inP}, out ${d.outP}`)
    assert(d.inP === 0 && d.outP === 0, `(R) отпадналият не получава/не изпраща: ${JSON.stringify(d)}`)
    assert((await participants(liveRoom(voiceTableId) ?? room)).some((p) => profileOf(p.identity) === stay.id), `${stay.tag} остава в стаята`)
    assert.equal(voiceRow(matchId)?.status, 'active', 'масата е активна')
  })

  await check('[A7] край на мача: гласовата маса е освободена, LiveKit стаята е изтрита', async () => {
    const lastRoom = liveRoom(voiceTableId) ?? room
    const snap = await ev<{ revision: number }>(C, `__w.received.filter((m) => m.type === 'svara_match_snapshot').at(-1)`)
    await ev(C, `__sendLive(${JSON.stringify({ type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: snap.revision, command: { type: 'exit' } })})`)
    await wait('освободена', async () => voiceRow(matchId)?.status === 'released', 30_000)
    await wait('LiveKit стаята е изтрита', async () => !(await roomService.listRooms()).some((r) => r.name === lastRoom), 30_000)
    for (const p of [A, B]) await wait(`без гласов бутон при ${p.tag}`, async () => (await p.page.locator('[data-voice-game-toggle]').count()) === 0, 15_000)
  })
} finally {
  for (const p of [A, B, C]) await p?.browser.close().catch(() => {})
  await gateway.close().catch(() => {})
  await backend.stop().catch(() => {})
  await isolated.cleanup().catch(() => {})
  liveKit.kill()
  await rm(workDir, { recursive: true, force: true }).catch(() => {})
}
if (failed > 0) console.error(lkLog.join('').slice(-1500))
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
