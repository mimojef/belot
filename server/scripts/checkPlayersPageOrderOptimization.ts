/**
 * checkPlayersPageOrderOptimization.ts — Етап 6: подредба на списъка с играчи.
 * САМО временна база; не пипа реални данни.
 *
 * Причина: shuffleBySeed изчисляваше хеша на двата елемента при ВСЯКО сравнение
 * в sort (~2·n·log n хеширания). Оптимизация: хешът се смята веднъж на елемент,
 * сортира се масив от индекси със същия стабилен sort.
 *
 * [E] Еднакъв резултат преди/след: сравнение с буквално копие на предишната
 *     реализация върху много входове (размери, seed-ове, admin/не-admin, собствен
 *     профил, онлайн, умишлено равни хешове).
 * [U] Актуалност: прясно отваряне отразява новия/скрития профил и смяната на
 *     онлайн статус; замразеният snapshot остава непроменен (досегашно поведение).
 * [B] Кратък сравнителен бенчмарк (10 хил. профила): преди / след.
 *
 * Пускане: cd server && npx tsx scripts/checkPlayersPageOrderOptimization.ts
 */

import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createPlayerProgressStore } from '../src/db/playerProgressStore.js'
import { createPlayersPageSnapshotStore } from '../src/db/playersPageSnapshotStore.js'
import {
  computePlayersPageOrder,
  generatePlayersPageSeed,
  type EligiblePlayerForOrdering,
} from '../src/db/computePlayersPageOrder.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`  PASS  ${label}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

// ── Предишната реализация (буквално копие, преди Етап 6) ───────────────────
function legacySeededSortHash(seed: string, profileId: string): number {
  let hash = 0x811c9dc5
  const str = `${seed}:${profileId}`
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}
function legacyShuffleBySeed<T extends EligiblePlayerForOrdering>(items: readonly T[], seed: string): T[] {
  return [...items].sort((a, b) => legacySeededSortHash(seed, a.profileId) - legacySeededSortHash(seed, b.profileId))
}
function legacyComputePlayersPageOrder(
  eligible: readonly EligiblePlayerForOrdering[],
  opts: { isAdmin: boolean; onlineProfileIds: ReadonlySet<string>; seed: string; ownProfileId?: string | null },
): string[] {
  if (!opts.isAdmin) {
    const humans = eligible.filter((p) => !p.isBot)
    const bots = eligible.filter((p) => p.isBot)
    return [
      ...legacyShuffleBySeed(humans, opts.seed).map((p) => p.profileId),
      ...legacyShuffleBySeed(bots, opts.seed).map((p) => p.profileId),
    ]
  }
  const ownProfileId = opts.ownProfileId ?? null
  const ownEntry = ownProfileId ? eligible.find((p) => p.profileId === ownProfileId && !p.isBot) : undefined
  const rest = ownEntry ? eligible.filter((p) => p.profileId !== ownProfileId) : eligible
  const onlineHumans = rest.filter((p) => !p.isBot && opts.onlineProfileIds.has(p.profileId))
  const offlineHumans = rest.filter((p) => !p.isBot && !opts.onlineProfileIds.has(p.profileId))
  const bots = rest.filter((p) => p.isBot)
  return [
    ...(ownEntry ? [ownEntry.profileId] : []),
    ...legacyShuffleBySeed(onlineHumans, opts.seed).map((p) => p.profileId),
    ...legacyShuffleBySeed(offlineHumans, opts.seed).map((p) => p.profileId),
    ...legacyShuffleBySeed(bots, opts.seed).map((p) => p.profileId),
  ]
}

function makeEligible(count: number): EligiblePlayerForOrdering[] {
  return Array.from({ length: count }, (_, i) => ({ profileId: randomUUID(), isBot: i % 12 === 0 }))
}

console.log('\ncheckPlayersPageOrderOptimization')
console.log('\n[E] Еднакъв резултат преди и след оптимизацията')

await check('[E1] Идентична подредба с предишната реализация: размери 0/1/2/10/500/5000, много seed-ове, admin и не-admin, собствен профил, онлайн', () => {
  const seeds = ['', 'a', 'fixed-seed-1', 'жж-юникод', ...Array.from({ length: 12 }, () => generatePlayersPageSeed())]
  let comparisons = 0
  for (const size of [0, 1, 2, 10, 500, 5000]) {
    const eligible = makeEligible(size)
    const online = new Set(eligible.filter((_, i) => i % 7 === 0).map((p) => p.profileId))
    const ownCandidates: Array<string | null> = [null, 'не-съществува', eligible[0]?.profileId ?? null, eligible[1]?.profileId ?? null, eligible[5]?.profileId ?? null]
    for (const seed of seeds) {
      for (const isAdmin of [false, true]) {
        for (const ownProfileId of isAdmin ? ownCandidates : [null]) {
          const expected = legacyComputePlayersPageOrder(eligible, { isAdmin, onlineProfileIds: online, seed, ownProfileId })
          const actual = computePlayersPageOrder(eligible, { isAdmin, onlineProfileIds: online, seed, ownProfileId })
          assert(JSON.stringify(actual) === JSON.stringify(expected), `различна подредба: size=${size} seed=${seed} admin=${isAdmin} own=${String(ownProfileId)}`)
          comparisons += 1
        }
      }
    }
  }
  assert(comparisons > 300, `проверени комбинации: ${comparisons}`)
})

await check('[E2] Равни хешове (дублирани profileId) — ред на равните елементи е същият (стабилен sort)', () => {
  const base = makeEligible(300)
  // Дублирани идентификатори с различен isBot/позиция -> еднакъв хеш (tie).
  const eligible: EligiblePlayerForOrdering[] = [...base, ...base.slice(0, 100).map((p) => ({ profileId: p.profileId, isBot: !p.isBot })), ...base.slice(0, 50)]
  for (const seed of ['t1', 't2', generatePlayersPageSeed()]) {
    for (const isAdmin of [false, true]) {
      const online = new Set(base.filter((_, i) => i % 3 === 0).map((p) => p.profileId))
      const opts = { isAdmin, onlineProfileIds: online, seed, ownProfileId: base[2]!.profileId }
      assert(JSON.stringify(computePlayersPageOrder(eligible, opts)) === JSON.stringify(legacyComputePlayersPageOrder(eligible, opts)), `tie ред: seed=${seed} admin=${isAdmin}`)
    }
  }
})

await check('[E3] Свойства: пълна пермутация; не-admin = хора, после ботове; admin = собствен, онлайн, офлайн, ботове; детерминирано за един seed', () => {
  const eligible = makeEligible(2000)
  const online = new Set(eligible.filter((_, i) => i % 5 === 0 && !eligible[i]!.isBot).map((p) => p.profileId))
  const own = eligible.find((p) => !p.isBot && !online.has(p.profileId))!.profileId
  const byId = new Map(eligible.map((p) => [p.profileId, p]))
  const seed = generatePlayersPageSeed()
  const user = computePlayersPageOrder(eligible, { isAdmin: false, onlineProfileIds: online, seed })
  assert(user.length === eligible.length && new Set(user).size === eligible.length, 'не-admin: пълна пермутация')
  const firstBot = user.findIndex((id) => byId.get(id)!.isBot)
  assert(user.slice(firstBot).every((id) => byId.get(id)!.isBot) && user.slice(0, firstBot).every((id) => !byId.get(id)!.isBot), 'не-admin: хора преди ботове')
  const admin = computePlayersPageOrder(eligible, { isAdmin: true, onlineProfileIds: online, seed, ownProfileId: own })
  assert(admin.length === eligible.length && new Set(admin).size === eligible.length, 'admin: пълна пермутация')
  assert(admin[0] === own, 'admin: собственият профил е първи')
  const rank = (id: string): number => (byId.get(id)!.isBot ? 3 : online.has(id) ? 1 : 2)
  for (let i = 2; i < admin.length; i += 1) assert(rank(admin[i - 1]!) <= rank(admin[i]!), 'admin: онлайн → офлайн → ботове')
  assert(JSON.stringify(admin) === JSON.stringify(computePlayersPageOrder(eligible, { isAdmin: true, onlineProfileIds: online, seed, ownProfileId: own })), 'детерминирано за един seed')
  assert(JSON.stringify(user) !== JSON.stringify(computePlayersPageOrder(eligible, { isAdmin: false, onlineProfileIds: online, seed: generatePlayersPageSeed() })), 'различен seed -> различна подредба')
})

console.log('\n[U] Актуалност при промяна на данните (реална база и store)')

const root = await mkdtemp(join(tmpdir(), 'belot-players-order-'))
await mkdir(join(root, 'database', 'migrations'), { recursive: true })
await mkdir(join(root, 'database', 'data'), { recursive: true })
for (const entry of await readdir(join(resolve('.'), 'database', 'migrations'), { withFileTypes: true })) {
  if (entry.isFile() && extname(entry.name).toLowerCase() === '.sql') {
    await cp(join(resolve('.'), 'database', 'migrations', entry.name), join(root, 'database', 'migrations', entry.name))
  }
}
const { databaseFilePath } = await ensureServerDatabaseReady({ serverRootOverride: root })
const { DatabaseSync } = await import('node:sqlite')
const raw = new DatabaseSync(databaseFilePath, { open: true })
raw.exec('PRAGMA foreign_keys = OFF;')
const store = await createPlayerProgressStore(databaseFilePath)

let seq = 0
function addProfile(kind: 'human' | 'bot'): string {
  seq += 1
  const id = randomUUID()
  raw.prepare(`INSERT INTO profiles (profile_id, account_id, profile_kind, display_name, normalized_display_name) VALUES (?, ?, ?, ?, ?);`)
    .run(id, kind === 'bot' ? null : randomUUID(), kind, `Играч${seq}`, `играч${seq}`)
  return id
}

try {
  const humans = Array.from({ length: 30 }, () => addProfile('human'))
  const bots = Array.from({ length: 5 }, () => addProfile('bot'))
  const viewer = humans[0]!
  const online = new Set<string>(humans.slice(1, 6))
  const snapshots = createPlayersPageSnapshotStore()

  const openFresh = (isAdmin: boolean) => {
    const order = computePlayersPageOrder(store.listEligibleProfileKinds(), { isAdmin, onlineProfileIds: online, seed: generatePlayersPageSeed(), ownProfileId: viewer })
    return { order, token: snapshots.create(order, isAdmin, viewer) }
  }

  const first = openFresh(true)
  await check('[U1] Прясно отваряне съдържа всички допустими профили (хора и ботове); admin: собственият първи', () => {
    assert(first.order.length === humans.length + bots.length, `брой ${first.order.length}`)
    assert(first.order[0] === viewer, 'собственият профил е първи')
  })

  const newcomer = addProfile('human')
  const removed = humans[10]!
  raw.prepare(`UPDATE profiles SET status = 'disabled' WHERE profile_id = ?;`).run(removed)
  const nowOnline = humans[20]!
  online.add(nowOnline)

  await check('[U2] След промяна на данните новото прясно отваряне отразява новия профил, скрития профил и онлайн статуса', () => {
    const second = openFresh(true)
    assert(second.order.includes(newcomer), 'новият профил е в списъка')
    assert(!second.order.includes(removed), 'деактивираният профил липсва')
    assert(second.order.length === humans.length + bots.length, 'брой: +1 нов, −1 деактивиран')
    const rest = second.order.slice(1)
    const lastOnline = rest.map((id, i) => (online.has(id) ? i : -1)).reduce((a, b) => Math.max(a, b), -1)
    const firstOffline = rest.findIndex((id) => !online.has(id))
    assert(rest.indexOf(nowOnline) <= lastOnline && lastOnline < firstOffline, 'профилът, станал онлайн, е в онлайн групата (преди офлайн)')
  })

  await check('[U3] Замразеният snapshot остава непроменен в рамките на сесията (досегашно поведение), а не-admin подредбата е хора → ботове', () => {
    const frozen = snapshots.get(first.token, true, viewer)
    assert(frozen !== null && JSON.stringify(frozen) === JSON.stringify(first.order), 'замразената подредба е същата')
    assert(snapshots.get(first.token, false, viewer) === null, 'snapshot за друг admin статус е невалиден')
    const user = openFresh(false).order
    const botIds = new Set(bots)
    const firstBot = user.findIndex((id) => botIds.has(id))
    assert(user.slice(firstBot).every((id) => botIds.has(id)), 'ботовете са накрая')
  })
} finally {
  store.close?.()
  raw.close()
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined)
}

console.log('\n[B] Сравнителен бенчмарк (10 000 допустими профила, медиана от 7)')

await check('[B1] Подредбата е поне 3× по-бърза от предишната реализация (admin и не-admin)', () => {
  const eligible = makeEligible(10000)
  const online = new Set(eligible.filter((_, i) => i % 40 === 0).map((p) => p.profileId))
  const own = eligible.find((p) => !p.isBot)!.profileId
  const median = (fn: () => unknown): number => {
    const times: number[] = []
    for (let i = 0; i < 7; i += 1) { const s = performance.now(); fn(); times.push(performance.now() - s) }
    times.sort((a, b) => a - b)
    return times[3]!
  }
  for (const isAdmin of [false, true]) {
    const seed = generatePlayersPageSeed()
    const opts = { isAdmin, onlineProfileIds: online, seed, ownProfileId: own }
    const before = median(() => legacyComputePlayersPageOrder(eligible, opts))
    const after = median(() => computePlayersPageOrder(eligible, opts))
    console.log(`        ${isAdmin ? 'admin    ' : 'не-admin '}преди ${before.toFixed(1)} ms  →  след ${after.toFixed(1)} ms  (${(before / after).toFixed(1)}×)`)
    assert(after * 3 <= before, `очаквано ≥3×: преди ${before.toFixed(1)} ms, след ${after.toFixed(1)} ms`)
  }
})

console.log(`\n${'═'.repeat(60)}`)
console.log(`Passed: ${passed}  Failed: ${failed}`)
process.exitCode = failed > 0 ? 1 : 0
