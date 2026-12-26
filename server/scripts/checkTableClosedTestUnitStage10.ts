/**
 * checkTableClosedTestUnitStage10 — Етап 10 (подготовка за затворено тестване), единично ниво (бърза; без сървър): преградата за платени мачове и нейният администраторски превключвател, контролът на живо, трайната
 * настройка, подсказката за кампаниите и видимостта на „Домино“ извън секция „Игри“. Реалният път през сървъра е в checkTableClosedTestStage10.ts (целият живот на платен мач).
 *
 *   [U1] преградата: по подразбиране затворена; провайдерът я отваря/затваря на живо; грешка → затворена; константата остава затворена; безплатна маса е винаги допустима; изричният параметър е по-силен
 *   [U2] контрол на живо: по подразбиране изключено; ON/OFF се записва в дневника; идемпотентно; предупреждение при публичен достъп + платени; „нови мачове“ е независим
 *   [U3] настройката: по подразбиране false; само точно „1“ отваря; невалиден тип → отказ без запис; трайна между отваряния; не пипа другите настройки
 *   [U4] подсказката за кампаниите: зрител БЕЗ достъп не вижда „Домино“ и получава ТОЧНО текста от преди Домино; зрител с достъп — както досега
 *   [U5] статично: видимостта извън „Игри“ (профилна статистика, подсказка), свързването, документацията, шевът остава само в tables/
 *
 * Пускане: npm run check:domino-closed-test-unit-stage10 (от папка server; ~3 s).
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createAdminSettingsStore } from '../src/db/adminSettingsStore.js'
import { createDominoAdminControl } from '../src/games/domino/integration/dominoAdminControl.js'
import {
  areDominoPaidMatchesOpen,
  DOMINO_PAID_MATCHES_AVAILABLE,
  evaluateDominoPaidMatchGate,
  setDominoPaidMatchesProvider,
} from '../src/games/domino/tables/index.js'
import { describeCampaignEarnHint } from '../src/campaigns/campaignEarnHint.js'
import type { CampaignEarnRuleSet } from '../src/campaigns/campaignEarnRuleSet.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const repoRoot = resolve(serverRoot, '..')

let passedChecks = 0
let failedChecks = 0
let assertions = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); passedChecks += 1; console.log(`  PASS  ${label}`) } catch (error) { failedChecks += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`) }
}
function ok(condition: unknown, message = 'assertion'): void { assertions += 1; assert.ok(condition, message) }
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }

// ── [U1] ──────────────────────────────────────────────────────────────────────────────────────────

await check('[U1] преградата: по подразбиране затворена; провайдерът я отваря/затваря на живо; грешка → затворена; константата остава затворена; безплатна маса е винаги допустима', () => {
  eq(DOMINO_PAID_MATCHES_AVAILABLE, false, 'the code constant stays closed — only the administrator setting can open')
  eq(areDominoPaidMatchesOpen(), false, 'closed by default')
  const refused = evaluateDominoPaidMatchGate(5000)
  eq(refused.ok, false)
  ok(!refused.ok && refused.code === 'domino_paid_matches_unavailable')
  eq(evaluateDominoPaidMatchGate(0).ok, true, 'a free table is always allowed')
  let on = false
  setDominoPaidMatchesProvider(() => on)
  eq(areDominoPaidMatchesOpen(), false, 'the provider says off')
  on = true
  eq(areDominoPaidMatchesOpen(), true, 'the provider opens it at once')
  eq(evaluateDominoPaidMatchGate(5000).ok, true, 'the default parameter follows the live value (no cached decision)')
  eq(evaluateDominoPaidMatchGate(5000, false).ok, false, 'an explicit parameter is stronger (isolated tests)')
  on = false
  eq(evaluateDominoPaidMatchGate(5000).ok, false, 'closing is immediate too')
  for (const bad of [null, undefined, -1, 1.5, '5000', NaN]) eq(evaluateDominoPaidMatchGate(bad).ok, false, `an invalid fee is paid → refused: ${String(bad)}`)
  setDominoPaidMatchesProvider(() => { throw new Error('boom') })
  eq(areDominoPaidMatchesOpen(), false, 'a failing provider fails closed')
  eq(evaluateDominoPaidMatchGate(5000).ok, false)
  setDominoPaidMatchesProvider(() => false)
})

// ── [U2] ──────────────────────────────────────────────────────────────────────────────────────────

await check('[U2] контрол на живо: по подразбиране изключено; ON/OFF се записва в дневника; идемпотентно; предупреждение при публичен достъп + платени; „нови мачове“ е независим', () => {
  const lines: string[] = []
  let closed = 0
  const control = createDominoAdminControl({
    initial: { dominoNewMatchesEnabled: true, dominoPublicAccessEnabled: false, dominoPaidMatchesEnabled: false, dominoTargetScore2Players: 50, dominoTargetScore4Players: 100 },
    closeWaitingTables: () => { closed += 1; return { closed: 0, deferred: 0 } },
    reopenWaitingTables: () => {},
    log: (line) => lines.push(line),
  })
  eq(control.isPaidMatchesEnabled(), false)
  const base = control.snapshot()
  eq(base.dominoPaidMatchesEnabled, false)
  // Липсващо поле (стар тип на настройките) се чете като изключено.
  const legacy = createDominoAdminControl({ initial: { dominoNewMatchesEnabled: true, dominoPublicAccessEnabled: false, dominoTargetScore2Players: 50, dominoTargetScore4Players: 100 } as never, closeWaitingTables: () => ({ closed: 0, deferred: 0 }), reopenWaitingTables: () => {}, log: () => {} })
  eq(legacy.isPaidMatchesEnabled(), false, 'a missing value is closed')
  control.apply({ ...base, dominoPaidMatchesEnabled: true }, 'admin-1')
  eq(control.isPaidMatchesEnabled(), true)
  eq(lines.filter((line) => /set paid matches ON/.test(line) && /admin profile=admin-1/.test(line)).length, 1, 'the change is logged with who did it')
  ok(!lines.some((line) => /WARNING/.test(line)), 'closed testing (public OFF) raises no warning')
  const before = lines.length
  control.apply({ ...base, dominoPaidMatchesEnabled: true }, 'admin-1')
  eq(lines.length, before, 'the same value again is silent (idempotent)')
  control.apply({ ...base, dominoPaidMatchesEnabled: true, dominoPublicAccessEnabled: true }, 'admin-1')
  ok(lines.some((line) => /WARNING paid matches and public access are both ON/.test(line)), 'public + paid is flagged as not closed testing')
  control.apply({ ...base, dominoPaidMatchesEnabled: false, dominoPublicAccessEnabled: false }, 'admin-1')
  eq(control.isPaidMatchesEnabled(), false)
  ok(lines.some((line) => /set paid matches OFF \(new paid tables, seats and starts are refused; started matches are not interrupted\)/.test(line)))
  // „Нови мачове“ е независим превключвател: спирането му не променя платената настройка и затваря чакащите маси.
  control.apply({ ...base, dominoPaidMatchesEnabled: true }, 'admin-1')
  control.apply({ ...base, dominoPaidMatchesEnabled: true, dominoNewMatchesEnabled: false }, 'admin-1')
  eq([control.isNewMatchesEnabled(), control.isPaidMatchesEnabled(), closed], [false, true, 1], 'the emergency stop is independent and closes only the waiting tables')
})

// ── [U3] ──────────────────────────────────────────────────────────────────────────────────────────

await check('[U3] настройката: по подразбиране false; само точно „1“ отваря; невалиден тип → отказ без запис; трайна; не пипа другите настройки', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pika-domino-stage10-unit-'))
  const dbPath = join(dir, 'test.sqlite')
  try {
    await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
    const store = await createAdminSettingsStore(dbPath)
    try {
      const before = store.getSettings()
      eq(before.dominoPaidMatchesEnabled, false, 'closed by default')
      // Невалиден тип → отказ, нищо не се записва (нито валидното поле от същата заявка).
      for (const bad of ['yes', 1, null, {}]) {
        const refusedResult = store.updateSettings({ dominoTargetScore2Players: 61, dominoPaidMatchesEnabled: bad as never })
        eq(refusedResult.ok, false, `refused: ${JSON.stringify(bad)}`)
      }
      eq(store.getSettings(), before, 'nothing was written')
      const on = store.updateSettings({ dominoPaidMatchesEnabled: true })
      ok(on.ok && on.settings.dominoPaidMatchesEnabled === true)
      const { dominoPaidMatchesEnabled: _a, ...restOn } = store.getSettings()
      const { dominoPaidMatchesEnabled: _b, ...restBefore } = before
      eq(restOn, restBefore, 'no other setting changed')
      eq(store.getSettings().dominoPublicAccessEnabled, false, 'public access stays off')
    } finally { store.close() }
    // Нов процес: трайна. Само точно '1' отваря — всичко друго (повредена стойност) е затворено.
    const reopened = await createAdminSettingsStore(dbPath)
    try {
      eq(reopened.getSettings().dominoPaidMatchesEnabled, true, 'persisted across opens')
      ok(reopened.updateSettings({ dominoPaidMatchesEnabled: false }).ok)
    } finally { reopened.close() }
    const { DatabaseSync } = await import('node:sqlite')
    const raw = new DatabaseSync(dbPath)
    try {
      eq((raw.prepare("SELECT setting_value AS v FROM admin_settings WHERE setting_key = 'domino_paid_matches_enabled'").get() as { v: string }).v, '0')
      for (const corrupt of ['true', 'yes', '2', ' 1', '']) {
        raw.prepare("UPDATE admin_settings SET setting_value = ? WHERE setting_key = 'domino_paid_matches_enabled'").run(corrupt)
        const check2 = await createAdminSettingsStore(dbPath)
        try { eq(check2.getSettings().dominoPaidMatchesEnabled, false, `a corrupt stored value is closed: "${corrupt}"`) } finally { check2.close() }
      }
    } finally { raw.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ── [U4] ──────────────────────────────────────────────────────────────────────────────────────────

await check('[U4] подсказката: зрител БЕЗ достъп не вижда „Домино“ и получава ТОЧНО текста от преди Домино; зрител с достъп — както досега', () => {
  const rule = (domino: boolean, individualDomino = false): CampaignEarnRuleSet => ({
    individual: new Map(individualDomino ? [['domino:5000', { unitsPerWin: 3, creditMode: 'winner_only' as const }]] : []),
    defaultRule: { enabled: true, belot: true, ludo: true, svara: true, domino, unitsPerWin: 1, creditMode: 'winner_only' },
    tableKinds: { includePrivate: true, includeRandom: false },
  })
  const hint = (rules: CampaignEarnRuleSet, includeDomino?: boolean) => describeCampaignEarnHint({ rules, purchaseUnits: [], unitNameSingular: 'ботуш', unitNamePlural: 'ботуши', ...(includeDomino === undefined ? {} : { includeDomino }) })
  const threeGames = hint(rule(false), true) // три игри без Домино (всички „игри“ без четвъртата вече се изброяват при зрител с достъп)
  // Нова кампания (и четирите игри): за зрител с достъп — „всички игри“, без изброяване; за зрител без достъп — същият текст (Домино не съществува).
  eq(hint(rule(true), true), 'Всяка победа на частна маса ви носи 1 ботуш.')
  eq(hint(rule(true), false), 'Всяка победа на частна маса ви носи 1 ботуш.', 'without access the text is the pre-Domino text')
  // Кампания без Домино: със достъп — изброява играта; без достъп — „всички игри“ (както преди Домино).
  eq(threeGames !== null && !threeGames.includes('Домино'), true)
  ok(/в Белот, Свара и „Не се сърди човече“/.test(threeGames ?? ''), `with access a campaign without Domino lists the games: ${threeGames}`)
  eq(hint(rule(false), false), 'Всяка победа на частна маса ви носи 1 ботуш.', 'without access: the pre-Domino text, no list')
  // Само Домино носи единици: със достъп — го назовава; без достъп — няма какво да се покаже.
  const onlyDomino: CampaignEarnRuleSet = { individual: new Map(), defaultRule: { enabled: true, belot: false, ludo: false, svara: false, domino: true, unitsPerWin: 2, creditMode: 'winner_only' }, tableKinds: null }
  ok((hint(onlyDomino, true) ?? '').includes('Домино'), 'with access it names Domino')
  eq(hint(onlyDomino, false), null, 'without access there is nothing to show')
  // Индивидуално правило за Домино със зрител без достъп: не се споменава и не влияе на броя на бройките.
  const withIndividual = rule(true, true)
  ok(!(hint(withIndividual, false) ?? '').includes('Домино'), 'an individual Domino rule is invisible without access')
  eq(hint(withIndividual, false), 'Всяка победа на частна маса ви носи 1 ботуш.', 'and does not change the other games\' text')
  // Подразбиращата се стойност е „с достъп“ (обратна съвместимост на извикванията).
  eq(hint(rule(true)), hint(rule(true), true))
})

// ── [U5] ──────────────────────────────────────────────────────────────────────────────────────────

await check('[U5] статично: видимостта извън „Игри“ (профилна статистика, подсказка), свързването, документацията, шевът остава само в tables/', () => {
  const read = (path: string): string => readFileSync(join(repoRoot, path), 'utf8')
  const popup = read('src/ui/overlays/renderPlayerProfilePopup.ts')
  ok(/export function setProfileStatsDominoVisible/.test(popup) && /visibleStatsGameOptions\(\)\.map\(/.test(popup) && !/PROFILE_STATS_GAME_OPTIONS\.map\(/.test(popup), 'the statistics menu offers Domino only with access')
  ok(/setProfileStatsDominoVisible\(canShowDominoEntry\(authSession\)\)/.test(read('src/app/lobby/createLobbyFlowController.ts')), 'the lobby controller feeds the same server signal as the "Игри" card')
  const index = read('server/src/index.ts')
  ok(/getProfileCampaignSummary\(profileId, \{ includeDomino: canSessionAccessDomino\(session\) \}\)/.test(index), 'the campaign summary hides Domino from viewers without access')
  ok(/setDominoPaidMatchesProvider\(\(\) => dominoAdmin\.isPaidMatchesEnabled\(\)\)/.test(index), 'the provider is wired from the live control')
  ok(/'dominoPaidMatchesEnabled' in body/.test(index) && /dominoPaidMatchesEnabled: nextDominoPaidMatchesEnabled/.test(index), 'the admin PATCH validates and stores the setting')
  ok(!/paidMatchesAvailable/.test(index), 'index.ts still never passes the test seam')
  // Админ панелът (статично; в браузър не е изпълняван): селектът е по подразбиране „Не“, включването иска потвърждение, стойността влиза в заявката.
  const lobbyScreen = read('src/app/lobby/renderLobbyScreen.ts')
  ok(/name="dominoPaidMatchesEnabled" data-admin-domino-paid-matches="1"/.test(lobbyScreen) && /dominoPaidMatchesEnabled: false,/.test(lobbyScreen), 'the admin form has the select and a closed fallback')
  ok(/\$\{settings\.dominoPaidMatchesEnabled \? '' : 'selected'\}>Не — затворени/.test(lobbyScreen), 'the closed option is the selected one by default')
  ok(/dominoPaidMatchesEnabled && !dominoPaidMatchesWasOn && !confirm\(/.test(lobbyScreen), 'turning the setting ON asks for confirmation (turning it OFF does not)')
  ok(/dominoPublicAccessEnabled: String\(data\.get\('dominoPublicAccessEnabled'\) \?\? '0'\) === '1',\s*\n\s*dominoPaidMatchesEnabled,/.test(lobbyScreen), 'the value is part of the submitted settings')
  // Шевът (константата и провайдерът) е САМО в tables/; извън нея — само чрез areDominoPaidMatchesOpen()/setDominoPaidMatchesProvider().
  const outside: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(path); continue }
      if (!path.endsWith('.ts')) continue
      const rel = path.slice(serverRoot.length + 1).replace(/\\/g, '/')
      if (rel.startsWith('src/games/domino/tables/')) continue
      if (/DOMINO_PAID_MATCHES_AVAILABLE\s*=/.test(readFileSync(path, 'utf8'))) outside.push(rel)
    }
  }
  walk(join(serverRoot, 'src'))
  eq(outside, [], 'the constant is defined only in tables/')
  const gate = read('server/src/games/domino/tables/dominoPaidMatchGate.ts')
  ok(/export const DOMINO_PAID_MATCHES_AVAILABLE = false as boolean/.test(gate), 'the code constant is still closed')
  const docs = read('docs/domino-architecture.md')
  ok(/## 55\. Етап 10/.test(docs) && /domino_paid_matches_enabled/.test(docs) && /check:domino-closed-test-stage10/.test(docs), 'section 55 documents the activation')
  ok(existsRunbook(), 'the runbook exists')
  function existsRunbook(): boolean { try { return readFileSync(join(repoRoot, 'docs/domino-stage10-runbook.md'), 'utf8').includes('FULL') } catch { return false } }
})

console.log(`\nDomino Stage 10 unit (check:domino-closed-test-unit-stage10): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions)`)
process.exit(failedChecks === 0 ? 0 : 1)
