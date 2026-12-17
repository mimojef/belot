// Общи помощници за проверките на „Празнични оферти“ (не е самостоятелна проверка).
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import type { ShopCatalogProduct } from '../src/shopPromotions/shopPricing.js'

export function createTestRunner(title: string) {
  let passed = 0
  let failed = 0
  console.log(`\n${title}`)

  return {
    assert(condition: boolean, message: string): void {
      if (!condition) throw new Error(message)
    },
    assertEqual<T>(actual: T, expected: T, message: string): void {
      const a = JSON.stringify(actual)
      const e = JSON.stringify(expected)
      if (a !== e) throw new Error(`${message} (очаквано ${e}, получено ${a})`)
    },
    async check(label: string, fn: () => Promise<void> | void): Promise<void> {
      try {
        await fn()
        passed += 1
        console.log(`  PASS  ${label}`)
      } catch (error) {
        failed += 1
        console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
    async expectThrows(fn: () => unknown, fragment: string, message: string): Promise<void> {
      try {
        await fn()
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        if (!text.includes(fragment)) throw new Error(`${message}: грешката не съдържа "${fragment}": ${text}`)
        return
      }
      throw new Error(`${message}: очакваше се грешка "${fragment}"`)
    },
    finish(): void {
      console.log(`\nРезултат: ${passed} успешни, ${failed} неуспешни`)
      if (failed > 0) process.exit(1)
    },
  }
}

const serverRoot = resolve(
  process.argv.slice(2).find((arg) => arg.startsWith('--server-root='))?.slice('--server-root='.length) ?? process.cwd(),
)

export async function createTempDatabase(): Promise<{ databaseFilePath: string; cleanup: () => Promise<void> }> {
  const sourceMigrations = join(serverRoot, 'database', 'migrations')
  const root = await mkdtemp(join(tmpdir(), 'belot-shop-promotions-'))
  const migrations = join(root, 'database', 'migrations')
  await mkdir(migrations, { recursive: true })
  await mkdir(join(root, 'database', 'data'), { recursive: true })
  const names = (await readdir(sourceMigrations, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === '.sql')
    .map((entry) => entry.name)
  for (const name of names) await cp(join(sourceMigrations, name), join(migrations, name))
  const result = await ensureServerDatabaseReady({ serverRootOverride: root })
  return {
    databaseFilePath: result.databaseFilePath,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** Управляем часовник: now() връща текущата стойност, advance() я мести. */
export function createClock(startIso: string) {
  let current = Date.parse(startIso)
  return {
    now: (): Date => new Date(current),
    set(iso: string): void {
      current = Date.parse(iso)
    },
    advanceMs(ms: number): void {
      current += ms
    },
    iso: (): string => new Date(current).toISOString(),
  }
}

export const TEST_CATALOG: ShopCatalogProduct[] = [
  { category: 'coins', productId: 'coin-a', title: 'Малък', regularPriceCents: 499, currency: 'EUR', coinsAmount: 500_000, vipDays: 0 },
  { category: 'coins', productId: 'coin-b', title: 'Среден', regularPriceCents: 999, currency: 'EUR', coinsAmount: 1_100_000, vipDays: 0 },
  { category: 'coins', productId: 'coin-c', title: 'Голям', regularPriceCents: 5999, currency: 'EUR', coinsAmount: 7_000_000, vipDays: 0 },
  { category: 'vip', productId: 'vip_30', title: 'VIP 30 дни', regularPriceCents: 789, currency: 'EUR', coinsAmount: 0, vipDays: 30 },
  { category: 'vip', productId: 'vip_180', title: 'VIP 180 дни', regularPriceCents: 3989, currency: 'EUR', coinsAmount: 0, vipDays: 180 },
  { category: 'vip', productId: 'vip_365', title: 'VIP 365 дни', regularPriceCents: 6989, currency: 'EUR', coinsAmount: 0, vipDays: 365 },
  { category: 'bundle', productId: 'bundle-a', title: 'Старт пакет', regularPriceCents: 1999, currency: 'EUR', coinsAmount: 2_000_000, vipDays: 30 },
  { category: 'bundle', productId: 'bundle-tiny', title: 'Миниатюрен', regularPriceCents: 60, currency: 'EUR', coinsAmount: 1000, vipDays: 1 },
]
