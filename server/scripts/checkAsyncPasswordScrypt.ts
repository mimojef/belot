/**
 * checkAsyncPasswordScrypt.ts — Етап 4: асинхронен scrypt при вход, регистрация
 * и смяна на парола (вместо scryptSync в главната нишка).
 *
 *  [P1] Съвместимост: формат, sync <-> async в двете посоки, повредени хешове
 *  [P2] Ограничен паралелизъм (не повече от 2 едновременни scrypt, опашка)
 *  [P3] Event loop: асинхронният не блокира; сравнение със синхронния (измерване)
 *  [P4] Регистрация -> вход (loginAsync), грешна парола, стар (sync) хеш, pending регистрация
 *  [P5] Rate limit при паралелни опити: не се заобикаля (10 неуспеха/имейл)
 *  [P6] Смяна на парола и потвърждение с парола (async)
 *
 * Изолирана temp SQLite база, реални миграции и реален authStore.
 * Пускане: cd server && npx tsx scripts/checkAsyncPasswordScrypt.ts
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID, scryptSync } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { createAuthStore, type AuthStore } from '../src/db/authStore.js'
import { createPlayerProgressStore } from '../src/db/playerProgressStore.js'
import {
  createPasswordHash,
  createPasswordHashAsync,
  getPasswordScryptStats,
  verifyPassword,
  verifyPasswordAsync,
} from '../src/db/authHelpers.js'

const migrationsDir = resolve(import.meta.dirname, '../database/migrations')
const SECRET = 'async-scrypt-test-secret-0123456789abcdef'
const PASSWORD = 'Pass-Async-123'

let passed = 0
let failed = 0
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`  PASS  ${label}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

console.log('\ncheckAsyncPasswordScrypt\n')

// ═══════════════════════════════════════════════════════════════════════
console.log('=== Хешове и паралелизъм ===')

await check('[P1] съвместимост: формат, sync <-> async, повредени хешове, стар формат', async () => {
  const asyncHash = await createPasswordHashAsync(PASSWORD)
  assert(/^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/.test(asyncHash), `формат: ${asyncHash.slice(0, 30)}`)
  assert(verifyPassword(PASSWORD, asyncHash), 'async хеш -> sync проверка')
  assert(await verifyPasswordAsync(PASSWORD, asyncHash), 'async хеш -> async проверка')
  assert(!verifyPassword('wrong-password', asyncHash) && !(await verifyPasswordAsync('wrong-password', asyncHash)), 'грешна парола се отказва и в двата')

  const syncHash = createPasswordHash(PASSWORD)
  assert(await verifyPasswordAsync(PASSWORD, syncHash), 'sync хеш -> async проверка')
  assert(!(await verifyPasswordAsync('wrong-password', syncHash)), 'sync хеш + грешна парола -> отказ')

  // „Стар“ хеш, изчислен директно със същите параметри (N=16384, r=8, p=1, 64 байта, солта като текст).
  const salt = 'ab'.repeat(16)
  const legacy = `scrypt:${salt}:${scryptSync(PASSWORD, salt, 64).toString('hex')}`
  assert(await verifyPasswordAsync(PASSWORD, legacy) && verifyPassword(PASSWORD, legacy), 'хеш по стария формат/параметри се приема')

  for (const broken of ['', 'plain', 'scrypt:onlytwo', 'bcrypt:aa:bb', 'scrypt::bb', 'scrypt:aa:', 'scrypt:aa:bb:cc']) {
    assert(!verifyPassword(PASSWORD, broken) && !(await verifyPasswordAsync(PASSWORD, broken)), `повреден хеш „${broken}“ се отказва`)
  }
  // Дължина: същият хеш с отрязан край не минава (timingSafeEqual пази равни дължини).
  assert(!(await verifyPasswordAsync(PASSWORD, asyncHash.slice(0, -2))), 'отрязан хеш се отказва')
})

await check('[P2] не повече от 2 едновременни scrypt; опашката се изпразва; всички завършват', async () => {
  const hash = createPasswordHash(PASSWORD)
  const before = getPasswordScryptStats()
  assert(before.concurrency === 2, `лимит на паралелизма: ${before.concurrency}`)
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => verifyPasswordAsync(i % 3 === 0 ? 'wrong' : PASSWORD, hash)))
  assert(results.filter(Boolean).length === 8, 'правилните резултати при 12 паралелни проверки')
  const after = getPasswordScryptStats()
  assert(after.maxObservedActive <= after.concurrency, `максимум едновременни: ${after.maxObservedActive}`)
  assert(after.active === 0 && after.queued === 0, 'след края няма заети слотове и чакащи')
})

await check('[P3] event loop: асинхронният scrypt не блокира; синхронният — да (измерване)', async () => {
  const hash = createPasswordHash(PASSWORD)
  const N = 12
  async function measure(work: () => Promise<void>): Promise<{ maxGapMs: number; totalMs: number }> {
    let last = performance.now()
    let maxGap = 0
    const timer = setInterval(() => {
      const now = performance.now()
      maxGap = Math.max(maxGap, now - last)
      last = now
    }, 2)
    await new Promise((resolveImmediate) => setImmediate(resolveImmediate))
    last = performance.now()
    const startedAt = performance.now()
    await work()
    const totalMs = performance.now() - startedAt
    clearInterval(timer)
    return { maxGapMs: maxGap, totalMs }
  }
  await verifyPasswordAsync(PASSWORD, hash) // загряване
  verifyPassword(PASSWORD, hash)
  // Като заявки: всяка проверка в собствен „tick“ (както в HTTP обработчик).
  const syncRun = await measure(async () => {
    for (let i = 0; i < N; i += 1) {
      verifyPassword(PASSWORD, hash)
      await new Promise((resolveImmediate) => setImmediate(resolveImmediate))
    }
  })
  const asyncRun = await measure(async () => {
    await Promise.all(Array.from({ length: N }, () => verifyPasswordAsync(PASSWORD, hash)))
  })
  console.log(`        sync : максимално закъснение на таймер ${syncRun.maxGapMs.toFixed(1)} ms, общо ${syncRun.totalMs.toFixed(0)} ms за ${N} проверки`)
  console.log(`        async: максимално закъснение на таймер ${asyncRun.maxGapMs.toFixed(1)} ms, общо ${asyncRun.totalMs.toFixed(0)} ms за ${N} проверки`)
  assert(syncRun.maxGapMs >= 20, `синхронният трябва да блокира измеримо (${syncRun.maxGapMs.toFixed(1)} ms)`)
  assert(asyncRun.maxGapMs < syncRun.maxGapMs / 2, `асинхронният е по-малко от половината от синхронното блокиране (${asyncRun.maxGapMs.toFixed(1)} vs ${syncRun.maxGapMs.toFixed(1)} ms)`)
  assert(asyncRun.maxGapMs < 50, `асинхронният не държи loop-а над 50 ms (${asyncRun.maxGapMs.toFixed(1)} ms)`)
})

// ═══════════════════════════════════════════════════════════════════════
console.log('\n=== authStore: регистрация, вход, rate limit, смяна на парола ===')

type TestEnv = { dir: string; dbPath: string; authStore: AuthStore; raw: DatabaseSync; closeStores: Array<() => void> }

// Windows държи файловете заключени, докато връзките не се затворят; rm е best-effort.
async function disposeEnv(env: TestEnv): Promise<void> {
  env.raw.close()
  for (const close of env.closeStores) { try { close() } catch { /* вече затворено */ } }
  await rm(env.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined)
}

async function createEnv(): Promise<TestEnv> {
  const dir = await mkdtemp(join(tmpdir(), 'belot-async-scrypt-'))
  const dbPath = join(dir, 'auth.sqlite')
  const migrationDb = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
  migrationDb.exec('PRAGMA foreign_keys = ON;')
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort()) {
    migrationDb.exec(await readFile(join(migrationsDir, file), 'utf8'))
  }
  migrationDb.close()
  const progressStore = await createPlayerProgressStore(dbPath)
  const authStore = await createAuthStore(dbPath, progressStore, { registrationVerificationCodeSecret: SECRET })
  return { dir, dbPath, authStore, raw: new DatabaseSync(dbPath, { open: true }), closeStores: [() => authStore.close(), () => (progressStore as { close?: () => void }).close?.()] }
}

async function registerVerified(authStore: AuthStore, suffix: string, mode: 'sync' | 'async'): Promise<string> {
  const email = `async-${suffix}@example.test`
  const input = { email, password: PASSWORD, displayName: `Async${suffix}`, gender: 'male' as const, visitorId: randomUUID() }
  const pending = mode === 'async' ? await authStore.registerAsync(input) : authStore.register(input)
  assert(pending.ok, `register(${suffix}) failed: ${pending.ok ? '' : pending.message}`)
  if (!pending.ok || pending.mode !== 'email_code') throw new Error('очакван email_code режим')
  const verified = authStore.verifyRegistrationEmail({
    pendingRegistrationId: pending.pendingRegistrationId, code: pending.rawCode, rememberMe: true, ipAddress: null, userAgent: null,
  })
  assert(verified.ok, `verify(${suffix}) failed`)
  return email
}

await check('[P4] регистрация (async и стара sync) -> вход с loginAsync; грешна парола; pending регистрация', async () => {
  const env = await createEnv()
  try {
    const asyncEmail = await registerVerified(env.authStore, 'a', 'async')
    const syncEmail = await registerVerified(env.authStore, 's', 'sync')

    const ok = await env.authStore.loginAsync({ email: asyncEmail, password: PASSWORD, rememberMe: true, ipAddress: '10.0.0.1' })
    assert(ok.ok === true && 'sessionToken' in ok && ok.sessionToken.length > 20, 'вход със съществуваща парола (async регистрация)')
    assert(env.authStore.getSession(ok.ok ? ok.sessionToken : null) !== null, 'сесията е валидна')
    const legacy = await env.authStore.loginAsync({ email: syncEmail, password: PASSWORD, rememberMe: false, ipAddress: '10.0.0.2' })
    assert(legacy.ok === true, 'вход със съществуваща парола, хеширана със sync (стар хеш)')
    const syncLogin = env.authStore.login({ email: asyncEmail, password: PASSWORD, rememberMe: true, ipAddress: '10.0.0.3' })
    assert(syncLogin.ok === true, 'синхронният login продължава да работи с async-хеширана парола')

    const wrong = await env.authStore.loginAsync({ email: asyncEmail, password: 'wrong-password', rememberMe: true, ipAddress: '10.0.0.4' })
    assert(wrong.ok === false && 'message' in wrong && wrong.message === 'Грешен email или парола.', 'грешна парола -> отказ')
    const unknown = await env.authStore.loginAsync({ email: 'nobody@example.test', password: PASSWORD, rememberMe: true, ipAddress: '10.0.0.5' })
    assert(unknown.ok === false && 'message' in unknown && unknown.message === 'Грешен email или парола.', 'несъществуващ имейл -> същото съобщение')

    const row = env.raw.prepare(`SELECT password_hash FROM accounts WHERE email = ?`).get(asyncEmail) as { password_hash: string }
    assert(/^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/.test(row.password_hash), 'в базата е същият формат на хеша')

    // Pending (непотвърдена) регистрация: правилна парола -> искане за потвърждение; грешна -> обща грешка.
    const pending = await env.authStore.registerAsync({ email: 'async-pending@example.test', password: PASSWORD, displayName: 'AsyncPending', gender: 'male', visitorId: randomUUID() })
    assert(pending.ok, 'pending регистрация')
    const needsCode = await env.authStore.loginAsync({ email: 'async-pending@example.test', password: PASSWORD, rememberMe: true, ipAddress: '10.0.0.6' })
    assert(needsCode.ok === false && 'code' in needsCode && needsCode.code === 'EMAIL_VERIFICATION_REQUIRED', 'pending + вярна парола -> EMAIL_VERIFICATION_REQUIRED')
    const pendingWrong = await env.authStore.loginAsync({ email: 'async-pending@example.test', password: 'nope-nope', rememberMe: true, ipAddress: '10.0.0.7' })
    assert(pendingWrong.ok === false && !('code' in pendingWrong), 'pending + грешна парола -> обща грешка (без разкриване)')
  } finally {
    await disposeEnv(env)
  }
})

await check('[P5] rate limit при паралелни опити не се заобикаля (10 неуспеха/имейл)', async () => {
  const env = await createEnv()
  try {
    const email = await registerVerified(env.authStore, 'rl', 'async')
    const attempts = await Promise.all(Array.from({ length: 25 }, () =>
      env.authStore.loginAsync({ email, password: 'wrong-password', rememberMe: true, ipAddress: '10.9.9.9' })))
    const limited = attempts.filter((r) => !r.ok && 'code' in r && r.code === 'LOGIN_RATE_LIMITED').length
    const invalid = attempts.filter((r) => !r.ok && !('code' in r)).length
    assert(invalid === 10 && limited === 15, `10 проверени неуспеха и 15 ограничени (получено ${invalid}/${limited})`)
    const recorded = (env.raw.prepare(`SELECT COUNT(*) AS n FROM registration_rate_limit_events WHERE scope = 'login-failure-email'`).get() as { n: number }).n
    assert(recorded === 10, `записани неуспехи: ${recorded}`)
    const correctWhileLimited = await env.authStore.loginAsync({ email, password: PASSWORD, rememberMe: true, ipAddress: '10.9.9.9' })
    assert(correctWhileLimited.ok === false && 'code' in correctWhileLimited && correctWhileLimited.code === 'LOGIN_RATE_LIMITED', 'лимитът важи и за вярна парола, както досега')
    // Резервациите се освобождават: друг имейл/IP не е засегнат.
    const other = await registerVerified(env.authStore, 'rl2', 'async')
    const fine = await env.authStore.loginAsync({ email: other, password: PASSWORD, rememberMe: true, ipAddress: '10.8.8.8' })
    assert(fine.ok === true, 'други имейл/IP не са блокирани')
  } finally {
    await disposeEnv(env)
  }
})

await check('[P6] смяна на парола и потвърждение с парола (async)', async () => {
  const env = await createEnv()
  try {
    const email = await registerVerified(env.authStore, 'cp', 'async')
    const login = await env.authStore.loginAsync({ email, password: PASSWORD, rememberMe: true, ipAddress: null })
    assert(login.ok && login.session.account.accountId.length > 0, 'вход')
    const accountId = login.ok ? login.session.account.accountId : ''

    assert(await env.authStore.verifyAccountPasswordAsync(accountId, PASSWORD), 'потвърждение с вярна парола')
    assert(!(await env.authStore.verifyAccountPasswordAsync(accountId, 'wrong-password')), 'потвърждение с грешна парола')
    assert(!(await env.authStore.verifyAccountPasswordAsync(accountId, '')), 'празна парола се отказва')

    const badCurrent = await env.authStore.changePasswordAsync({ accountId, currentPassword: 'wrong-password', newPassword: 'New-Pass-456' })
    assert(!badCurrent.ok && badCurrent.message === 'Грешна текуща парола.', 'грешна текуща парола')
    const tooShort = await env.authStore.changePasswordAsync({ accountId, currentPassword: PASSWORD, newPassword: 'abc' })
    assert(!tooShort.ok && tooShort.message.includes('поне 6'), 'къса нова парола')
    const changed = await env.authStore.changePasswordAsync({ accountId, currentPassword: PASSWORD, newPassword: 'New-Pass-456' })
    assert(changed.ok === true, 'смяна на парола')
    const oldRefused = await env.authStore.loginAsync({ email, password: PASSWORD, rememberMe: true, ipAddress: null })
    const newWorks = await env.authStore.loginAsync({ email, password: 'New-Pass-456', rememberMe: true, ipAddress: null })
    assert(oldRefused.ok === false && newWorks.ok === true, 'старата не влиза, новата влиза')
    assert(env.authStore.login({ email, password: 'New-Pass-456', rememberMe: true, ipAddress: null }).ok === true, 'синхронният login приема новия хеш')
  } finally {
    await disposeEnv(env)
  }
})

console.log(`\nРезултат: ${passed} PASS, ${failed} FAIL`)
if (failed > 0) process.exit(1)
