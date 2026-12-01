/**
 * checkVoiceSpeakerLeaveRealLiveKitE2E.ts — залепнало „говори“ (зелено
 * микрофонче) на участник, който е напуснал гласовата стая.
 *
 * Реален livekit-server 1.13.11 + реалният liveKitVoiceAdapter (общ за
 * Белот/Свара/Човече) в Chromium с виртуален микрофон (тон).
 *
 * Причина (livekit-client 2.23.0): handleParticipantDisconnected не маха
 * участника от room.activeSpeakers, а handleSpeakersChanged пренася стария
 * запис (remoteParticipants.get(identity) е празно) и пропуска закъснялото
 * „неактивен“ за вече премахнатия sid. Всяко следващо частично обновяване
 * (някой друг започне/спре да говори) връща излезлия като „говорещ“.
 *
 *   O  — наблюдател: адаптерът + контролна „сурова“ Room (показва SDK бъга)
 *   B  — говори (тон), напуска по различни начини
 *   C  — заглушен; включва/изключва микрофона -> частично обновяване
 *
 *   [V1] B говори -> напуска -> C започва да говори: адаптерът никога вече не
 *        връща B (контрола: суровото activeSpeakers на SDK-то съдържа B)
 *   [V2] бързо излизане + веднага повторно влизане с НОВО identity (както
 *        voiceTokenIssuer: p_<profile>_<epoch>): новото се вижда, старото — никога
 *   [V3] бързо излизане + повторно влизане със СЪЩОТО identity
 *   [V4] прекъсване на връзката (затворена страница, без disconnect)
 *   [V5] изключване на микрофона (unpublish) и заглушаване (mute) на говорещ ->
 *        изчезва веднага; при включване се връща
 *   [V6] собственото затваряне на стаята -> последното съобщение е празно
 *
 *   ADAPTER=old -> същите проверки със стария адаптер от HEAD (за доказателство).
 *   node server/node_modules/tsx/dist/cli.mjs scripts/checkVoiceSpeakerLeaveRealLiveKitE2E.ts
 */

import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, createReadStream } from 'node:fs'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { build } from 'vite'

console.log('\ncheckVoiceSpeakerLeaveRealLiveKitE2E\n')

const LIVEKIT_BIN = process.env.LIVEKIT_SERVER_BIN ?? 'D:\\tmp\\livekit-1.13.11\\bin\\livekit-server.exe'
if (!existsSync(LIVEKIT_BIN)) {
  console.log(`  SKIP  няма livekit-server (${LIVEKIT_BIN})`)
  process.exit(0)
}
const ADAPTER_MODE = process.env.ADAPTER ?? 'current' // current | old (HEAD) | prev (HEAD + само ParticipantDisconnected)
const USE_OLD = ADAPTER_MODE !== 'current'
const root = resolve(import.meta.dirname, '..')
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) { passed += 1; console.log(`  PASS  ${name}`) } else { failed += 1; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
function info(text: string): void { console.log(`  INFO  ${text}`) }

const freePort = () => new Promise<number>((res, rej) => {
  const s = createNetServer()
  s.once('error', rej)
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)) })
})

async function writeToneWav(path: string, frequency: number): Promise<void> {
  const sampleRate = 48_000, samples = sampleRate * 4, data = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i += 1) data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * frequency * (i / sampleRate)) * 0.45 * 32_767), i * 2)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12)
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(sampleRate, 24)
  h.writeUInt32LE(sampleRate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40)
  await writeFile(path, Buffer.concat([h, data]))
}

const workDir = await mkdtemp(join(tmpdir(), 'pika-voice-leave-e2e-'))
const cleanup: Array<() => Promise<unknown> | unknown> = []

// ─── LiveKit ──────────────────────────────────────────────────────────
const lkPort = await freePort()
const apiKey = 'e2ekey'
const apiSecret = `${randomUUID()}${randomUUID()}`.replace(/-/g, '')
const udpStart = 57_000 + Math.floor(Math.random() * 300) * 10
await writeFile(join(workDir, 'livekit.yaml'), [
  `port: ${lkPort}`, 'bind_addresses: ["127.0.0.1"]', 'rtc:', `  tcp_port: ${await freePort()}`,
  `  port_range_start: ${udpStart}`, `  port_range_end: ${udpStart + 200}`, '  use_external_ip: false', '  node_ip: 127.0.0.1',
  'keys:', `  ${apiKey}: ${apiSecret}`, 'room:', '  auto_create: false', '',
].join('\n'))
const liveKit: ChildProcess = spawn(LIVEKIT_BIN, ['--config', join(workDir, 'livekit.yaml')], { stdio: ['ignore', 'ignore', 'ignore'] })
cleanup.push(() => liveKit.kill())
{
  let ready = false
  for (let i = 0; i < 80 && !ready; i += 1) {
    try { ready = (await fetch(`http://127.0.0.1:${lkPort}/`)).ok } catch { /* стартира */ }
    if (!ready) await sleep(250)
  }
  if (!ready) throw new Error('livekit-server не стартира')
}
const sdk = await import('../server/node_modules/livekit-server-sdk/dist/index.js' as string) as typeof import('livekit-server-sdk')
const roomService = new sdk.RoomServiceClient(`http://127.0.0.1:${lkPort}`, apiKey, apiSecret)
const ROOM = 'leave-e2e'
await roomService.createRoom({ name: ROOM, emptyTimeout: 300 })
const wsUrl = `ws://127.0.0.1:${lkPort}`
async function token(identity: string): Promise<string> {
  const t = new sdk.AccessToken(apiKey, apiSecret, { identity, ttl: 600 })
  t.addGrant({ roomJoin: true, room: ROOM, canPublish: true, canSubscribe: true, canPublishData: false })
  return t.toJwt()
}

// ─── Harness (реалният адаптер, vite build) ───────────────────────────
const harnessDir = join(workDir, 'harness')
await mkdir(harnessDir, { recursive: true })
let adapterImport = '@proj/app/voice/liveKitVoiceAdapter'
if (USE_OLD) {
  const old = execFileSync('git', ['show', 'HEAD:src/app/voice/liveKitVoiceAdapter.ts'], { cwd: root, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })
  let source = old.replace(/from '\.\//g, "from '@proj/app/voice/")
  if (ADAPTER_MODE === 'prev') {
    // Междинната версия (предната задача): само изчистване при ParticipantDisconnected.
    const line = '.on(RoomEvent.ParticipantDisconnected, () => events.onParticipantsChanged())'
    if (!source.includes(line)) throw new Error('prev: редът от HEAD не е намерен')
    source = source.replace(line, '.on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => { speakingSince.delete(participant.identity); events.onActiveSpeakersChanged(room.activeSpeakers.filter((s) => s.identity !== participant.identity).map((s) => s.identity)); events.onParticipantsChanged() })')
  }
  await writeFile(join(harnessDir, 'oldAdapter.ts'), source)
  adapterImport = './oldAdapter'
}
await writeFile(join(harnessDir, 'harness.ts'), `
import { Room, createLocalAudioTrack, type LocalAudioTrack } from 'livekit-client'
import { createLiveKitVoiceAdapter } from '${adapterImport}'
const log: Array<{ t: number; ids: string[] }> = []
let connected: { disconnect: () => Promise<void> } | null = null
let raw: Room | null = null
let room: Room | null = null
let track: LocalAudioTrack | null = null
const sink = { attach() {}, detach() { return null }, clear() {}, size() { return 0 } }
const noop = () => {}
async function publish() {
  track = await createLocalAudioTrack({ echoCancellation: false, noiseSuppression: false, autoGainControl: false })
  await room!.localParticipant.publishTrack(track)
}
;(window as any).H = {
  now: () => performance.now(),
  async observe(url: string, adapterToken: string, rawToken: string) {
    const adapter = createLiveKitVoiceAdapter(sink as any)
    const connector = adapter.prepare({
      onDisconnected: noop, onReconnecting: noop, onReconnected: noop, onParticipantsChanged: noop,
      onPlaybackStatusChanged: noop, onLocalMicrophoneLost: noop, onDevicesChanged: noop,
      onActiveSpeakersChanged: (ids: string[]) => { log.push({ t: performance.now(), ids: [...ids] }) },
    } as any, () => false)
    connected = await connector.connect(url, adapterToken) as any
    raw = new Room()
    await raw.connect(url, rawToken, { autoSubscribe: true })
  },
  adapterSpeakers: () => log.length === 0 ? [] : log[log.length - 1]!.ids,
  adapterLogSince: (t: number) => log.filter((e) => e.t >= t),
  rawSpeakers: () => raw ? raw.activeSpeakers.map((p) => p.identity) : [],
  async closeObserver() { await connected?.disconnect() },
  async join(url: string, t: string, withMic: boolean) {
    room = new Room()
    await room.connect(url, t, { autoSubscribe: false })
    if (withMic) await publish()
  },
  async leave() { await room?.disconnect(); room = null; track = null },
  async micOff() { if (track) await room!.localParticipant.unpublishTrack(track, true); track = null },
  async micOn() { await publish() },
  async mute() { await track?.mute() },
  async unmute() { await track?.unmute() },
}
`)
const outDir = join(workDir, 'dist')
await build({
  configFile: false, root: harnessDir, logLevel: 'error',
  resolve: { alias: [
    { find: '@proj', replacement: join(root, 'src').replace(/\\/g, '/') },
    { find: /^livekit-client$/, replacement: join(root, 'node_modules', 'livekit-client').replace(/\\/g, '/') },
  ] },
  build: { outDir, emptyOutDir: true, minify: false, lib: { entry: join(harnessDir, 'harness.ts'), formats: ['iife'], name: 'Harness', fileName: () => 'harness.js' } },
})
await writeFile(join(outDir, 'index.html'), '<!doctype html><meta charset="utf-8"><script src="harness.js"></script>')
const httpPort = await freePort()
const http = createHttpServer((req, res) => {
  const file = req.url?.startsWith('/harness.js') ? 'harness.js' : 'index.html'
  res.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'text/html')
  createReadStream(join(outDir, file)).pipe(res)
})
await new Promise<void>((r) => http.listen(httpPort, '127.0.0.1', () => r()))
cleanup.push(() => new Promise((r) => http.close(() => r(undefined))))
const origin = `http://127.0.0.1:${httpPort}/`

const wav = join(workDir, 'tone.wav')
await writeToneWav(wav, 520)
const browsers: Browser[] = []
cleanup.push(async () => { for (const b of browsers) await b.close().catch(() => {}) })
async function openPage(): Promise<Page> {
  const browser = await chromium.launch({ headless: true, args: [
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`,
    '--autoplay-policy=no-user-gesture-required', '--no-proxy-server', '--disable-features=WebRtcHideLocalIpsWithMdns',
  ] })
  browsers.push(browser)
  const context = await browser.newContext()
  await context.grantPermissions(['microphone'], { origin })
  const page = await context.newPage()
  await page.goto(origin)
  await page.waitForFunction(() => (window as any).H !== undefined)
  return page
}
const call = <T>(page: Page, fn: string, ...args: unknown[]): Promise<T> =>
  page.evaluate(([name, list]) => (window as any).H[name as string](...(list as unknown[])), [fn, args] as const) as Promise<T>

async function waitFor(name: string, cond: () => Promise<boolean>, timeoutMs = 10_000): Promise<number> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return Date.now() - start
    await sleep(100)
  }
  throw new Error(`timeout: ${name}`)
}

try {
  const O = await openPage()
  await call(O, 'observe', wsUrl, await token('p_obs_1'), await token('p_raw_1'))
  const adapterHas = async (id: string) => (await call<string[]>(O, 'adapterSpeakers')).includes(id)
  const rawHas = async (id: string) => (await call<string[]>(O, 'rawSpeakers')).includes(id)

  const C = await openPage()
  await call(C, 'join', wsUrl, await token('p_c_1'), true)
  await call(C, 'mute')
  let B = await openPage()

  /** C говори -> SDK-то получава частично обновяване на говорещите. */
  async function triggerUpdateViaC(): Promise<void> {
    await call(C, 'unmute')
    await waitFor('C говори при O', () => adapterHas('p_c_1'), 12_000)
    await sleep(1_500)
  }
  async function quietC(): Promise<void> {
    await call(C, 'mute')
    await waitFor('C спря при O', async () => !(await adapterHas('p_c_1')), 8_000)
  }

  /** Общ сценарий: стар B не бива да се появи в нито едно съобщение след изчистването. */
  async function leaveScenario(tag: string, oldId: string, doLeave: () => Promise<void>, rejoinId: string | null): Promise<void> {
    await waitFor(`${tag}: ${oldId} говори при O`, () => adapterHas(oldId), 15_000)
    await doLeave()
    const clearedIn = await waitFor(`${tag}: ${oldId} изчезва при O`, async () => !(await adapterHas(oldId)), 20_000)
    const tCleared = await call<number>(O, 'now')
    if (rejoinId !== null) {
      const seen = await waitFor(`${tag}: ${rejoinId} говори при O`, () => adapterHas(rejoinId), 15_000).then(() => true, () => false)
      check(`${tag}: повторното влизане (${rejoinId}) се вижда като говорещ`, seen)
    }
    await triggerUpdateViaC()
    const later = await call<Array<{ ids: string[] }>>(O, 'adapterLogSince', tCleared)
    const resurrected = later.filter((e) => e.ids.includes(oldId)).length
    check(`${tag}: ${oldId} изчистен (${clearedIn} ms) и не се връща при следващи обновявания`, resurrected === 0 && !(await adapterHas(oldId)),
      `върнат в ${resurrected}/${later.length} съобщения`)
    info(`${tag}: контрола — суровото activeSpeakers на SDK-то ${await rawHas(oldId) ? 'СЪДЪРЖА' : 'не съдържа'} ${oldId}`)
    await quietC()
  }

  // Контрола: суровата Room вижда говорещите (иначе контролата е безсмислена).
  await triggerUpdateViaC()
  check('контрола: суровата Room на SDK-то вижда говорещите', await rawHas('p_c_1'))
  await quietC()

  // V0 — сървърът премахва говорещия (както при изтекъл lease / ротация): „излязъл“
  // пристига, докато участникът още се води говорещ — редът, при който SDK-то греши.
  await call(B, 'join', wsUrl, await token('p_b_0'), true)
  await leaveScenario('V0 премахнат от сървъра', 'p_b_0', () => roomService.removeParticipant(ROOM, 'p_b_0').then(() => undefined), null)
  await call(B, 'leave').catch(() => {})

  // V1 — нормално напускане, без повторно влизане.
  await call(B, 'join', wsUrl, await token('p_b_1'), true)
  await leaveScenario('V1 напускане', 'p_b_1', () => call(B, 'leave'), null)

  // V2 — бързо излизане + повторно влизане с ново identity.
  await call(B, 'join', wsUrl, await token('p_b_2'), true)
  await waitFor('p_b_2 говори', () => adapterHas('p_b_2'), 15_000)
  const t3 = await token('p_b_3')
  await leaveScenario('V2 бързо ново identity', 'p_b_2', async () => {
    await call(B, 'leave')
    await call(B, 'join', wsUrl, t3, true)
  }, 'p_b_3')
  await call(B, 'leave')

  // V3 — бързо излизане + повторно влизане със същото identity.
  await call(B, 'join', wsUrl, await token('p_b_4'), true)
  await waitFor('p_b_4 говори', () => adapterHas('p_b_4'), 15_000)
  const t4 = await token('p_b_4')
  {
    const tag = 'V3 бързо същото identity'
    const tBefore = await call<number>(O, 'now')
    await call(B, 'leave')
    await call(B, 'join', wsUrl, t4, true)
    const seen = await waitFor(`${tag}: p_b_4 отново говори`, () => adapterHas('p_b_4'), 15_000).then(() => true, () => false)
    check(`${tag}: след повторното влизане отново се вижда като говорещ`, seen)
    await call(B, 'leave')
    const clearedIn = await waitFor(`${tag}: изчезва`, async () => !(await adapterHas('p_b_4')), 20_000)
    const tCleared = await call<number>(O, 'now')
    await triggerUpdateViaC()
    const later = await call<Array<{ ids: string[] }>>(O, 'adapterLogSince', tCleared)
    check(`${tag}: след окончателното излизане изчистен (${clearedIn} ms) и не се връща`, !later.some((e) => e.ids.includes('p_b_4')) && !(await adapterHas('p_b_4')))
    void tBefore
    await quietC()
  }

  // V4 — прекъсване на връзката: страницата се затваря без disconnect.
  await call(B, 'join', wsUrl, await token('p_b_5'), true)
  const browserB = browsers[browsers.length - 1]!
  await leaveScenario('V4 прекъсната връзка', 'p_b_5', async () => { await browserB.close() }, null)
  B = await openPage()

  // V5 — изключване (unpublish) и заглушаване (mute) на говорещ.
  await call(B, 'join', wsUrl, await token('p_b_6'), true)
  await waitFor('p_b_6 говори', () => adapterHas('p_b_6'), 15_000)
  {
    await call(B, 'micOff')
    const ms = await waitFor('V5 unpublish', async () => !(await adapterHas('p_b_6')), 5_000).catch(() => -1)
    check(`V5 изключен микрофон (unpublish) -> изчезва (${ms} ms)`, ms >= 0 && ms < 2_000)
    const tOff = await call<number>(O, 'now')
    await triggerUpdateViaC()
    check('V5 изключен микрофон: не се връща при следващо обновяване', !(await call<Array<{ ids: string[] }>>(O, 'adapterLogSince', tOff)).some((e) => e.ids.includes('p_b_6')))
    await quietC()
    await call(B, 'micOn')
    check('V5 включен отново -> отново говори', await waitFor('V5 micOn', () => adapterHas('p_b_6'), 15_000).then(() => true, () => false))
    await call(B, 'mute')
    const msMute = await waitFor('V5 mute', async () => !(await adapterHas('p_b_6')), 5_000).catch(() => -1)
    check(`V5 заглушен (mute) -> изчезва (${msMute} ms)`, msMute >= 0 && msMute < 2_000)
    await call(B, 'unmute')
    check('V5 отглушен -> отново говори', await waitFor('V5 unmute', () => adapterHas('p_b_6'), 15_000).then(() => true, () => false))
  }

  // V6 — собственото затваряне на стаята.
  {
    const t = await call<number>(O, 'now')
    await call(O, 'closeObserver')
    await sleep(1_000)
    const after = await call<Array<{ ids: string[] }>>(O, 'adapterLogSince', t)
    const last = after.length === 0 ? null : after[after.length - 1]!.ids
    // Затварянето чисти в контролера (clearSpeaking); адаптерът не бива да праща нищо след него.
    check('V6 след затваряне на стаята адаптерът не праща говорещи', after.every((e) => e.ids.length === 0) || last === null, JSON.stringify(after))
  }
} catch (error) {
  failed += 1
  console.log(`  FAIL  ${(error as Error).message}`)
} finally {
  for (const fn of cleanup.reverse()) { try { await fn() } catch { /* */ } }
  await rm(workDir, { recursive: true, force: true }).catch(() => {})
}
console.log(`\n${USE_OLD ? `[АДАПТЕР ${ADAPTER_MODE}] ` : ''}${passed} passed, ${failed} failed\n`)
process.exit(failed === 0 ? 0 : 1)
