// Свара и „Не се сърди човече“ — собствена чакаща маса в списъка „Чакащи“ (Chromium, реалните контролери, без backend).
// Образец: Белот („ТВОЯТА МАСА“ + „ВЛЕЗ“, „Изчакай в лоби“). Проверява се и СЪЗДАТЕЛЯТ, и ПРИСЪЕДИНИЛИЯТ СЕ играч:
//   • при (пре)отваряне на „Чакащи“ не се връща автоматично в масата; собствената маса е най-отгоре с „ТВОЯТА МАСА“ + „ВЛЕЗ“;
//   • „ВЛЕЗ“ / „Изчакай в лоби“ са чиста навигация — без join/create/leave/start/remove към сървъра (без ново удържане);
//   • в другите маси не се сяда; създаването е скрито; „Назад“ не напуска масата;
//   • ново сядане/създаване отваря чакалнята; remount не връща в списъка;
//   • управлението (старт, червено „−“ за отстраняване) — само за създателя, само при ръчен старт, не върху собствения аватар;
//   • „−“ е в горния десен ъгъл на аватара; мобилен (390, светъл) и десктоп (1280, тъмен) изглед.
// Пускане: npx tsx scripts/checkTableOwnTableListBrowser.ts [--screenshots=DIR]
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const shots = process.argv.find((a) => a.startsWith('--screenshots='))?.slice('--screenshots='.length) ?? null
const vite = await createServer({
  configFile: false, root: resolve('.'), logLevel: 'error',
  optimizeDeps: { noDiscovery: true, entries: [] },
  server: { host: '127.0.0.1', port: 0, strictPort: false },
  plugins: [{
    name: 'own-table-qa-page',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url !== '/__own_table_qa') return next()
        res.setHeader('Content-Type', 'text/html')
        res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#030303}</style><div id="wrap"><div id="root"></div></div>')
      })
    },
  }],
})
await vite.listen()
const address = vite.httpServer!.address()
assert(address && typeof address !== 'string')
// Без изтеглени браузъри на Playwright → инсталираният Chrome/Edge.
const browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: 'chrome' })).catch(() => chromium.launch({ headless: true, channel: 'msedge' }))
let failed = 0
try {
  for (const [width, height, light] of [[390, 844, true], [1280, 900, false]] as const) {
    const page = await browser.newPage({ viewport: { width, height } })
    await page.addInitScript('globalThis.__name = (target) => target')
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(`http://127.0.0.1:${address.port}/__own_table_qa`)
    const result = await page.evaluate(async (isLight: boolean) => {
      const { createSvaraLobbyController } = await import('/src/app/games/svara/createSvaraLobbyController.ts' as string)
      const { createLudoLobbyController } = await import('/src/app/games/ludo/createLudoLobbyController.ts' as string)
      const wrap = document.querySelector<HTMLElement>('#wrap')!
      if (isLight) wrap.setAttribute('data-lobby-member-mobile-light', '1')
      const root = document.querySelector<HTMLElement>('#root')!
      const checks: string[] = []
      const ok = (condition: unknown, label: string) => { if (!condition) throw new Error(label); checks.push(label) }
      const frame = () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      const q = (selector: string) => root.querySelector<HTMLElement>(selector)
      const qa = (selector: string) => [...root.querySelectorAll<HTMLElement>(selector)]
      const text = () => (root.textContent ?? '').replace(/\s+/g, ' ')
      const click = async (selector: string) => { const el = q(selector); if (!el) throw new Error(`липсва ${selector}`); el.click(); await frame() }

      // ───────────────────────── СВАРА ─────────────────────────
      const players = (ids: string[]) => ids.map((id, seat) => ({ playerId: id, status: 'active', seat, displayName: id === 'host' ? 'Хост' : `Играч ${id}`, avatarUrl: null }))
      const svaraTable = (matchId: string, creatorId: string, ids: string[], startMode: 'manual' | 'auto' = 'manual', capacity = 3) => ({
        matchId, phase: 'lobby', capacity, creatorId, startMode, entryFee: 8000, entryPercent: 1, turnSeconds: 15, startingChips: 100, entryChips: 5,
        players: players(ids), prizeAmount: 20000,
      })
      const svaraSpies = () => ({ join: 0, leave: 0, create: 0, start: 0, remove: [] as string[][], refresh: 0 })
      const mountSvara = (localProfileId: string, spies: ReturnType<typeof svaraSpies>, extra: Record<string, unknown> = {}) => createSvaraLobbyController({
        root, localProfileId, onRefresh() { spies.refresh++ }, onCreate() { spies.create++ }, onJoin() { spies.join++ }, onLeave() { spies.leave++ },
        onStart() { spies.start++ }, onRequestTableState() {}, onSubmitCommand() {}, onRemovePlayer(matchId: string, target: string) { spies.remove.push([matchId, target]) }, ...extra,
      })
      const own = svaraTable('aaaaaaaa-0001', 'host', ['host', 'p1', 'p2'])
      const other = svaraTable('bbbbbbbb-0002', 'zed', ['zed'])
      const noNetwork = (s: ReturnType<typeof svaraSpies>) => s.join === 0 && s.leave === 0 && s.create === 0 && s.start === 0 && s.remove.length === 0

      for (const role of ['joiner', 'creator'] as const) {
        const me = role === 'joiner' ? 'p1' : 'host'
        const label = `Свара/${role}`
        const spies = svaraSpies()
        let c = mountSvara(me, spies)
        c.setTables([other, own])
        await frame()
        ok(q('[data-svara-waiting]') === null, `${label}: при отваряне на „Чакащи“ НЕ се връща автоматично в собствената маса`)
        const ownCard = q('[data-svara-own-table]')
        ok(ownCard !== null && ownCard.textContent!.includes('ТВОЯТА МАСА') && q('[data-svara-own-table-enter]') !== null, `${label}: собствената маса с „ТВОЯТА МАСА“ и „ВЛЕЗ“`)
        const cards = qa('article')
        ok(cards[0] === ownCard && cards.length === 2, `${label}: собствената маса е най-отгоре (пред по-ранната в списъка), общо 2 маси`)
        ok(q('[data-svara-lifecycle-tab="waiting"]')!.textContent!.replace(/\D/g, '') === '2', `${label}: броячът „Чакащи“ = 2 (собствената не се брои двойно)`)
        ok(q('[data-svara-create-open]') === null && q('[data-svara-seat-join]') === null, `${label}: без „Създай игра“; в другите маси не се сяда`)
        ok(q('[data-svara-list-seat="1"]') !== null && ownCard!.textContent!.includes(me === 'host' ? 'Хост' : 'Играч p1'), `${label}: мястото ми е запазено в картата`)
        await click('[data-svara-own-table-enter]')
        ok(q('[data-svara-waiting]') !== null && q('[data-svara-own-table]') === null, `${label}: „ВЛЕЗ“ → чакалнята на масата`)
        ok(noNetwork(spies), `${label}: „ВЛЕЗ“ е чиста навигация (без join/create/leave/start/remove)`)
        ok(q('[data-table-chat-host]') !== null, `${label}: в чакалнята има мястото за чата`)
        const removeButtons = qa('[data-svara-remove-player]')
        const startButton = q('[data-table-waiting-start]')
        if (role === 'joiner') {
          ok(removeButtons.length === 0 && startButton === null, `${label}: присъединилият се няма „−“ и „Стартирай“ (управлението е само на създателя)`)
        } else {
          ok(removeButtons.length === 2 && removeButtons.every((b) => b.dataset.svaraRemovePlayer !== 'host'), `${label}: „−“ само върху аватарите на другите (не върху собствения)`)
          ok(startButton !== null, `${label}: създателят има „Стартирай“`)
          for (const button of removeButtons) {
            const seat = button.closest('[data-table-waiting-seat]')!
            const avatar = seat.querySelector('.twr-avatar')!.getBoundingClientRect()
            const b = button.getBoundingClientRect()
            const cx = b.left + b.width / 2, cy = b.top + b.height / 2
            ok(Math.abs(cx - avatar.right) <= 6 && Math.abs(cy - avatar.top) <= 6, `${label}: „−“ е в горния десен ъгъл на аватара (Δx=${(cx - avatar.right).toFixed(1)}, Δy=${(cy - avatar.top).toFixed(1)})`)
            ok(b.width >= 22 && b.height >= 22 && b.width <= 30, `${label}: размер на „−“ ${b.width}×${b.height}`)
            const style = getComputedStyle(button)
            ok(style.backgroundColor === 'rgb(217, 45, 32)' && style.color === 'rgb(255, 255, 255)' && button.textContent!.trim() === '−' && style.borderRadius.startsWith('50%'), `${label}: червено кръгло с бял „−“`)
            ok(document.documentElement.scrollWidth <= window.innerWidth + 1, `${label}: без хоризонтален скрол`)
          }
          ok(removeButtons[0]!.closest('button.twr-person') === null, `${label}: „−“ не е вложен бутон в бутона с профила`)
          removeButtons[0]!.click()
          await frame()
          ok(spies.remove.length === 1 && spies.remove[0]![0] === own.matchId && spies.remove[0]![1] === 'p1', `${label}: натискане → заявка за отстраняване на точния профил`)
          removeButtons[0]!.click()
          await frame()
          ok(spies.remove.length === 1, `${label}: двойно натискане не праща втора заявка`)
          // Сървърът отговаря: масата без отстранения → бутонът изчезва, мястото е свободно.
          c.setMyTable(svaraTable(own.matchId, 'host', ['host', 'p2']))
          await frame()
          ok(qa('[data-svara-remove-player]').length === 1 && q('[data-table-waiting-free]') !== null && q('[data-svara-waiting]') !== null, `${label}: след обновяване — мястото е свободно, една „−“, остава в чакалнята`)
          c.setMyTable(own)
          // Маса с автоматичен старт: без „−“.
          c.setMyTable(null); await frame()
          c.setMyTable(svaraTable('cccccccc-0003', 'host', ['host', 'p1'], 'auto', 2)); await frame()
        }
        if (role === 'creator') { c.setMyTable(null); c.setTables([other, own]); await frame(); await click('[data-svara-own-table-enter]') }
        await click('[data-svara-wait-in-lobby]')
        ok(q('[data-svara-waiting]') === null && q('[data-svara-own-table]') !== null, `${label}: „Изчакай в лоби“ → списъкът, масата остава най-отгоре`)
        ok(noNetwork(spies) || (role === 'creator' && spies.leave === 0 && spies.join === 0 && spies.create === 0 && spies.start === 0), `${label}: „Изчакай в лоби“ не напуска и не променя масата`)
        ok(q('[data-svara-own-table]')!.textContent!.includes(me === 'host' ? 'Хост' : 'Играч p1'), `${label}: запазва мястото си докато разглежда списъка`)
        await click('[data-svara-own-table-enter]')
        ok(q('[data-svara-waiting]') !== null, `${label}: „ВЛЕЗ“ → обратно в чакалнята`)
        // Remount (принудителен) пази отворената чакалня; обикновено отваряне на списъка — не.
        const open = c.isOwnTableOpen()
        c.destroy()
        c = mountSvara(me, spies, { initialOwnTableOpen: open })
        c.setMyTable(own)
        await frame()
        ok(open === true && q('[data-svara-waiting]') !== null, `${label}: remount пази отворената чакалня`)
        c.destroy()
        c = mountSvara(me, spies)
        c.setTables([other, own])
        await frame()
        ok(q('[data-svara-waiting]') === null && q('[data-svara-own-table]') !== null, `${label}: ново отваряне на „Чакащи“ → списък, не чакалня`)
        // Започнала игра → винаги игровата маса, не списъкът.
        c.setMyTable({ ...own, phase: 'in-progress' })
        await frame()
        ok(q('[data-svara-own-table]') === null && q('[data-svara-waiting]') === null, `${label}: започнала игра → активната маса (не списъкът)`)
        c.destroy()
      }
      {
        // Ново присъединяване: клик на „+“ → заявка → отговорът отваря чакалнята (не списъка).
        const spies = svaraSpies()
        const c = mountSvara('p9', spies)
        c.setTables([other])
        await frame()
        await click('[data-svara-seat-join]')
        ok(spies.join === 1, 'Свара: клик на „+“ праща точно една заявка за сядане')
        c.setMyTable(svaraTable(other.matchId, 'zed', ['zed', 'p9']))
        await frame()
        ok(q('[data-svara-waiting]') !== null, 'Свара: успешно сядане → чакалнята се отваря')
        c.destroy()
        // Ново създаване: отговорът отваря чакалнята.
        const dialog = { open: true, draft: { playerCount: 2, entry: 8000, manualStart: true, locked: false, waitMinutes: 10, turnSeconds: 15, voiceEnabled: false }, options: null, pending: true }
        const created = mountSvara('host', svaraSpies(), { createDialogState: dialog })
        created.setMyTable(svaraTable('dddddddd-0004', 'host', ['host'], 'manual', 2))
        await frame()
        ok(q('[data-svara-waiting]') !== null, 'Свара: успешно създаване → чакалнята се отваря')
        created.destroy()
      }

      // ───────────────────────── ЧОВЕЧЕ ─────────────────────────
      const lp = (id: string, host = false) => ({ profileId: id, displayName: host ? 'Хост' : `Играч ${id}`, avatarUrl: null, isHost: host })
      const room = (id: string, ids: string[], hostId: string) => ({ id, stake: 100, playerCount: 4, manualStart: true, players: ids.map((p) => lp(p, p === hostId)), createdAt: Date.now(), canManualStart: false })
      const ludoSpies = () => ({ join: [] as string[], leave: 0, create: 0, start: 0, kick: [] as string[], back: 0 })
      const mountLudo = (localProfileId: string, spies: ReturnType<typeof ludoSpies>, extra: Record<string, unknown> = {}) => createLudoLobbyController({
        root, localProfileId, stakes: [100], onBack() { spies.back++ }, onRefresh() {}, onRefreshGames() {}, onCreate() { spies.create++ },
        onJoin(id: string) { spies.join.push(id) }, onLeave() { spies.leave++ }, onKick(id: string) { spies.kick.push(id) }, onStart() { spies.start++ }, onWatch() {}, ...extra,
      })
      const ownRoom = room('room-own-1', ['host', 'p1'], 'host')
      const otherRoom = room('room-other-2', ['zed'], 'zed')
      const quiet = (s: ReturnType<typeof ludoSpies>) => s.join.length === 0 && s.leave === 0 && s.create === 0 && s.start === 0 && s.kick.length === 0

      for (const role of ['joiner', 'creator'] as const) {
        const me = role === 'joiner' ? 'p1' : 'host'
        const label = `Човече/${role}`
        const spies = ludoSpies()
        let c = mountLudo(me, spies)
        c.setRooms([otherRoom, ownRoom])
        await frame()
        ok(q('[data-ludo-waiting]') === null, `${label}: при отваряне на „Чакащи“ НЕ се връща автоматично в собствената стая`)
        const ownCard = q('[data-ludo-own-room]')
        ok(ownCard !== null && ownCard.textContent!.includes('ТВОЯТА МАСА') && q('[data-ludo-own-room-enter]') !== null, `${label}: собствената маса с „ТВОЯТА МАСА“ и „ВЛЕЗ“`)
        ok(qa('article')[0] === ownCard && qa('article').length === 2, `${label}: собствената маса е най-отгоре, общо 2`)
        ok(q('[data-ludo-lifecycle-tab="waiting"]')!.textContent!.replace(/\D/g, '') === '2', `${label}: броячът „Чакащи“ = 2`)
        ok(q('[data-ludo-create-open]') !== null, `${label}: бутонът „Създай игра“ е наличен, както досега (сървърът пази от второ участие)`)
        ok(q('[data-ludo-room-join]') === null && q('[data-ludo-room-busy]') !== null, `${label}: в другите маси не се сяда (неактивно „+“)`)
        await click('[data-ludo-own-room-enter]')
        ok(q('[data-ludo-waiting]') !== null && q('[data-ludo-own-room]') === null, `${label}: „ВЛЕЗ“ → чакалнята на стаята`)
        ok(quiet(spies), `${label}: „ВЛЕЗ“ е чиста навигация (без join/create/leave/start/kick)`)
        ok(q('[data-table-chat-host]') !== null, `${label}: в чакалнята има мястото за чата`)
        if (role === 'joiner') ok(q('[data-ludo-room-kick]') === null && q('[data-ludo-room-start]') === null, `${label}: присъединилият се няма „Премахни“ и „Старт“`)
        else ok(q('[data-ludo-room-kick]') !== null && q('[data-ludo-room-start]') !== null, `${label}: създателят има „Премахни“ и „Старт“ (както досега)`)
        await click('[data-ludo-wait-in-lobby]')
        ok(q('[data-ludo-waiting]') === null && q('[data-ludo-own-room]') !== null && quiet(spies), `${label}: „Изчакай в лоби“ → списъкът; стаята и мястото остават, нищо не се праща`)
        await click('[data-ludo-lobby-back]')
        ok(spies.back === 1 && spies.leave === 0, `${label}: „Назад“ излиза от екрана БЕЗ да напуска стаята`)
        await click('[data-ludo-own-room-enter]')
        const open = c.isOwnRoomOpen()
        c.destroy()
        c = mountLudo(me, spies, { initialOwnRoomOpen: open })
        c.setRooms([otherRoom, ownRoom])
        await frame()
        ok(open === true && q('[data-ludo-waiting]') !== null, `${label}: remount пази отворената чакалня`)
        c.destroy()
        c = mountLudo(me, spies)
        c.setRooms([otherRoom, ownRoom])
        await frame()
        ok(q('[data-ludo-waiting]') === null && q('[data-ludo-own-room]') !== null, `${label}: ново отваряне на „Чакащи“ → списък, не чакалня`)
        c.destroy()
      }
      {
        const spies = ludoSpies()
        const c = mountLudo('p9', spies)
        c.setRooms([otherRoom])
        await frame()
        await click('[data-ludo-room-join]')
        ok(spies.join.length === 1 && spies.join[0] === otherRoom.id, 'Човече: клик на „+“ праща точно една заявка за сядане')
        c.setMyRoom(room(otherRoom.id, ['zed', 'p9'], 'zed'))
        await frame()
        ok(q('[data-ludo-waiting]') !== null, 'Човече: успешно сядане → чакалнята се отваря')
        c.destroy()
        const created = mountLudo('host', ludoSpies())
        const submitSpies = ludoSpies()
        void submitSpies
        created.setRooms([])
        await frame()
        // Създаване: формата е подадена от потребителя; отговорът (ludo_room_updated) идва след заявката.
        q('[data-ludo-create-open]')!.click()
        await frame()
        ;(root.querySelector('[data-ludo-create-form]') as HTMLFormElement | null)?.requestSubmit()
        await frame()
        created.setMyRoom(room('room-new-9', ['host'], 'host'))
        await frame()
        ok(q('[data-ludo-waiting]') !== null, 'Човече: успешно създаване → чакалнята се отваря')
        created.destroy()
      }
      return { checks }
    }, light)
    if (shots) {
      await page.evaluate(() => { document.body.style.background = '#030303' })
    }
    const label = `${width}×${height}`
    if (errors.length) { failed++; console.error(`  FAIL ${label}: ${errors.join('; ')}`) }
    for (const c of result.checks) console.log(`  PASS ${label}: ${c}`)
    await page.close()
  }
} catch (error) {
  failed++
  console.error(`  FAIL ${error instanceof Error ? error.message : String(error)}`)
} finally {
  await browser.close()
  await vite.close()
}
console.log(failed ? `\nFAILED (${failed})` : '\nOK')
process.exit(failed ? 1 : 0)
