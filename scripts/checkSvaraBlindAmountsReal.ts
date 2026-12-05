/**
 * checkSvaraBlindAmountsReal.ts — сумите при залагане на тъмно в „Свара“:
 * реалните чипове (стекът на мястото и внесеното в журнала), реалната банка
 * (potTotal от сървъра) и показаното на масата („Тъмни N“ в балончето и
 * „+N“ над банката) при всяко действие. Реален Chromium, реален компилиран
 * клиент, изолиран backend и база (svaraRealIntegrationHarness) — финансовите
 * проверки са САМО в тази изолирана база.
 *
 *  [B1] 2 места, всеки наличен вход: първо тъмно = 2 × анте; „+N“ = внесеното;
 *       второ тъмно = 2 × първото; стек и банка точно с внесеното
 *  [B2] 3 места, анте 20: тъмно 40 (+40), тъмно 80 (+80), тъмно 160 (+160)
 *  [B3] 4 места, анте 20: три тъмни + нормална игра („Виж“ → „Плати“)
 *  [B4] без двойно удържане: сумата на внесеното = спада на стековете = ръста на банката
 *  [B5] без JS грешки
 *
 * Пускане: node server/node_modules/tsx/dist/cli.mjs scripts/checkSvaraBlindAmountsReal.ts [--skip-build]
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext, type Page } from 'playwright'
import { createIsolatedSvaraRoot, runNode, startIsolatedSvaraBackend, startSvaraGateway, waitForHarnessCondition as wait } from './svaraRealIntegrationHarness'

const root = process.cwd(), host = 'svara-integration.localhost'
let passed = 0, failed = 0
async function check(label: string, run: () => Promise<void>) {
  const started = Date.now()
  try { await run(); passed++; console.log(`  PASS  ${label} (${Math.round((Date.now() - started) / 100) / 10} s)`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 1400) : String(error)}`) }
}

console.log('\ncheckSvaraBlindAmountsReal\n')
if (!process.argv.includes('--skip-build')) {
  await runNode(root, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json'])
  await runNode(root, ['node_modules/vite/bin/vite.js', 'build'])
}

// Журнал на показаното: „+N“ над банката и балончетата за обява (с момента на появата).
const INIT_SCRIPT = `globalThis.__name = (t) => t;
const W = { sockets: [], sent: [], received: [] }; globalThis.__w = W;
const Native = WebSocket;
globalThis.WebSocket = new Proxy(Native, { construct(target, args) {
  const socket = new target(...args);
  if (String(args[0]).includes('/ws')) {
    W.sockets.push(socket);
    const realSend = socket.send.bind(socket);
    socket.send = (data) => { try { W.sent.push(JSON.parse(data)); } catch {} realSend(data); };
    socket.addEventListener('message', (event) => { try { const f = JSON.parse(event.data); if (/svara_/.test(f.type)) W.received.push(f); } catch {} });
  }
  return socket;
} });
const shown = globalThis.__shown = [];
new MutationObserver((records) => { for (const r of records) for (const n of r.addedNodes) {
  if (!(n instanceof HTMLElement)) continue
  if (n.dataset.svaraPotRaise) shown.push({ kind: 'pot', text: n.textContent.trim(), at: performance.now() })
  const speech = n.matches('[data-svara-speech-anchor]') ? n : n.querySelector && n.querySelector('[data-svara-speech-anchor]')
  if (speech) shown.push({ kind: 'speech', text: speech.textContent.replace(/\\s+/g, ' ').trim(), at: performance.now() })
} }).observe(document, { subtree: true, childList: true });
try { localStorage.setItem('pika-consent-v2', JSON.stringify({ version: 2, necessary: true, analytics: false, marketing: false, updatedAt: new Date().toISOString() })) } catch {}`

const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, {})
const gateway = await startSvaraGateway(join(root, 'dist'), () => backend.port)
const origin = `http://${host}:${gateway.port}`
const api = `http://127.0.0.1:${backend.port}`
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.localhost 127.0.0.1', '--no-proxy-server'] })
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

type Peer = { tag: string; id: string; context: BrowserContext; page: Page; errors: string[] }
const peers: Peer[] = []
async function peer(tag: string, role = 'user'): Promise<Peer> {
  db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
  const email = `svara-blind-${tag.toLowerCase()}-${randomUUID()}@example.test`
  const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SvaraBlind1!', displayName: `SB${tag}${randomUUID().slice(0, 4)}`, gender: 'male', visitorId: randomUUID() }) })
  assert.equal(response.status, 200)
  const id = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId
  if (role !== 'user') db((d) => d.prepare('UPDATE accounts SET role=? WHERE email=?').run(role, email))
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 5000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 5000000').run(id))
  const cookie = response.headers.getSetCookie()[0]!.split(';')[0]!
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  const sep = cookie.indexOf('=')
  await context.addCookies([{ name: cookie.slice(0, sep), value: cookie.slice(sep + 1), domain: host, path: '/', httpOnly: true, sameSite: 'Lax' }])
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await context.addInitScript(INIT_SCRIPT)
  const page = await context.newPage()
  const p: Peer = { tag, id, context, page, errors: [] }
  page.on('pageerror', (e) => p.errors.push(e.message))
  await page.goto(`${origin}/games/svara`, { waitUntil: 'domcontentloaded' })
  await page.getByText('Приеми всички').click({ timeout: 1500 }).catch(() => {})
  await page.waitForSelector('[data-svara-lobby="1"]', { timeout: 20_000 })
  await wait(`${tag} socket`, async () => await page.evaluate('__w.sockets.some((s) => s.readyState === 1)') as boolean, 15_000)
  peers.push(p)
  return p
}
const ev = <T>(p: Peer, expr: string) => p.page.evaluate(expr) as Promise<T>
type Action = { playerId: string; kind: string; total: number; added: number; blind: boolean; allIn: boolean }
type Snap = { matchId: string; revision: number; seats: Array<{ playerId: string; stack: number; isToAct: boolean }>; round: { kind: string; potTotal?: number; actions?: Action[] } | null; table: { entryChips?: number } }
const lastSnap = async (p: Peer, matchId: string) => (await ev<Snap[]>(p, `__w.received.filter((m) => m.type === 'svara_match_snapshot' && m.matchId === ${JSON.stringify(matchId)})`)).at(-1) ?? null

async function entryOptions(owner: Peer): Promise<number[]> {
  await owner.page.locator('[data-svara-create-open]').first().click()
  await owner.page.locator('[data-svara-create-form] [name="entryFee"]').waitFor({ state: 'attached', timeout: 10_000 })
  const values = await owner.page.locator('[data-svara-create-form] [name="entryFee"] option').evaluateAll((els) => els.map((el) => Number((el as HTMLOptionElement).value)).filter((v) => v > 0))
  await owner.page.keyboard.press('Escape').catch(() => {})
  await owner.page.locator('[data-svara-create-close], [data-table-create-close]').first().click({ timeout: 2_000 }).catch(() => {})
  return values
}
async function startTable(owner: Peer, joiners: Peer[], entryFee: number): Promise<string> {
  const form = '[data-svara-create-form]'
  for (let attempt = 1; ; attempt += 1) {
    if (await owner.page.locator(form).count() === 0) await owner.page.locator('[data-svara-create-open]').first().click()
    await owner.page.locator(`${form} [name="capacity"]`).waitFor({ state: 'attached', timeout: 10_000 })
    await owner.page.locator(`${form} [name="capacity"]`).selectOption(String(joiners.length + 1))
    await owner.page.locator(`${form} [name="entryFee"]`).selectOption(String(entryFee))
    await owner.page.locator(`${form} [name="startMode"][value="manual"]`).check({ force: true })
    await owner.page.locator(`${form} [name="turnSeconds"]`).selectOption('30').catch(() => {})
    await owner.page.locator(form).evaluate((f: HTMLFormElement) => f.requestSubmit())
    if (await owner.page.locator('[data-svara-waiting="1"]').waitFor({ timeout: 20_000 }).then(() => true, () => false)) break
    const errors = await ev<Array<{ code: string; message: string }>>(owner, `__w.received.filter((m) => m.type === 'svara_lobby_error')`)
    console.log(`    създаване на маса (опит ${attempt}, вход ${entryFee}) не успя: ${JSON.stringify(errors.slice(-2))}`)
    if (attempt >= 2) throw new Error(`масата не беше създадена (вход ${entryFee})`)
  }
  const matchId = (await ev<Array<{ table: { matchId: string } }>>(owner, `__w.received.filter((m) => m.type === 'svara_table_updated')`)).at(-1)!.table.matchId
  for (const [index, joiner] of joiners.entries()) await joiner.page.locator(`[data-svara-seat-join="${matchId}:${index + 1}"]`).click({ timeout: 10_000 })
  await owner.page.locator('[data-table-waiting-start]').click({ timeout: 10_000 })
  for (const p of [owner, ...joiners]) await p.page.locator('[data-svara-table="1"]').waitFor({ timeout: 20_000 })
  return matchId
}

/** Играчът на ход (по сървърния snapshot) натиска бутона; сравнява реалното с показаното. */
async function act(players: Peer[], matchId: string, labelPrefix: string): Promise<{ actor: Peer; action: Action; potDelta: number; stackDelta: number; pot: string[]; speech: string[]; buttonLabel: string }> {
  let actor: Peer | undefined
  await wait(`бутон „${labelPrefix}“`, async () => {
    const snap = await lastSnap(players[0]!, matchId)
    const toAct = snap?.seats.find((s) => s.isToAct)?.playerId
    actor = players.find((p) => p.id === toAct)
    if (!actor) return false
    return await actor.page.locator('[data-svara-action-button]:not([disabled])', { hasText: labelPrefix }).count() > 0
  }, 25_000)
  const before = (await lastSnap(actor!, matchId))!
  const actionsBefore = before.round?.actions?.length ?? 0
  const stackBefore = before.seats.find((s) => s.playerId === actor!.id)!.stack
  const shownBefore = await Promise.all(players.map((p) => ev<number>(p, '__shown.length')))
  const button = actor!.page.locator('[data-svara-action-button]:not([disabled])', { hasText: labelPrefix }).first()
  const buttonLabel = (await button.textContent() ?? '').replace(/\s+/g, ' ').trim()
  await button.click()
  await wait('новото действие', async () => ((await lastSnap(actor!, matchId))?.round?.actions?.length ?? 0) > actionsBefore, 10_000)
  await actor!.page.waitForTimeout(900)
  const after = (await lastSnap(actor!, matchId))!
  const action = after.round!.actions![actionsBefore]!
  const stackAfter = after.seats.find((s) => s.playerId === actor!.id)!.stack
  // Показаното при ДРУГ участник (не при действащия) — всички виждат едно и също.
  const observer = players.findIndex((p) => p.id !== actor!.id)
  const newly = (await ev<Array<{ kind: string; text: string }>>(players[observer]!, '__shown')).slice(shownBefore[observer]!)
  return {
    actor: actor!, action, potDelta: (after.round?.potTotal ?? 0) - (before.round?.potTotal ?? 0), stackDelta: stackBefore - stackAfter,
    pot: newly.filter((s) => s.kind === 'pot').map((s) => s.text), speech: newly.filter((s) => s.kind === 'speech').map((s) => s.text), buttonLabel,
  }
}
function assertBlind(step: Awaited<ReturnType<typeof act>>, expectedTotal: number, label: string) {
  const summary = JSON.stringify({ button: step.buttonLabel, action: step.action, potDelta: step.potDelta, stackDelta: step.stackDelta, pot: step.pot, speech: step.speech })
  console.log(`    ${label}: ${summary}`)
  assert.equal(step.action.kind, 'blind-bet', `${label}: тъмен залог`)
  assert.equal(step.action.total, expectedTotal, `${label}: сума ${summary}`)
  assert.equal(step.action.added, expectedTotal, `${label}: внесено`)
  assert.equal(step.stackDelta, expectedTotal, `${label}: удържано от стека (без двойно)`)
  assert.equal(step.potDelta, expectedTotal, `${label}: добавено към банката`)
  // Етикетът и сумата на бутона са в отделни елементи (textContent без интервал).
  assert.equal(step.buttonLabel.replace(/\s+/g, ''), `Тъмни${expectedTotal}`, `${label}: бутонът`)
  assert(step.speech.some((s) => s.includes(`Тъмни ${expectedTotal}`)), `${label}: балончето „Тъмни ${expectedTotal}“: ${summary}`)
  assert.deepEqual(step.pot, [`+${expectedTotal}`], `${label}: „+N“ над банката = внесеното: ${summary}`)
}

try {
  const admin = await peer('adm', 'admin')
  assert.equal(await admin.page.evaluate(async () => (await fetch('/api/admin/settings', { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ svaraPublicAccessEnabled: true }) })).status), 200)
  await admin.context.close()
  peers.splice(peers.indexOf(admin), 1)

  const scout = await peer('scout')
  const entries = await entryOptions(scout)
  await scout.context.close(); peers.splice(peers.indexOf(scout), 1)
  console.log(`  налични входове: ${JSON.stringify(entries)}`)
  // Анте = 1% от началните чипове (вход / 10) → вход 20 000 = анте 20.
  const anteOf = (entryFee: number) => Math.max(1, Math.ceil((entryFee / 10) / 100))
  const ante20 = entries.find((fee) => anteOf(fee) === 20) ?? entries.at(-1)!

  await check('[B1] 2 места, всеки наличен вход: тъмно 2× анте и 4× анте; „+N“ = внесеното', async () => {
    for (const fee of entries) {
      const ante = anteOf(fee)
      const A = await peer(`a${fee}`), B = await peer(`b${fee}`)
      const matchId = await startTable(A, [B], fee)
      const first = await act([A, B], matchId, 'Тъмни')
      assertBlind(first, 2 * ante, `вход ${fee} (анте ${ante}) първо тъмно`)
      const second = await act([A, B], matchId, 'Тъмни')
      assertBlind(second, 4 * ante, `вход ${fee} второ тъмно`)
      await A.context.close(); await B.context.close()
    }
  })

  await check(`[B2] 3 места, анте ${anteOf(ante20)}: тъмно ×3 (+2×, +4×, +8× анте)`, async () => {
    const ante = anteOf(ante20)
    const A = await peer('a3'), B = await peer('b3'), C = await peer('c3')
    const matchId = await startTable(A, [B, C], ante20)
    assertBlind(await act([A, B, C], matchId, 'Тъмни'), 2 * ante, '3 места първо')
    assertBlind(await act([A, B, C], matchId, 'Тъмни'), 4 * ante, '3 места второ')
    assertBlind(await act([A, B, C], matchId, 'Тъмни'), 8 * ante, '3 места трето')
  })

  await check(`[B3]+[B4] 4 места, анте ${anteOf(ante20)}: три тъмни + нормална игра („Виж“ → „Плати“); без двойно удържане`, async () => {
    const ante = anteOf(ante20)
    const players = [await peer('a4'), await peer('b4'), await peer('c4'), await peer('d4')]
    const matchId = await startTable(players[0]!, players.slice(1), ante20)
    const steps = [await act(players, matchId, 'Тъмни'), await act(players, matchId, 'Тъмни'), await act(players, matchId, 'Тъмни')]
    assertBlind(steps[0]!, 2 * ante, '4 места първо'); assertBlind(steps[1]!, 4 * ante, '4 места второ'); assertBlind(steps[2]!, 8 * ante, '4 места трето')
    // Четвъртият поглежда („Виж“ не е залог — без запис в журнала) и плаща (светло):
    // двойният тъмен залог 2 × 8 × анте.
    const lastSnapshot = (await lastSnap(players[0]!, matchId))!
    const looker = players.find((p) => p.id === lastSnapshot.seats.find((s) => s.isToAct)?.playerId)!
    await looker.page.locator('[data-svara-action-button]:not([disabled])', { hasText: 'Виж' }).first().click({ timeout: 10_000 })
    await wait('погледнато', async () => (await ev<Array<{ matchId: string; you: { looked: boolean } }>>(looker, `__w.received.filter((m) => m.type === 'svara_match_snapshot' && m.matchId === ${JSON.stringify(matchId)})`)).at(-1)?.you.looked === true, 10_000)
    const pay = await act(players, matchId, 'Плати')
    console.log(`    плащане след тъмните: ${JSON.stringify({ button: pay.buttonLabel, action: pay.action, potDelta: pay.potDelta, stackDelta: pay.stackDelta, pot: pay.pot, speech: pay.speech })}`)
    assert.equal(pay.action.kind, 'call')
    assert.equal(pay.action.added, 16 * ante, 'плаща двойния тъмен залог')
    assert.equal(pay.stackDelta, pay.action.added); assert.equal(pay.potDelta, pay.action.added)
    assert.deepEqual(pay.pot, [`+${pay.action.added}`], '„+N“ = платеното')
    const total = [...steps, pay].reduce((sum, s) => sum + s.action.added, 0)
    assert.equal([...steps, pay].reduce((sum, s) => sum + s.stackDelta, 0), total, 'спад на стековете = внесеното')
    assert.equal([...steps, pay].reduce((sum, s) => sum + s.potDelta, 0), total, 'ръст на банката = внесеното')
  })

  await check('[B5] без JS грешки', async () => {
    for (const p of peers) assert.deepEqual(p.errors, [], `JS грешки при ${p.tag}`)
  })
} catch (error) {
  failed++
  console.error('  FAIL  setup:', error instanceof Error ? error.stack : error)
} finally {
  await browser.close().catch(() => {})
  await gateway.close?.().catch?.(() => {})
  await backend.stop?.().catch?.(() => {})
  await isolated.cleanup?.().catch?.(() => {})
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
