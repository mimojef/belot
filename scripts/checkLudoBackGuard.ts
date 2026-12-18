/**
 * checkLudoBackGuard.ts — S1А-2 (net-recovery, D1): history guard за Ludo мач на играч.
 *
 * Бърза проверка без браузър и без сървър:
 *   [U*] createLudoBackGuard върху симулиран history стек (T-BG5, T-BG7, „историята не расте“)
 *   [S*] статични проверки на кабелажа (T-BG9: без флаг/netFlags/override; Back никога не вика
 *        requestExit() директно; source на трите пътя; guard само за играч, не за зрител)
 *
 * Пуска се: npx tsx scripts/checkLudoBackGuard.ts
 * Реалното поведение в браузър (T-BG1…T-BG8) е в checkLudoBackGuardReal.ts.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLudoBackGuard, LUDO_BACK_GUARD_STATE_KEY, type LudoBackGuardHost } from '../src/app/games/ludo/ludoBackGuard'

let passed = 0
let failed = 0
function check(label: string, run: () => void): void {
  try { run(); passed++; console.log(`  PASS  ${label}`) } catch (error) {
    failed++
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 600) : String(error)}`)
  }
}

// ── Симулиран браузърен history стек (pushState реже „напред“, като в реалния браузър) ──
type Entry = { state: unknown; url: string }
function createFakeHistory(initialUrl: string) {
  const entries: Entry[] = [{ state: null, url: initialUrl }]
  let index = 0
  const pathOf = (url: string) => url.split('?')[0]!
  const host: LudoBackGuardHost = {
    getState: () => entries[index]!.state,
    getUrl: () => entries[index]!.url,
    getPathname: () => pathOf(entries[index]!.url),
    pushState: (state, url) => { entries.splice(index + 1); entries.push({ state, url }); index++ },
    replaceState: (state, url) => { entries[index] = { state, url } },
  }
  return {
    host,
    entries,
    get index() { return index },
    get length() { return entries.length },
    /** Потребителско „Назад“: само отмества указателя; popstate се вдига от повикващия. */
    back(): boolean { if (index === 0) return false; index--; return true },
    /** Нова страница/презареждане: записите остават (с маркера в state), указателят е същият. */
  }
}

const GUARD_URL = '/games/ludo'

console.log('\ncheckLudoBackGuard\n')

check('[U1] ensure() добавя точно ЕДИН запис със същия адрес и маркер', () => {
  const h = createFakeHistory(GUARD_URL)
  const guard = createLudoBackGuard(h.host)
  assert.equal(h.length, 1)
  guard.ensure()
  assert.equal(h.length, 2)
  assert.equal(h.entries[1]!.url, GUARD_URL)
  assert.equal((h.entries[1]!.state as Record<string, unknown>)[LUDO_BACK_GUARD_STATE_KEY], true)
  assert.equal(guard.isGuardEntry(), true)
})

check('[U2] ensure() е идемпотентно — повторно монтиране не трупа записи', () => {
  const h = createFakeHistory(GUARD_URL)
  const guard = createLudoBackGuard(h.host)
  guard.ensure(); guard.ensure(); guard.ensure()
  assert.equal(h.length, 2)
})

check('[U3] T-BG7: reload — нов guard обект (празна памет) върху същия запис с маркер → историята не расте', () => {
  const h = createFakeHistory(GUARD_URL)
  createLudoBackGuard(h.host).ensure()
  assert.equal(h.length, 2)
  const afterReload = createLudoBackGuard(h.host) // нова страница: guardUrl е изгубен, маркерът е в history.state
  afterReload.ensure()
  assert.equal(h.length, 2, 'без втори запис след reload')
  // …и възстановяването след Back работи с адреса, прочетен от записа
  assert.equal(h.back(), true)
  afterReload.restoreAfterBack()
  assert.equal(h.length, 2)
  assert.equal(h.entries[h.index]!.url, GUARD_URL)
})

check('[U4] T-BG5: многократно „Назад“ — всеки път един запис срещу изразходвания; дължината е постоянна', () => {
  const h = createFakeHistory(GUARD_URL)
  const guard = createLudoBackGuard(h.host)
  guard.ensure()
  const length = h.length
  for (let i = 0; i < 25; i++) {
    assert.equal(h.back(), true, `Back #${i + 1} има къде да отиде (в документа)`)
    guard.restoreAfterBack()
    assert.equal(h.length, length, `дължина след Back #${i + 1}`)
    assert.equal(guard.isGuardEntry(), true, `guard след Back #${i + 1}`)
    assert.equal(h.entries[h.index]!.url, GUARD_URL)
  }
})

check('[U5] Back към запис с ДРУГ адрес (пряк вход) → guard-ът се връща на СВОЯ адрес', () => {
  const h = createFakeHistory('/lobby')
  h.host.pushState(null, '/games/ludo?x=1') // предишният запис е друг адрес
  const guard = createLudoBackGuard(h.host)
  guard.ensure()
  assert.equal(h.entries[h.index]!.url, '/games/ludo?x=1')
  h.back() // сега сме на /games/ludo?x=1 (негардиран запис)
  guard.restoreAfterBack()
  assert.equal(h.entries[h.index]!.url, '/games/ludo?x=1')
  assert.equal(guard.isGuardEntry(), true)
})

check('[U6] restoreAfterBack() без предварително ensure() е no-op (няма какво да върне)', () => {
  const h = createFakeHistory(GUARD_URL)
  const guard = createLudoBackGuard(h.host)
  guard.restoreAfterBack()
  assert.equal(h.length, 1)
})

check('[U7] navigateAfterMatch: от guard запис → replace (не расте); иначе push; на целевия адрес → нищо', () => {
  const h = createFakeHistory(GUARD_URL)
  const guard = createLudoBackGuard(h.host)
  guard.ensure()
  assert.equal(h.length, 2)
  guard.navigateAfterMatch('/games')
  assert.equal(h.length, 2, 'guard записът е използван като целеви')
  assert.equal(h.entries[h.index]!.url, '/games')
  assert.equal(guard.isGuardEntry(), false)
  guard.navigateAfterMatch('/games')
  assert.equal(h.length, 2, 'вече на /games → без навигация')
  // без guard (напр. стар поток) — обикновен push, както преди
  const h2 = createFakeHistory(GUARD_URL)
  createLudoBackGuard(h2.host).navigateAfterMatch('/games')
  assert.equal(h2.length, 2)
  assert.equal(h2.entries[h2.index]!.url, '/games')
})

check('[U8] нетно: мач от начало до край добавя точно един запис (/games) — колкото и преди S1А-2', () => {
  const h = createFakeHistory(GUARD_URL)
  const before = h.length
  const guard = createLudoBackGuard(h.host)
  guard.ensure()
  h.back(); guard.restoreAfterBack() // потребителят натиска Back и отказва
  h.back(); guard.restoreAfterBack() // …отново
  guard.navigateAfterMatch('/games') // потвърждение → ludo_match_left
  assert.equal(h.length, before + 1)
})

check('[U9] маркерът пази останалите ключове на state; след мач state е чист', () => {
  const h = createFakeHistory(GUARD_URL)
  h.host.replaceState({ other: 1 }, GUARD_URL)
  const guard = createLudoBackGuard(h.host)
  guard.ensure()
  assert.deepEqual(h.entries[h.index]!.state, { other: 1, [LUDO_BACK_GUARD_STATE_KEY]: true })
  guard.navigateAfterMatch('/games')
  assert.deepEqual(h.entries[h.index]!.state, {})
})

// ── Статични проверки на кабелажа ──
const root = process.cwd()
const read = (path: string) => readFileSync(join(root, path), 'utf8').replace(/\r\n/g, '\n')
const guardSrc = read('src/app/games/ludo/ludoBackGuard.ts')
const lobbySrc = read('src/app/lobby/createLobbyFlowController.ts')
const ludoSrc = read('src/app/games/ludo/createLudoFlowController.ts')
const clientSrc = read('src/app/network/createGameServerClient.ts')
const mainSrc = read('src/main.ts')
// Само кодови редове: без редове-коментари (// … и блок-коментари по редове). Наивно, но не изяжда код.
const stripComments = (src: string) => src.split('\n').filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).join('\n')

check('[S1] T-BG9: guard модулът няма импорти и не чете netFlags / override / storage / флагове', () => {
  const code = stripComments(guardSrc)
  assert.equal(/^\s*import\s/m.test(code), false, 'без импорти')
  for (const forbidden of [/netFlags/i, /net\.override/, /pika\.net/, /localStorage/, /sessionStorage/, /isLudoFeatureEnabled/, /featureFlag/i, /bucket/i]) {
    assert.equal(forbidden.test(code), false, `забранено: ${forbidden}`)
  }
})

check('[S2] T-BG9: кабелажът на guard-а в лобито не е зад флаг (без netFlags/override наблизо)', () => {
  assert.equal(/netFlags|pika\.net\.override/i.test(stripComments(lobbySrc)), false, 'createLobbyFlowController не споменава netFlags/override')
  const popstate = lobbySrc.slice(lobbySrc.indexOf("window.addEventListener('popstate'"))
  const block = popstate.slice(0, popstate.indexOf('applyRouteSeo(path)'))
  assert.match(block, /_ludoController\.handleSystemBack\(\)/)
  assert.match(block, /_ludoBackGuard\.restoreAfterBack\(\)/)
  assert.equal(/_ludoController\.requestExit\(\)/.test(block), false, 'popstate никога не вика requestExit() директно за играч')
})

check('[S3] приоритетът на popstate е запазен: image viewer → тема → Ludo мач → Ludo лоби → Свара', () => {
  const popstate = lobbySrc.slice(lobbySrc.indexOf("window.addEventListener('popstate'"))
  const block = popstate.slice(0, popstate.indexOf('applyRouteSeo(path)'))
  const order = ['handleWindowPopstate()', 'handleTopicThreadPopstate()', '_ludoController', '_ludoLobbyController', 'svaraActiveGame']
  let last = -1
  for (const marker of order) {
    const at = block.indexOf(marker)
    assert.ok(at > last, `${marker} е след предишния в реда`)
    last = at
  }
})

check('[S4] guard се вдига само при монтиране на играч, не при зрител', () => {
  assert.equal((lobbySrc.match(/_ludoBackGuard\.ensure\(\)/g) ?? []).length, 1, 'ensure() е точно на едно място')
  const ensureAt = lobbySrc.indexOf('_ludoBackGuard.ensure()')
  const participantAt = lobbySrc.indexOf('async function openLudoGameOverlay')
  const spectatorAt = lobbySrc.indexOf('async function mountLudoSpectatorController')
  assert.ok(participantAt > -1 && spectatorAt > -1 && participantAt < ensureAt && ensureAt < spectatorAt, 'ensure() е в participant mount-а, преди spectator mount-а')
  const spectatorBody = lobbySrc.slice(spectatorAt, lobbySrc.indexOf('function shouldSuppressLobbyRender'))
  assert.equal(/_ludoBackGuard/.test(spectatorBody), false, 'spectator mount-ът не пипа guard-а')
})

check('[S5] source: Back → back_confirm, бутон „Изход“ → exit_confirm, „ОК“ след край → end_ack', () => {
  assert.match(ludoSrc, /handleSystemBack\(\): boolean[\s\S]*?openExitConfirmPopup\('back_confirm'\)/)
  // Бутонът вика openExitConfirmPopup() без аргумент (непроменено; checkLudoSpectatorFrontend [S7]) → default 'exit_confirm'
  assert.match(ludoSrc, /else openExitConfirmPopup\(\)\n/)
  assert.match(ludoSrc, /function openExitConfirmPopup\(source: Extract<LudoLeaveSource, 'back_confirm' \| 'exit_confirm'> = 'exit_confirm'\)/)
  assert.match(ludoSrc, /requestExit\(exitConfirmSource\)/)
  assert.match(lobbySrc, /onLudoMatchLeave\?\.\(matchId, 'end_ack'\)/)
  assert.match(lobbySrc, /onExit: \(matchId, source\) => \{\s*if \(matchId\) options\.onLudoMatchLeave\?\.\(matchId, source\)/)
  // S1Б: връща boolean (кадърът е изпратен), за да може изпуснат end_ack да се запомни; единственият кадър остава leaveLudoMatch
  assert.match(mainSrc, /onLudoMatchLeave: \(matchId, source\) => client\.leaveLudoMatch\(matchId, source\)/)
})

check('[S6] leave_ludo_match се праща само през onLudoMatchLeave (потвърдено напускане + end_ack)', () => {
  const sites = [...stripComments(lobbySrc).matchAll(/onLudoMatchLeave\?\./g)]
  assert.equal(sites.length, 3, 'точно три call site-а в лобито (потвърдено напускане, end_ack, повторно изпращане на изпуснат end_ack по нова връзка — S1Б D14а)')
  assert.equal((stripComments(mainSrc).match(/leaveLudoMatch\(/g) ?? []).length, 1)
})

check('[S7] зрител: handleSystemBack не отваря потвърждение и връща false (без guard)', () => {
  const body = ludoSrc.slice(ludoSrc.indexOf('function handleSystemBack'), ludoSrc.indexOf('function mountGameEndPopup'))
  assert.match(body, /if \(isSpectator\) \{\s*requestExit\(\)\s*return false\s*\}/)
})

check('[S8] клиентският кадър без source е идентичен със старата форма; със source — само допълнително поле', () => {
  assert.match(clientSrc, /trySend\(source === undefined \? \{ type: 'leave_ludo_match', matchId \} : \{ type: 'leave_ludo_match', matchId, source \}\)/)
  assert.match(clientSrc, /export type LudoLeaveSource = 'back_confirm' \| 'exit_confirm' \| 'end_ack'/)
})

check('[S9] приключила игра: потвърждението не се отваря (status finished) — Back няма как да прати leave', () => {
  const body = ludoSrc.slice(ludoSrc.indexOf('function openExitConfirmPopup'), ludoSrc.indexOf('function handleSystemBack'))
  assert.match(body, /engineState\.status === 'finished'\) return/)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
