// Общ HTTP harness за проверките на „Празнични оферти“ Етап 2 (не е самостоятелна проверка).
// Стартира РЕАЛНИЯ src/index.ts в изолирана временна папка (временна SQLite база),
// свързан към локалния Stripe mock (scripts/stripeMockServer.ts). Без мрежа,
// без реални плащания, без production ключове, без production база.
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import Stripe from 'stripe'
import { verifyVerificationCode } from '../src/db/authHelpers.js'
import type { MockCheckoutSession } from './stripeMockServer.js'

export const WEBHOOK_SECRET = 'whsec_test_shop_offers_0123456789abcdef'
export const REGISTRATION_SECRET = 'shop-offers-http-test-secret-0123456789abcdef'
const PASSWORD = 'ShopOffersHttpCheck1!'
const SERVER_READY_TIMEOUT_MS = 60_000

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function getFreePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') { srv.close(() => reject(new Error('No free port'))); return }
      const { port } = addr
      srv.close(() => resolvePromise(port))
    })
  })
}

async function retryRm(path: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt++) {
    try { await rm(path, { recursive: true, force: true }); return } catch { /* retry */ }
    await sleep(300)
  }
}

export type IsolatedServerRoot = { serverDir: string; databaseFile: string; cleanup: () => Promise<void> }

export async function makeIsolatedServerRoot(): Promise<IsolatedServerRoot> {
  const serverSrc = resolve(
    process.argv.slice(2).find((a) => a.startsWith('--server-root='))?.slice('--server-root='.length) ?? process.cwd(),
  )
  const tmp = await mkdtemp(join(tmpdir(), 'belot-shop-offers-http-'))
  const serverDir = join(tmp, 'server')
  await mkdir(serverDir, { recursive: true })
  await cp(join(serverSrc, 'src'), join(serverDir, 'src'), { recursive: true, preserveTimestamps: true })
  if (existsSync(join(serverSrc, 'dist'))) {
    await cp(join(serverSrc, 'dist'), join(serverDir, 'dist'), { recursive: true, preserveTimestamps: true })
  }
  await mkdir(join(serverDir, 'database', 'data'), { recursive: true })
  await cp(join(serverSrc, 'database', 'migrations'), join(serverDir, 'database', 'migrations'), { recursive: true, preserveTimestamps: true })
  await cp(join(serverSrc, 'package.json'), join(serverDir, 'package.json'), { preserveTimestamps: true })
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(join(serverSrc, 'node_modules'), join(serverDir, 'node_modules'), linkType)
  await symlink(join(serverSrc, '..', 'node_modules'), join(tmp, 'node_modules'), linkType)
  return { serverDir, databaseFile: join(serverDir, 'database', 'data', 'belot-v2.sqlite'), cleanup: () => retryRm(tmp) }
}

export type RunningServer = {
  child: ChildProcessByStdio<null, Readable, Readable>
  port: number
  output(): string
  stop(): Promise<void>
}

/** env: допълнителни/презаписващи променливи (напр. SHOP_PROMOTIONS_ENABLED). */
export async function startShopServer(root: IsolatedServerRoot, env: Record<string, string>): Promise<RunningServer> {
  // env.PORT (напр. 3001 за истинския клиент, който търси API на localhost:3001) има предимство пред случаен порт.
  const port = env.PORT !== undefined ? Number(env.PORT) : await getFreePort()
  const chunks: string[] = []
  const child = spawn(process.execPath, [join('node_modules', 'tsx', 'dist', 'cli.mjs'), join('src', 'index.ts')], {
    cwd: root.serverDir,
    env: {
      ...process.env,
      PORT: String(port),
      BELOT_GAME_WORKER_TICK_MODE: 'worker-candidate',
      BELOT_GAME_WORKER_COUNT: '1',
      PASSWORD_RESET_RATE_LIMIT_SECRET: REGISTRATION_SECRET,
      CLIENT_ORIGIN: 'http://localhost:5173',
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (c: string) => chunks.push(c))
  child.stderr.on('data', (c: string) => chunks.push(c))
  const server: RunningServer = {
    child,
    port,
    output: () => chunks.join(''),
    stop: async () => {
      if (child.exitCode !== null) return
      child.kill('SIGTERM')
      await new Promise<void>((r) => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); r() }, 10_000)
        child.once('exit', () => { clearTimeout(timer); r() })
      })
    },
  }
  const deadline = Date.now() + SERVER_READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`)
      const h = (await r.json()) as { ok?: boolean; gameWorkerLifecycle?: { state?: string } | null }
      if (r.status === 200 && h.ok === true && h.gameWorkerLifecycle?.state === 'ready') return server
    } catch { /* още не е готов */ }
    if (child.exitCode !== null) break
    await sleep(200)
  }
  const tail = server.output().slice(-3000)
  await server.stop()
  throw new Error(`Сървърът не стана готов.\n${tail}`)
}

export type HttpResult = { status: number; body: Record<string, any> }

export async function httpJson(
  port: number,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown } = {},
): Promise<HttpResult> {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    // Connection: close — без реупотреба на keep-alive сокет (сървърът го затваря след 5 s, а брутфорсът
    // на кода за потвърждение държи теста зает по-дълго → иначе спорадичен ECONNRESET).
    headers: { 'Content-Type': 'application/json', Connection: 'close', ...(options.cookie ? { Cookie: options.cookie } : {}) },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  })
  let body: Record<string, any> = {}
  try {
    body = (await response.json()) as Record<string, any>
  } catch {
    // без тяло / не-JSON
  }
  return { status: response.status, body }
}

function bruteForceVerificationCode(databaseFilePath: string, pendingRegistrationId: string): string {
  const db = new DatabaseSync(databaseFilePath, { open: true })
  const row = db.prepare('SELECT code_hash FROM pending_registrations WHERE pending_registration_id = ?').get(pendingRegistrationId) as { code_hash: string } | undefined
  db.close()
  if (!row) throw new Error(`pending_registrations ред липсва: ${pendingRegistrationId}`)
  for (let candidate = 0; candidate < 1_000_000; candidate++) {
    const code = candidate.toString().padStart(6, '0')
    if (verifyVerificationCode(code, REGISTRATION_SECRET, row.code_hash)) return code
  }
  throw new Error('Не успях да намеря кода за потвърждение.')
}

export type TestUser = { cookie: string; email: string; profileId: string }

export async function registerUser(port: number, databaseFile: string, suffix: string): Promise<TestUser> {
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const email = `shop-offers-${suffix}-${runId}@example.test`.toLowerCase()
  const reg = await httpJson(port, 'POST', '/api/auth/register', {
    body: { email, password: PASSWORD, displayName: `Offers${suffix}`, gender: 'male', visitorId: randomUUID() },
  })
  const pendingRegistrationId = reg.body.pendingRegistrationId as string | undefined
  if (!pendingRegistrationId) throw new Error(`Регистрацията се провали за ${suffix}: ${JSON.stringify(reg.body)}`)
  const code = bruteForceVerificationCode(databaseFile, pendingRegistrationId)
  const response = await fetch(`http://127.0.0.1:${port}/api/auth/verify-registration-email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Connection: 'close' },
    body: JSON.stringify({ pendingRegistrationId, code, rememberMe: true }),
  })
  const h = response.headers as Headers & { getSetCookie?: () => string[] }
  const cookie = (h.getSetCookie?.()[0] ?? response.headers.get('set-cookie'))?.split(';')[0]
  if (response.status !== 200 || !cookie) {
    throw new Error(`verify-registration-email се провали за ${suffix}: ${response.status} ${JSON.stringify(await response.json().catch(() => ({})))}`)
  }
  const db = new DatabaseSync(databaseFile, { open: true })
  db.exec('PRAGMA busy_timeout = 5000;')
  const profile = db.prepare('SELECT p.profile_id AS id FROM profiles p JOIN accounts a ON a.account_id = p.account_id WHERE a.email = ?').get(email) as { id: string } | undefined
  db.close()
  if (!profile) throw new Error(`профил за ${email} не е намерен`)
  return { cookie, email, profileId: profile.id }
}

const signer = new Stripe('sk_test_dummy_signer_no_network')

export type WebhookOptions = { badSignature?: boolean; unsigned?: boolean; eventId?: string; type?: string }

/** Подписано (или умишлено неправилно подписано) webhook събитие към сървъра. */
export async function postWebhookEvent(port: number, object: Record<string, unknown>, options: WebhookOptions = {}): Promise<number> {
  const payload = JSON.stringify({
    id: options.eventId ?? `evt_${Math.random().toString(36).slice(2)}`,
    object: 'event',
    type: options.type ?? 'checkout.session.completed',
    data: { object: { object: 'checkout.session', ...object } },
  })
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Connection: 'close' }
  if (options.unsigned !== true) {
    headers['Stripe-Signature'] = signer.webhooks.generateTestHeaderString({
      payload,
      secret: options.badSignature ? 'whsec_wrong_secret_value_000000000000' : WEBHOOK_SECRET,
    })
  }
  const response = await fetch(`http://127.0.0.1:${port}/api/stripe/webhook`, { method: 'POST', headers, body: payload })
  await response.text()
  return response.status
}

/** Данните на checkout сесията от mock-а във вида, в който ги изпраща Stripe при „платена“. */
export function paidSessionPayload(session: MockCheckoutSession, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: session.id,
    status: 'complete',
    payment_status: 'paid',
    mode: session.mode,
    amount_total: session.amount_total,
    currency: session.currency,
    metadata: session.metadata,
    payment_intent: null,
    ...overrides,
  }
}
