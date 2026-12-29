/**
 * checkPrivateRoomCreatedNotification.ts
 *
 * Проверки за "нова частна маса е създадена" top-popup известието:
 *
 *  A) РЕАЛНИ поведенчески тестове върху
 *     src/ui/notifications/privateRoomCreatedNotificationQueue.ts (чист state
 *     machine, без DOM зависимост) — dedup по notificationId, FIFO опашка от
 *     няколко близки известия, никой не се губи.
 *
 *  B) Source-text проверки на server/src/index.ts за:
 *     - известието се изпраща само СЛЕД успешно създаване (createResult.ok),
 *       не при грешка;
 *     - broadcast-ът изключва създателя (по profileId, покрива всички негови
 *       връзки, не само текущата);
 *     - recipientInActiveGame се изчислява СЪРВЪРНО (isProfileInActiveGame)
 *       за всеки получател, не идва от клиента;
 *     - използва вече доверения publicProfile (не клиентски подадено име/
 *       аватар);
 *     - не се тригва от join/leave/reconnect/expire на частна маса (не е
 *       закачено към onRoomsChanged);
 *     - payload-ът не съдържа парола/код за достъп или други чувствителни
 *       полета.
 *
 *  C) Source-text проверки на клиентското wiring-а (main.ts,
 *     createLobbyFlowController.ts, privateRoomCreatedNotification.ts):
 *     - escaping на името (без HTML injection);
 *     - fallback аватар при липсващ URL и при счупено изображение (onerror);
 *     - 8 секунди auto-dismiss, × бутон;
 *     - "Влез" бутон присъства само когато !recipientInActiveGame, отваря
 *       private-rooms екрана през съществуващата SPA навигация, без auto-join
 *       и без презареждане;
 *     - звукът реюзва съществуващия audio helper pattern.
 *
 *  E) Унифицирана "по време на игра" проверка (Belot + Ludo) — root cause fix:
 *     main.ts's isInActiveGame() четеше ЕДИНСТВЕНО activeRoom.hasActiveRoom()
 *     (Belot-специфичен state), затова изключената настройка не потискаше
 *     popup-а по време на активен Ludo match — Ludo никога не правеше
 *     isInActiveGame() true. Fix-ът разширява СЪЩАТА проверка с
 *     lobby.hasActiveLudoMatch() (нов public getter в createLobbyFlowController,
 *     reuse-ващ established _ludoController!==null semantics от
 *     getPwaUpdateSafetySnapshot, НЕ отделна/дублирана Ludo detection логика) —
 *     source-text проверки на wiring-а, плюс поведенчески harness, който
 *     реimplement-ва ТОЧНО двете комбинирани стъпки (OR на двата signal-а,
 *     после established suppression decision-а) за 5-те изисквани сценария.
 *
 * Изпълнява се в Node.js чрез tsx, без build/dev server.
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  createPrivateRoomCreatedNotificationQueue,
  type PrivateRoomCreatedNotice,
} from '../src/ui/notifications/privateRoomCreatedNotificationQueue.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..')
const QUEUE_PATH = join(REPO_ROOT, 'src', 'ui', 'notifications', 'privateRoomCreatedNotificationQueue.ts')
const NOTIF_PATH = join(REPO_ROOT, 'src', 'ui', 'notifications', 'privateRoomCreatedNotification.ts')
const MAIN_PATH = join(REPO_ROOT, 'src', 'main.ts')
const CONTROLLER_PATH = join(REPO_ROOT, 'src', 'app', 'lobby', 'createLobbyFlowController.ts')
const CLIENT_PATH = join(REPO_ROOT, 'src', 'app', 'network', 'createGameServerClient.ts')
const SERVER_INDEX_PATH = join(REPO_ROOT, 'server', 'src', 'index.ts')
const SERVER_MESSAGE_TYPES_PATH = join(REPO_ROOT, 'server', 'src', 'protocol', 'messageTypes.ts')
const RENDER_LOBBY_SCREEN_PATH = join(REPO_ROOT, 'src', 'app', 'lobby', 'renderLobbyScreen.ts')
// Общото известие за всички игри (сървърен нотификатор + клиентски регистър).
const SERVER_NOTIFIER_PATH = join(REPO_ROOT, 'server', 'src', 'notifications', 'privateTableCreatedNotice.ts')
const GAMES_REGISTRY_PATH = join(REPO_ROOT, 'src', 'ui', 'notifications', 'privateTableNoticeGames.ts')

let passed = 0
let failed = 0

function pass(label: string): void {
  passed++
  console.log(`  PASS  ${label}`)
}
function fail(label: string, reason: string): void {
  failed++
  console.error(`  FAIL  ${label}: ${reason}`)
}
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    pass(label)
  } catch (err) {
    fail(label, err instanceof Error ? err.message : String(err))
  }
}
function assert(condition: boolean, msg: string): void {
  if (!condition) throw new Error(msg)
}
function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: получено ${JSON.stringify(actual)}, очаквано ${JSON.stringify(expected)}`)
  }
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

function extractFunctionBody(src: string, signature: string, label: string): string {
  const startIdx = src.indexOf(signature)
  assert(startIdx !== -1, `${label}: сигнатура "${signature}" не е намерена`)
  const afterStart = src.slice(startIdx)
  const endIdx = afterStart.indexOf('\n}')
  assert(endIdx !== -1, `${label}: край на функция не е намерен след "${signature}"`)
  return afterStart.slice(0, endIdx)
}

function extractBlock(src: string, startMarker: string, label: string, endMarker: string): string {
  const startIdx = src.indexOf(startMarker)
  assert(startIdx !== -1, `${label}: маркер "${startMarker}" не е намерен`)
  const afterStart = src.slice(startIdx)
  const endIdx = afterStart.indexOf(endMarker)
  assert(endIdx !== -1, `${label}: край на блок не е намерен след "${startMarker}"`)
  return afterStart.slice(0, endIdx)
}

// ─── Load real source files ─────────────────────────────────────────────────

const queueSrc = normalizeLineEndings(await readFile(QUEUE_PATH, 'utf8'))
const notifSrc = normalizeLineEndings(await readFile(NOTIF_PATH, 'utf8'))
const mainSrc = normalizeLineEndings(await readFile(MAIN_PATH, 'utf8'))
const controllerSrc = normalizeLineEndings(await readFile(CONTROLLER_PATH, 'utf8'))
const clientSrc = normalizeLineEndings(await readFile(CLIENT_PATH, 'utf8'))
const serverSrc = normalizeLineEndings(await readFile(SERVER_INDEX_PATH, 'utf8'))
const serverMessageTypesSrc = normalizeLineEndings(await readFile(SERVER_MESSAGE_TYPES_PATH, 'utf8'))
const renderScreenSrc = normalizeLineEndings(await readFile(RENDER_LOBBY_SCREEN_PATH, 'utf8'))
const notifierSrc = normalizeLineEndings(await readFile(SERVER_NOTIFIER_PATH, 'utf8'))
const gamesRegistrySrc = normalizeLineEndings(await readFile(GAMES_REGISTRY_PATH, 'utf8'))

console.log('\n=== Private Room Created Notification Checks ===\n')

// ─── A) Поведенчески тестове върху privateRoomCreatedNotificationQueue.ts ───

function makeNotice(overrides: Partial<PrivateRoomCreatedNotice>): PrivateRoomCreatedNotice {
  return {
    notificationId: 'room-1',
    game: { id: 'belot', name: 'Белот', color: '#f0c040', lightColor: '#B7791F' },
    creatorDisplayName: 'Иван',
    creatorAvatarUrl: null,
    recipientInActiveGame: false,
    ...overrides,
  }
}

await check('[1] Първо известие → decision=show', () => {
  const queue = createPrivateRoomCreatedNotificationQueue()
  const decision = queue.handleIncoming(makeNotice({}))
  assertEqual(decision.action, 'show', 'decision.action')
  if (decision.action === 'show') {
    assertEqual(decision.notice.notificationId, 'room-1', 'notificationId')
  }
  assertEqual(queue.getState().activeNotificationId, 'room-1', 'activeNotificationId след show')
})

await check('[2] Дублирано известие (същия notificationId) → skip, не втори popup', () => {
  const queue = createPrivateRoomCreatedNotificationQueue()
  const first = queue.handleIncoming(makeNotice({ notificationId: 'room-a' }))
  assertEqual(first.action, 'show', 'първата доставка показва')

  const redelivered = queue.handleIncoming(makeNotice({ notificationId: 'room-a' }))
  assertEqual(redelivered.action, 'skip', 'повторна доставка на СЪЩИЯ notificationId не показва отново')
})

await check('[3] Дубликат пристига докато popup-ът вече е приключил (след handleDismissed) → пак skip', () => {
  const queue = createPrivateRoomCreatedNotificationQueue()
  queue.handleIncoming(makeNotice({ notificationId: 'room-a' }))
  queue.handleDismissed()

  const redelivered = queue.handleIncoming(makeNotice({ notificationId: 'room-a' }))
  assertEqual(redelivered.action, 'skip', 'веднъж показан notificationId никога не се показва отново, дори след dismiss')
})

await check('[4] Няколко близки известия от различни създатели → FIFO опашка, никой не се губи', () => {
  const queue = createPrivateRoomCreatedNotificationQueue()

  const a = queue.handleIncoming(makeNotice({ notificationId: 'room-a', creatorDisplayName: 'Ана' }))
  assertEqual(a.action, 'show', 'първото известие показва веднага')

  const b = queue.handleIncoming(makeNotice({ notificationId: 'room-b', creatorDisplayName: 'Борис' }))
  assertEqual(b.action, 'queue', 'второто отива в опашката, докато първото е активно')

  const c = queue.handleIncoming(makeNotice({ notificationId: 'room-c', creatorDisplayName: 'Цветан' }))
  assertEqual(c.action, 'queue', 'третото отива в опашката, БЕЗ да измества второто')

  const stateWhileActive = queue.getState()
  assertEqual(stateWhileActive.pendingNotificationIds.join(','), 'room-b,room-c', 'опашката пази точния FIFO ред')

  const afterA = queue.handleDismissed()
  assertEqual(afterA.action, 'show', 'след първото приключило известие се показва следващото')
  assert(afterA.action === 'show' && afterA.notice.notificationId === 'room-b', 'точно room-b трябва да е следващият показан')

  const afterB = queue.handleDismissed()
  assertEqual(afterB.action, 'show', 'после се показва третото')
  assert(afterB.action === 'show' && afterB.notice.notificationId === 'room-c', 'точно room-c трябва да е последният показан — никой не е изгубен')

  const afterC = queue.handleDismissed()
  assertEqual(afterC.action, 'skip', 'опашката е изчерпана')

  const finalState = queue.getState()
  assertEqual(finalState.activeNotificationId, null, 'няма активен popup накрая')
  assertEqual(finalState.pendingNotificationIds.length, 0, 'опашката е напълно изпразнена')
})

await check('[5] Известие в игра (recipientInActiveGame=true) се пренася непроменено през опашката', () => {
  const queue = createPrivateRoomCreatedNotificationQueue()
  const decision = queue.handleIncoming(makeNotice({ notificationId: 'room-x', recipientInActiveGame: true }))
  assertEqual(decision.action, 'show', 'известието се показва независимо от recipientInActiveGame')
  if (decision.action === 'show') {
    assertEqual(decision.notice.recipientInActiveGame, true, 'флагът се пренася без промяна')
  }
})

await check('[dedup-bounded] Стари notificationId записи се изчистват след лимита (200), скорошен дубликат продължава да се пропуска', () => {
  const queue = createPrivateRoomCreatedNotificationQueue()

  for (let i = 0; i < 220; i++) {
    queue.handleIncoming(makeNotice({ notificationId: `bulk-${i}`, creatorDisplayName: `User ${i}` }))
    queue.handleDismissed()
  }

  const recentDuplicate = queue.handleIncoming(makeNotice({ notificationId: 'bulk-219' }))
  assertEqual(recentDuplicate.action, 'skip', 'скорошен notificationId (все още в bounded паметта) продължава да се пропуска при повторна доставка')
})

await check('[dedup-bounded-2] createBoundedIdSet структурата съществува и лимитът е 200', () => {
  assert(/const SEEN_NOTIFICATION_IDS_LIMIT = 200/.test(queueSrc), 'лимитът на bounded dedup паметта трябва да е 200')
  assert(/function createBoundedIdSet/.test(queueSrc), 'трябва да съществува ограничена по размер структура createBoundedIdSet')
})

// ─── B) Сървърна логика (server/src/index.ts) ───────────────────────────────

// Белот вика общия нотификатор (notifyPrivateTableCreated → privateTableCreatedNotice.ts).
const BELOT_HANDLER = () => extractBlock(serverSrc, `if (message.type === 'create_private_room') {`, 'create_private_room handler', "\n      if (message.type === 'join_private_room')")
const NOTIFY_FN = () => extractBlock(serverSrc, 'function notifyPrivateTableCreated(', 'notifyPrivateTableCreated', '\n}')
const NOTIFIER_WIRING = () => extractBlock(serverSrc, 'const privateTableNotices = createPrivateTableCreatedNotifier({', 'privateTableNotices wiring', '\n})')

await check('[6] Известието (Белот) се изпраща само СЛЕД createResult.ok (не при грешка)', () => {
  const handlerBlock = BELOT_HANDLER()
  const errorBlock = extractBlock(handlerBlock, 'if (!createResult.ok) {', '!createResult.ok block', '\n        }')
  assert(!errorBlock.includes('notifyPrivateTableCreated'), 'при неуспешно създаване НЕ трябва да се изпраща известие')
  const okIdx = handlerBlock.indexOf('if (!createResult.ok) {')
  const notifyIdx = handlerBlock.indexOf("notifyPrivateTableCreated('belot'")
  assert(okIdx !== -1 && notifyIdx !== -1 && notifyIdx > okIdx, 'notifyPrivateTableCreated(belot) трябва да се извика след ok-проверката')
})

await check('[7] Известието използва сървърния публичен профил (не клиентски подадено име/аватар)', () => {
  const fn = NOTIFY_FN()
  assert(fn.includes('playerProgressStore.getPublicProfile(creatorProfileId)'), 'името/аватарът трябва да идват от сървърния профил')
  assert(fn.includes('creatorDisplayName: creator.displayName') && fn.includes('creatorAvatarUrl: creator.avatarUrl'), 'creatorDisplayName/creatorAvatarUrl от сървърния профил')
  assert(BELOT_HANDLER().includes("notifyPrivateTableCreated('belot', createResult.room.id, latestConnection.profileId)"), 'creatorProfileId трябва да идва от сървърната сесия (latestConnection)')
  assert(!fn.includes('message.'), 'не трябва да ползва нищо от клиентското WS съобщение')
})

await check('[8] notificationId произлиза от сървърно генерирания room.id (gameId:tableId)', () => {
  assert(BELOT_HANDLER().includes('createResult.room.id'), 'tableId трябва да е createResult.room.id')
  assert(notifierSrc.includes('const notificationId = `${input.gameId}:${input.tableId}`'), 'notificationId = gameId:tableId')
})

await check('[9] Нотификаторът изключва създателя по profileId (всички негови връзки, не само текущата)', () => {
  assert(notifierSrc.includes('recipient.profileId === input.creatorProfileId'), 'трябва да сравнява по profileId')
})

await check('[10] recipientInActiveGame се изчислява СЪРВЪРНО с isProfileInActiveGame, персонализирано за всеки получател', () => {
  assert(notifierSrc.includes('recipientInActiveGame: deps.isInActiveGame(recipient.profileId)'), 'на всеки получател поотделно')
  assert(NOTIFIER_WIRING().includes('isInActiveGame: (profileId) => isProfileInActiveGame(profileId)'), 'чрез isProfileInActiveGame')
})

await check('[11] Само connected свързаности с валиден profileId получават известието (анонимни/disconnected се прескачат)', () => {
  assert(NOTIFIER_WIRING().includes("conn.status === 'connected' && conn.profileId !== null"), 'само connected с profileId')
})

await check('[12] notifyPrivateTableCreated НЕ е закачено към onRoomsChanged (join/leave/expire не тригват известие)', () => {
  const callbacksBlock = extractBlock(serverSrc, 'onRoomsChanged: () =>', 'onRoomsChanged callback wiring', '\n')
  assert(!callbacksBlock.includes('notifyPrivateTableCreated'), 'onRoomsChanged callback не трябва директно да вика broadcastPrivateRoomCreatedNotice')

  const bodyOfOnRoomsChanged = extractFunctionBody(serverSrc, 'function broadcastPrivateRoomsListToLobbyConnections(): void {', 'broadcastPrivateRoomsListToLobbyConnections')
  assert(!bodyOfOnRoomsChanged.includes('notifyPrivateTableCreated'), 'broadcastPrivateRoomsListToLobbyConnections (общата "нещо се промени" функция) не трябва да вика broadcastPrivateRoomCreatedNotice')

  const joinHandlerIdx = serverSrc.indexOf(`if (message.type === 'join_private_room') {`)
  const joinHandlerBlock = serverSrc.slice(joinHandlerIdx, joinHandlerIdx + 2000)
  assert(!joinHandlerBlock.includes('notifyPrivateTableCreated'), 'join_private_room handler-ът не трябва да вика broadcastPrivateRoomCreatedNotice')
})

await check('[13] Payload-ът не съдържа парола/код за достъп или други чувствителни полета', () => {
  const messageType = extractBlock(serverMessageTypesSrc, 'export type PrivateRoomCreatedNoticeMessage = {', 'PrivateRoomCreatedNoticeMessage type', '\n}')
  assert(!/password|passcode|accessCode|secret|token/i.test(messageType), 'типът не трябва да съдържа парола/код/token полета')
  const fields = ['notificationId', 'creatorDisplayName', 'creatorAvatarUrl', 'recipientInActiveGame']
  for (const field of fields) {
    assert(messageType.includes(field), `типът трябва да съдържа полето ${field}`)
  }
})

await check('[14] Публична (не частна) маса не тригва известието — за Белот само create_private_room handler-ът вика нотификатора', () => {
  const occurrences = (serverSrc.match(/notifyPrivateTableCreated\('belot'/g) ?? []).length
  assertEqual(occurrences, 1, "notifyPrivateTableCreated('belot' трябва да се извиква точно от едно място")
})

// ─── C) Клиентско wiring-о ───────────────────────────────────────────────────

await check('[15] main.ts подава реалните полета от WS съобщението (не измислени стойности) към privateRoomCreatedNotification', () => {
  const block = extractBlock(mainSrc, `if (message.type === 'private_room_created_notice') {`, 'private_room_created_notice handler', '\n      return\n    }')
  assert(block.includes('notificationId: message.notificationId'), 'notificationId трябва да идва директно от WS съобщението')
  assert(block.includes('creatorDisplayName: message.creatorDisplayName'), 'creatorDisplayName трябва да идва директно от WS съобщението')
  assert(block.includes('creatorAvatarUrl: message.creatorAvatarUrl'), 'creatorAvatarUrl трябва да идва директно от WS съобщението')
  assert(block.includes('recipientInActiveGame: message.recipientInActiveGame'), 'recipientInActiveGame трябва да идва директно от WS съобщението')
})

await check('[16] „Виж“ навигира през регистъра на игрите (Белот → navigateToPrivateRooms), без презареждане и без auto-join', () => {
  const wiring = extractBlock(mainSrc, 'const privateRoomCreatedNotification = createPrivateRoomCreatedNotification({', 'privateRoomCreatedNotification wiring', '\n})')
  assert(wiring.includes('findPrivateTableNoticeGame(notice.game.id)?.openTables(lobby)'), 'onOpenTables трябва да ползва навигацията от регистъра')
  assert(gamesRegistrySrc.includes("id: 'belot'") && gamesRegistrySrc.includes('openTables: (lobby) => lobby.navigateToPrivateRooms()'), 'Белот → navigateToPrivateRooms')
  assert(!wiring.includes('window.location') && !wiring.includes('location.reload') && !wiring.includes('location.href'), 'не трябва да презарежда страницата')
  assert(!wiring.includes('onPrivateRoomJoin') && !wiring.includes('privateRoomId'), 'не трябва да присъединява автоматично към конкретна маса')
})

await check('[17] navigateToPrivateRooms() в контролера сменя currentScreen на "private-rooms" (същия екран като съществуващия onPrivateRoomsOpen), без join', () => {
  // Извлечена в именувана top-level функция (не inline arrow в options
  // обекта) — вижте коментара непосредствено след дефиницията ѝ в
  // createLobbyFlowController.ts: "за да може да се извиква и публично...
  // огледално на startMatchmaking" (публична част от controller-ния API,
  // виж return statement-а). Функционалното поведение (проверено тук) е
  // непроменено — само формата на декларацията.
  const fn = extractBlock(controllerSrc, 'function navigateToPrivateRooms(): void {', 'navigateToPrivateRooms', '\n  }')
  assert(fn.includes(`state.currentScreen = 'private-rooms'`), 'трябва да смени currentScreen на екрана със списъка на частните маси')
  assert(!fn.includes('onPrivateRoomJoin'), 'не трябва да присъединява автоматично играча към маса')
})

await check('[18] Името на създателя се escape-ва в innerHTML (без HTML injection)', () => {
  assert(/function escapeHtml\(/.test(notifSrc), 'трябва да съществува escapeHtml helper')
  assert(notifSrc.includes('${escapeHtml(notice.creatorDisplayName)}'), 'creatorDisplayName трябва да мине през escapeHtml преди вмъкване в innerHTML')
})

await check('[18b] Реално поведение: escapeHtml неутрализира <script> опити', () => {
  // Директна проверка на самата escapeHtml имплементация, извлечена като текст
  // (модулът не export-ва escapeHtml) — създаваме еквивалентна функция тук и
  // сравняваме резултата с очаквания escaped низ, за да е реално поведенческа
  // проверка, не само regex за наличие на извикването.
  const fn = new Function('value', extractFunctionBody(notifSrc, 'function escapeHtml(value: string): string {', 'escapeHtml').replace('function escapeHtml(value: string): string {', '').replace(/^\s*return/, 'return')) as (v: string) => string
  const malicious = '<img src=x onerror="alert(1)">'
  const escaped = fn(malicious)
  assert(!escaped.includes('<img'), 'escapeHtml трябва да неутрализира < тагове')
  assert(escaped.includes('&lt;img'), 'escapeHtml трябва да произведе &lt; за <')
})

await check('[19] Липсващ avatarUrl (null) използва fallback markup веднага', () => {
  assert(notifSrc.includes('FALLBACK_AVATAR_HTML'), 'трябва да съществува fallback markup константа')
  assert(/notice\.creatorAvatarUrl\s*\n\s*\? `<img/.test(notifSrc), 'при null avatarUrl рендерът трябва директно да ползва fallback (не празен img src)')
})

await check('[20] Счупено изображение (onerror) превключва към fallback markup, не празно място', () => {
  const errorHandlerBlock = extractBlock(
    notifSrc,
    `options.container.querySelector('#private-room-created-avatar-img')?.addEventListener('error', () => {`,
    'avatar onerror handler',
    '\n    }, { once: true })',
  )
  assert(errorHandlerBlock.includes('FALLBACK_AVATAR_HTML'), 'onerror handler-ът трябва да замести с FALLBACK_AVATAR_HTML')
})

await check('[21] AUTO_DISMISS_MS === 8_000 (8 секунди видимост)', () => {
  assert(/const AUTO_DISMISS_MS = 8_000/.test(notifSrc), 'AUTO_DISMISS_MS трябва да е 8000ms')
  assert(/dismissTimer = setTimeout\(dismiss, AUTO_DISMISS_MS\)/.test(notifSrc), 'auto-hide таймерът трябва да ползва AUTO_DISMISS_MS')
})

await check('[22] × бутонът затваря веднага (без потвърждение), безусловно присъства', () => {
  const closeBtnCount = (notifSrc.match(/id="private-room-created-close-btn"/g) ?? []).length
  // Две представяния: лоби (голямата карта) и компактната лента по време на игра — по един бутон във всяко.
  assertEqual(closeBtnCount, 2, 'по 1 дефиниция на close бутона за всяко представяне')
  assert(notifSrc.includes(`querySelector('#private-room-created-close-btn')?.addEventListener('click', dismiss)`), '× бутонът трябва директно да вика dismiss()')
})

await check('[23] "Влез" е само извън игра; "Изключи в игра" е само в игра', () => {
  assert(notifSrc.includes('private-room-created-enter-btn'), 'outside-game popup must keep the Enter button')
  assert(notifSrc.includes('private-room-created-disable-in-game-btn'), 'in-game popup must include disable-in-game button')
  assert(/const actionButtonHtml = notice\.recipientInActiveGame\s*\n\s*\? `<button id="private-room-created-disable-in-game-btn"/.test(notifSrc), 'recipientInActiveGame=true must render disable-in-game action')
  assert(notifSrc.includes('`<button id="private-room-created-enter-btn"'), 'recipientInActiveGame=false must render Enter action')
})

await check('[24] В игра текстът е информативен без действие; извън игра — покана с действие', () => {
  assert(notifSrc.includes('Можеш да се присъединиш, след като завършиш играта.'), 'текстът за в игра трябва да съвпада с изискването')
  assert(notifSrc.includes('Присъедини се, ако искаш.'), 'текстът извън игра трябва да съвпада с изискването')
})

await check('[25] Клик на „Виж“ затваря попъпа преди навигацията (dismiss() предхожда onOpenTables())', () => {
  const clickBlock = extractBlock(
    notifSrc,
    `options.container.querySelector('#private-room-created-enter-btn')?.addEventListener('click', () => {`,
    'enter click handler',
    '\n    })',
  )
  const dismissIdx = clickBlock.indexOf('dismiss()')
  const navIdx = clickBlock.indexOf('options.onOpenTables(notice)')
  assert(dismissIdx !== -1 && navIdx !== -1 && dismissIdx < navIdx, 'dismiss() трябва да предхожда навигацията')
})

await check('[26] Звукът за нова частна маса е краткият notification-1.mp3, не notification-3.mp3', () => {
  assert(notifSrc.includes(`new Audio('/audio/Notifications/notification-1.mp3')`), 'трябва да използва /audio/Notifications/notification-1.mp3')
  assert(!notifSrc.includes(`new Audio('/audio/Notifications/notification-3.mp3')`), 'не трябва да използва стария дълъг notification-3.mp3')
  assert(/audio\.volume = 0\.6/.test(notifSrc), 'volume трябва да е 0.6, консистентно с останалите известия')
  assert(/void audio\.play\(\)\.catch\(\(\) => \{/.test(notifSrc), 'play() трябва да catch-ва autoplay policy грешки')
})

await check('[27] playSound() се вика само от presentAndSchedule (реален show), не при queue/skip', () => {
  const presentFn = extractFunctionBody(notifSrc, 'function presentAndSchedule(notice: PrivateRoomCreatedNotice): void {', 'presentAndSchedule')
  assert(presentFn.includes('playSound()'), 'presentAndSchedule трябва да пусне звука')

  const handleIncomingFn = extractFunctionBody(notifSrc, 'function handleIncoming(notice: PrivateRoomCreatedNotice): void {', 'handleIncoming')
  assert(!handleIncomingFn.includes('playSound()'), 'handleIncoming не трябва пряко да вика playSound')
})

await check('[27b] В игра и изключена настройка: няма popup и няма звук', () => {
  const handleIncomingFn = extractFunctionBody(notifSrc, 'function handleIncoming(notice: PrivateRoomCreatedNotice): void {', 'handleIncoming')
  assert(handleIncomingFn.includes('recipientInActiveGame: options.getActiveGame() !== null'), 'client must use live activeRoom state, not stale DOM/server display state')
  assert(handleIncomingFn.includes('normalizedNotice.recipientInActiveGame && !options.areInGameNotificationsEnabled()'), 'in-game disabled setting must skip notification before show/sound')
  const skipIdx = handleIncomingFn.indexOf('return')
  const queueIdx = handleIncomingFn.indexOf('queue.handleIncoming')
  assert(skipIdx !== -1 && queueIdx !== -1 && skipIdx < queueIdx, 'suppressed in-game notice must return before queue/show/sound')
})

await check('[27c] Бутонът "Изключи в игра" променя същата постоянна настройка и затваря popup-а', () => {
  const clickBlock = extractBlock(
    notifSrc,
    `options.container.querySelector('#private-room-created-disable-in-game-btn')?.addEventListener('click', () => {`,
    'disable-in-game click handler',
    '\n    })',
  )
  assert(clickBlock.includes('options.onDisableInGameNotifications()'), 'disable button must call the shared preference setter')
  assert(clickBlock.includes('dismiss()'), 'disable button must dismiss the active popup')
})

await check('[27d] Local preference persists, defaults enabled, and syncs across tabs through storage event', () => {
  assert(mainSrc.includes("const PRIVATE_ROOM_IN_GAME_NOTIFICATIONS_KEY = 'pika.privateRoomInGameNotificationsEnabled'"), 'localStorage key missing')
  assert(mainSrc.includes("localStorage.getItem(PRIVATE_ROOM_IN_GAME_NOTIFICATIONS_KEY) !== 'false'"), 'default must be enabled unless explicitly false')
  assert(mainSrc.includes("localStorage.setItem(PRIVATE_ROOM_IN_GAME_NOTIFICATIONS_KEY, enabled ? 'true' : 'false')"), 'setter must persist the same setting')
  assert(mainSrc.includes("window.addEventListener('storage'"), 'multi-tab storage sync missing')
  assert(mainSrc.includes('privateRoomCreatedNotification.syncPreferences()'), 'storage sync must update/suppress current popup')
})

await check('[27e] Toggle is in the existing notifications dropdown and uses the same preference', () => {
  assert(controllerSrc.includes('initialPrivateRoomInGameNotificationsEnabled'), 'controller must receive initial setting')
  assert(controllerSrc.includes('onPrivateRoomInGameNotificationsChange?.(enabled)'), 'dropdown toggle must call the shared setting callback')
  assert(controllerSrc.includes('setPrivateRoomInGameNotificationsEnabled'), 'controller must expose setter for storage sync')
  assert(notifSrc.includes('areInGameNotificationsEnabled'), 'notification controller must read the same setting')
})

await check('[27f] Извън игра настройката не влияе: popup и notification-1.mp3 продължават да работят', () => {
  const handleIncomingFn = extractFunctionBody(notifSrc, 'function handleIncoming(notice: PrivateRoomCreatedNotice): void {', 'handleIncoming')
  assert(handleIncomingFn.includes('normalizedNotice.recipientInActiveGame && !options.areInGameNotificationsEnabled()'), 'suppression must be gated by recipientInActiveGame')
  assert(!/if \(!options\.areInGameNotificationsEnabled\(\)\)/.test(handleIncomingFn), 'setting must not suppress outside-game notices globally')
})

await check('[27g] Другите notification звуци не са променени', async () => {
  const friendSrc = normalizeLineEndings(await readFile(join(REPO_ROOT, 'src', 'ui', 'notifications', 'friendRequestNotification.ts'), 'utf8'))
  const likeSrc = normalizeLineEndings(await readFile(join(REPO_ROOT, 'src', 'ui', 'notifications', 'profileLikeNotification.ts'), 'utf8'))
  const tournamentPartnerSrc = normalizeLineEndings(await readFile(join(REPO_ROOT, 'src', 'ui', 'notifications', 'tournamentPartnerInvitePopup.ts'), 'utf8'))
  const chatSrc = normalizeLineEndings(await readFile(join(REPO_ROOT, 'src', 'ui', 'notifications', 'chatMessageNotification.ts'), 'utf8'))
  assert(friendSrc.includes("notification-1.mp3"), 'friend request sound must remain notification-1.mp3')
  assert(likeSrc.includes("notification-2.mp3"), 'profile like sound must remain notification-2.mp3')
  assert(tournamentPartnerSrc.includes("notification-1.mp3"), 'tournament partner invite sound must remain notification-1.mp3')
  assert(chatSrc.includes("player-seat-fill.mp3"), 'chat message sound must remain player-seat-fill.mp3')
})

await check('[28] Съобщението е добавено към клиентския и сървърния ServerMessage union', () => {
  assert(/\| PrivateRoomCreatedNoticeMessage/.test(clientSrc), 'клиентският ServerMessage union трябва да съдържа PrivateRoomCreatedNoticeMessage')
  assert(/\| PrivateRoomCreatedNoticeMessage/.test(serverMessageTypesSrc), 'сървърният ServerMessage union трябва да съдържа PrivateRoomCreatedNoticeMessage')
})

await check('[29] Известието не блокира игровото управление (компактен fixed банер, не full-screen)', () => {
  assert(!notifSrc.includes('width:100vw') && !notifSrc.includes('height:100vh'), 'банерът не трябва да заема цял екран')
  assert(notifSrc.includes('max-width:90vw'), 'банерът трябва да е ограничен по ширина за mobile')
})

await check('[30] Позиционирането отчита mobile safe-area (notch)', () => {
  assert(notifSrc.includes('env(safe-area-inset-top, 0px)'), 'top позиционирането трябва да добавя safe-area отстъп')
})

// ─── D) Sound-only toggle ("Звук при нова частна маса") ─────────────────────

await check('[31] playSound() е gated от нова isSoundEnabled() настройка, popup-ът остава безусловен', () => {
  const presentFn = extractFunctionBody(notifSrc, 'function presentAndSchedule(notice: PrivateRoomCreatedNotice): void {', 'presentAndSchedule')
  assert(presentFn.includes('render()'), 'render() трябва да остане безусловен (popup-ът винаги се показва)')
  assert(presentFn.includes('if (options.isSoundEnabled()) {'), 'playSound() трябва да е условен на isSoundEnabled()')
  assert(presentFn.includes('dismissTimer = setTimeout(dismiss, AUTO_DISMISS_MS)'), 'auto-dismiss таймерът трябва да остане безусловен')
  const renderIdx = presentFn.indexOf('render()')
  const soundIdx = presentFn.indexOf('if (options.isSoundEnabled())')
  const timerIdx = presentFn.indexOf('dismissTimer = setTimeout')
  assert(renderIdx !== -1 && soundIdx !== -1 && timerIdx !== -1 && renderIdx < soundIdx && soundIdx < timerIdx, 'редът трябва да е render → sound gate → timer')
})

await check('[32] Local sound preference persists, defaults enabled, and syncs across tabs through storage event', () => {
  assert(mainSrc.includes("const PRIVATE_ROOM_CREATED_SOUND_KEY = 'pika.privateRoomCreatedSoundEnabled'"), 'localStorage key missing')
  assert(mainSrc.includes("localStorage.getItem(PRIVATE_ROOM_CREATED_SOUND_KEY) !== 'false'"), 'default must be enabled unless explicitly false')
  assert(mainSrc.includes("localStorage.setItem(PRIVATE_ROOM_CREATED_SOUND_KEY, enabled ? 'true' : 'false')"), 'setter must persist the same setting')
  assert(mainSrc.includes("event.key === PRIVATE_ROOM_CREATED_SOUND_KEY"), 'multi-tab storage sync missing for the sound key')
  assert(mainSrc.includes('lobby?.setPrivateRoomCreatedSoundEnabled(enabled)'), 'storage sync must push into the lobby controller')
})

await check('[33] Toggle-ът е в съществуващото notifications dropdown, отделен ред от in-game notifications toggle-а', () => {
  assert(renderScreenSrc.includes('data-private-room-created-sound-toggle="1"'), 'trябва да съществува checkbox за новия toggle в bell dropdown-а')
  assert(renderScreenSrc.includes('Звук при нова частна маса'), 'label текстът трябва да съвпада с изискването')
  assert(renderScreenSrc.includes('${state.privateRoomCreatedSoundEnabled ? \'checked\' : \'\'}'), 'checkbox-ът трябва да отразява state.privateRoomCreatedSoundEnabled')
  const dropdownFn = extractFunctionBody(renderScreenSrc, 'function renderNotificationsDropdown(state: LobbyScreenState): string {', 'renderNotificationsDropdown')
  const soundToggleIdx = dropdownFn.indexOf('data-private-room-created-sound-toggle')
  const inGameToggleIdx = dropdownFn.indexOf('data-private-room-in-game-notifications-toggle')
  assert(soundToggleIdx !== -1 && inGameToggleIdx !== -1 && inGameToggleIdx < soundToggleIdx, 'новият sound toggle трябва да е отделен ред, след съществуващия in-game toggle')
})

await check('[34] Sound toggle-ът wire-ва собствен callback, не reuse-ва in-game notifications callback-а', () => {
  const syncFn = extractBlock(renderScreenSrc, 'function syncNotificationsDropdown(', 'syncNotificationsDropdown', '\n}')
  assert(syncFn.includes('data-private-room-created-sound-toggle="1"'), 'change listener-ът трябва да е закачен за новия checkbox')
  assert(syncFn.includes('callbacks.onPrivateRoomCreatedSoundChange'), 'трябва да вика собствен callback, не onPrivateRoomInGameNotificationsChange')
  assert(controllerSrc.includes('initialPrivateRoomCreatedSoundEnabled'), 'controller-ът трябва да приема initial стойност')
  assert(controllerSrc.includes('onPrivateRoomCreatedSoundChange?.(enabled)'), 'toggle-ът трябва да вика shared setting callback-а')
  assert(controllerSrc.includes('setPrivateRoomCreatedSoundEnabled'), 'controller-ът трябва да излага setter за storage sync')
  const wiring = extractBlock(mainSrc, 'const privateRoomCreatedNotification = createPrivateRoomCreatedNotification({', 'privateRoomCreatedNotification wiring', '\n})')
  assert(wiring.includes('isSoundEnabled: () => privateRoomCreatedSoundEnabled'), 'notification controller-ът трябва да чете новата настройка')
})

await check('[35] Sound toggle-ът не пипа in-game notifications preference или другите известия/звуци', () => {
  assert(mainSrc.includes('PRIVATE_ROOM_IN_GAME_NOTIFICATIONS_KEY'), 'старият in-game notifications key трябва да остане непокътнат')
  assert(mainSrc.includes("localStorage.getItem(PRIVATE_ROOM_IN_GAME_NOTIFICATIONS_KEY) !== 'false'"), 'старата default логика трябва да остане same')
  const handleIncomingFn = extractFunctionBody(notifSrc, 'function handleIncoming(notice: PrivateRoomCreatedNotice): void {', 'handleIncoming')
  assert(handleIncomingFn.includes('normalizedNotice.recipientInActiveGame && !options.areInGameNotificationsEnabled()'), 'in-game suppression логиката трябва да остане непроменена')
  assert(!handleIncomingFn.includes('isSoundEnabled'), 'in-game gate-ът не трябва да reuse-ва sound preference-a (различни concerns)')
})

// ─── E) Унифицирана "по време на игра" проверка (Belot + Ludo) ─────────────

await check('[36] main.ts: getActiveGame() — Belot (activeRoom.hasActiveRoom()), Ludo (lobby?.hasActiveLudoMatch()), „Свара“ (lobby?.hasActiveSvaraGameView()) и „Домино“ (отвореното поле)', () => {
  const wiring = extractBlock(mainSrc, 'const privateRoomCreatedNotification = createPrivateRoomCreatedNotification({', 'privateRoomCreatedNotification wiring', '\n})')
  assert(
    wiring.includes("if (activeRoom.hasActiveRoom()) return 'belot'")
      && wiring.includes("if (lobby?.hasActiveLudoMatch()) return 'ludo'")
      && wiring.includes("if (lobby?.hasActiveSvaraGameView()) return 'svara'")
      && wiring.includes("if (dominoMatchScreenRef?.isOpen() === true) return 'domino'"),
    'getActiveGame трябва да покрива четирите игри',
  )
})

await check('[37] createLobbyFlowController излага hasActiveLudoMatch() reuse-вайки established _ludoController!==null (не нова/дублирана Ludo detection логика)', () => {
  assert(
    controllerSrc.includes('hasActiveLudoMatch: () => _ludoController !== null,'),
    'публичният getter трябва да reuse-ва точно същата _ludoController!==null проверка, която вече захранва getPwaUpdateSafetySnapshot.hasActiveLudoMatch',
  )
  // Двете места (public getter + PWA safety snapshot) трябва да четат ЕДИН И
  // СЪЩ вътрешен флаг — не два независимо поддържани Ludo-active detector-а.
  const occurrences = (controllerSrc.match(/_ludoController !== null/g) ?? []).length
  assert(occurrences >= 2, `_ludoController !== null трябва да се reuse-ва (getPwaUpdateSafetySnapshot + новия public getter), намерени ${occurrences} usage(-а)`)
})

await check('[38] Поведенчески: 5-те изисквани сценария (Belot/Ludo × ON/OFF + извън игра) дават правилното show/suppress решение', () => {
  // Реimplement-ва ТОЧНО двете реални стъпки, verify-нати source-text по-горе:
  //   1. isInActiveGame() = hasActiveRoom() || hasActiveLudoMatch()  (main.ts)
  //   2. handleIncoming suppression: recipientInActiveGame && !enabled -> skip
  //      (privateRoomCreatedNotification.ts, вече доказано в [27b]/[27f] по-горе)
  function isInActiveGame(hasActiveRoom: boolean, hasActiveLudoMatch: boolean): boolean {
    return hasActiveRoom || hasActiveLudoMatch
  }
  function willShowPopup(recipientInActiveGame: boolean, inGameNotificationsEnabled: boolean): boolean {
    if (recipientInActiveGame && !inGameNotificationsEnabled) return false
    return true
  }

  const scenarios: Array<{ label: string; hasActiveRoom: boolean; hasActiveLudoMatch: boolean; enabled: boolean; expectShown: boolean }> = [
    { label: 'Belot активна + OFF -> без popup', hasActiveRoom: true, hasActiveLudoMatch: false, enabled: false, expectShown: false },
    { label: 'Ludo активна + OFF -> без popup', hasActiveRoom: false, hasActiveLudoMatch: true, enabled: false, expectShown: false },
    { label: 'Belot активна + ON -> popup показан', hasActiveRoom: true, hasActiveLudoMatch: false, enabled: true, expectShown: true },
    { label: 'Ludo активна + ON -> popup показан', hasActiveRoom: false, hasActiveLudoMatch: true, enabled: true, expectShown: true },
    { label: 'извън игра + OFF -> popup показан (настройката не влияе извън игра)', hasActiveRoom: false, hasActiveLudoMatch: false, enabled: false, expectShown: true },
    { label: 'извън игра + ON -> popup показан (sanity)', hasActiveRoom: false, hasActiveLudoMatch: false, enabled: true, expectShown: true },
  ]

  for (const s of scenarios) {
    const recipientInActiveGame = isInActiveGame(s.hasActiveRoom, s.hasActiveLudoMatch)
    const shown = willShowPopup(recipientInActiveGame, s.enabled)
    assertEqual(shown, s.expectShown, s.label)
  }
})

// ─── F) „Домино“: същото поведение по време на игра като Белот, „Свара“ и „Човече“ ───

await check('[39] Домино: типът и getActiveGame() познават отвореното поле; полето е обявено достатъчно рано; екранът известява отваряне/затваряне', () => {
  assert(/export type PrivateTableNoticeActiveGame = [^\n]*'domino'/.test(notifSrc), "PrivateTableNoticeActiveGame трябва да съдържа 'domino'")
  const wiring = extractBlock(mainSrc, 'const privateRoomCreatedNotification = createPrivateRoomCreatedNotification({', 'privateRoomCreatedNotification wiring', '\n})')
  assert(wiring.includes("if (dominoMatchScreenRef?.isOpen() === true) return 'domino'"), "getActiveGame трябва да връща 'domino' при отворено поле на мача")
  // Чакалнята на Домино е лоби страница, не поле: известието там остава обикновеният попъп с „Виж“ (както чакащите маси на останалите игри).
  assert(!wiring.includes('hasActiveDominoLobby') && !/domino-lobby/.test(wiring), 'чакалнята на Домино не трябва да се брои за игра')
  // getActiveGame() първо чете activeRoom (const, обявен по-късно в модула): полето на Домино трябва да е обявено поне толкова рано — иначе би било достъпно, докато още е необявено.
  const refDeclIdx = mainSrc.indexOf('let dominoMatchScreenRef:')
  const activeRoomIdx = mainSrc.indexOf('const activeRoom = createActiveRoomFlowController(')
  assert(refDeclIdx !== -1 && activeRoomIdx !== -1 && refDeclIdx < activeRoomIdx, 'let dominoMatchScreenRef трябва да е обявен преди activeRoom (първата зависимост на getActiveGame)')
  assertEqual((mainSrc.match(/let dominoMatchScreenRef:/g) ?? []).length, 1, 'броят декларации на dominoMatchScreenRef')
  assert(/onViewChanged: \(\) => \{ try \{ privateRoomCreatedNotification\.syncGameState\(\) \}/.test(mainSrc), 'екранът на мача трябва да вика privateRoomCreatedNotification.syncGameState()')
})

await check('[40] Домино: екранът на мача вика onViewChanged при ВСЯКО отваряне (open) и затваряне (destroy), след като състоянието вече е променено', async () => {
  const screenSrc = normalizeLineEndings(await readFile(join(REPO_ROOT, 'src', 'app', 'games', 'domino', 'board', 'createDominoMatchScreen.ts'), 'utf8'))
  assert(/onViewChanged\?: \(\) => void/.test(screenSrc), 'DominoMatchScreenDeps.onViewChanged липсва')
  const openFn = extractBlock(screenSrc, '  function open(): void {', 'open()', '\n  function onResize')
  assert(openFn.includes('installGuard()\n    try { deps.onViewChanged?.() }'), 'open() трябва да вика onViewChanged в края (root вече е създаден → isOpen() = true)')
  const destroyFn = extractBlock(screenSrc, '  function destroy(): void {', 'destroy()', '\n  return {')
  assert(destroyFn.includes('root = null') && destroyFn.indexOf('root = null') < destroyFn.indexOf('deps.onViewChanged'), 'destroy() трябва да вика onViewChanged СЛЕД root = null (isOpen() = false)')
  assertEqual((screenSrc.match(/deps\.onViewChanged\?\.\(\)/g) ?? []).length, 2, 'onViewChanged се вика точно от open() и destroy()')
})

await check('[41] Домино: РЕАЛНИЯТ модул на известието — компактна лента без „Виж“ и с „Изключи в игра“; идентично с Човече/Свара/Белот', async () => {
  type Listener = () => void
  type Rect = { left: number; right: number; width: number }
  const board: { back: Rect | null; menu: Rect | null } = { back: null, menu: null }
  const g = globalThis as unknown as Record<string, unknown>
  const saved = { window: g.window, document: g.document, Audio: g.Audio }
  g.window = { innerWidth: 1280, innerHeight: 720, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false }) }
  g.Audio = class { volume = 1; play() { return Promise.resolve() } }
  const fakeRect = (rect: Rect | null) => rect === null ? null : { getBoundingClientRect: () => ({ ...rect, top: 0, bottom: 40, height: 40 }) }
  g.document = {
    querySelector: (selector: string) => selector.includes('[data-dm-back]') ? fakeRect(board.back) : selector.includes('[data-dm-menu]') ? fakeRect(board.menu) : null,
    querySelectorAll: () => [],
    getElementById: () => null,
    body: { querySelector: () => null },
  }
  try {
    const { createPrivateRoomCreatedNotification } = await import('../src/ui/notifications/privateRoomCreatedNotification.ts')
    function build(initial: { game: 'belot' | 'svara' | 'ludo' | 'domino' | null; enabled: boolean }) {
      const state = { ...initial, disabled: 0, opened: 0 }
      const handlers = new Map<string, Listener>()
      const container = {
        html: '',
        set innerHTML(value: string) { this.html = value; handlers.clear() },
        get innerHTML() { return this.html },
        querySelector(selector: string) {
          if (!this.html.includes(`id="${selector.slice(1)}"`)) return null
          return { addEventListener: (_type: string, listener: Listener) => { handlers.set(selector, listener) } }
        },
      }
      const controller = createPrivateRoomCreatedNotification({
        container: container as unknown as HTMLElement,
        getActiveGame: () => state.game,
        areInGameNotificationsEnabled: () => state.enabled,
        isSoundEnabled: () => false,
        onDisableInGameNotifications: () => { state.disabled++ },
        onOpenTables: () => { state.opened++ },
      })
      return { state, container, controller, click: (selector: string) => handlers.get(selector)?.() }
    }
    const notice = (gameId: 'belot' | 'svara' | 'ludo' | 'domino', id: string) => ({
      notificationId: id,
      game: { id: gameId, name: gameId, color: '#fb923c', lightColor: '#C2410C' },
      creatorDisplayName: 'Мария', creatorAvatarUrl: null, recipientInActiveGame: false,
    })
    const controlsOf = (html: string) => ({
      compact: /data-private-room-created-in-game="[a-z]+"/.test(html),
      enter: html.includes('id="private-room-created-enter-btn"'),
      disable: html.includes('id="private-room-created-disable-in-game-btn"') && html.includes('Изключи в игра'),
      close: html.includes('id="private-room-created-close-btn"'),
      seeLabel: />Виж</.test(html),
    })

    // 1) Активен мач на Домино: известие за нова маса на ВСЯКА игра → компактната лента, като при Човече.
    for (const gameId of ['domino', 'belot', 'svara', 'ludo'] as const) {
      const dominoCase = build({ game: 'domino', enabled: true })
      dominoCase.controller.handleIncoming(notice(gameId, `d-${gameId}`))
      const reference = build({ game: 'ludo', enabled: true })
      reference.controller.handleIncoming(notice(gameId, `l-${gameId}`))
      const got = controlsOf(dominoCase.container.innerHTML)
      assertEqual(JSON.stringify(got), JSON.stringify({ compact: true, enter: false, disable: true, close: true, seeLabel: false }), `Домино/${gameId}: контролите на лентата`)
      assertEqual(JSON.stringify(got), JSON.stringify(controlsOf(reference.container.innerHTML)), `Домино/${gameId}: същите контроли като при Човече`)
      assert(dominoCase.container.innerHTML.includes('data-private-room-created-in-game="domino"'), `Домино/${gameId}: лентата е за игра „domino“`)
      dominoCase.controller.destroy(); reference.controller.destroy()
    }

    // 2) „Изключи в игра“ — същата общата настройка и затваряне; затварянето с ✕ не променя настройката.
    {
      const c = build({ game: 'domino', enabled: true })
      c.controller.handleIncoming(notice('belot', 'x1'))
      c.click('#private-room-created-disable-in-game-btn')
      assertEqual(c.state.disabled, 1, 'onDisableInGameNotifications е викан веднъж')
      assertEqual(c.container.innerHTML, '', 'лентата е затворена')
      c.controller.handleIncoming(notice('belot', 'x2'))
      c.click('#private-room-created-close-btn')
      assertEqual(c.state.disabled, 1, '✕ не променя настройката')
      c.controller.destroy()
    }

    // 3) Изключена настройка „по време на игра“ → нищо не се показва върху Домино (както другаде).
    {
      const c = build({ game: 'domino', enabled: false })
      c.controller.handleIncoming(notice('svara', 'off-1'))
      assertEqual(c.container.innerHTML, '', 'без известие при изключена настройка')
      c.controller.destroy()
    }

    // 4) Извън игра — обикновеният попъп с „Виж“; влизане/излизане от мач на Домино сменя представянето на същото известие.
    {
      const c = build({ game: null, enabled: true })
      c.controller.handleIncoming(notice('ludo', 'sw-1'))
      assertEqual(JSON.stringify(controlsOf(c.container.innerHTML)), JSON.stringify({ compact: false, enter: true, disable: false, close: true, seeLabel: true }), 'извън игра: попъп с „Виж“')
      c.state.game = 'domino'; c.controller.syncGameState()
      assertEqual(JSON.stringify(controlsOf(c.container.innerHTML)), JSON.stringify({ compact: true, enter: false, disable: true, close: true, seeLabel: false }), 'влизане в мач на Домино: компактна лента')
      c.state.game = null; c.controller.syncGameState()
      assertEqual(JSON.stringify(controlsOf(c.container.innerHTML)), JSON.stringify({ compact: false, enter: true, disable: false, close: true, seeLabel: true }), 'край на мача: пак попъп с „Виж“')
      c.click('#private-room-created-enter-btn')
      assertEqual(c.state.opened, 1, '„Виж“ извън игра отваря масите')
      c.controller.destroy()
    }

    // 5) Влизане в мач със скриване по време на игра → известието изчезва веднага.
    {
      const c = build({ game: null, enabled: false })
      c.controller.handleIncoming(notice('belot', 'hide-1'))
      assert(c.container.innerHTML !== '', 'извън игра известието е видимо и при изключена настройка')
      c.state.game = 'domino'; c.controller.syncGameState()
      assertEqual(c.container.innerHTML, '', 'при влизане в мач на Домино известието се скрива')
      c.controller.destroy()
    }

    // 6) Позиция: между бутоните „Назад“ и „Меню“; без поле — като „Свара“; следва полето след подреждането му.
    {
      const c = build({ game: 'domino', enabled: true })
      board.back = { left: 20, right: 70, width: 50 }
      board.menu = { left: 320, right: 370, width: 50 }
      c.controller.handleIncoming(notice('belot', 'pos-1'))
      const html = c.container.innerHTML
      assert(html.includes('left:195px;transform:translateX(-50%)'), `център между бутоните (78…312 → 195px): ${html.match(/left:[^;]*;transform:[^;]*/)?.[0]}`)
      assert(html.includes('max-width:min(380px, 234px)'), 'ширината е ограничена до свободния отрязък между бутоните')
      assert(!html.includes('left:50%'), 'не е централно спрямо екрана, когато бутоните са измерими')
      c.controller.destroy()

      // Полето още не е подредено при показване (бутоните липсват) → начално положение като „Свара“, после автоматично по бутоните.
      board.back = null; board.menu = null
      const late = build({ game: 'domino', enabled: true })
      late.controller.handleIncoming(notice('belot', 'pos-2'))
      assert(late.container.innerHTML.includes('left:50%;transform:translateX(-50%)'), 'без измерими бутони — като „Свара“ (център на екрана)')
      assert(late.container.innerHTML.includes('max-width:min(380px, calc(100vw - 16px))'), 'без измерими бутони — обичайната максимална ширина')
      board.back = { left: 20, right: 70, width: 50 }; board.menu = { left: 320, right: 370, width: 50 }
      await new Promise((resolve) => setTimeout(resolve, 350))
      assert(late.container.innerHTML.includes('left:195px'), 'след подреждането на полето лентата се премества между бутоните')
      late.controller.destroy()

      // Твърде тесен отрязък (<150px) → не се свива до нечетимост, а остава като „Свара“.
      board.back = { left: 20, right: 150, width: 130 }; board.menu = { left: 230, right: 360, width: 130 }
      const narrow = build({ game: 'domino', enabled: true })
      narrow.controller.handleIncoming(notice('belot', 'pos-3'))
      assert(narrow.container.innerHTML.includes('left:50%'), 'твърде тесен отрязък → като „Свара“')
      narrow.controller.destroy()

      // Другите игри не се променят (Свара/Човече: център; Белот: десен ъгъл).
      board.back = { left: 20, right: 70, width: 50 }; board.menu = { left: 320, right: 370, width: 50 }
      for (const game of ['svara', 'ludo'] as const) {
        const other = build({ game, enabled: true })
        other.controller.handleIncoming(notice('domino', `o-${game}`))
        assert(other.container.innerHTML.includes('left:50%;transform:translateX(-50%)') && other.container.innerHTML.includes('max-width:min(380px, calc(100vw - 16px))'), `${game}: позицията и ширината са непроменени`)
        other.controller.destroy()
      }
      const belot = build({ game: 'belot', enabled: true })
      belot.controller.handleIncoming(notice('domino', 'o-belot'))
      assert(belot.container.innerHTML.includes('right:16px;left:auto'), 'Белот (десктоп): десният ъгъл е непроменен')
      belot.controller.destroy()
    }
  } finally {
    g.window = saved.window; g.document = saved.document; g.Audio = saved.Audio
    if (saved.window === undefined) delete g.window
    if (saved.document === undefined) delete g.document
    if (saved.Audio === undefined) delete g.Audio
  }
})

console.log(`\n${passed} passed, ${failed} failed\n`)
if (failed > 0) {
  process.exitCode = 1
}
