/**
 * checkPasswordScryptQueueLimit.ts — Етап 4 (корекция): опашката на асинхронния
 * scrypt е ограничена до 32 чакащи (паралелизъм 2). При препълване:
 * контролирана грешка за временно претоварване, която НЕ е грешна парола
 * (не записва неуспех във входа), не оставя in-flight резервации и не променя
 * нищо в базата.
 *
 *  [Q1] helper: 2 активни + 32 чакащи се приемат, 35-ата получава
 *       PasswordHashOverloadedError; слотовете и опашката се изпразват
 *  [Q2] authStore: loginAsync/registerAsync/changePasswordAsync при пълна опашка —
 *       грешка без записан неуспех, без pending ред, без смяна на парола;
 *       броячите не текат (след това точно 10 неуспеха до лимита)
 *  [Q3] HTTP слой: четирите обработчика ползват runPasswordHashOperation -> 503
 *
 * Пускане: cd server && npx tsx scripts/checkPasswordScryptQueueLimit.ts
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createAuthStore, type AuthStore } from '../src/db/authStore.js'
import { createPlayerProgressStore } from '../src/db/playerProgressStore.js'
import {
  createPasswordHash,
  getPasswordScryptStats,
  PasswordHashOverloadedError,
  SCRYPT_MAX_QUEUE,
  verifyPasswordAsync,
} from '../src/db/authHelpers.js'

const migrationsDir = resolve(import.meta.dirname, '../database/migrations')
const SECRET = 'scrypt-queue-test-secret-0123456789abcdef'
const PASSWORD = 'Pass-Queue-123'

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

console.log('\ncheckPasswordScryptQueueLimit\n')

/** Пълни слотовете (2) и опашката (32) с фонови проверки; връща обещанията им. */
function saturate(hash: string): Array<Promise<boolean>> {
  const stats = getPasswordScryptStats()
  return Array.from({ length: stats.concurrency + SCRYPT_MAX_QUEUE }, () => verifyPasswordAsync(PASSWORD, hash))
}

async function rejectsOverloaded(promise: Promise<unknown>): Promise<boolean> {
  try {
    await promise
    return false
  } catch (error) {
    return error instanceof PasswordHashOverloadedError
  }
}

await check('[Q1] 2 активни + 32 чакащи се приемат; 35-ата -> PasswordHashOverloadedError; всичко се изпразва', async () => {
  assert(SCRYPT_MAX_QUEUE === 32 && getPasswordScryptStats().concurrency === 2, 'лимити: опашка 32, паралелизъм 2')
  const hash = createPasswordHash(PASSWORD)
  const background = saturate(hash)
  const stats = getPasswordScryptStats()
  assert(stats.active === 2 && stats.queued === 32, `заети слотове ${stats.active}, чакащи ${stats.queued}`)
  assert(await rejectsOverloaded(verifyPasswordAsync(PASSWORD, hash)), '35-ата проверка получава контролирана грешка')
  assert(getPasswordScryptStats().queued === 32, 'отхвърлената не е влязла в опашката')
  const results = await Promise.all(background)
  assert(results.every(Boolean), 'всички приети проверки завършват с верен резултат')
  const after = getPasswordScryptStats()
  assert(after.active === 0 && after.queued === 0, 'слотовете и опашката са празни')
  assert(await verifyPasswordAsync(PASSWORD, hash), 'след изпразване новите проверки минават')
})

type Env = { dir: string; authStore: AuthStore; raw: DatabaseSync; closers: Array<() => void> }

async function createEnv(): Promise<Env> {
  const dir = await mkdtemp(join(tmpdir(), 'belot-scrypt-queue-'))
  const dbPath = join(dir, 'auth.sqlite')
  const migrationDb = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
  migrationDb.exec('PRAGMA foreign_keys = ON;')
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort()) {
    migrationDb.exec(await readFile(join(migrationsDir, file), 'utf8'))
  }
  migrationDb.close()
  const progressStore = await createPlayerProgressStore(dbPath)
  const authStore = await createAuthStore(dbPath, progressStore, { registrationVerificationCodeSecret: SECRET })
  return { dir, authStore, raw: new DatabaseSync(dbPath, { open: true }), closers: [() => authStore.close(), () => (progressStore as { close?: () => void }).close?.()] }
}
async function disposeEnv(env: Env): Promise<void> {
  env.raw.close()
  for (const close of env.closers) { try { close() } catch { /* вече затворено */ } }
  await rm(env.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined)
}

await check('[Q2] при пълна опашка: грешка без неуспех във входа, без pending ред, без смяна на парола, без течащи броячи', async () => {
  const env = await createEnv()
  try {
    const email = 'queue-a@example.test'
    const pending = env.authStore.register({ email, password: PASSWORD, displayName: 'QueueA', gender: 'male', visitorId: randomUUID() })
    assert(pending.ok && pending.mode === 'email_code', 'регистрация')
    if (!pending.ok || pending.mode !== 'email_code') throw new Error('unreachable')
    const verified = env.authStore.verifyRegistrationEmail({ pendingRegistrationId: pending.pendingRegistrationId, code: pending.rawCode, rememberMe: true, ipAddress: null, userAgent: null })
    assert(verified.ok, 'потвърждение')
    const accountId = verified.ok ? verified.session.account.accountId : ''
    const failureEvents = (): number => (env.raw.prepare(`SELECT COUNT(*) AS n FROM registration_rate_limit_events WHERE scope IN ('login-failure-email','login-failure-ip')`).get() as { n: number }).n
    const pendingRows = (): number => (env.raw.prepare(`SELECT COUNT(*) AS n FROM pending_registrations`).get() as { n: number }).n
    const hashOf = (): string => (env.raw.prepare(`SELECT password_hash FROM accounts WHERE account_id = ?`).get(accountId) as { password_hash: string }).password_hash
    const hashBefore = hashOf()
    const pendingBefore = pendingRows()

    const hash = createPasswordHash(PASSWORD)
    const background = saturate(hash)
    assert(getPasswordScryptStats().queued === 32, 'опашката е пълна')

    // Вход (грешна парола -> НЕ се отчита като грешна парола).
    assert(await rejectsOverloaded(env.authStore.loginAsync({ email, password: 'wrong-password', rememberMe: true, ipAddress: '10.1.1.1' })), 'loginAsync: контролирана грешка')
    assert(failureEvents() === 0, 'не е записан неуспешен опит за вход')
    // Регистрация.
    assert(await rejectsOverloaded(env.authStore.registerAsync({ email: 'queue-b@example.test', password: PASSWORD, displayName: 'QueueB', gender: 'male', visitorId: randomUUID() })), 'registerAsync: контролирана грешка')
    assert(pendingRows() === pendingBefore, 'не е създаден pending ред')
    // Смяна на парола и потвърждение с парола.
    assert(await rejectsOverloaded(env.authStore.changePasswordAsync({ accountId, currentPassword: PASSWORD, newPassword: 'New-Pass-456' })), 'changePasswordAsync: контролирана грешка')
    assert(hashOf() === hashBefore, 'паролата не е променена')
    assert(await rejectsOverloaded(env.authStore.verifyAccountPasswordAsync(accountId, PASSWORD)), 'verifyAccountPasswordAsync: контролирана грешка')

    await Promise.all(background)
    assert(getPasswordScryptStats().active === 0 && getPasswordScryptStats().queued === 0, 'празна опашка след края')

    // Резервациите (in-flight) не текат: лимитът остава точно 10 неуспеха на имейл.
    const attempts: Array<{ ok: boolean; code?: string }> = []
    for (let i = 0; i < 11; i += 1) {
      const result = await env.authStore.loginAsync({ email, password: 'wrong-password', rememberMe: true, ipAddress: '10.1.1.1' })
      attempts.push({ ok: result.ok, code: 'code' in result ? result.code : undefined })
    }
    assert(attempts.slice(0, 10).every((a) => !a.ok && a.code === undefined), 'първите 10 неуспеха са обикновени грешки (резервациите не са изтекли)')
    assert(attempts[10]!.code === 'LOGIN_RATE_LIMITED', 'едва 11-ият е ограничен')
    assert(failureEvents() >= 10, 'истинските неуспехи се записват както преди')
    const stillValid = await env.authStore.verifyAccountPasswordAsync(accountId, PASSWORD)
    assert(stillValid, 'паролата е непроменена и работи')
  } finally {
    await disposeEnv(env)
  }
})

await check('[Q3] HTTP: четирите обработчика ползват runPasswordHashOperation (503 TEMPORARILY_OVERLOADED, не 401)', async () => {
  const index = await readFile(resolve(import.meta.dirname, '../src/index.ts'), 'utf8')
  for (const call of ['authStore.registerAsync(', 'authStore.loginAsync(', 'authStore.changePasswordAsync(', 'authStore.verifyAccountPasswordAsync(']) {
    const at = index.indexOf(call)
    assert(at > 0, `липсва ${call}`)
    assert(index.slice(Math.max(0, at - 90), at).includes('runPasswordHashOperation('), `${call} е през runPasswordHashOperation`)
  }
  assert(index.includes("error instanceof PasswordHashOverloadedError") && index.includes("code: 'TEMPORARILY_OVERLOADED'"), 'контролиран отговор за претоварване')
  assert(/sendJsonResponse\(\s*res,\s*503,/.test(index), 'статус 503')
  assert(index.includes("'Retry-After': '2'"), 'Retry-After')
})

console.log(`\nРезултат: ${passed} PASS, ${failed} FAIL`)
if (failed > 0) process.exit(1)
