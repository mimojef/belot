/**
 * checkLudoVoiceRealLiveKitE2E.ts — Етап 7: VIP гласов чат в „Не се сърди
 * човече“ с ИСТИНСКИ локален LiveKit (livekit-server, тестови ключове,
 * генерирани при всяко пускане — нищо в Git) и реални Chromium процеси с
 * виртуални микрофони (--use-file-for-fake-audio-capture: собствен тон).
 * Изолиран backend и база (svaraRealIntegrationHarness). Никакъв production.
 * Кратък вариант на checkSvaraVoiceRealLiveKitE2E.ts (същите нива на доказателство):
 *   (С) сигнализация — LiveKit участници, публикувани писти, права (RoomService);
 *   (R) RTP — getStats(): outbound при говорителя, inbound при слушателя;
 *   (D) декодиран звук — честотен анализ (WebAudio) на получения поток.
 *   Действително чуване през високоговорител НЕ се проверява (headless).
 *
 *  [L1] чакалня с глас (2 места): A (VIP) „Включи микрофона“, B (без VIP) „Само слушай“ → една LiveKit стая
 *  [L2] A публикува; (R) B получава RTP; (D) B декодира тона на A; B без право да публикува
 *  [L3] старт на мача: същата LiveKit стая (без ротация); аудиото продължава в играта
 *  [L4] B напуска (forfeit) → край на мача: гласовата маса е освободена, LiveKit стаята е изтрита
 *
 * Пускане: LIVEKIT_SERVER_BIN=D:\tmp\livekit-1.13.11\bin\livekit-server.exe \
 *   node server/node_modules/tsx/dist/cli.mjs scripts/checkLudoVoiceRealLiveKitE2E.ts [--skip-build]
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

console.log('\ncheckLudoVoiceRealLiveKitE2E\n')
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

// ─── Локален LiveKit (ключовете се генерират тук, само във временна папка) ──
const workDir = await mkdtemp(join(tmpdir(), 'pika-ludo-livekit-'))
const lkPort = await freePort()
const lkTcpPort = await freePort()
const udpStart = 53_000 + Math.floor(Math.random() * 400) * 10
const apiKey = 'e2eludo'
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
const TONES = { A: 450, B: 650 } as const

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  LIVEKIT_API_URL: `http://127.0.0.1:${lkPort}`, LIVEKIT_WS_URL: `ws://127.0.0.1:${lkPort}`,
  LIVEKIT_API_KEY: apiKey, LIVEKIT_API_SECRET: apiSecret, VOICE_ROOM_NAMESPACE: 'e2eludo',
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
  if (String(args[0]).includes('/ws')) { W.sockets.push(socket); socket.addEventListener('message', (e) => { try { const f = JSON.parse(e.data); if (/ludo_room|ludo_game|voice_/.test(f.type)) W.received.push(f); } catch {} }); }
  return socket;
} });
const NativePc = RTCPeerConnection; globalThis.__pcs = [];
globalThis.RTCPeerConnection = new Proxy(NativePc, { construct(target, args) { const pc = new target(...args); globalThis.__pcs.push(pc); return pc; } });
globalThis.__rtp = async () => { let inP = 0, inB = 0, outP = 0, outB = 0;
  for (const pc of globalThis.__pcs) { if (pc.connectionState === 'closed') continue; const stats = await pc.getStats();
    stats.forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'audio') { inP += r.packetsReceived || 0; inB += r.bytesReceived || 0 }
      if (r.type === 'outbound-rtp' && r.kind === 'audio') { outP += r.packetsSent || 0; outB += r.bytesSent || 0 } }) }
  return { inP, inB, outP, outB } };
(() => { const TONES = ${JSON.stringify(Object.values(TONES))}; const last = {}; let ctx = null; const analysers = new Map();
  setInterval(() => { try { if (ctx === null) ctx = new AudioContext(); if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    for (const el of document.querySelectorAll('[data-voice-audio-sink] audio')) { if (analysers.has(el) || !el.srcObject) continue;
      const a = ctx.createAnalyser(); a.fftSize = 4096; a.smoothingTimeConstant = 0; ctx.createMediaStreamSource(el.srcObject).connect(a); analysers.set(el, a) }
    for (const [el, a] of analysers) { if (!el.isConnected) { analysers.delete(el); continue }
      const data = new Float32Array(a.frequencyBinCount); a.getFloatFrequencyData(data); const binHz = ctx.sampleRate / a.fftSize;
      for (const f of TONES) { const bin = Math.round(f / binHz); let peak = -Infinity; for (let i = bin - 2; i <= bin + 2; i++) peak = Math.max(peak, data[i]); if (peak > -62) last[f] = performance.now() } } } catch {} }, 40);
  globalThis.__heardAgo = (f) => last[f] === undefined ? null : Math.round(performance.now() - last[f]);
})();`

type Party = { tag: keyof typeof TONES; id: string; browser: Browser; context: BrowserContext; page: Page; tokens: number[] }
async function party(tag: keyof typeof TONES, vip: boolean, viewport: { width: number; height: number }): Promise<Party> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `ludo-lk-${tag.toLowerCase()}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'LudoLive1!', displayName: `LL${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200, await response.clone().text())
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  if (vip) {
    const until = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
    db((d) => d.prepare('INSERT INTO vip_status (profile_id, active_until, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)').run(id, until))
  }
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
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
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    return url.origin === origin || (url.hostname === '127.0.0.1' && url.port === String(lkPort)) ? route.continue() : route.abort()
  })
  const tokens: number[] = []
  context.on('response', (r) => { if (r.url().includes('/api/voice/token')) tokens.push(r.status()) })
  const page = await context.newPage()
  page.on('pageerror', (e) => console.error(`    [pageerror ${tag}] ${e.message}`))
  await page.goto(`${origin}/games/ludo`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-ludo-lobby="1"]')
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await wait(`${tag} socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
  return { tag, id, browser, context, page, tokens }
}
const ev = <T>(p: Party, expr: string) => p.page.evaluate(expr) as Promise<T>
const rtp = (p: Party) => ev<{ inP: number; inB: number; outP: number; outB: number }>(p, '__rtp()')
const hears = async (p: Party, tone: number, freshMs = 1_500) => { const ago = await ev<number | null>(p, `__heardAgo(${tone})`); return ago !== null && ago <= freshMs }
async function rtpDelta(p: Party, ms = 2_000) { const a = await rtp(p); await sleep(ms); const b = await rtp(p); return { inP: b.inP - a.inP, inB: b.inB - a.inB, outP: b.outP - a.outP, outB: b.outB - a.outB } }
const voiceRow = (voiceTableId: string) => db((d) => d.prepare('SELECT status, phase, server_room_id AS serverRoomId FROM voice_tables WHERE voice_table_id = ?').get(voiceTableId) as { status: string; phase: string; serverRoomId: string | null } | undefined)
const generations = (voiceTableId: string) => db((d) => d.prepare('SELECT generation, retire_reason, livekit_room_name AS room FROM voice_room_generations WHERE voice_table_id=? ORDER BY generation').all(voiceTableId) as Array<{ generation: number; retire_reason: string | null; room: string }>)
const liveRoom = (voiceTableId: string) => generations(voiceTableId).filter((g) => g.retire_reason === null).at(-1)?.room ?? null
async function participants(room: string) { try { return await roomService.listParticipants(room) } catch { return [] } }
const profileOf = (identity: string) => /^p_(.+)_\d+$/.exec(identity)?.[1] ?? identity
async function promptAction(p: Party, action: string) {
  const button = p.page.locator(`[data-voice-prompt-layer="1"] [data-voice-action="${action}"]`).first()
  await button.waitFor({ timeout: 15_000 })
  await button.click()
}

let A!: Party, B!: Party
let voiceTableId = '', room = ''
try {
  A = await party('A', true, { width: 1366, height: 900 })
  B = await party('B', false, { width: 390, height: 844 })
  const rooms = await (await fetch(`${api}/api/rooms`)).json() as { rooms: Array<{ stakeAmount: number; minLevel: number; isEnabled: boolean }> }
  const stake = String(rooms.rooms.find((r) => r.isEnabled && r.minLevel <= 1)!.stakeAmount)

  await check('[L1] чакалня с глас: A „Включи микрофона“, B „Само слушай“ → (С) двамата в ЕДНА LiveKit стая', async () => {
    const form = '[data-ludo-create-form]'
    await A.page.locator('[data-ludo-create-open]').first().click()
    await A.page.locator(`${form} input[name="voiceEnabled"]`).waitFor({ state: 'attached', timeout: 10_000 })
    await A.page.locator(`${form} [name="stake"]`).selectOption(stake)
    await A.page.locator(`${form} [name="playerCount"]`).selectOption('2')
    await A.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
    await A.page.locator(`${form} input[name="voiceEnabled"]`).check({ force: true })
    await A.page.locator(form).evaluate((f: HTMLFormElement) => f.requestSubmit())
    await A.page.locator('[data-ludo-waiting="1"]').waitFor({ timeout: 10_000 })
    const created = (await ev<Array<{ room: { id: string; voiceTableId?: string } }>>(A, `__w.received.filter((m) => m.type === 'ludo_room_updated')`)).at(-1)!.room
    voiceTableId = created.voiceTableId!
    assert(voiceTableId, 'voiceTableId')
    await B.page.locator(`[data-ludo-room-join="${created.id}"]`).first().click({ timeout: 10_000 })
    await promptAction(A, 'join-mic')
    await promptAction(B, 'join-listen')
    await wait('LiveKit стая с A и B', async () => {
      const name = liveRoom(voiceTableId)
      if (name === null) return false
      const list = await participants(name)
      return [A.id, B.id].every((id) => list.some((p) => profileOf(p.identity) === id))
    }, 30_000)
    room = liveRoom(voiceTableId)!
    assert.equal((await participants(room)).length, 2, 'само A и B')
    assert(A.tokens.includes(200) && B.tokens.includes(200), `токени A=${A.tokens} B=${B.tokens}`)
  })

  await check('[L2] A публикува; (R) B получава RTP; (D) B декодира тона на A; B без право да публикува', async () => {
    await wait('A публикува аудио писта', async () => (await participants(room)).find((p) => profileOf(p.identity) === A.id)?.tracks.some((t) => t.type === 0 && !t.muted) ?? false, 20_000)
    await wait('(D) B чува тона на A', () => hears(B, TONES.A), 20_000)
    const dA = await rtpDelta(A), dB = await rtpDelta(B)
    console.log(`    RTP за 2 s: A outbound ${dA.outP} пакета/${dA.outB} B; B inbound ${dB.inP} пакета/${dB.inB} B; B outbound ${dB.outP}`)
    assert(dA.outP > 30 && dA.outB > 1_000, `(R) A изпраща: ${JSON.stringify(dA)}`)
    assert(dB.inP > 30 && dB.inB > 1_000, `(R) B получава: ${JSON.stringify(dB)}`)
    assert.equal(dB.outP, 0, '(R) B не изпраща аудио')
    const pB = (await participants(room)).find((p) => profileOf(p.identity) === B.id)!
    assert.equal(pB.permission?.canPublish, false, '(С) B: canPublish=false')
  })

  await check('[L3] старт на мача: същата LiveKit стая (без ротация); аудиото продължава в играта', async () => {
    const before = generations(voiceTableId).length
    await A.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
    for (const p of [A, B]) await p.page.locator('[data-ludo-overlay-root="1"] [data-ludo-bottom-bar="1"]').waitFor({ timeout: 20_000 })
    await sleep(3_000)
    assert.equal(generations(voiceTableId).length, before, 'без нова генерация (ротация)')
    assert.equal(liveRoom(voiceTableId), room, 'същата стая')
    assert.equal(voiceRow(voiceTableId)?.phase, 'in_game')
    assert(await hears(B, TONES.A), '(D) B чува A в играта')
    const d = await rtpDelta(B)
    assert(d.inP > 30, `(R) B получава в играта: ${JSON.stringify(d)}`)
    for (const p of [A, B]) assert.equal(await p.page.locator('[data-ludo-bottom-bar] [data-voice-game-toggle]').count(), 1, `${p.tag}: бутонът за глас е в долната лента`)
  })

  await check('[L4] B напуска (forfeit) → край на мача: масата е освободена, LiveKit стаята е изтрита', async () => {
    const takeover = B.page.locator('[data-ludo-bot-takeover-dismiss]')
    if (await takeover.count() > 0) await takeover.first().click().catch(() => {})
    await B.page.locator('[data-ludo-exit-button="1"]').click()
    await B.page.locator('[data-ludo-exit-confirm-submit="1"]').click({ timeout: 5_000 })
    await wait('освободена', async () => voiceRow(voiceTableId)?.status === 'released', 30_000)
    await wait('LiveKit стаята е изтрита', async () => !(await roomService.listRooms()).some((r) => r.name === room), 30_000)
    for (const p of [A, B]) await wait(`без гласов бутон при ${p.tag}`, async () => (await p.page.locator('[data-voice-game-toggle]').count()) === 0, 15_000)
  })
} finally {
  for (const p of [A, B]) await p?.browser.close().catch(() => {})
  await gateway.close().catch(() => {})
  await backend.stop().catch(() => {})
  await isolated.cleanup().catch(() => {})
  liveKit.kill()
  await rm(workDir, { recursive: true, force: true }).catch(() => {})
}
if (failed > 0) console.error(lkLog.join('').slice(-1500))
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
