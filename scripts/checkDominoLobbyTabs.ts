/**
 * checkDominoLobbyTabs — разделите „Чакащи“ / „Играещи“ / „Приключили“ в лобито на „Домино“ (чист статичен преглед, без браузър и без мрежа; рендирането е в checkDominoLobbyVisualDrive/реален браузър).
 * Проверява паритет с „Не се сърди човече“ (еталонът за отделното съобщение със списъци) и „Свара“ (прозорецът от 2 часа) и че всичко е свързано от сървъра до екрана.
 *
 *   [1] Табовете: същият ред, надписи, брояч, светъл и тъмен вариант; подредба на телефон (2 реда) и на десктоп (един ред) — стиловете са идентични с „Човече“ след нормализиране на имената
 *   [2] Съдържание: празни състояния, „Създай игра“ само в „Чакащи“, карти на играещ/приключил мач (вход, глас само при играещ, победител и край само при приключил), „Гледай“ само в „Играещи“ (раздел 67)
 *   [3] Обновяване: заявка при отваряне, при повторно свързване и при връщане; `setGames` заменя състоянието и не прекъсва отворена собствена чакалня; формата за създаване е в отделен host
 *   [4] Свързване: клиентски тип/съобщение/заявка ≡ протокола на сървъра; обработчик във flow контролера; main.ts; сървърът праща списъка и при старт/край/анулиране; прозорец 2 часа (константа на сървъра)
 *
 * Пускане (от корена): npm run check:domino-lobby-tabs
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = (...parts: string[]): string => readFileSync(join(root, ...parts), 'utf8').replace(/\r\n/g, '\n')
let passed = 0
let failed = 0
function check(label: string, fn: () => void): void {
  try { fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}

const domino = source('src', 'app', 'games', 'domino', 'createDominoLobbyController.ts')
const ludo = source('src', 'app', 'games', 'ludo', 'createLudoLobbyController.ts')
const flow = source('src', 'app', 'lobby', 'createLobbyFlowController.ts')
const main = source('src', 'main.ts')
const client = source('src', 'app', 'network', 'createGameServerClient.ts')
const serverProtocol = source('server', 'src', 'games', 'domino', 'protocol', 'dominoLobbyProtocol.ts')
const serverIndex = source('server', 'src', 'index.ts')

/** Тялото на функция/блок от `start` до първия ред `end` (на отстъп на функцията). */
function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start)
  assert.notEqual(from, -1, `не е намерено: ${start}`)
  const to = text.indexOf(end, from + start.length)
  assert.notEqual(to, -1, `не е намерен краят: ${end}`)
  return text.slice(from, to)
}
/** Нормализиране за сравнение с „Човече“: имената на игрите, префиксите на класовете и празните места. */
const normalize = (text: string): string => text.replace(/ludo/gi, 'G').replace(/domino/gi, 'G').replace(/\bdom-/g, 'g-').replace(/\bludo-/g, 'g-').replace(/\s+/g, ' ').trim()
/** Всички `style="…"` низове във фрагмент (без празните места) — визуалният контракт на елемента. */
const styles = (text: string): string[] => [...text.matchAll(/style="([^"]*)"/g)].map((match) => match[1]!.replace(/\s+/g, ''))

check('[1] табовете: ред „Чакащи“ → „Играещи“ → „Приключили“; стиловете (светъл и тъмен) и подредбата на телефон са като при „Човече“', () => {
  const order = (text: string): string[] => [...text.matchAll(/lifecycleTabButtonHtml\('(waiting|playing|finished)', '([^']+)', /g)].map((match) => `${match[1]}:${match[2]}`)
  assert.deepEqual(order(domino), ['waiting:Чакащи', 'playing:Играещи', 'finished:Приключили'])
  assert.deepEqual(order(ludo), order(domino), 'същите надписи и ред като „Човече“')

  const dominoButton = between(domino, 'function lifecycleTabButtonHtml(', '\n  function formatDateTime')
  const ludoButton = between(ludo, 'function lifecycleTabButtonHtml(', '\n  function renderTabbedList')
  const dominoStyles = styles(dominoButton).map((style) => style.replace('grid-area:${tab}', 'grid-area:${gridArea}'))
  assert.equal(dominoStyles.length, 6, 'светъл и тъмен вариант × (бутон + надпис + брояч)')
  assert.deepEqual(dominoStyles, styles(ludoButton), 'стиловете на табовете са идентични с „Човече“ (светъл и тъмен вариант)')
  assert.ok(dominoButton.includes('data-domino-tab-count="${count}"') && dominoButton.includes('data-domino-tab-badge="1"'), 'броячът е достъпен за проверки (data-атрибути)')
  assert.ok(dominoButton.includes('role="tab"') && dominoButton.includes('aria-selected='), 'достъпност: роля и избрано състояние')

  // Подредба: на десктоп — един ред (flex); на телефон (≤480px) — „Играещи“ + „Приключили“ на първия ред, „Чакащи“ под тях.
  assert.ok(/\.dom-tabs-row \{ display:flex; gap:8px;/.test(domino), 'десктоп: един ред')
  assert.ok(/\.dom-tabs-row \{ display:flex; gap:6px;/.test(domino), 'светъл мобилен: един ред')
  const mobile = domino.match(/@media \(max-width:\s*480px\) \{[\s\S]*?\.dom-tabs-row \{[^}]*\}/)
  assert.ok(mobile !== null, 'има мобилно правило (≤480px) за .dom-tabs-row')
  assert.ok(/grid-template-columns:1fr 1fr;\s*grid-template-areas:"playing finished" "waiting waiting"/.test(mobile![0]), 'телефон: „Играещи“ + „Приключили“, под тях „Чакащи“')
  const ludoMobile = ludo.match(/grid-template-areas:"playing finished" "waiting waiting"/)
  assert.ok(ludoMobile !== null, 'същата подредба като при „Човече“')
  assert.ok(/\[data-domino-lifecycle-tab\] \{ font-size:12px; \}/.test(domino), 'телефон: шрифт 12px като при „Човече“')
  assert.ok(domino.includes('[data-domino-lifecycle-tab]:hover { filter:brightness(1.1); }'), 'тъмен вариант: hover като при „Човече“')
  // Светлите цветове са същите като на останалите игри (виолетова гама).
  for (const color of ['#F4F0FF', '#D9CCFF', '#6941C6', '#7950E8', '#E4E7EC']) assert.ok(dominoButton.includes(color), `светъл цвят ${color}`)
  for (const color of ['rgba(212,165,32,0.18)', 'rgba(212,165,32,0.55)', '#f4c95b']) assert.ok(dominoButton.includes(color), `тъмен цвят ${color}`)
})

check('[2] съдържание: празни състояния, „Създай игра“ само в „Чакащи“, карти, „Гледай“ само в „Играещи“', () => {
  const list = between(domino, 'const content = lifecycleTab ===', 'return `${renderActionRow(')
  for (const text of ['В момента няма чакащи маси. Създай нова.', 'В момента няма играещи игри.', 'В момента няма приключили игри.']) assert.ok(list.includes(text), `празно състояние: ${text}`)
  assert.ok(ludo.includes('В момента няма играещи игри.') && ludo.includes('В момента няма приключили игри.'), 'същите текстове като при „Човече“')
  assert.ok(domino.includes("renderActionRow(lifecycleTab === 'waiting' ? createButton : '')"), '„Създай игра“ е само в „Чакащи“')
  assert.ok(ludo.includes("renderActionRow(lifecycleTab === 'waiting' ? createButton : '')"), '… както при „Човече“')

  const card = between(domino, 'function gameCardHtml(', '\n  function waitingInviteRoom')
  for (const marker of ['data-domino-game=', 'data-domino-game-kind=', 'Играе се', 'Приключила', 'Вход ', 'dom-slots', 'data-domino-game-winner', 'Победител: ', 'data-domino-game-finished-at', 'Приключила: ']) assert.ok(card.includes(marker), `картата съдържа: ${marker}`)
  assert.ok(/kind === 'playing'[^`]*voice|voice[^`]*kind === 'playing'/.test(card.replace(/\n/g, ' ')), 'знакът за глас е само при играещ мач')
  assert.ok(/kind === 'finished'/.test(card), 'победител и край — само при приключил')
  assert.ok(card.includes('Профилът не е достъпен') || domino.includes('UNKNOWN_PLAYER_NAME'), 'изтрит/непознат играч — „Профилът не е достъпен“')
  // Наблюдението (раздел 67) е само за „Играещи“: бутонът е само при kind === 'playing', само при подадена onWatch и не за собствен мач.
  assert.ok(/kind === 'playing' && options\.onWatch !== undefined/.test(card.replace(/\n/g, ' ')), '„Гледай“ е само в картата на играещ мач и само при подадено действие')
  assert.ok(!/kind === 'waiting'[^`]*data-domino-watch-match/.test(card.replace(/\n/g, ' ')), 'в чакащите няма „Гледай“')
  assert.ok(!/kind === 'finished'[^`]*data-domino-watch-match/.test(card.replace(/\n/g, ' ')), 'в приключилите няма „Гледай“')
})

check('[3] обновяване: заявка при отваряне, повторно свързване и връщане; setGames не прекъсва собствената чакалня; формата е в отделен host', () => {
  assert.ok(/onRefreshGames: \(\) => void/.test(domino), 'опцията на контролера')
  const tail = domino.slice(domino.indexOf('options.onRefresh()'), domino.indexOf('options.onRefresh()') + 160)
  assert.ok(tail.includes('options.onRefreshGames()'), 'заявката за играещи/приключили се праща заедно със списъка с маси (при отваряне)')
  const setGames = between(domino, 'setGames(playing: DominoGameListView[], finished: DominoGameListView[], serverNow?: number) {', '\n    /** domino_room_updated')
  assert.ok(setGames.includes('playingGames = playing') && setGames.includes('finishedGames = finished'), 'състоянието се заменя целиком')
  assert.ok(/if \(myRoom !== null && ownRoomOpen\) return\s+render\(\)/.test(setGames), 'при отворена собствена чакалня не се прерисува, иначе да')
  assert.ok(setGames.includes('computeFinishedDeadlines(finished, basis, Date.now())') && setGames.includes('scheduleFinishedExpiry()'), 'сроковете на приключилите се смятат при получаване и се насрочва изтичане')
  assert.ok(!/setInterval/.test(setGames), 'без периодично запитване')
  assert.ok(domino.includes("lifecycleTab = 'waiting' // поканената маса е в „Чакащи“"), 'покана → разделът „Чакащи“')
  assert.ok(domino.includes('data-domino-create-host'), 'формата за създаване е в отделен host (прерисуването на списъка не я трие)')

  assert.ok(flow.includes('onDominoGamesOpen?: () => void'), 'опция на flow контролера')
  assert.ok(flow.includes('onRefreshGames: () => options.onDominoGamesOpen?.()'), 'контролерът получава заявката')
  assert.ok(/options\.onDominoRoomsOpen\?\.\(\)\n(\s*\/\/[^\n]*\n)?\s*options\.onDominoGamesOpen\?\.\(\)/.test(flow), 'при повторно свързване се искат и двата списъка')
  const handler = between(flow, "if (message.type === 'domino_games_list') {", '\n    }')
  assert.ok(handler.includes('setGames(message.playing, message.finished, message.serverNow)') && handler.includes('return true'), 'обработчик на domino_games_list (със сървърното „сега“)')
  assert.ok(main.includes('onDominoGamesOpen: () => { client.requestDominoGamesList() }'), 'main.ts свързва заявката')
})

check('[4] свързване: клиентски типове ≡ протокола на сървъра; сървърът праща списъка при старт/край/анулиране; прозорец 2 ч', () => {
  const fields = (text: string, name: string): string[] => {
    const body = between(text, `export type ${name} = {`, '\n}')
    return [...body.matchAll(/^\s*([a-zA-Z]+)(\?)?:/gm)].map((match) => `${match[1]}${match[2] ?? ''}`).sort()
  }
  assert.deepEqual(fields(client, 'DominoGameListView'), fields(serverProtocol, 'DominoGameListView'), 'DominoGameListView: еднакви полета на клиента и сървъра')
  assert.ok(client.includes("export type DominoGameOccupantView = { profileId: string; displayName: string | null; avatarUrl: string | null }"), 'играч: име/снимка могат да липсват')
  assert.ok(serverProtocol.includes("export type DominoGameOccupantView = { profileId: string; displayName: string | null; avatarUrl: string | null }"), '… и на сървъра')
  assert.ok(client.includes("| { type: 'request_domino_games_list'; requestId?: string }") && client.includes("'domino_games_list'"), 'съобщенията са познати на клиента')
  assert.ok(client.includes("send({ type: 'request_domino_games_list', ...dominoRequestFields(requestId) })"), 'заявката се праща')
  assert.ok(/requestDominoGamesList,/.test(client), 'функцията е в публичния обект')
  assert.ok(/DOMINO_FINISHED_VISIBILITY_HOURS = 2\b/.test(serverProtocol), 'приключилите са за последните 2 часа (като при „Свара“ и „Човече“)')
  assert.ok(/DOMINO_FINISHED_VISIBILITY_MS = 2 \* 60 \* 60 \* 1000\b/.test(source('src', 'app', 'games', 'domino', 'dominoFinishedWindow.ts')), 'клиентският прозорец е същите 2 часа като на сървъра')
  assert.ok(/serverNow\?: number/.test(client.slice(client.indexOf('export type DominoGamesListMessage'), client.indexOf('export type DominoGamesListMessage') + 400)) && /serverNow\?: number/.test(serverProtocol.slice(serverProtocol.indexOf('export type DominoGamesListMessage'), serverProtocol.indexOf('export type DominoGamesListMessage') + 600)), 'serverNow е в съобщението на клиента и на сървъра')
  assert.ok(/const LUDO_FINISHED_VISIBILITY_HOURS = 2\b/.test(serverIndex), '„Човече“ също е 2 часа (еталонът)')
  // Разпращане: старт, край и анулиране на мач.
  const matchModule = source('server', 'src', 'games', 'domino', 'integration', 'dominoMatchModule.ts')
  assert.ok(serverIndex.includes('onLobbyGamesChanged: () => dominoLobby.notifyGamesChanged(),'), 'index.ts: старт и край на мач → лобито')
  assert.ok(matchModule.includes('try { deps.onMatchStarted?.(matchId) } finally { notifyLobbyGamesChanged() }'), 'модулът: след доказан старт → нов списък (и при грешка в другата куки)')
  assert.ok(matchModule.includes("if (note.kind === 'match-finished') notifyLobbyGamesChanged()"), 'модулът: след записан край → нов списък')
  assert.ok(serverIndex.includes('onMatchStarted: (matchId) => dominoMatchChannel.onMatchStarted(matchId)') && serverIndex.includes('onMatchNotification: (note) => dominoMatchChannel.onNotification(note)'), 'връзките към канала на мача (договорът на 5Е) са непроменени')
  assert.ok(/onMatchCancelled\([\s\S]{0,300}notifyGamesChanged\(\)/.test(serverIndex), 'анулиран мач → нов списък')
  assert.ok(serverIndex.includes("case 'request_domino_games_list':"), 'съобщението е защитено при изключване на сървъра (shutdown guard)')
})

console.log(`\nDomino lobby tabs (checkDominoLobbyTabs): ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
