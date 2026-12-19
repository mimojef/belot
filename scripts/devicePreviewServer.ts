/**
 * devicePreviewServer.ts — Е3 (net-recovery): ЛОКАЛЕН, НАПЪЛНО ИЗОЛИРАН сървър за ръчни проверки на реални устройства
 * (docs/net-recovery/DEVICE-CHECKLIST.md) БЕЗ production deploy.
 *
 * Изолация (по конструкция на тестовата инфраструктура, не по уговорка):
 *  • нов backend процес от СОБСТВЕНО копие на `server/src`, `server/dist` и миграциите на подадения корен (`--root`), празна SQLite база във временна
 *    директория — никога production базата; средата на процеса е САМО allowlist (виж `backendTestEnv`): без Stripe/SMTP/LiveKit/други секрети;
 *  • клиентът е build-ът на подадения корен (за G1: worktree на commit `1ae1c2b2`, билднат БЕЗ `.env` — без analytics идентификатори и без публични ключове);
 *  • само тестови акаунти (генерирани при всяко пускане), роля `pika_team` (лоби чатът е само за екипа) и играчески баланс;
 *  • регистрацията е затворена (`403`) след създаването на акаунтите; плащания няма как да минат (няма Stripe ключове);
 *  • и gateway-ят, и backend процесът слушат САМО на 127.0.0.1 (backend: `loopbackOnly` в тестовата инфраструктура — приложният код не е променян); отвън се стига единствено през tunnel → gateway с токен.
 *
 * Достъп през публичен tunnel (Cloudflare quick tunnel): всяка заявка и WebSocket upgrade изискват таен токен — първото отваряне с `/?k=<токен>`
 * слага HttpOnly бисквитка и препраща към адреса без токена; всичко без токен/бисквитка → `404` без съдържание; след 30 неуспешни опита/мин от един
 * клиент → `429`. Сървърът сам спира след `--ttl-min` (по подразбиране 90, най-много 240); при спиране се чисти изолираната среда.
 *
 * Пуска се:  node server/node_modules/tsx/dist/cli.mjs scripts/devicePreviewServer.ts --root=<корен с `dist` и `server/dist`> [--ttl-min=90] [--flags='{"ludoCtx":100}']
 * Tunnel:    cloudflared tunnel --url http://127.0.0.1:<порт>        (спира се със Ctrl+C след проверките)
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createIsolatedSvaraRoot, startIsolatedSvaraBackend, startSvaraGateway } from './svaraRealIntegrationHarness'

function arg(name: string, fallback: string | null = null): string | null {
  const prefix = `--${name}=`
  const found = process.argv.find((value) => value.startsWith(prefix))
  return found === undefined ? fallback : found.slice(prefix.length)
}

const root = resolve(arg('root', process.cwd())!)
const distDir = resolve(arg('dist', join(root, 'dist'))!)
const ttlMinutes = Math.min(240, Math.max(1, Number(arg('ttl-min', '90'))))
const flags = arg('flags')
const ACCOUNT_COUNT = 2

if (!existsSync(join(root, 'server', 'dist', 'index.js'))) { console.error(`Липсва ${join(root, 'server', 'dist', 'index.js')} — първо: tsc -p server/tsconfig.json в ${root}`); process.exit(2) }
if (!existsSync(join(distDir, 'index.html'))) { console.error(`Липсва ${join(distDir, 'index.html')} — първо: vite build в ${root}`); process.exit(2) }
if (flags !== null) { try { JSON.parse(flags) } catch { console.error('--flags трябва да е JSON обект'); process.exit(2) }; process.env.E2E_NET_FLAGS = flags }

const token = randomBytes(16).toString('hex')
const COOKIE = 'dp_gate'
const tokenBuffer = Buffer.from(token)
const sameToken = (candidate: string | null | undefined): boolean => {
  if (candidate === null || candidate === undefined) return false
  const buffer = Buffer.from(candidate)
  return buffer.length === tokenBuffer.length && timingSafeEqual(buffer, tokenBuffer)
}
const readCookie = (req: IncomingMessage): string | null => {
  const raw = req.headers.cookie
  if (typeof raw !== 'string') return null
  for (const part of raw.split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === COOKIE) return part.slice(index + 1).trim()
  }
  return null
}

// Неуспешни опити по клиент (Cloudflare праща истинския адрес в cf-connecting-ip; локално — loopback).
const misses = new Map<string, { count: number; windowStart: number }>()
const clientOf = (req: IncomingMessage): string => String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress ?? 'unknown')
function limited(req: IncomingMessage): boolean {
  const key = clientOf(req), now = Date.now()
  const entry = misses.get(key)
  if (entry === undefined || now - entry.windowStart > 60_000) { misses.set(key, { count: 1, windowStart: now }); return false }
  entry.count += 1
  return entry.count > 30
}

function guard(req: IncomingMessage, res: ServerResponse | null): boolean {
  if (sameToken(readCookie(req))) {
    // Регистрацията е затворена: акаунтите са създадени предварително.
    if (res !== null && req.method === 'POST' && (req.url ?? '').split('?')[0]!.startsWith('/api/auth/register')) {
      res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"message":"Регистрацията е затворена в тестовата среда."}')
      return false
    }
    return true
  }
  if (res !== null && req.method === 'GET') {
    const url = new URL(req.url ?? '/', 'http://gate')
    if (sameToken(url.searchParams.get('k'))) {
      url.searchParams.delete('k')
      const secure = String(req.headers['x-forwarded-proto'] ?? '').includes('https')
      res.writeHead(302, {
        Location: `${url.pathname}${url.search}`,
        'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttlMinutes * 60}${secure ? '; Secure' : ''}`,
        'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex',
      })
      res.end()
      return false
    }
  }
  if (limited(req)) { if (res !== null) { res.writeHead(429); res.end() } else (req.socket as { destroy: () => void }).destroy(); return false }
  if (res !== null) { res.writeHead(404, { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }); res.end() }
  return false
}

console.log('\ndevicePreviewServer — изолирана тестова среда за реални устройства\n')
console.log(`Корен на build-а:  ${root}`)
console.log(`Клиент (dist):     ${distDir}`)
const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  // Нищо реално: LiveKit е насочен към затворен порт; няма Stripe/SMTP ключове (средата е allowlist).
  LIVEKIT_API_URL: 'http://127.0.0.1:9', LIVEKIT_WS_URL: 'ws://127.0.0.1:9',
  LIVEKIT_API_KEY: 'device-test-only', LIVEKIT_API_SECRET: 'device-test-only-not-a-real-secret-0000000000', VOICE_ROOM_NAMESPACE: 'devicetest',
}, loopbackOnly: true })
const api = `http://127.0.0.1:${backend.port}`
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

const accounts: Array<{ label: string; email: string; password: string; name: string }> = []
for (let i = 0; i < ACCOUNT_COUNT; i++) {
  const label = String.fromCharCode(65 + i)
  const password = `Dp${randomBytes(6).toString('hex')}!x`
  const name = `Device${label}${randomUUID().replace(/-/g, '').slice(0, 4)}`
  const email = `device-${label.toLowerCase()}-${randomUUID().slice(0, 8)}@example.test`
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password, displayName: name, gender: 'male', visitorId: randomUUID() }) })
  if (response.status !== 200) throw new Error(`register ${label}: ${response.status} ${await response.text()}`)
  const profileId = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  db((d) => { d.prepare('UPDATE accounts SET role = ? WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)').run('pika_team', profileId) })
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(profileId))
  accounts.push({ label, email, password, name })
}

const gateway = await startSvaraGateway(distDir, backend.port, { guard })

// На живо: само редовете, нужни за проверките (без бисквитки/тела) — в частност `[ludo-leave]` е доказателството за T-BG13.
let printed = 0
const watcher = setInterval(() => {
  const output = backend.output()
  if (output.length <= printed) return
  const fresh = output.slice(printed).split('\n')
  printed = output.length - (fresh.at(-1)?.length ?? 0) // непълният последен ред се чака
  for (const line of fresh.slice(0, -1)) if (/^\[(ludo-|ws-close|net-flags|net-diag)/.test(line)) console.log(`  ${new Date().toLocaleTimeString('bg-BG')}  ${line.slice(0, 300)}`)
}, 500)

let stopping = false
async function shutdown(reason: string): Promise<void> {
  if (stopping) return
  stopping = true
  console.log(`\nСпиране (${reason}) — чистене на изолираната среда…`)
  clearInterval(watcher)
  await gateway.close().catch(() => undefined)
  await backend.stop().catch(() => undefined)
  await isolated.cleanup().catch(() => undefined)
  console.log('Готово. Не забравяй да спреш и tunnel-а (cloudflared).')
  process.exit(0)
}
process.on('SIGINT', () => { void shutdown('Ctrl+C') })
process.on('SIGTERM', () => { void shutdown('SIGTERM') })
setTimeout(() => { void shutdown(`изтекли ${ttlMinutes} мин`) }, ttlMinutes * 60_000).unref?.()

console.log(`
═══════════════════════════════════════════════════════════════════════════════
 ГОТОВО. Проба на тази машина (Chrome/Edge):  http://device.localhost:${gateway.port}/?k=${token}
    (НЕ през 127.0.0.1/localhost — клиентът там търси API на порт 3001; през tunnel и през *.localhost API е на същия адрес)
 1) В друг прозорец:  cloudflared tunnel --url http://127.0.0.1:${gateway.port}
 2) На телефона отвори АДРЕСА от tunnel-а + "/?k=${token}"
    (токенът е тайната — не го споделяй; без него и без бисквитката всичко връща 404)
 3) Влез с един от акаунтите (само тестови):
${accounts.map((account) => `      ${account.label}: ${account.email}   парола: ${account.password}   име: ${account.name}`).join('\n')}
 Сървърът сам спира след ${ttlMinutes} мин (Ctrl+C — по-рано). След проверките спри и tunnel-а.
 Изолация: backend (127.0.0.1:${backend.port}) и gateway слушат само на loopback; празна база, без секрети; публичният вход е само през tunnel → gateway с токен.
═══════════════════════════════════════════════════════════════════════════════
`)
