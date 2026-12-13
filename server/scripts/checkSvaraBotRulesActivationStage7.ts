/**
 * checkSvaraBotRulesActivationStage7.ts — Етап 7/8: активиране на новите правила през админ изключвателя, и в production (О5, раздел 27 на
 * docs/svara-bot-takeover-architecture.md). Реален SQLite, реално хранилище на мачове, реален adminSettingsStore.
 *
 *  [1] изключвателят в админ хранилището: по подразбиране изключен, само булево, само '1' включва, атомарно с останалите
 *  [2] вратата: новите правила само при включен изключвател (прочетен живо при всеки старт; средата не влияе) И без тестови
 *      ботове; грешка при четене, различна стойност и липсващ източник → старите правила; runtime по подразбиране → старите
 *  [3] съвместимост: версията се определя при РЕАЛНОТО стартиране и се пази — изключвателят в двете посоки не засяга започнати
 *      мачове; чакаща маса при включване започва по новите (О3); рестарт с друго състояние на изключвателя пази версията и
 *      продължава всеки мач по своите правила (напускане по двете пътеки)
 *  [4] връзки: index.ts подава изключвателя и валидира полето; панелът има избора
 *
 * Пускане: npx tsx scripts/checkSvaraBotRulesActivationStage7.ts
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createAdminSettingsStore } from '../src/db/adminSettingsStore.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { createSvaraTestBotIds, isSvaraTestBotId } from '../src/games/svara/testBots/svaraTestBotIdentity.js'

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
const withEnv = <T>(env: Record<string, string | undefined>, run: () => T): T => {
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  try { return run() } finally { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } }
}
const OPEN = { SVARA_BOT_RULES_TEST: '1', NODE_ENV: 'test' }

const dir = mkdtempSync(join(tmpdir(), 'svara-stage7-'))
const dbPath = join(dir, 'svara.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })

await scenario('1. Изключвателят в админ хранилището', async () => {
  const store = await createAdminSettingsStore(dbPath)
  check('по подразбиране — изключен (fail-closed)', store.getSettings().svaraBotRulesEnabled === false)
  const on = store.updateSettings({ svaraBotRulesEnabled: true })
  check('включване се записва и се чете', on.ok && store.getSettings().svaraBotRulesEnabled === true)
  for (const bad of ['1', 1, 'true', null, {}] as unknown[]) {
    const result = store.updateSettings({ svaraBotRulesEnabled: bad as never })
    check(`невалидно ${JSON.stringify(bad)} → отказ, стойността остава`, !result.ok && store.getSettings().svaraBotRulesEnabled === true)
  }
  const mixed = store.updateSettings({ svaraBotRulesEnabled: false, svaraAnteIncreaseIntervalMinutes: 99 })
  check('един PATCH с невалидна друга стойност е атомарен', !mixed.ok && store.getSettings().svaraBotRulesEnabled === true)
  store.updateSettings({ svaraBotStrategy: 'normal' })
  check('другите настройки не го променят', store.getSettings().svaraBotRulesEnabled === true && store.getSettings().svaraBotStrategy === 'normal')
  const raw = (await import('node:sqlite')).DatabaseSync
  const db = new raw(dbPath)
  db.prepare(`INSERT INTO admin_settings (setting_key, setting_value) VALUES ('svara_bot_rules_enabled', 'yes') ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value`).run()
  check('повредена запазена стойност → изключен (само точно „1“ включва)', store.getSettings().svaraBotRulesEnabled === false)
  db.close()
  store.updateSettings({ svaraBotRulesEnabled: false })
  store.close()
  const again = await createAdminSettingsStore(dbPath)
  check('оцелява след повторно отваряне', again.getSettings().svaraBotRulesEnabled === false)
  again.close()
})

const persistence = await createSvaraMatchSnapshotStore(dbPath)
function start(runtime: ReturnType<typeof createSvaraMatchRuntime>, id: string, players = [`${id}-a`, `${id}-b`]): 2 | undefined {
  runtime.registerMatch({ matchId: id, creator: { playerId: players[0]! }, capacity: players.length as 2 | 3 | 4, entryFee: 5000, startMode: 'manual', turnSeconds: 15 })
  for (const [index, playerId] of players.slice(1).entries()) runtime.executeParticipantCommand(id, { playerId }, `${id}-j${index}`, { type: 'join-seat' })
  runtime.executeParticipantCommand(id, { playerId: players[0]! }, `${id}-s`, { type: 'start-match' })
  return runtime.exportInternalStateForServer(id).rulesVersion
}

await scenario('2. Вратата за новите правила', () => {
  let enabled = true
  const make = (extra: Record<string, unknown> = {}) => createSvaraMatchRuntime({ persistence, getBotRulesEnabled: () => enabled, ...extra })
  const PRODUCTION = { SVARA_BOT_RULES_TEST: undefined, NODE_ENV: 'production' }
  check('production + включен изключвател → новите правила', withEnv(PRODUCTION, () => start(make(), 'g1')) === 2)
  enabled = false
  check('production + изключен изключвател (по подразбиране) → старите правила', withEnv(PRODUCTION, () => start(make(), 'g2')) === undefined)
  enabled = true
  check('тестовият флаг и NODE_ENV не влияят: включен изключвател → новите правила във всяка комбинация', [OPEN, { SVARA_BOT_RULES_TEST: undefined, NODE_ENV: 'test' }, { SVARA_BOT_RULES_TEST: '0', NODE_ENV: 'development' }, { SVARA_BOT_RULES_TEST: '1', NODE_ENV: 'production' }].every((env, i) => withEnv(env, () => start(make(), `g3-${i}`)) === 2))
  enabled = false
  check('изключен изключвател → старите правила във всяка комбинация на средата', [OPEN, PRODUCTION, { SVARA_BOT_RULES_TEST: '1', NODE_ENV: 'production' }].every((env, i) => withEnv(env, () => start(make(), `g4-${i}`)) === undefined))
  // Действителната стойност се чете при всяко стартиране на мач (живо), не при създаване на runtime-а и не при други команди.
  let reads = 0, live = false
  const counting = make({ getBotRulesEnabled: () => { reads++; return live } })
  const versions = withEnv(PRODUCTION, () => { const out: Array<2 | undefined> = []; for (const [i, value] of [false, true, false, true].entries()) { live = value; out.push(start(counting, `g5-${i}`)) } return out })
  check('стойността се чете наново при всеки старт: false,true,false,true → старо,ново,старо,ново', versions.join() === ',2,,2', versions)
  const readsAfterStarts = reads
  withEnv(PRODUCTION, () => { counting.executeParticipantCommand('g5-1', { playerId: 'g5-1-b' }, 'noop', { type: 'request-return' }); counting.exportInternalStateForServer('g5-1') })
  check('започнал мач не чете изключвателя при следващите си команди (версията е фиксирана)', reads === readsAfterStarts, { reads, readsAfterStarts })
  check('създаването на runtime-а не чете изключвателя', (() => { let n = 0; createSvaraMatchRuntime({ persistence, getBotRulesEnabled: () => { n++; return true } }); return n === 0 })())
  enabled = true
  check('източник, който хвърля → старите правила; стартът не е блокиран (и в production)', withEnv(PRODUCTION, () => start(make({ getBotRulesEnabled: () => { throw new Error('база недостъпна') } }), 'g6')) === undefined)
  check('източник с различна от булева стойност → старите правила', withEnv(PRODUCTION, () => start(make({ getBotRulesEnabled: () => 1 as never }), 'g7')) === undefined)
  check('production runtime по подразбиране (без източник) → старите правила', withEnv(PRODUCTION, () => start(createSvaraMatchRuntime({ persistence }), 'g8')) === undefined)
  const [bot] = createSvaraTestBotIds(['h1'], 1)
  check('тестов бот на масата → старите правила, дори при включен изключвател', bot !== undefined && isSvaraTestBotId(bot)
    && withEnv(PRODUCTION, () => start(make({ isNewRulesExcludedParticipant: isSvaraTestBotId }), 'g9', ['h1', bot!])) === undefined)
  check('без тестови ботове с предиката → новите правила', withEnv(PRODUCTION, () => start(make({ isNewRulesExcludedParticipant: isSvaraTestBotId }), 'g10')) === 2)
  const withStrategy = withEnv(PRODUCTION, () => { const r = make({ getBotStrategy: () => 'cautious' }); start(r, 'g11'); return r.exportInternalStateForServer('g11') })
  check('стратегията от Етап 5 се фиксира при старта, когато новите правила са включени', withStrategy.rulesVersion === 2 && withStrategy.botStrategy === 'cautious' && typeof withStrategy.botSeed === 'string')
  const oldState = withEnv(PRODUCTION, () => { enabled = false; const r = make({ getBotStrategy: () => 'cautious' }); start(r, 'g12'); return r.exportInternalStateForServer('g12') })
  check('старите правила нямат нито едно ново поле', oldState.rulesVersion === undefined && oldState.botStrategy === undefined && oldState.botSeed === undefined && oldState.botControlled === undefined && oldState.departures === undefined)
})

await scenario('3. Съвместимост със започнатите мачове, чакащите маси и рестарта (production среда)', () => {
  withEnv({ SVARA_BOT_RULES_TEST: undefined, NODE_ENV: 'production' }, () => {
    let enabled = false
    const options = () => ({ persistence, getBotRulesEnabled: () => enabled })
    const runtime = createSvaraMatchRuntime(options())
    // чакаща маса, създадена ПРЕДИ включването (О3)
    runtime.registerMatch({ matchId: 'c-wait', creator: { playerId: 'cw-a' }, capacity: 2, entryFee: 5000, startMode: 'manual', turnSeconds: 15 })
    runtime.executeParticipantCommand('c-wait', { playerId: 'cw-b' }, 'cw-j', { type: 'join-seat' })
    check('A: започнат при изключен изключвател → старите правила', start(runtime, 'c-a', ['ca-1', 'ca-2', 'ca-3']) === undefined)
    enabled = true
    check('B: започнат при включен → новите правила', start(runtime, 'c-b', ['cb-1', 'cb-2', 'cb-3']) === 2)
    runtime.executeParticipantCommand('c-wait', { playerId: 'cw-a' }, 'cw-s', { type: 'start-match' })
    check('О3: чакащата маса, започнала СЛЕД включването, е по новите правила', runtime.exportInternalStateForServer('c-wait').rulesVersion === 2)
    enabled = false
    check('C: започнат след изключването → старите правила', start(runtime, 'c-c', ['cc-1', 'cc-2', 'cc-3']) === undefined)
    // изключването не пипа започнатите
    const versions = () => ['c-a', 'c-b', 'c-c'].map((id) => runtime.exportInternalStateForServer(id).rulesVersion ?? 1).join()
    check('изключвателят в двете посоки не променя започнатите мачове', versions() === '1,2,1', versions())
    // команди след превключването: всеки мач по своите правила
    runtime.executeParticipantCommand('c-a', { playerId: 'ca-3' }, 'ca-x', { type: 'exit' })
    runtime.executeParticipantCommand('c-b', { playerId: 'cb-3' }, 'cb-x', { type: 'exit' })
    const a = runtime.exportInternalStateForServer('c-a'), b = runtime.exportInternalStateForServer('c-b')
    check('напускане по новите правила: записано разпределяне и пауза; по старите — без тях', b.departures?.length === 1 && b.pause !== null && b.pause !== undefined && a.departures === undefined && a.pause === undefined, { b: b.departures?.length, a: a.departures })
    // рестарт при ПРОТИВОПОЛОЖНО състояние на изключвателя и на средата
    enabled = true
    const restarted = withEnv({ SVARA_BOT_RULES_TEST: undefined, NODE_ENV: 'production' }, () => {
      const second = createSvaraMatchRuntime({ persistence, getBotRulesEnabled: () => true })
      second.restoreMatchesForServer(persistence.loadActiveMatches())
      return second
    })
    check('рестарт (дори в production среда): версиите са запазени', ['c-a', 'c-b', 'c-c'].map((id) => restarted.exportInternalStateForServer(id).rulesVersion ?? 1).join() === '1,2,1')
    const afterB = restarted.exportInternalStateForServer('c-b')
    check('рестарт: паузата и разпределянето на новия мач са запазени, чиповете се пазят', afterB.departures?.length === 1 && afterB.pause?.id === b.pause?.id
      && Object.values(afterB.stacks).reduce((n, v) => n + v, 0) + afterB.removedChips === afterB.totalChips, { dep: afterB.departures?.length })
    restarted.executeParticipantCommand('c-c', { playerId: 'cc-3' }, 'cc-x', { type: 'exit' })
    check('рестарт: старият мач продължава по старата пътека (без нови полета)', restarted.exportInternalStateForServer('c-c').departures === undefined)
  })
})

await scenario('4. Връзки: сървър и панел', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  const index = read('../src/index.ts')
  check('index.ts подава изключвателя от админ настройките', /getBotRulesEnabled:\s*\(\)\s*=>\s*adminSettingsStore\.getSettings\(\)\.svaraBotRulesEnabled/.test(index))
  check('index.ts отказва (400) не-булева стойност и подава валидната към хранилището', /'svaraBotRulesEnabled' in body/.test(index) && /svaraBotRulesEnabled: nextSvaraBotRulesEnabled/.test(index))
  const panel = read('../../src/app/lobby/renderLobbyScreen.ts')
  check('панелът има избор „Изключени (по подразбиране)“ / „Включени за нови мачове“ (без твърдението „само тестова среда“)', panel.includes('name="svaraBotRulesEnabled"') && panel.includes('Изключени (по подразбиране)') && panel.includes('Включени за нови мачове') && !panel.includes('само тестова среда'))
  const lobby = read('../src/games/svara/createSvaraLobby.ts')
  check('лобито подава предиката за тестовите ботове', /isNewRulesExcludedParticipant:\s*isSvaraTestBotId/.test(lobby))
})

persistence.close()
try { rmSync(dir, { recursive: true, force: true }) } catch { /* временна папка */ }
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
