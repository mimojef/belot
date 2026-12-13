/**
 * checkBelotHandJournalNightMaintenance.ts — Етап 3: тежката поддръжка на
 * belot hand журнала е нощем (03:00–06:00 BG), на малки порции с реални паузи,
 * извън backup прозореца; аварийната защита през деня остава.
 *
 *  [S1] Разписание: нощен прозорец (зимно/лятно време), backup :40–:46, режим
 *  [S2] Записване и извличане на раздавания (store + loader от активна база и архив)
 *  [S3] Лека поддръжка (ден) не архивира и не губи нищо; пълна (нощ) архивира без загуба
 *  [S4] Порции от 500 реда / 256 страници с реални паузи; същият резултат като без паузи
 *  [S5] Backup прозорец: планираната поддръжка го изчаква, аварийната — не
 *  [S6] Аварийна защита: 95–98% през деня се отлага; ≥98% и 100% — веднага; нощем — пълна
 *  [S7] Source review: слот :05, първото изпълнение следва същото правило
 *
 * Пускане: cd server && npx tsx scripts/checkBelotHandJournalNightMaintenance.ts
 */

import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createBelotHandJournal } from '../src/diagnostics/belotHandJournal/createBelotHandJournal.js'
import { loadBelotHandJournalEvents } from '../src/diagnostics/belotHandJournal/loadBelotHandJournalEvents.js'
import {
  BACKUP_WINDOW_END_MINUTE,
  BACKUP_WINDOW_START_MINUTE,
  MAINTENANCE_SLOT_OFFSET_MS,
  isInBackupWindow,
  isInMaintenanceNightWindow,
  resolveScheduledMaintenanceMode,
} from '../src/diagnostics/belotHandJournal/belotHandJournalSchedule.js'
import {
  DEFAULT_BELOT_HAND_JOURNAL_PACING,
  measureBelotHandJournalStorage,
  runBelotHandJournalMaintenance,
  type BelotHandJournalStorageConfig,
} from '../src/diagnostics/belotHandJournal/runBelotHandJournalMaintenance.js'
import {
  createBelotHandJournalStore,
  getBelotHandJournalArchiveDirectory,
  type BelotHandJournalStore,
} from '../src/diagnostics/belotHandJournal/belotHandJournalStore.js'
import { buildBenchEvent } from './belotHandJournalBenchFixtures.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`  ok ${label}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

console.log('\n═══ checkBelotHandJournalNightMaintenance ═══')

const DAY = 24 * 3600 * 1000
const GB = 1024 * 1024 * 1024
// Неделя 13.12.2026, 12:00 UTC = 14:00 BG (зимно време, UTC+2) — „ден“.
const DAY_NOW = Date.UTC(2026, 11, 13, 12, 0, 0)
// 13.12.2026 01:30 UTC = 03:30 BG — „нощ“, минута :30 е извън backup-а.
const NIGHT_NOW = Date.UTC(2026, 11, 13, 1, 30, 0)
const ROWS_PER_DAY = 2500

function config(overrides: Partial<BelotHandJournalStorageConfig> = {}): BelotHandJournalStorageConfig {
  return {
    activeDays: 7, maxAgeDays: 30, zstdLevel: 6, maxTotalBytes: 1.5 * GB, warnRatio: 0.8,
    startCleanupRatio: 0.95, targetRatio: 0.9, emergencyRatio: 0.98, minFreeDiskBytes: 1024 * 1024, ...overrides,
  }
}
const FREE_OK = async () => ({ freeBytes: 100 * GB })

async function seededStore(dayOffsets: number[], rows = ROWS_PER_DAY): Promise<{ dir: string; store: BelotHandJournalStore; ids: Map<number, number[]> }> {
  const dir = await mkdtemp(join(tmpdir(), 'bhj-night-'))
  const store = await createBelotHandJournalStore({ directory: dir })
  const ids = new Map<number, number[]>()
  for (const offset of dayOffsets) {
    const dayStart = Date.UTC(2026, 11, 13 - offset, 8, 0, 0)
    const batch = Array.from({ length: rows }, (_, i) => buildBenchEvent(dayStart + i * 1000, `room-${offset}-${i % 50}`, `match-${offset}-${i % 50}`, i))
    for (let i = 0; i < batch.length; i += 500) store.insertEvents(batch.slice(i, i + 500))
    const stats = store.getDayStats(new Date(dayStart).toISOString().slice(0, 10))!
    ids.set(offset, [stats.minId, stats.maxId])
  }
  return { dir, store, ids }
}

// Без собствените събития на журнала за състоянието на хранилището (journal_storage).
const countAllRows = (store: BelotHandJournalStore): number =>
  store.queryEvents({ limit: 1_000_000 }).filter((event) => event.eventType !== 'journal_storage').length
const archiveFiles = async (dir: string): Promise<string[]> => readdir(getBelotHandJournalArchiveDirectory(dir)).catch(() => [])
const dayOf = (offset: number): string => new Date(Date.UTC(2026, 11, 13 - offset, 8, 0, 0)).toISOString().slice(0, 10)

// ═══════════════════════════════════════════════════════════════════════
console.log('=== Разписание ===')

await check('[S1] нощен прозорец 03:00–06:00 BG (зимно и лятно), backup :40–:46, режим', () => {
  // Зима (UTC+2): 03:00 BG = 01:00 UTC; 06:00 BG = 04:00 UTC (изключително).
  assert(!isInMaintenanceNightWindow(Date.UTC(2026, 11, 13, 0, 59, 59)), '02:59:59 BG не е нощ')
  assert(isInMaintenanceNightWindow(Date.UTC(2026, 11, 13, 1, 0, 0)), '03:00 BG е нощ')
  assert(isInMaintenanceNightWindow(Date.UTC(2026, 11, 13, 3, 59, 59)), '05:59:59 BG е нощ')
  assert(!isInMaintenanceNightWindow(Date.UTC(2026, 11, 13, 4, 0, 0)), '06:00 BG не е нощ')
  // Лято (UTC+3): 03:00 BG = 00:00 UTC; 06:00 BG = 03:00 UTC.
  assert(isInMaintenanceNightWindow(Date.UTC(2026, 6, 1, 0, 0, 0)), '03:00 BG (лятно) е нощ')
  assert(!isInMaintenanceNightWindow(Date.UTC(2026, 5, 30, 23, 59, 59)), '02:59:59 BG (лятно) не е нощ')
  assert(!isInMaintenanceNightWindow(Date.UTC(2026, 6, 1, 3, 0, 0)), '06:00 BG (лятно) не е нощ')
  for (let minute = 0; minute < 60; minute += 1) {
    const inWindow = isInBackupWindow(Date.UTC(2026, 11, 13, 5, minute, 0))
    assert(inWindow === (minute >= BACKUP_WINDOW_START_MINUTE && minute < BACKUP_WINDOW_END_MINUTE), `backup прозорец минута ${minute}`)
  }
  assert(isInBackupWindow(Date.UTC(2026, 11, 13, 5, 41, 0)) && isInBackupWindow(Date.UTC(2026, 11, 13, 5, 46, 59)) && !isInBackupWindow(Date.UTC(2026, 11, 13, 5, 47, 0)))
  assert(resolveScheduledMaintenanceMode(NIGHT_NOW) === 'full', 'нощ, извън backup -> full')
  assert(resolveScheduledMaintenanceMode(DAY_NOW) === 'light', 'ден -> light')
  assert(resolveScheduledMaintenanceMode(Date.UTC(2026, 11, 13, 2, 42, 0)) === 'light', 'нощ, но в минутите на backup -> light')
  assert(MAINTENANCE_SLOT_OFFSET_MS === 5 * 60 * 1000, 'слот :05')
})

// ═══════════════════════════════════════════════════════════════════════
console.log('\n=== Записване, лека/пълна поддръжка, порции ===')

await check('[S2] записване и извличане на раздавания (активна база + архив) без загуба', async () => {
  const { dir, store } = await seededStore([0, 9])
  const before = store.queryEvents({ limit: 1_000_000 })
  assert(before.length === ROWS_PER_DAY * 2, `записани ${before.length}`)
  const sample = before[10]!
  assert(store.hasEventForHand(sample.handId!, sample.eventType), 'hasEventForHand намира записаното')
  const loaded = await loadBelotHandJournalEvents({ directory: dir, query: { roomId: sample.roomId, limit: 100000 } })
  assert(loaded.events.some((e) => e.id === sample.id), 'извлича се по стая')
  await runBelotHandJournalMaintenance(store, config(), DAY_NOW, { statfs: FREE_OK, mode: 'full' })
  const afterAll = await loadBelotHandJournalEvents({ directory: dir, query: { limit: 1_000_000 } })
  assert(afterAll.events.length === before.length, `след архивиране: ${afterAll.events.length} вместо ${before.length}`)
  assert(afterAll.fromArchives === ROWS_PER_DAY, 'старият ден се чете от архива')
  const sameIds = afterAll.events.every((e, i) => e.id === [...before].sort((a, b) => a.id - b.id)[i]!.id)
  assert(sameIds, 'същите id-та, без дубликати и загуби')
  store.close()
  await rm(dir, { recursive: true, force: true })
})

await check('[S3] лека поддръжка (ден) не архивира и не губи; пълна (нощ) архивира без загуба', async () => {
  const { dir, store } = await seededStore([0, 1, 9])
  const total = countAllRows(store)
  const light = await runBelotHandJournalMaintenance(store, config(), DAY_NOW, { statfs: FREE_OK, mode: 'light' })
  assert(light.status === 'completed' && light.mode === 'light', 'лека поддръжка завършва')
  assert(light.archived.length === 0 && (await archiveFiles(dir)).filter((f) => !f.endsWith('.lock')).length === 0, 'никакъв архив през деня')
  assert(store.listDays().includes(dayOf(9)) && countAllRows(store) === total, 'всички редове са още в SQLite')

  const full = await runBelotHandJournalMaintenance(store, config(), NIGHT_NOW, { statfs: FREE_OK, mode: 'full' })
  assert(full.mode === 'full' && full.archived.length === 1 && full.archived[0]!.day === dayOf(9), 'нощем: архивиран е само дневният над 7 дни')
  assert(full.archived[0]!.rows === ROWS_PER_DAY, 'архивирани и изтрити точно толкова реда, колкото са били')
  assert(!store.listDays().includes(dayOf(9)) && store.listDays().includes(dayOf(1)) && store.listDays().includes(dayOf(0)), 'активните дни остават')
  const loaded = await loadBelotHandJournalEvents({ directory: dir, query: { limit: 1_000_000 } })
  assert(loaded.events.length === total && loaded.duplicatesSkipped === 0, 'нищо не е изгубено или дублирано')
  store.close()
  await rm(dir, { recursive: true, force: true })
})

await check('[S4] порции 500 реда / 256 страници с реални паузи; същият резултат като без паузи', async () => {
  const paced = await seededStore([0, 9])
  const plain = await seededStore([0, 9])
  const sleeps: number[] = []
  const labels: string[] = []
  const pacedReport = await runBelotHandJournalMaintenance(paced.store, config(), NIGHT_NOW, {
    statfs: FREE_OK, mode: 'full', pacing: { ...DEFAULT_BELOT_HAND_JOURNAL_PACING }, clock: () => NIGHT_NOW,
    sleep: async (ms) => { sleeps.push(ms) },
    onTiming: (label) => { labels.push(label) },
  })
  const plainReport = await runBelotHandJournalMaintenance(plain.store, config(), NIGHT_NOW, { statfs: FREE_OK, mode: 'full' })
  assert(pacedReport.archived[0]?.rows === ROWS_PER_DAY && plainReport.archived[0]?.rows === ROWS_PER_DAY, 'същият архивиран ден')
  assert(pacedReport.deleteChunks === Math.ceil(ROWS_PER_DAY / DEFAULT_BELOT_HAND_JOURNAL_PACING.deleteChunkRows), `порции по 500: ${pacedReport.deleteChunks}`)
  assert(plainReport.deleteChunks === Math.ceil(ROWS_PER_DAY / 1000), 'без паузи — досегашните порции по 1000')
  assert(sleeps.length >= pacedReport.deleteChunks, `паузи ${sleeps.length} ≥ порции ${pacedReport.deleteChunks}`)
  assert(sleeps.every((ms) => ms >= DEFAULT_BELOT_HAND_JOURNAL_PACING.minPauseMs), 'всяка пауза е най-малко 50 ms')
  assert(labels.includes('reclaim.vacuumStep'), 'incremental_vacuum върви на стъпки')
  assert(countAllRows(paced.store) === countAllRows(plain.store), 'същият брой оставащи редове')
  assert((await archiveFiles(paced.dir)).length === (await archiveFiles(plain.dir)).length, 'същите архивни файлове')
  paced.store.close(); plain.store.close()
  await rm(paced.dir, { recursive: true, force: true }); await rm(plain.dir, { recursive: true, force: true })
})

await check('[S5] планираната поддръжка изчаква backup прозореца; аварийната — не', async () => {
  for (const avoid of [true, false]) {
    const { dir, store } = await seededStore([0, 9])
    let clockMs = Date.UTC(2026, 11, 13, 2, 42, 0) // 04:42 BG, в минутите на backup-а
    const sleeps: number[] = []
    const report = await runBelotHandJournalMaintenance(store, config(), NIGHT_NOW, {
      statfs: FREE_OK, mode: 'full', clock: () => clockMs,
      pacing: { ...DEFAULT_BELOT_HAND_JOURNAL_PACING, avoidBackupWindow: avoid },
      sleep: async (ms) => { sleeps.push(ms); clockMs += ms },
    })
    assert(report.archived[0]?.rows === ROWS_PER_DAY, 'поддръжката завършва и в двата случая')
    if (avoid) {
      assert(report.backupWindowWaits > 0 && sleeps.includes(5000), 'чака стъпки от 5 s докато мине :47')
      assert(!isInBackupWindow(clockMs) || report.backupWindowWaits >= 1, 'часовникът излиза от прозореца')
    } else {
      assert(report.backupWindowWaits === 0 && !sleeps.includes(5000), 'аварийната не чака backup-а')
    }
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════
console.log('\n=== Аварийна защита и нощен график в runtime-а ===')

type Scenario = { now: number; ratio: number }
async function runtimeScenario({ now, ratio }: Scenario) {
  const { dir, store } = await seededStore([0, 1, 3])
  const usage = (await measureBelotHandJournalStorage(store)).totalBytes
  const sleeps: number[] = []
  const journal = createBelotHandJournal({
    store,
    now: () => now,
    statfs: FREE_OK,
    storage: config({ maxTotalBytes: usage / ratio, minFreeDiskBytes: 1024 * 1024 }),
    maintenanceDeps: { sleep: async (ms) => { sleeps.push(ms) } },
  })
  const totalBefore = countAllRows(store)
  await journal.checkStorageNow()
  // Ако checkStorageNow е стартирал поддръжка, тази заявка връща течащото обещание;
  // иначе е лека поддръжка (нищо не архивира).
  await journal.runMaintenanceNow({ mode: 'light' })
  journal.flushSync()
  const storageEvents = store.queryEvents({ eventTypes: ['journal_storage'], limit: 1000 })
    .map((event) => (event.payload as { kind?: string }).kind)
  const result = {
    dir, store, journal, sleeps, totalBefore,
    archived: (await archiveFiles(dir)).filter((name) => name.endsWith('.zst') || name.endsWith('.gz')),
    daysLeft: store.listDays(),
    kinds: storageEvents,
    paused: journal.getStats().writesPaused,
  }
  return result
}
async function cleanup(s: { dir: string; store: BelotHandJournalStore; journal: { close: () => void } }): Promise<void> {
  s.journal.close()
  await rm(s.dir, { recursive: true, force: true })
}

await check('[S6a] през деня при 96% тежкото архивиране е отложено (без загуба, с предупреждение)', async () => {
  const s = await runtimeScenario({ now: DAY_NOW, ratio: 0.96 })
  assert(s.archived.length === 0 && s.daysLeft.includes(dayOf(3)), 'нищо не е архивирано в пика')
  assert(s.kinds.includes('size_cleanup_deferred'), `записано предупреждение за отлагане: ${s.kinds.join(',')}`)
  assert(!s.kinds.includes('early_archive_due_to_size') && s.paused === null, 'без ранно архивиране и без спиране на записа')
  assert(countAllRows(s.store) === s.totalBefore, 'редовете са цели')
  await cleanup(s)
})

await check('[S6b] аварийно (≥98%) през деня: веднага, по-тихо (с паузи), без загуба', async () => {
  const s = await runtimeScenario({ now: DAY_NOW, ratio: 0.985 })
  assert(s.archived.length > 0, 'аварийна поддръжка архивира')
  assert(s.kinds.includes('early_archive_due_to_size'), 'ранно архивиране поради размера')
  assert(s.sleeps.length > 0 && s.sleeps.every((ms) => ms !== 5000), 'порции с паузи, без чакане на backup прозореца')
  const loaded = await loadBelotHandJournalEvents({ directory: s.dir, query: { limit: 1_000_000 } })
  assert(loaded.events.filter((event) => event.eventType !== 'journal_storage').length === s.totalBefore, 'нищо не е изгубено (активна база + архив)')
  await cleanup(s)
})

await check('[S6c] 100% през деня: записът се спира, аварийната поддръжка тръгва веднага', async () => {
  const s = await runtimeScenario({ now: DAY_NOW, ratio: 1.02 })
  assert(s.kinds.includes('storage_limit_reached'), 'предупреждение за достигнат лимит')
  assert(s.archived.length > 0, 'аварийното освобождаване е започнало')
  await cleanup(s)
})

await check('[S6d] нощем при 96% пълната поддръжка тръгва (по график), без чакане за аварийния праг', async () => {
  const s = await runtimeScenario({ now: NIGHT_NOW, ratio: 0.96 })
  assert(s.archived.length > 0 && s.kinds.includes('early_archive_due_to_size'), 'нощем архивирането по размер е позволено')
  assert(!s.kinds.includes('size_cleanup_deferred'), 'няма отлагане')
  await cleanup(s)
})

// ═══════════════════════════════════════════════════════════════════════
console.log('\n=== Source review ===')

await check('[S7] startMaintenance: слот :05, планираното изпълнение (и първото) ползва правилото за режима', async () => {
  const src = await readFile(resolve(import.meta.dirname, '../src/diagnostics/belotHandJournal/createBelotHandJournal.ts'), 'utf8')
  assert(src.includes('startAlignedInterval(runScheduled, MAINTENANCE_INTERVAL_MS, MAINTENANCE_SLOT_OFFSET_MS)'), 'почасов слот')
  assert(src.includes('setTimeout(runScheduled, MAINTENANCE_FIRST_RUN_DELAY_MS)'), 'първото изпълнение следва същото правило')
  assert(src.includes('mode: resolveScheduledMaintenanceMode(now()), paced: true'), 'режим по часовника')
  assert(!src.includes('setInterval(() => {\n      void runMaintenanceNow()'), 'няма старият 60-минутен setInterval от момента на стартиране')
  const slotMinute = (MAINTENANCE_SLOT_OFFSET_MS / 60_000) % 60
  assert(slotMinute < BACKUP_WINDOW_START_MINUTE || slotMinute >= BACKUP_WINDOW_END_MINUTE, 'слотът не е в минутите на backup-а')
  assert(DEFAULT_BELOT_HAND_JOURNAL_PACING.deleteChunkRows === 500 && DEFAULT_BELOT_HAND_JOURNAL_PACING.vacuumPagesPerStep === 256)
})

console.log(`\nРезултат: ${passed} ok, ${failed} FAIL`)
if (failed > 0) process.exit(1)
