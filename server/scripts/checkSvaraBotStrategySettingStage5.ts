/**
 * checkSvaraBotStrategySettingStage5.ts — Етап 5: админ настройката „стратегия на заместващите ботове“ (R10).
 * Реален SQLite (миграции), реален adminSettingsStore, реален runtime върху реално хранилище на мачове.
 *
 *  [1] настройката: по подразбиране агресивна; трите стойности; невалидно се отказва без промяна; повредена запазена
 *      стойност → агресивна; другите настройки не я променят; оцелява след повторно отваряне; огледалото е равно на двигателя
 *  [2] фиксиране при старта: мачът взима стратегията в мига на реалния старт; промяна на настройката не засяга започнал
 *      мач; нов мач взима новата; рестарт запазва записаната (не настоящата) стойност
 *  [3] безопасност: източник, който хвърля или връща невалидно → агресивна, без да блокира старта; източникът не се чете
 *      след старта и не се чете без новите правила (production runtime без botRulesForTests); новите правила остават затворени
 *  [4] връзки: index.ts подава източника и валидира полето (400); панелът има трите избора и подразбиране „Агресивна“
 *
 * Пускане: npx tsx scripts/checkSvaraBotStrategySettingStage5.ts
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createAdminSettingsStore, SVARA_BOT_STRATEGY_SETTING_DEFAULT, SVARA_BOT_STRATEGY_SETTING_VALUES } from '../src/db/adminSettingsStore.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { SVARA_BOT_STRATEGIES, SVARA_DEFAULT_BOT_STRATEGY, type SvaraBotStrategy } from '../src/games/svara/engine/svaraMatch.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'

process.env.SVARA_TEST_ENABLED = '1'
process.env.SVARA_BOT_RULES_TEST = '1'
let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 700)}`}`) }
}
async function scenario(label: string, run: () => void | Promise<void>): Promise<void> {
  console.log(`\n${label}`)
  try { await run() } catch (error) { check(`${label}: сценарият приключи без изключение`, false, String((error as Error)?.stack ?? error)) }
}

const dir = mkdtempSync(join(tmpdir(), 'svara-stage5-'))
const dbPath = join(dir, 'svara.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
const raw = new DatabaseSync(dbPath)

await scenario('1. Настройката в админ хранилището', async () => {
  const store = await createAdminSettingsStore(dbPath)
  check('по подразбиране — агресивна (R10)', store.getSettings().svaraBotStrategy === 'aggressive' && SVARA_BOT_STRATEGY_SETTING_DEFAULT === 'aggressive')
  for (const value of ['cautious', 'normal', 'aggressive'] as const) {
    const result = store.updateSettings({ svaraBotStrategy: value })
    check(`избор „${value}“ се записва и се чете`, result.ok && result.settings.svaraBotStrategy === value && store.getSettings().svaraBotStrategy === value)
  }
  store.updateSettings({ svaraBotStrategy: 'cautious' })
  for (const bad of ['fast', '', 'Aggressive', ' normal', 5, null, true, {}] as unknown[]) {
    const result = store.updateSettings({ svaraBotStrategy: bad as never })
    check(`невалидно ${JSON.stringify(bad)} → отказ, предишната стойност остава`, !result.ok && store.getSettings().svaraBotStrategy === 'cautious', result)
  }
  const other = store.updateSettings({ svaraAnteIncreaseIntervalMinutes: 12 })
  check('промяна на друга настройка не пипа стратегията', other.ok && store.getSettings().svaraBotStrategy === 'cautious' && store.getSettings().svaraAnteIncreaseIntervalMinutes === 12)
  const mixed = store.updateSettings({ svaraBotStrategy: 'normal', svaraAnteIncreaseIntervalMinutes: 99 })
  check('един PATCH с невалидна друга стойност е атомарен: нищо не се записва', !mixed.ok && store.getSettings().svaraBotStrategy === 'cautious' && store.getSettings().svaraAnteIncreaseIntervalMinutes === 12, mixed)
  raw.prepare(`INSERT INTO admin_settings (setting_key, setting_value) VALUES ('svara_bot_strategy', 'turbo') ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`).run()
  check('повредена запазена стойност → агресивна (не тихо различна стратегия)', store.getSettings().svaraBotStrategy === 'aggressive')
  store.updateSettings({ svaraBotStrategy: 'normal' })
  store.close()
  const reopened = await createAdminSettingsStore(dbPath)
  check('оцелява след повторно отваряне на хранилището', reopened.getSettings().svaraBotStrategy === 'normal')
  reopened.close()
  check('огледалото в админ хранилището е равно на списъка и подразбирането на двигателя', JSON.stringify(SVARA_BOT_STRATEGY_SETTING_VALUES) === JSON.stringify(SVARA_BOT_STRATEGIES) && SVARA_BOT_STRATEGY_SETTING_DEFAULT === SVARA_DEFAULT_BOT_STRATEGY)
})

function startMatch(runtime: ReturnType<typeof createSvaraMatchRuntime>, id: string): SvaraBotStrategy | undefined {
  runtime.registerMatch({ matchId: id, creator: { playerId: `${id}-a` }, capacity: 2, entryFee: 5000, startMode: 'manual', turnSeconds: 15 })
  runtime.executeParticipantCommand(id, { playerId: `${id}-b` }, `${id}-j`, { type: 'join-seat' })
  runtime.executeParticipantCommand(id, { playerId: `${id}-a` }, `${id}-s`, { type: 'start-match' })
  return runtime.exportInternalStateForServer(id).botStrategy
}

await scenario('2. Фиксиране при старта и рестарт (реално хранилище)', async () => {
  const persistence = await createSvaraMatchSnapshotStore(dbPath)
  let setting: SvaraBotStrategy = 'cautious'
  let reads = 0
  const runtime = createSvaraMatchRuntime({ persistence, botRulesForTests: {}, getBotStrategy: () => { reads++; return setting } })
  check('мач, стартиран при „предпазлива“, я фиксира', startMatch(runtime, 'm1') === 'cautious')
  const readsAfterFirst = reads
  setting = 'normal'
  runtime.executeParticipantCommand('m1', { playerId: 'm1-b' }, 'noop-return', { type: 'request-return' }) // команда след старта
  check('промяна на настройката не засяга започналия мач (и не се чете повторно след старта)', runtime.exportInternalStateForServer('m1').botStrategy === 'cautious' && reads === readsAfterFirst, { reads, readsAfterFirst })
  check('нов мач взима новата стойност', startMatch(runtime, 'm2') === 'normal')
  setting = 'aggressive'
  check('и третият — агресивната', startMatch(runtime, 'm3') === 'aggressive')
  // рестарт: нов runtime върху същото хранилище; настоящата настройка е различна
  setting = 'normal'
  const second = createSvaraMatchRuntime({ persistence, botRulesForTests: {}, getBotStrategy: () => setting })
  second.restoreMatchesForServer(persistence.loadActiveMatches())
  check('след рестарт стратегиите са записаните (cautious/normal/aggressive), не настоящата', ['m1', 'm2', 'm3'].map((id) => second.exportInternalStateForServer(id).botStrategy).join() === 'cautious,normal,aggressive')
  persistence.close()
})

await scenario('3. Безопасност', async () => {
  const persistence = await createSvaraMatchSnapshotStore(dbPath)
  const throwing = createSvaraMatchRuntime({ persistence, botRulesForTests: {}, getBotStrategy: () => { throw new Error('база недостъпна') } })
  check('източник, който хвърля → агресивна; стартът не е блокиран', startMatch(throwing, 'z1') === 'aggressive' && throwing.exportInternalStateForServer('z1').phase === 'in-progress')
  const invalid = createSvaraMatchRuntime({ persistence, botRulesForTests: {}, getBotStrategy: () => 'turbo' as never })
  check('източник с невалидна стойност → агресивна', startMatch(invalid, 'z2') === 'aggressive')
  const withStatic = createSvaraMatchRuntime({ persistence, botRulesForTests: { strategy: 'cautious' } })
  check('без източник остава статичната тестова стратегия (поведение на 3А–3Г)', startMatch(withStatic, 'z3') === 'cautious')
  let reads = 0
  const production = createSvaraMatchRuntime({ persistence, getBotStrategy: () => { reads++; return 'cautious' } })
  const state = (() => { startMatch(production, 'z4'); return production.exportInternalStateForServer('z4') })()
  check('production runtime (без новите правила): мачът е по старите правила, без стратегия, източникът не се чете', state.rulesVersion === undefined && state.botStrategy === undefined && reads === 0, { reads })
  let thrown = ''
  const previous = process.env.SVARA_BOT_RULES_TEST
  process.env.SVARA_BOT_RULES_TEST = '0'
  try { createSvaraMatchRuntime({ persistence, botRulesForTests: {}, getBotStrategy: () => 'cautious' }) } catch (error) { thrown = String((error as Error).message) }
  process.env.SVARA_BOT_RULES_TEST = previous
  check('новите правила остават затворени извън тестовия режим (източникът не ги отваря)', thrown.includes('forbidden'), thrown)
  persistence.close()
})

await scenario('4. Връзки: сървър и панел', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  const index = read('../src/index.ts')
  check('index.ts подава източника към Свара от админ настройките', /getBotStrategy:\s*\(\)\s*=>\s*adminSettingsStore\.getSettings\(\)\.svaraBotStrategy/.test(index))
  check('index.ts отказва (400) невалидна стойност и подава валидната към хранилището', /'svaraBotStrategy' in body/.test(index) && /svaraBotStrategy: nextSvaraBotStrategy/.test(index))
  const panel = read('../../src/app/lobby/renderLobbyScreen.ts')
  check('панелът: избор с трите стратегии, „Агресивна“ по подразбиране', ['value="cautious"', 'value="normal"', 'value="aggressive"', 'Предпазлива стратегия', 'Нормална стратегия', 'Агресивна стратегия (по подразбиране)', 'name="svaraBotStrategy"'].every((part) => panel.includes(part)))
  check('панелът изпраща избраната стойност (и отказва непозната)', /svaraBotStrategy,\s*\n(\s*svaraBotRulesEnabled[^\n]*\n)?\s*\}\)/.test(panel.replace(/\r/g, '')) && panel.includes("svaraBotStrategyRaw !== 'cautious'"))
})

raw.close()
try { rmSync(dir, { recursive: true, force: true }) } catch { /* временна папка */ }
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
