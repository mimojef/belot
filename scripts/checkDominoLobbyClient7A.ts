/**
 * checkDominoLobbyClient7A — Етап 7А на Домино: клиентската страна на лобито (чисти модули, без браузър и без мрежа).
 *
 *   [1] Достъп: картата в „Игри“ следва само сървърния сигнал session.dominoTestAccess (никога по роля в клиента)
 *   [2] Картата „Домино“: само за регистриран профил със сигнала; винаги СЛЕД „Свара“ (тъмен и светъл изглед); гост и профил без сигнал — нищо; другите карти са непроменени
 *   [3] Опции от сървъра (parseDominoCreationOptions): валидни → приети; непълни/невалидни/дублирани → отхвърлени (никога налучкване на входове или награди)
 *   [4] Общата форма „Нова маса“: „Свара“ и „Човече“ — непроменени (15/20/30); „Домино“ — 5/10/15/20/30 със 15 по подразбиране; без случайни маси (няма поле за подбор)
 *   [5] Причините за освобождаване от масата (describeDominoRoomLeft): ясен текст; мач без игрово поле → ясно съобщение
 *   [6] Регистри: известието „създаде маса за Домино“ и поканите познават играта; общият чат е по общия идентификатор
 *   [7] Изолация: началното лоби и началната страница не споменават Домино (само разрешените места в renderLobbyScreen.ts); гост не вижда нищо; без банер-изображение → заместител
 *
 * Пускане (от корена): npx tsx scripts/checkDominoLobbyClient7A.ts
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderMoreGamesScreen } from '../src/app/games/ludo/renderMoreGamesScreen'
import { canShowDominoEntry, parseDominoCreationOptions } from '../src/app/games/domino/dominoAccess'
import { DOMINO_CARD_BANNER_SRC, DOMINO_EMPTY_ICON_SRC, DOMINO_LOBBY_BANNER_SRC, renderDominoCardBanner, renderDominoLobbyBanner } from '../src/app/games/domino/dominoBanners'
import { describeDominoRoomLeft } from '../src/app/games/domino/createDominoLobbyController'
import { TABLE_CREATE_TURN_SECONDS, createDefaultTableCreateDraft, renderTableCreateForm, type TableCreateFormConfig } from '../src/app/tables/tableCreateForm'
import { PRIVATE_TABLE_NOTICE_GAMES, findPrivateTableNoticeGame } from '../src/ui/notifications/privateTableNoticeGames'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = (...parts: string[]): string => readFileSync(join(root, ...parts), 'utf8')
let passed = 0
let failed = 0
function check(label: string, fn: () => void): void {
  try { fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}

const VALID_OPTIONS = {
  entries: [{ entryFee: 5000, minLevel: 1, prizeByCapacity: { 2: 8000, 4: 16000 } }, { entryFee: 8000, minLevel: 3, prizeByCapacity: { 2: 12800, 4: null } }],
  turnSeconds: { options: [5, 10, 15, 20, 30], default: 15 },
}

check('[1] картата следва само сървърния сигнал dominoTestAccess', () => {
  assert.equal(canShowDominoEntry(null), false)
  assert.equal(canShowDominoEntry({}), false)
  assert.equal(canShowDominoEntry({ dominoTestAccess: false }), false)
  assert.equal(canShowDominoEntry({ dominoTestAccess: true }), true)
  assert.equal(canShowDominoEntry({ account: { role: 'admin' } } as never), false, 'ролята сама не стига — решава сървърът')
})

check('[2] картата „Домино“: само за регистриран със сигнала; след „Свара“; гост и без сигнал — нищо', () => {
  for (const [mobile, light] of [[true, true], [false, false], [true, false]] as const) {
    const withSignal = renderMoreGamesScreen(mobile, true, true, light, true, true)
    assert.ok(withSignal.includes('data-domino-play-card'), `картата (mobile=${mobile}, light=${light})`)
    assert.ok(withSignal.indexOf('data-svara-play-card') < withSignal.indexOf('data-domino-play-card'), 'под „Свара“')
    assert.ok(withSignal.indexOf('data-ludo-play-card') < withSignal.indexOf('data-svara-play-card'), 'редът „Човече“ → „Свара“ → „Домино“')
    assert.equal(withSignal.split('data-domino-play-button').length - 1, 1, 'един бутон за отваряне')
    const withoutSignal = renderMoreGamesScreen(mobile, true, true, light, true, false)
    assert.equal(/domino/i.test(withoutSignal), false, 'без сигнал — никаква следа')
    const guest = renderMoreGamesScreen(mobile, true, false, light, false, true)
    assert.equal(/domino/i.test(guest), false, 'гост никога не вижда Домино (дори при подаден сигнал)')
    assert.ok(guest.includes('data-lobby-guest-game="svara"'), 'гостът продължава да вижда „Свара“ и „Човече“ както преди')
    // другите карти са непроменени: без Домино изходът е същият като при стария извикване без шестия параметър
    assert.equal(renderMoreGamesScreen(mobile, true, true, light, true), withoutSignal)
  }
})

check('[3] опциите от сървъра: валидни се приемат, невалидните се отхвърлят', () => {
  const parsed = parseDominoCreationOptions(VALID_OPTIONS)
  assert.ok(parsed !== null)
  assert.deepEqual(parsed!.entries.map((entry) => entry.entryFee), [5000, 8000])
  assert.equal(parsed!.entries[1]!.prizeByCapacity[4], null, 'недостъпна награда (null) е допустима и се показва като „—“')
  const bad: unknown[] = [
    null, 'x', {}, { entries: 'x', turnSeconds: VALID_OPTIONS.turnSeconds },
    { ...VALID_OPTIONS, entries: [{ entryFee: 5000, minLevel: 1, prizeByCapacity: { 2: 1, 4: 1 } }, { entryFee: 5000, minLevel: 1, prizeByCapacity: { 2: 1, 4: 1 } }] },
    { ...VALID_OPTIONS, entries: [{ entryFee: -5, minLevel: 1, prizeByCapacity: { 2: 1, 4: 1 } }] },
    { ...VALID_OPTIONS, entries: [{ entryFee: 5000, minLevel: 0, prizeByCapacity: { 2: 1, 4: 1 } }] },
    { ...VALID_OPTIONS, entries: [{ entryFee: 5000, minLevel: 1, prizeByCapacity: { 2: -1, 4: 1 } }] },
    { ...VALID_OPTIONS, entries: [{ entryFee: 5000, minLevel: 1, prizeByCapacity: { 2: 1 } }] },
    { ...VALID_OPTIONS, turnSeconds: { options: [5, 7], default: 5 } },
    { ...VALID_OPTIONS, turnSeconds: { options: [5, 10], default: 15 } },
    { ...VALID_OPTIONS, turnSeconds: { options: [], default: 15 } },
    { entries: VALID_OPTIONS.entries },
  ]
  for (const sample of bad) assert.equal(parseDominoCreationOptions(sample), null, JSON.stringify(sample).slice(0, 80))
})

check('[4] общата форма: „Свара“/„Човече“ непроменени; „Домино“ 5–30 s; без случайни маси', () => {
  const base: TableCreateFormConfig = {
    formAttribute: 'data-test-form="1"', theme: 'light', fieldNames: { playerCount: 'capacity', entry: 'entryFee' }, playerCounts: [2, 4], iconUrl: '/x.png',
    draft: createDefaultTableCreateDraft(2), entries: [{ value: 5000, prizeByPlayerCount: { 2: 8000, 4: 16000 }, minLevel: 1 }], balance: 100000, level: 1,
    entryPicker: { open: false, pending: null }, voice: 'hidden', pending: false, errorText: null, submitLabel: 'Създай маса', submitClass: '',
  }
  const turnValues = (html: string): number[] => [...html.matchAll(/<option value="(\d+)"[^>]*>(\d+) секунди<\/option>/g)].map((match) => Number(match[1]))
  assert.deepEqual([...TABLE_CREATE_TURN_SECONDS], [15, 20, 30])
  assert.deepEqual(turnValues(renderTableCreateForm(base).formHtml), [15, 20, 30], 'без опция — досегашните три стойности')
  const domino = renderTableCreateForm<5 | 10 | 15 | 20 | 30>({ ...base, draft: { ...createDefaultTableCreateDraft(2), turnSeconds: 15 }, turnSecondsOptions: [5, 10, 15, 20, 30] })
  assert.deepEqual(turnValues(domino.formHtml), [5, 10, 15, 20, 30])
  assert.ok(/<option value="15" selected>/.test(domino.formHtml), '15 s по подразбиране')
  assert.ok(/name="waitMinutes"/.test(domino.formHtml) && /data-table-create-locked/.test(domino.formHtml) && /data-table-create-manual-start/.test(domino.formHtml), 'изчакване, заключване, ръчен старт')
  assert.equal(/random|случайн|matchmaking|teams|отбор/i.test(domino.formHtml), false, 'без случайни маси и отбори')
  assert.equal([...domino.formHtml.matchAll(/<option value="(\d+)"[^>]*>(\d+) играчи<\/option>/g)].map((match) => Number(match[1])).join(','), '2,4', 'само 2 или 4 играчи')
})

check('[5] освобождаване от масата и мач без поле: ясни съобщения', () => {
  for (const reason of ['removed', 'closed', 'expired', 'released', 'started'] as const) {
    const described = describeDominoRoomLeft(reason)
    assert.ok(described !== null && described.text.length > 10, reason)
  }
  assert.equal(describeDominoRoomLeft('left'), null, 'доброволното напускане е без съобщение')
  assert.ok(describeDominoRoomLeft('expired')!.text.includes('Входът не е удържан'))
  assert.ok(describeDominoRoomLeft('started')!.text.includes('започна'), 'мачът започна — игровото поле се отваря от екрана на мача (Етап 7Б)')
})

check('[6] регистри: известие, покани и общият чат познават „Домино“', () => {
  assert.ok(PRIVATE_TABLE_NOTICE_GAMES.some((game) => game.id === 'domino'))
  assert.equal(findPrivateTableNoticeGame('domino')?.name, 'Домино')
  assert.equal(findPrivateTableNoticeGame('chess'), null)
  const client = source('src', 'app', 'network', 'createGameServerClient.ts')
  assert.ok(client.includes("export type TableInviteGameId = 'svara' | 'ludo' | 'domino'"))
  const invites = source('src', 'app', 'tables', 'createTableInviteController.ts')
  assert.ok(invites.includes("domino: 'Домино'") && invites.includes('domino: new Set()'))
  const main = source('src', 'main.ts')
  assert.ok(main.includes("panel.setTarget({ gameId: 'domino', tableId: room.id })"), 'общият текстов чат по общия идентификатор')
})

check('[7] изолация: началното лоби не е променено; без банер-изображение — заместител; гласът и чатът са през общите услуги', () => {
  const lobby = source('src', 'app', 'lobby', 'renderLobbyScreen.ts').split('\n')
  const allowed = [
    /'domino-lobby'/, /canShowDominoEntry/, /data-domino-lobby-mount/, /isMobileDominoLobbyView/, /Домино \(\/games\/domino\)/, /Показва картата "Домино"/,
    // Банерът на „Домино“ за гости в „Игри“ (прозорец „нужен е профил“; само при публичния сигнал dominoOpenToAll) — вж. checkDominoGuestBanner.ts.
    /dominoBanners'/, /dominoOpenToAll/, /GuestGameId/, /game-guest-svara' \|\| mode === 'game-guest-ludo' \|\| mode === 'game-guest-domino'/, /LobbyAuthModalMode = /,
    /game === 'domino'/, /renderDominoCardBanner\('10px'\)/, /data-lobby-guest-game-banner="domino"/, /Банерът на „Домино“ е от същия модул/, /плочки \(домино\) за 2 или 4 играчи/, /'game-guest-domino' — гост натисна/,
  ]
  const unexpected = lobby.map((line, index) => ({ line, index })).filter(({ line }) => /domino|домино/i.test(line) && !allowed.some((pattern) => pattern.test(line)))
  assert.deepEqual(unexpected.map(({ index, line }) => `${index + 1}: ${line.trim().slice(0, 100)}`), [], 'всяко споменаване на Домино в renderLobbyScreen е в разрешен контекст')
  for (const name of ['renderGuestMobileLobbySvaraSection', 'renderGuestMobileLobbySvaraPrivateRow']) assert.ok(lobby.join('\n').includes(name), `началните секции (${name}) са запазени`)
  // Банерите са предоставени: картата и лобито ползват изображенията (файловете и размерите се проверяват в check:domino-ui-stage7a [8]); заместителят остава само при null.
  assert.equal(DOMINO_CARD_BANNER_SRC, '/images/games/domino-banner.webp')
  assert.equal(DOMINO_LOBBY_BANNER_SRC, '/images/games/domino-lobby-banner.webp')
  const cardBanner = renderDominoCardBanner('12px')
  const lobbyBanner = renderDominoLobbyBanner('0')
  assert.ok(cardBanner.includes('src="/images/games/domino-banner.webp"') && lobbyBanner.includes('src="/images/games/domino-lobby-banner.webp"'))
  assert.equal(cardBanner.includes('data-domino-banner-placeholder') || lobbyBanner.includes('data-domino-banner-placeholder'), false, 'без заместител, когато има изображение')
  assert.ok(renderMoreGamesScreen(true, true, true, true, true, true).includes('/images/games/domino-banner.webp'), 'картата в „Игри“ показва банера')
  const controller = source('src', 'app', 'games', 'domino', 'createDominoLobbyController.ts')
  for (const forbidden of ['getUserMedia', 'livekit', 'WebSocket', 'fetch(']) assert.equal(controller.includes(forbidden), false, `контролерът няма собствена мрежа/глас: ${forbidden}`)
  const flow = source('src', 'app', 'lobby', 'createLobbyFlowController.ts')
  assert.ok(flow.includes('fetchDominoAccess(') && flow.indexOf('fetchDominoAccess(') < flow.indexOf("import('../games/domino/createDominoLobbyController')"), 'контролерът се зарежда едва след 200 от сървъра')
})

check('[8] празен списък с маси: предоставената икона (WebP с прозрачен фон), със същия размер и място като при „Свара“', () => {
  // Файлът: WebP 256×256 (като icon-private-tables-svara.webp) с алфа канал (VP8X флаг + ALPH част), оптимизиран.
  assert.equal(DOMINO_EMPTY_ICON_SRC, '/assets/lobby-mobile/icons/icon-private-tables-domino.webp')
  const webp = readFileSync(join(root, 'public', DOMINO_EMPTY_ICON_SRC))
  assert.equal(webp.toString('ascii', 0, 4), 'RIFF')
  assert.equal(webp.toString('ascii', 8, 12), 'WEBP')
  assert.equal(webp.toString('ascii', 12, 16), 'VP8X', 'разширен WebP (с флагове)')
  assert.ok((webp[20]! & 0x10) !== 0, 'флагът „има алфа канал“ е вдигнат')
  assert.ok(webp.includes(Buffer.from('ALPH')), 'има ALPH част (прозрачният фон е запазен)')
  assert.equal(1 + webp.readUIntLE(24, 3), 256, 'ширина 256')
  assert.equal(1 + webp.readUIntLE(27, 3), 256, 'височина 256')
  assert.ok(webp.length <= 40 * 1024, `оптимизиран размер (${webp.length} B)`)
  const svaraIcon = readFileSync(join(root, 'public', 'assets', 'lobby-mobile', 'icons', 'icon-private-tables-svara.webp'))
  assert.equal(1 + svaraIcon.readUIntLE(24, 3), 256)
  assert.equal(1 + svaraIcon.readUIntLE(27, 3), 256)

  // Размерът и мястото: същият код като при „Свара“ — един и същ <img> (64×64 светъл мобилен, 80×80 тъмен/десктоп) в контейнер с еднакви отстъпи/разстояние.
  const body = (file: string[]): string => {
    const text = source(...file).replace(/\r\n/g, '\n')
    const start = text.indexOf('  function renderEmptyState(text: string): string {')
    assert.notEqual(start, -1, `${file.join('/')}: renderEmptyState не е намерена`)
    return text.slice(start, text.indexOf('\n  }\n', start))
  }
  const domino = body(['src', 'app', 'games', 'domino', 'createDominoLobbyController.ts'])
  const svara = body(['src', 'app', 'games', 'svara', 'createSvaraLobbyController.ts'])
  const imgs = (text: string, srcExpr: string): string[] => (text.match(/<img [^>]*>/g) ?? []).map((tag) => tag.replace(srcExpr, '<SRC>'))
  const dominoImgs = imgs(domino, '${DOMINO_EMPTY_ICON_SRC}')
  const svaraImgs = imgs(svara, '${LIGHT_EMPTY_ICON_URL}')
  assert.equal(dominoImgs.length, 2, 'две изображения: светъл и тъмен изглед')
  assert.deepEqual(dominoImgs, svaraImgs, 'същите width/height/decoding/style като при „Свара“')
  assert.ok(dominoImgs[0]!.includes('width="64" height="64"') && dominoImgs[0]!.includes('width:64px;height:64px;display:block;object-fit:contain;opacity:.9;'), 'светъл мобилен: 64×64')
  assert.ok(dominoImgs[1]!.includes('width="80" height="80"') && dominoImgs[1]!.includes('width:80px;height:80px;display:block;object-fit:contain;'), 'тъмен/десктоп: 80×80')
  for (const layout of [
    'padding:28px 16px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:12px;', // светъл мобилен контейнер
    'padding:clamp(28px,5vw,44px) 20px;', // тъмен контейнер: отстъп
    'display:flex;flex-direction:column;align-items:center;text-align:center;gap:14px;', // тъмен контейнер: подредба
    'font-size:15px;font-weight:700;color:#667085;line-height:1.45;', // светъл текст
    'font-size:17px;font-weight:800;color:#fff;', // тъмен текст
  ]) {
    assert.ok(domino.includes(layout) && svara.includes(layout), `еднакво като при „Свара“: ${layout}`)
  }
  assert.equal(domino.includes('DOMINO_ICON_URL'), false, 'старата рисувана икона вече не е при празния списък')
  // Без други визуални промени: иконата в заглавията/чакалнята остава рисуваната, а празният списък е във всеки от трите раздела („Чакащи“, „Играещи“, „Приключили“) — като при „Човече“ и „Свара“.
  const controller = source('src', 'app', 'games', 'domino', 'createDominoLobbyController.ts')
  assert.equal((controller.match(/iconUrl: DOMINO_ICON_URL/g) ?? []).length, 2, 'чакалнята ползва непроменената икона')
  assert.equal((controller.match(/renderEmptyState\(/g) ?? []).length, 4, 'една дефиниция и три извиквания (празен списък във всеки от трите раздела)')
})

console.log(`\nDomino lobby client 7A (checkDominoLobbyClient7A): ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
