/**
 * checkTableAdminStage9A — Етап 9А на Домино: административните функции от плана („Админ“, раздел 10 → 53 на docs/domino-architecture.md) върху реалните модули. Целеви проверки; без мутационни тестове и пълна регресия.
 * Самият сървър (HTTP, WebSocket, рестарт) се доказва отделно в `checkTableAdminRealStage9A.ts`.
 *
 *   [1] настройките: стойности по подразбиране, валидиране (нищо не се записва при отказ), трайност, независимост от другите настройки, повредена стойност → по подразбиране; ключовете, не миграция
 *   [2] достъп: затворен режим по подразбиране; „Достъпно за всички“; флагът е винаги първи; без сесия — никога; повреден доставчик → затворен
 *   [3] „нови мачове“ СПРЕНИ — чакалните: безопасно затваряне без удръжка (причина 'disabled'), отложено затваряне при жива претенция, отмяна при повторно разрешаване; създаване/сядане/старт се отказват
 *   [4] същото през лобито и модула: участниците са уведомени (domino_room_left: disabled), гласът се освобождава, пари не се пипат; започналите мачове продължават и се изплащат
 *   [5] цел в точки: настройката се чете при старта, фиксира се в мача (и след рестарт); невалидна/хвърляща настройка → стойността по подразбиране
 *   [6] админ изглед на активните мачове и чакащите маси: само публични данни; недостъпно хранилище ≠ „няма мачове“; ограничения
 *   [7] общият каталог: една формула за наградата; няма отделен каталог за Домино; свързване и документация (статично)
 *
 * Пускане: npm run check:domino-admin-stage9a (от папка server).
 */
import { strict as assert } from 'node:assert'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createAdminSettingsStore, DOMINO_TARGET_SCORE_2_PLAYERS_DEFAULT, DOMINO_TARGET_SCORE_4_PLAYERS_DEFAULT, DOMINO_TARGET_SCORE_MAX, DOMINO_TARGET_SCORE_MIN } from '../src/db/adminSettingsStore.js'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { computePrizeBreakdown } from '../src/economy/prizeFormula.js'
import { computeLudoFormulaPrize } from '../src/db/ludoEconomyStore.js'
import { DOMINO_DEFAULT_TARGET_SCORE_2_PLAYERS, DOMINO_DEFAULT_TARGET_SCORE_4_PLAYERS } from '../src/games/domino/engine/index.js'
import { DOMINO_ADMIN_MATCH_LIMIT, buildDominoAdminOverview, listDominoAdminMatches, listDominoAdminTables } from '../src/games/domino/integration/dominoAdminOverview.js'
import { createDominoAdminControl, type DominoAdminSettingValues } from '../src/games/domino/integration/dominoAdminControl.js'
import { computeDominoFormulaPrize, evaluateDominoAccess, isDominoPublicAccessEnabled, setDominoPublicAccessProvider } from '../src/games/domino/tables/index.js'
import { GAME_PRIZE_FORMATS } from '../src/economy/entryLevelCatalog.js'
import { createClock, create as createRoom, join as joinRoom, makeCtx, P as RP, C as RC, request as roomRequest } from './dominoTablesTestRig.js'
import { P, createStartWorld, type StartWorld } from './dominoStartTestWorld.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const repoRoot = resolve(serverRoot, '..')

let passedChecks = 0
let failedChecks = 0
let assertions = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const startedAt = Date.now()
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - startedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
function ok(condition: unknown, message = 'assertion'): void { assertions += 1; assert.ok(condition, message) }
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }
void createClock; void RP; void RC; void roomRequest

const framesOf = (w: StartWorld, i: number, type: string): Array<Record<string, any>> => w.framesOf(i, type) as never

// ── [1] ──────────────────────────────────────────────────────────────

await check('[1] настройките: по подразбиране, валидиране (нищо не се записва при отказ), трайност, независимост, повредена стойност → по подразбиране', async () => {
  eq([DOMINO_TARGET_SCORE_2_PLAYERS_DEFAULT, DOMINO_TARGET_SCORE_4_PLAYERS_DEFAULT], [DOMINO_DEFAULT_TARGET_SCORE_2_PLAYERS, DOMINO_DEFAULT_TARGET_SCORE_4_PLAYERS], 'the defaults equal the engine defaults (50 / 100)')
  const root = mkdtempSync(join(tmpdir(), 'pika-domino-admin-settings-'))
  try {
    mkdirSync(join(root, 'database'), { recursive: true })
    cpSync(join(serverRoot, 'database', 'migrations'), join(root, 'database', 'migrations'), { recursive: true })
    const ready = await ensureServerDatabaseReady({ serverRootOverride: root })
    const file = ready.databaseFilePath
    const open = async () => createAdminSettingsStore(file)
    let store = await open()
    const domino = (settings: ReturnType<typeof store.getSettings>) => ({ n: settings.dominoNewMatchesEnabled, p: settings.dominoPublicAccessEnabled, t2: settings.dominoTargetScore2Players, t4: settings.dominoTargetScore4Players })
    eq(domino(store.getSettings()), { n: true, p: false, t2: 50, t4: 100 }, 'defaults: new matches allowed, closed access, 50 / 100')
    const svaraBefore = store.getSettings().svaraPublicAccessEnabled
    // Частична промяна: само подадените полета.
    ok(store.updateSettings({ dominoNewMatchesEnabled: false }).ok)
    eq(domino(store.getSettings()), { n: false, p: false, t2: 50, t4: 100 })
    ok(store.updateSettings({ dominoPublicAccessEnabled: true, dominoTargetScore2Players: 30, dominoTargetScore4Players: 120 }).ok)
    eq(domino(store.getSettings()), { n: false, p: true, t2: 30, t4: 120 })
    eq(store.getSettings().svaraPublicAccessEnabled, svaraBefore, 'other games settings are untouched')
    // Отказите не записват нищо (дори другите полета на същата заявка).
    const before = domino(store.getSettings())
    for (const bad of [
      { dominoNewMatchesEnabled: 'no' as never },
      { dominoPublicAccessEnabled: 1 as never },
      { dominoTargetScore2Players: DOMINO_TARGET_SCORE_MIN - 1 },
      { dominoTargetScore2Players: DOMINO_TARGET_SCORE_MAX + 1 },
      { dominoTargetScore4Players: 50.5 },
      { dominoTargetScore4Players: '100' as never },
      { dominoTargetScore4Players: Number.NaN },
    ]) {
      const result = store.updateSettings({ dominoTargetScore2Players: 77, ...bad })
      ok(!result.ok, `rejected: ${JSON.stringify(bad)}`)
      eq(domino(store.getSettings()), before, 'a rejected request writes nothing')
    }
    // Границите са включително.
    ok(store.updateSettings({ dominoTargetScore2Players: DOMINO_TARGET_SCORE_MIN, dominoTargetScore4Players: DOMINO_TARGET_SCORE_MAX }).ok)
    eq(domino(store.getSettings()), { n: false, p: true, t2: DOMINO_TARGET_SCORE_MIN, t4: DOMINO_TARGET_SCORE_MAX })
    // Трайност: нов „процес“ (нова връзка) вижда стойностите.
    store.close()
    store = await open()
    eq(domino(store.getSettings()), { n: false, p: true, t2: DOMINO_TARGET_SCORE_MIN, t4: DOMINO_TARGET_SCORE_MAX }, 'persisted')
    store.close()
    // Повредена/ръчно редактирана стойност: целите → по подразбиране; „нови мачове“ спира САМО точно '0'; публичният достъп се включва САМО точно '1'.
    const raw = new DatabaseSync(file)
    try {
      const put = raw.prepare('INSERT INTO admin_settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value')
      put.run('domino_target_score_2_players', 'abc'); put.run('domino_target_score_4_players', '5'); put.run('domino_new_matches_enabled', 'maybe'); put.run('domino_public_access_enabled', 'true')
      const garbage = await open()
      eq(domino(garbage.getSettings()), { n: true, p: false, t2: 50, t4: 100 }, 'garbage → defaults (fail-closed for access, fail-open only for the emergency switch default)')
      garbage.close()
      put.run('domino_new_matches_enabled', '0'); put.run('domino_public_access_enabled', '1')
      const exact = await open()
      eq([exact.getSettings().dominoNewMatchesEnabled, exact.getSettings().dominoPublicAccessEnabled], [false, true])
      exact.close()
      // Ключове в общата key/value таблица — без нова таблица и без миграция.
      const keys = (raw.prepare("SELECT setting_key FROM admin_settings WHERE setting_key LIKE 'domino_%' ORDER BY setting_key").all() as Array<{ setting_key: string }>).map((row) => row.setting_key)
      eq(keys, ['domino_new_matches_enabled', 'domino_public_access_enabled', 'domino_target_score_2_players', 'domino_target_score_4_players'])
    } finally { raw.close() }
  } finally { try { rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* временна папка; Windows може да държи WAL файл за кратко */ } }
})

// ── [2] ──────────────────────────────────────────────────────────────

await check('[2] достъп: затворен режим по подразбиране; „Достъпно за всички“; флагът е винаги първи; без сесия — никога; повреден доставчик → затворен', () => {
  const user = { account: { role: 'user' }, profile: { profileId: 'u1' } }
  const staff = { account: { role: 'pika_team' }, profile: { profileId: 's1' } }
  const on = (): boolean => true
  const off = (): boolean => false
  try {
    setDominoPublicAccessProvider(() => false)
    ok(!isDominoPublicAccessEnabled(), 'closed by default')
    eq(evaluateDominoAccess(user, on), { allowed: false, reason: 'forbidden_role' })
    eq(evaluateDominoAccess(staff, on), { allowed: true })
    setDominoPublicAccessProvider(() => true)
    eq(evaluateDominoAccess(user, on), { allowed: true }, 'public mode: every registered profile')
    eq(evaluateDominoAccess(user, off), { allowed: false, reason: 'feature_disabled' }, 'the flag is first, even in public mode')
    eq(evaluateDominoAccess(null, on), { allowed: false, reason: 'unauthenticated' }, 'no session → never')
    eq(evaluateDominoAccess({ account: { role: 'user' }, profile: { profileId: null } }, on), { allowed: false, reason: 'unauthenticated' })
    setDominoPublicAccessProvider(() => { throw new Error('cache failure') })
    ok(!isDominoPublicAccessEnabled(), 'a failing provider → closed')
    eq(evaluateDominoAccess(user, on), { allowed: false, reason: 'forbidden_role' })
    eq(evaluateDominoAccess(staff, on), { allowed: true }, 'staff roles never depend on the setting')
    // Явен параметър (тестове/инжектиране) има предимство пред кеша.
    eq(evaluateDominoAccess(user, on, () => true), { allowed: true })
    eq(evaluateDominoAccess(user, on, () => { throw new Error('x') }), { allowed: false, reason: 'forbidden_role' })
  } finally { setDominoPublicAccessProvider(() => false) }
})

// ── [3] ──────────────────────────────────────────────────────────────

await check('[3] „нови мачове“ СПРЕНИ — чакалните: безопасно затваряне без удръжка (причина disabled), отложено при жива претенция, отмяна при повторно разрешаване; създаване/сядане/старт се отказват', () => {
  const ctx = makeCtx({ paid: true })
  const room = (i: number, extra: Record<string, unknown> = {}) => { const result = createRoom(ctx, i, extra); if (!result.ok) throw new Error(`create ${i}: ${result.code}`); return result.room.id }
  const a = room(1)
  const b = room(2, { capacity: 4, startMode: 'auto' })
  joinRoom(ctx, a, 3)
  joinRoom(ctx, b, 4)
  eq(ctx.store.stats().rooms, 2)
  ctx.take()
  const closed = ctx.store.closeAllWaiting()
  eq(closed, { closed: 2, deferred: 0 })
  const events = ctx.take()
  eq(events.filter((line) => line === 'closed:disabled').length, 2, 'both tables are closed with the new reason')
  eq(events.filter((line) => /^left:.*:room_closed$/.test(line)).length, 4, 'every seated member is released')
  eq(ctx.store.stats(), { rooms: 0, seatedProfiles: 0, boundConnections: 0, expiryTimers: 0 }, 'nothing is left: no rooms, indexes or expiry timers')
  eq(ctx.calls.filter((call) => call.startsWith('check:')).length >= 4, true)
  ctx.clock.advance(3 * 60 * 60 * 1000)
  eq(ctx.take(), [], 'no late expiry events for closed tables')
  // Освободените профили могат да правят нова маса веднага (ангажиментът е свален).
  ok(createRoom(ctx, 1).ok && createRoom(ctx, 2).ok, 'the released profiles can create again')
  ctx.store.closeAllWaiting(); ctx.take()
  // Затворена бариера: създаване, сядане и старт се отказват (напускането остава възможно).
  const open = room(5)
  ctx.state.open = false
  const refused = createRoom(ctx, 6)
  ok(!refused.ok && refused.code === 'domino_room_unavailable', 'create refused while new matches are stopped')
  const sit = joinRoom(ctx, open, 7)
  ok(!sit.ok && sit.code === 'domino_room_unavailable', 'sit refused')
  const start = ctx.store.startRoom(RC(5))
  ok(!start.ok && start.code === 'domino_room_unavailable', 'manual start refused')
  ok(ctx.store.leaveRoom(RC(5)).ok, 'leaving stays possible')
  ctx.state.open = true
  // Маса с жива претенция: не се прекъсва; затваря се щом претенцията падне; отменя се при повторно разрешаване.
  const full = room(8)
  joinRoom(ctx, full, 9)
  const claim = ctx.store.startRoom(RC(8))
  ok(claim.ok && claim.start.claimId.length > 0, 'a live claim exists')
  ctx.take()
  eq(ctx.store.closeAllWaiting(), { closed: 0, deferred: 1 }, 'a room with a live claim is not interrupted')
  ok(ctx.store.getRoomById(full) !== null, 'the room is still there')
  const aborted = ctx.store.abortStart(full, claim.ok ? claim.start.claimId : '')
  ok(aborted.ok, 'the claim aborts normally')
  eq(ctx.store.getRoomById(full), null, 'the room closes as soon as the claim drops')
  ok(ctx.take().includes('closed:disabled'))
  eq(ctx.store.stats().expiryTimers, 0)
  // Повторно разрешаване преди падането на претенцията: масата остава и чака (срокът се възстановява).
  const again = room(1)
  joinRoom(ctx, again, 2)
  const claim2 = ctx.store.startRoom(RC(1))
  ok(claim2.ok)
  eq(ctx.store.closeAllWaiting(), { closed: 0, deferred: 1 })
  ctx.store.clearDeferredClose()
  ok(ctx.store.abortStart(again, claim2.ok ? claim2.start.claimId : '').ok)
  ok(ctx.store.getRoomById(again) !== null, 'the deferred close was cancelled by the re-enable')
  eq(ctx.store.stats().expiryTimers, 1, 'the expiry timer is restored')
  eq(ctx.errors.map(String), [])
})

// ── [3б] ─────────────────────────────────────────────────────────────

await check('[3б] контролният модул: кешът е верен ПРЕДИ действията; идемпотентност (непроменено → нищо); затваряне само при спиране, отмяна при разрешаване; грешка в действие не губи кеша', () => {
  const base: DominoAdminSettingValues = { dominoNewMatchesEnabled: true, dominoPublicAccessEnabled: false, dominoTargetScore2Players: 50, dominoTargetScore4Players: 100 }
  const calls: string[] = []
  const logs: string[] = []
  const errors: unknown[] = []
  let closeMode: 'ok' | 'throws' = 'ok'
  const control = createDominoAdminControl({
    initial: base,
    closeWaitingTables: () => {
      calls.push(`close(cache=${control.isNewMatchesEnabled()})`)
      if (closeMode === 'throws') throw new Error('close failed')
      return { closed: 3, deferred: 1 }
    },
    reopenWaitingTables: () => { calls.push('reopen') },
    log: (line) => { logs.push(line) },
    onError: (cause) => { errors.push(cause) },
  })
  eq([control.isNewMatchesEnabled(), control.isPublicAccessEnabled(), control.targetScoreFor(2), control.targetScoreFor(4)], [true, false, 50, 100])
  // Непроменено → нито действие, нито ред в дневника (повторен PATCH с целия набор от настройки).
  control.apply({ ...base }, 'adm')
  eq([calls, logs], [[], []], 'an unchanged PATCH does nothing')
  // Спиране: кешът вече е „спрени“, когато се затварят масите; броячите са в дневника; ефектът е веднъж.
  control.apply({ ...base, dominoNewMatchesEnabled: false }, 'adm')
  eq(calls, ['close(cache=false)'], 'the barrier is already closed while the tables are closed')
  eq(logs, ['[domino-admin] admin profile=adm set new matches OFF — waiting tables closed=3 deferred=1'])
  control.apply({ ...base, dominoNewMatchesEnabled: false }, 'adm')
  eq(calls.length, 1, 'repeating the stop does not close again')
  // Повторно разрешаване: отменя отложеното затваряне.
  control.apply({ ...base }, 'adm')
  eq(calls, ['close(cache=false)', 'reopen'])
  eq(logs[logs.length - 1], '[domino-admin] admin profile=adm set new matches ON')
  // Публичен достъп и цели: веднага в кеша; дневникът казва ПРЕДИ → СЛЕД.
  control.apply({ ...base, dominoPublicAccessEnabled: true, dominoTargetScore2Players: 30, dominoTargetScore4Players: 120 }, 'adm')
  eq([control.isPublicAccessEnabled(), control.targetScoreFor(2), control.targetScoreFor(4)], [true, 30, 120])
  ok(logs.includes('[domino-admin] admin profile=adm set public access ON') && logs.some((line) => line.includes('target score 2p 50 -> 30, 4p 100 -> 120 (only matches started from now on)')), logs.join(' | '))
  // Грешка в затварянето: докладва се, кешът остава верен, дневникът е записан, нищо не се хвърля към извикващия.
  closeMode = 'throws'
  control.apply({ dominoNewMatchesEnabled: false, dominoPublicAccessEnabled: true, dominoTargetScore2Players: 30, dominoTargetScore4Players: 120 }, 'adm')
  eq(control.isNewMatchesEnabled(), false, 'the cache is right even though closing failed')
  eq(errors.length, 1, 'the failure was reported')
  ok(logs[logs.length - 1]!.endsWith('waiting tables closed=0 deferred=0'), logs[logs.length - 1])
  // Етап 10: снимката носи и платените мачове (липсващо поле в по-старата форма на настройките = затворено).
  eq(control.snapshot(), { dominoNewMatchesEnabled: false, dominoPublicAccessEnabled: true, dominoPaidMatchesEnabled: false, dominoTargetScore2Players: 30, dominoTargetScore4Players: 120 })
  // Сглобяването на прегледа: имената не пречат на отговора; платените мачове са само показване.
  const overview = buildDominoAdminOverview({
    now: () => 1234,
    moduleState: () => 'ready',
    featureFlagEnabled: () => true,
    settings: () => ({ newMatchesEnabled: false, publicAccessEnabled: true, targetScore2Players: 30, targetScore4Players: 120 }),
    paidMatchesOpen: () => false,
    rooms: () => [],
    matches: () => ({ available: true, truncated: false, matches: [{ matchId: 'm', tableId: 't', creatorProfileId: 'p1', entryFee: 5000, capacity: 2, turnSeconds: 15, targetScore: 50, startedAt: 1, runtime: 'active', phase: 'round-active', roundNo: 1, currentPlayerId: 'p1', players: [{ profileId: 'p1', seat: 0, status: 'active', control: 'human', score: 0 }, { profileId: 'p2', seat: 1, status: 'active', control: 'bot', score: 0 }] }] }),
    displayNameOf: (profileId) => { if (profileId === 'p2') throw new Error('profile store down'); return `Name ${profileId}` },
  })
  eq([overview.ok, overview.serverNow, overview.settings.paidMatchesOpen, overview.names], [true, 1234, false, { p1: 'Name p1', p2: null }], 'a failing name lookup does not break the overview')
})

// ── [4] ──────────────────────────────────────────────────────────────

await check('[4] през лобито и модула: участниците са уведомени (domino_room_left: disabled), гласът се освобождава, пари не се пипат; започналите мачове продължават и се изплащат', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    for (const i of [1, 2, 3, 4, 5, 6]) w.setBalance(i, 20000)
    // Започнал мач (p1 + p2) и две чакащи маси (p3 + p4 с глас; p5).
    w.fillPair({ entryFee: 5000 }, 1, 2)
    const running = w.activeMatchOf(1)
    ok(running !== null, 'a running match')
    const voiced = w.create(3, { startMode: 'manual', voiceEnabled: true })
    ok(voiced !== null, 'a voice table was created')
    w.join(4, voiced!)
    const plain = w.create(5, { startMode: 'manual' })
    ok(plain !== null)
    const wallets = (): number[] => [1, 2, 3, 4, 5, 6].map((i) => w.balance(i))
    const walletsBefore = wallets()
    const ledgerBefore = Number((w.peek.prepare('SELECT COUNT(*) AS n FROM domino_match_economy_ledger').get() as { n: number }).n)
    // Администраторът спира новите мачове.
    w.proc.state.open = false
    w.ports.flagOff = true
    const closed = w.proc.lobby.store.closeAllWaiting()
    eq(closed, { closed: 2, deferred: 0 })
    w.pump(10)
    for (const i of [3, 4, 5]) eq(framesOf(w, i, 'domino_room_left').map((frame) => frame.reason), ['disabled'], `p${i} was told why the table closed`)
    eq(w.proc.lobby.store.stats().rooms, 0)
    eq(wallets(), walletsBefore, 'nothing was deducted or returned')
    eq(Number((w.peek.prepare('SELECT COUNT(*) AS n FROM domino_match_economy_ledger').get() as { n: number }).n), ledgerBefore, 'the ledger is untouched')
    ok(w.voice.log.some((line) => line.startsWith('ended:') && line.includes('waiting_room_closed')) || w.voice.log.some((line) => line.includes('waiting_room_closed')), `the voice table was released: ${w.voice.log.join(' | ')}`)
    // Нови маси/сядане/старт се отказват, докато са спрени.
    const refusedCreate = w.create(6, { startMode: 'manual' })
    eq(refusedCreate, null)
    eq(framesOf(w, 6, 'domino_error').map((frame) => frame.code), ['domino_room_unavailable'])
    // Започналият мач продължава и се изплаща (парите в ledger-а: награда към победителя).
    eq(w.activeMatchOf(1), running, 'the started match is untouched')
    w.playToEnd(running!)
    eq((w.peek.prepare('SELECT state FROM domino_match_financial_terms WHERE match_id = ?').get(running!) as { state: string }).state, 'paid', 'a started match is settled normally')
    w.pump(10_000)
    // Повторно разрешаване: нови маси отново се правят.
    w.proc.state.open = true
    w.ports.flagOff = false
    ok(w.create(6, { startMode: 'manual' }) !== null, 'new tables work again after re-enabling')
    eq(w.proc.errors.map(String), [])
  } finally { w.dispose() }
})

// ── [5] ──────────────────────────────────────────────────────────────

await check('[5] цел в точки: чете се при старта, фиксира се в мача (и след рестарт); невалидна/хвърляща настройка → стойността по подразбиране', () => {
  let configured: { two: unknown; four: unknown } = { two: 30, four: 120 }
  const w = createStartWorld({ targetScoreFor: (capacity) => (capacity === 2 ? configured.two : configured.four) as number | undefined })
  try {
    w.boot()
    const targetOf = (matchId: string): number => (w.peek.prepare('SELECT target_score FROM domino_match_tables WHERE match_id = ?').get(matchId) as { target_score: number }).target_score
    const viewTarget = (matchId: string): number => Number(w.proc.module.getDelivery(matchId, 'nobody')?.view.targetScore)
    w.fillPair({}, 1, 2)
    const two = w.activeMatchOf(1)!
    eq([targetOf(two), viewTarget(two)], [30, 30], 'a 2-player match uses the configured target (table record = engine state)')
    const room = w.create(3, { capacity: 4, startMode: 'auto' })!
    for (const i of [4, 5, 6]) w.join(i, room)
    const four = w.activeMatchOf(3)!
    eq([targetOf(four), viewTarget(four)], [120, 120], 'a 4-player match uses its own target')
    // Промяна на настройката след старта не пипа започналия мач — и след рестарт.
    configured = { two: 77, four: 88 }
    w.crash(); w.restart(); w.boot()
    eq([targetOf(two), viewTarget(two), targetOf(four), viewTarget(four)], [30, 30, 120, 120], 'a started match keeps its target (also after a restart)')
    // Новият мач взема новата стойност.
    w.fillPair({}, 7, 8)
    eq(targetOf(w.activeMatchOf(7)!), 77, 'the next match gets the new target')
    // Невалидна или хвърляща настройка → по подразбиране; мачът не се спира.
    for (const bad of [0, -5, 2.5, Number.NaN, 'x', null, undefined]) {
      configured = { two: bad, four: bad }
      const pair = [9, 10]
      w.fillPair({}, pair[0]!, pair[1]!)
      eq(targetOf(w.activeMatchOf(9)!), 50, `invalid setting ${String(bad)} → engine default`)
      w.playToEnd(w.activeMatchOf(9)!)
    }
  } finally { w.dispose() }
  const thrower = createStartWorld({ targetScoreFor: () => { throw new Error('settings unavailable') } })
  try {
    thrower.boot()
    thrower.fillPair({}, 1, 2)
    const matchId = thrower.activeMatchOf(1)
    ok(matchId !== null, 'a throwing setting does not stop the start')
    eq((thrower.peek.prepare('SELECT target_score FROM domino_match_tables WHERE match_id = ?').get(matchId!) as { target_score: number }).target_score, 50)
    ok(thrower.proc.errors.length > 0, 'the failure was reported')
  } finally { thrower.dispose() }
  const plain = createStartWorld()
  try {
    plain.boot(); plain.fillPair({}, 1, 2)
    eq((plain.peek.prepare('SELECT target_score FROM domino_match_tables WHERE match_id = ?').get(plain.activeMatchOf(1)!) as { target_score: number }).target_score, 50, 'without the port: the engine default')
  } finally { plain.dispose() }
})

// ── [6] ──────────────────────────────────────────────────────────────

await check('[6] админ изглед: само публични данни; недостъпно хранилище ≠ „няма мачове“; без runtime → „възстановява се“; ограничения', () => {
  const w = createStartWorld({ finance: true })
  try {
    w.boot()
    for (const i of [1, 2, 3]) w.setBalance(i, 20000)
    w.fillPair({ entryFee: 5000 }, 1, 2)
    const waiting = w.create(3, { startMode: 'manual', locked: true, voiceEnabled: false })!
    const matchId = w.activeMatchOf(1)!
    const overview = w.proc.module.adminMatches()
    eq(overview.available, true)
    eq(overview.matches.length, 1)
    const entry = overview.matches[0]!
    eq([entry.matchId, entry.capacity, entry.entryFee, entry.targetScore, entry.runtime], [matchId, 2, 5000, 50, 'active'])
    eq(entry.players.map((player) => [player.profileId, player.status, player.control]), [[P(1), 'active', 'human'], [P(2), 'active', 'human']].sort((a, b) => ((entry.players.find((p) => p.profileId === a[0])?.seat ?? 0) - (entry.players.find((p) => p.profileId === b[0])?.seat ?? 0))), 'participants by seat, human control')
    ok(entry.currentPlayerId === null || entry.players.some((player) => player.profileId === entry.currentPlayerId), 'the current player is a participant')
    const serialized = JSON.stringify(overview)
    for (const forbidden of ['hand', 'boneyard', 'stock', 'seed', 'tiles', 'draw', 'snapshot', 'sha256']) ok(!serialized.toLowerCase().includes(forbidden), `no hidden data in the overview: ${forbidden}`)
    const tables = listDominoAdminTables(w.proc.lobby.store.listRooms())
    eq(tables.tables.map((table) => [table.roomId, table.creatorProfileId, table.capacity, table.entryFee, table.locked, table.memberProfileIds]), [[waiting, P(3), 2, 5000, true, [P(3)]]])
    ok(!JSON.stringify(tables).includes('authorized') && !JSON.stringify(tables).includes('removed'), 'no invite or removal lists')
    // Мач, който още не е в runtime (рестарт/възстановяване): „възстановява се“, без игрови данни.
    const recovering = listDominoAdminMatches(w.proc.store, null)
    eq([recovering.available, recovering.matches[0]?.runtime, recovering.matches[0]?.phase, recovering.matches[0]?.players.every((player) => player.control === null && player.score === null)], [true, 'recovering', null, true])
    // Недостъпно хранилище НЕ е „няма мачове“.
    eq(listDominoAdminMatches(null, null), { available: false, matches: [], truncated: false })
    const broken = { listActiveMatchIds: () => ({ status: 'unavailable' as const, reason: 'io-error' as const, retryable: true }), getTableRecord: () => { throw new Error('never') }, listParticipants: () => { throw new Error('never') } }
    eq(listDominoAdminMatches(broken as never, null).available, false)
    const throwing = { ...broken, listActiveMatchIds: () => { throw new Error('boom') } }
    eq(listDominoAdminMatches(throwing as never, null).available, false, 'a throwing store never throws to the caller')
    // Ограничение на отговора.
    const many = { listActiveMatchIds: () => ({ status: 'ok' as const, value: Array.from({ length: DOMINO_ADMIN_MATCH_LIMIT + 5 }, (_, index) => `m${index}`) }), getTableRecord: () => ({ status: 'ok' as const, value: null }), listParticipants: () => ({ status: 'ok' as const, value: [] }) }
    eq(listDominoAdminMatches(many as never, null).truncated, true)
    eq(w.proc.errors.map(String), [])
  } finally { w.dispose() }
})

// ── [7] ──────────────────────────────────────────────────────────────

await check('[7] общият каталог: една формула за наградата; няма отделен каталог за Домино; свързване и документация (статично)', () => {
  // Наградата на Домино = общата формула (2 и 4 платени входа, един победител) при комисионата на нивото; равна на „Не се сърди човече“ със същия брой платени входове.
  for (const [fee, bps] of [[5000, 2000], [8000, 3000], [123400, 1050], [5000, 1000]] as const) {
    for (const capacity of [2, 4] as const) {
      const shared = computePrizeBreakdown({ entryFee: fee, paidEntries: capacity, winners: 1, siteCommissionBps: bps })
      ok(shared.ok, 'the shared formula accepts the level')
      eq(computeDominoFormulaPrize(fee, capacity, bps), shared.ok ? shared.breakdown.prizePerWinner : null, `domino prize = shared formula (${fee}/${bps}/${capacity})`)
      eq(computeDominoFormulaPrize(fee, capacity, bps), computeLudoFormulaPrize(fee, capacity, bps), 'the same as another game with the same number of paid entries')
    }
  }
  eq(computeDominoFormulaPrize(5000, 2, 99_999), null, 'an invalid commission is never guessed (fail-closed)')
  ok(!GAME_PRIZE_FORMATS.some((format) => String(format.gameKey).toLowerCase().includes('domino')), 'Domino is NOT added to the shared GAME_PRIZE_FORMATS (the public catalog stays without it)')
  const index = readFileSync(join(serverRoot, 'src', 'index.ts'), 'utf8')
  ok(index.includes('isAdmissionOpen: () => isDominoTestFeatureEnabled() && dominoAdmin.isNewMatchesEnabled() && !isServerShuttingDown'), 'index.ts: admission = flag && new matches allowed && not shutting down')
  ok(index.includes('startsAllowed: () => isDominoTestFeatureEnabled() && dominoAdmin.isNewMatchesEnabled()'), 'index.ts: start barrier = flag && new matches allowed')
  ok(index.includes('targetScoreFor: (capacity) => dominoAdmin.targetScoreFor(capacity)') && index.includes('closeWaitingTables: () => dominoLobby.store.closeAllWaiting()') && index.includes('reopenWaitingTables: () => dominoLobby.store.clearDeferredClose()'), 'index.ts: target score port; close/clear on the switch')
  ok(index.includes('dominoAdmin.apply(result.settings,'), 'index.ts: the saved settings are applied through the control module')
  ok(index.includes("pathname !== '/api/admin/domino/overview'") && /isFullAdminSession\(session\)/.test(index.slice(index.indexOf('handleAdminDominoOverviewRequest'), index.indexOf('handleAdminDominoOverviewRequest') + 900)), 'the overview is full-admin only')
  ok(index.includes('setDominoPublicAccessProvider(() => dominoAdmin.isPublicAccessEnabled())'), 'index.ts: the public access cache feeds the access provider')
  const overview = readFileSync(join(serverRoot, 'src', 'games', 'domino', 'integration', 'dominoAdminOverview.ts'), 'utf8')
  ok(!/\bINSERT\b|\bUPDATE\b|\bDELETE\b|\.run\(|\.exec\(|prepare\(/.test(overview.replace(/\/\/[^\n]*/g, '')), 'the overview module never writes')
  const rooms = readFileSync(join(serverRoot, 'src', 'games', 'domino', 'tables', 'dominoEntryCatalog.ts'), 'utf8')
  ok(!/INSERT|UPDATE\s+match_rooms|DELETE|upsertRoom|deleteRoom|prepare\(/.test(rooms.replace(/\/\/[^\n]*/g, '')), 'the catalog module still never writes match_rooms')
  const docs = readFileSync(join(repoRoot, 'docs', 'domino-architecture.md'), 'utf8')
  ok(/## 53\. Етап 9А/.test(docs) && /closeAllWaiting/.test(docs) && /domino_new_matches_enabled/.test(docs), 'section 53 documents the admin functions')
  const panel = readFileSync(join(repoRoot, 'src', 'app', 'lobby', 'renderLobbyScreen.ts'), 'utf8')
  ok(panel.includes('name="dominoNewMatchesEnabled"') && panel.includes('name="dominoPublicAccessEnabled"') && panel.includes('name="dominoTargetScore2Players"') && panel.includes('name="dominoTargetScore4Players"') && panel.includes('renderAdminDominoOverviewSection()'), 'the admin panel has the Domino settings and the overview')
})

console.log(`\n${passedChecks} passed, ${failedChecks} failed (${assertions} assertions)`)
process.exit(failedChecks === 0 ? 0 : 1)
