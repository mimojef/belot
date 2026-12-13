// Етап 6 — Chromium проверка на клиента за заместващите ботове в „Свара“ (десктоп и телефон).
// Явни фикстури на snapshot-и по новите правила и управляем сървърен часовник; екранни снимки в tmp/svara-bot-takeover-browser.
//
//  [1] старите правила: нито надпис „БОТ“, нито прозорец; обичайното потвърждение за изход
//  [2] заместен играч: надпис „БОТ“ върху мястото (име и аватар остават), съобщение + „Върни се в играта“, една команда с контекст,
//      изчезва веднага при връщане; чуждо заместване — само надписът; разположение във всички размери
//  [3] изход: предупреждението (R25) само когато сървърът казва, че изходът отнема нещо; „Отказ“ без промяна; „Напусни“ — съществуващият изход
//  [4] пауза след напускане: съобщение (R27), чипове от напусналия към получателите (веднъж), неактивни действия, замразено представяне, reconnect по средата
//  [5] край (R26): „Х напусна играта. Вие печелите N жълтици.“; плащане към напуснал не се рисува (Р11)
//  [6] админ настройка от Етап 5 — избор между трите стратегии (само визуално и по форма)
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const outDir = resolve('tmp/svara-bot-takeover-browser')
await mkdir(outDir, { recursive: true })
const vite = await createServer({ configFile: false, root: resolve('.'), logLevel: 'error',
  optimizeDeps: { noDiscovery: true, entries: [] }, server: { host: '127.0.0.1', port: 0 },
  plugins: [{ name: 'svara-bot-takeover-qa', configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.url !== '/__svara_bot_qa') return next()
      res.setHeader('Content-Type', 'text/html')
      res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#030303}</style><div id="root"></div>')
    })
  } }],
})
await vite.listen()
const address = vite.httpServer!.address()
assert(address && typeof address !== 'string')
// Изтегленият от Playwright Chromium може да липсва на машината — тогава се ползва инсталираният Chrome.
const browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: 'chrome' }))
const errors: string[] = []
let total = 0
try {
  for (const [width, height] of [[320, 568], [390, 844], [844, 390], [1280, 900]] as const) {
    const tag = `${width}x${height}`
    const page = await browser.newPage({ viewport: { width, height } })
    await page.addInitScript('globalThis.__name = (target) => target')
    page.on('pageerror', (error) => errors.push(`${tag}: ${error.message}`))
    // 404 на статични картинки (аватари/икони) — голият Vite сървър на проверката не ги сервира; не е предмет на теста.
    page.on('console', (message) => { if (message.type() === 'error' && !message.text().includes('404')) errors.push(`${tag}: console ${message.text()}`) })
    await page.exposeFunction('__shot', async (label: string) => { await page.screenshot({ path: resolve(outDir, `${tag}-${label}.png`) }) })
    await page.goto(`http://127.0.0.1:${address.port}/__svara_bot_qa`)
    const checks = await page.evaluate(async () => {
      const controllerPath = '/src/app/games/svara/createSvaraLobbyController.ts'
      const fixturePath = '/scripts/fixtures/svaraResultFixtures.ts'
      const clockPath = '/src/app/network/serverClock.ts'
      const pausePath = '/src/app/games/svara/table/svaraPauseClock.ts'
      const chipPath = '/src/app/games/svara/table/svaraExitChipFlight.ts'
      const adminPath = '/src/app/lobby/renderLobbyScreen.ts'
      const { createSvaraLobbyController } = await import(controllerPath)
      const { svaraResultFixture, setFixturePayout, RESULT_START } = await import(fixturePath)
      const { sharedServerClock } = await import(clockPath)
      const { svaraVisualNow } = await import(pausePath)
      const { svaraExitChipCount, SVARA_EXIT_CHIP_FLIGHT_MS } = await import(chipPath)
      const root = document.querySelector<HTMLElement>('#root')!
      const originalNow = Date.now
      let now = RESULT_START
      Date.now = () => now
      sharedServerClock.reset()
      const checks: string[] = []
      const shot = (window as any).__shot as (label: string) => Promise<void>
      const wait = (ms = 250) => new Promise((done) => setTimeout(done, ms))
      const frames = () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      function ok(value: unknown, label: string) { if (!value) throw new Error(label); checks.push(label) }
      const calls: Array<{ matchId: string; commandId: string; revision: number; command: { type: string }; context?: { roundId: string; actionVersion: number } }> = []
      const leaves: string[] = []
      const mount = (localProfileId = 'alice') => createSvaraLobbyController({ root, localProfileId,
        onRefresh() {}, onCreate() {}, onJoin() {}, onLeave(matchId: string) { leaves.push(matchId) }, onStart() {}, onRequestTableState() {},
        onSubmitCommand(matchId: string, commandId: string, revision: number, command: { type: string }, context?: { roundId: string; actionVersion: number }) { calls.push({ matchId, commandId, revision, command, context }) },
      })
      const NAMES: Record<string, string> = { alice: 'Алиса', bob: 'Борис', carol: 'Калина', dave: 'Димо' }
      /** Играта на залагане по новите правила (4 играча); локален — alice. */
      function betting(rev = 30) {
        const input = svaraResultFixture()
        const s = input.snapshot!
        input.table.players = ['alice', 'bob', 'carol', 'dave'].map((playerId, seatIndex) => ({ playerId, seatIndex, status: 'active', displayName: NAMES[playerId] }))
        for (const seat of s.seats) Object.assign(seat, { folded: false, allIn: false, cardCount: 3, roundContribution: 100, isToAct: seat.playerId === 'bob', botControlled: false, status: 'active' })
        s.revision = rev
        s.toActId = 'bob'
        s.round = { kind: 'ordinary', roundId: 'deal-5', dealerId: 'alice', potId: null, participants: ['alice', 'bob', 'carol', 'dave'], currentBet: 100,
          blind: { status: 'none', lastBlindTotal: 0 }, blindPlayers: [], carriedIn: 0, potTotal: 400, provisionalPots: [], isFourthHeadsUp: false, noBetAllowed: false, actions: [], dealing: false }
        s.you = { ...s.you, playerId: 'alice', botControlled: false, exitForfeitsReward: true, commandContext: { roundId: 'deal-5', actionVersion: 2 } }
        s.pause = null
        input.timing!.revision = rev
        input.timing!.deadlines = [{ kind: 'turn', deadlineAt: RESULT_START + 9000, remainingMs: 9000, playerId: 'bob' }]
        return input
      }
      const send = (input: ReturnType<typeof betting>) => { controller.setMyTable(input.table); controller.setSnapshot(input.snapshot); controller.setTiming(input.timing) }
      const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
      const seatCard = (playerId: string) => root.querySelector<HTMLElement>(`[data-svara-scene-profile="${playerId}"]`)
      const inViewport = (el: Element, label: string) => {
        const rect = el.getBoundingClientRect()
        ok(rect.left >= -1 && rect.top >= -1 && rect.right <= window.innerWidth + 1 && rect.bottom <= window.innerHeight + 1, `${label}: stays inside the viewport`)
      }
      let controller = mount()
      try {

      // [1] Старите правила — без нови елементи.
      const old = betting()
      delete (old.snapshot as any).pause
      for (const seat of old.snapshot.seats) delete (seat as any).botControlled
      delete (old.snapshot.you as any).botControlled; delete (old.snapshot.you as any).exitForfeitsReward; delete (old.snapshot.you as any).commandContext
      send(old); await frames()
      ok(!root.querySelector('[data-svara-bot-takeover]') && !root.querySelector('[data-svara-bot-badge]') && !root.querySelector('[data-svara-exit-pause-notice]'), 'old rules: no bot popup, badge or pause notice')
      controller.openExitConfirm(); await frames()
      ok(text(root.querySelector('#svara-exit-confirm-text')) === 'Сигурни ли сте, че искате да напуснете масата?', 'old rules: ordinary exit confirmation text')
      root.querySelector<HTMLElement>('[data-svara-exit-cancel]')!.click(); await frames()

      // [2] Заместен играч.
      const mine = betting(31)
      mine.snapshot.seats[0]!.botControlled = true; mine.snapshot.you.botControlled = true
      send(mine); await frames(); await wait()
      const popup = root.querySelector<HTMLElement>('[data-svara-bot-takeover]')
      ok(!!popup && text(popup).includes('играта беше поета от робот') && text(popup).includes('Върни се в играта'), 'bot popup with the Belot/Ludo message and „Върни се в играта“')
      const badges = Array.from(root.querySelectorAll<HTMLElement>('[data-svara-bot-badge]'))
      ok(badges.length === 1 && text(badges[0]!) === 'БОТ', 'exactly one „БОТ“ badge')
      ok(seatCard('alice')?.contains(badges[0]!) === true, 'the badge is on the substituted player\'s seat card')
      ok(text(seatCard('alice')).includes('Алиса') && !!seatCard('alice')!.querySelector('img'), 'name and avatar stay (R21)')
      const button = root.querySelector<HTMLButtonElement>('[data-svara-bot-return]')!
      const dialog = popup!.firstElementChild as HTMLElement
      inViewport(dialog, 'bot popup'); ok(button.getBoundingClientRect().height >= 44, 'bot popup: touch target at least 44px')
      ok(document.documentElement.scrollWidth <= window.innerWidth + 1, 'bot popup: no horizontal overflow')
      const exitButton = root.querySelector<HTMLElement>('[data-svara-exit-toggle], [data-svara-exit]') ?? root.querySelector<HTMLElement>('[data-svara-table] button')
      const exitRect = exitButton!.getBoundingClientRect()
      ok(document.elementFromPoint(exitRect.left + exitRect.width / 2, exitRect.top + exitRect.height / 2)?.closest('button') === exitButton, 'bot popup never covers the top bar (exit stays clickable)')
      await shot('bot-popup')
      button.click(); button.click()
      ok(calls.length === 1 && calls[0]!.command.type === 'request-return' && calls[0]!.revision === 31, 'one request-return command (double click ignored)')
      ok(JSON.stringify(calls[0]!.context) === JSON.stringify({ roundId: 'deal-5', actionVersion: 2 }), 'the command carries you.commandContext from the same snapshot')
      const back = betting(32)
      send(back); await frames()
      ok(!root.querySelector('[data-svara-bot-takeover]') && !root.querySelector('[data-svara-bot-badge]'), 'popup and badge disappear as soon as the server returns control')
      // чуждо заместване
      const other = betting(33)
      other.snapshot.seats[1]!.botControlled = true
      send(other); await frames()
      const otherBadges = Array.from(root.querySelectorAll<HTMLElement>('[data-svara-bot-badge]'))
      ok(otherBadges.length === 1 && seatCard('bob')?.contains(otherBadges[0]!) === true && !root.querySelector('[data-svara-bot-takeover]'), 'another player\'s substitution: only the badge, no popup for me')
      await shot('other-bot-badge')

      // [3] Изход.
      const forfeit = betting(34)
      send(forfeit); await frames()
      controller.openExitConfirm(); await frames()
      const confirmText = text(root.querySelector('#svara-exit-confirm-text'))
      ok(confirmText === 'Ако напуснете играта, ще загубите мача и правото си на награда. Сигурни ли сте, че искате да напуснете?', 'exit warning (R25) uses the approved text')
      const buttonsText = Array.from(root.querySelectorAll('[data-svara-exit-confirm-dialog] button')).map((b) => text(b))
      ok(buttonsText.join('|') === 'Отказ|Напусни', 'exit dialog buttons „Отказ“ / „Напусни“')
      inViewport(root.querySelector('[data-svara-exit-confirm-dialog]')!, 'exit dialog')
      await shot('exit-warning')
      root.querySelector<HTMLElement>('[data-svara-exit-cancel]')!.click(); await frames()
      ok(!root.querySelector('[data-svara-exit-confirm-dialog]') && leaves.length === 0, '„Отказ“ closes the dialog without leaving')
      const decided = betting(35)
      decided.snapshot.you.exitForfeitsReward = false
      send(decided); await frames()
      controller.openExitConfirm(); await frames()
      ok(text(root.querySelector('#svara-exit-confirm-text')) === 'Сигурни ли сте, че искате да напуснете масата?', 'no loss warning when the exit takes nothing (decided winner / not in the game)')
      root.querySelector<HTMLElement>('[data-svara-exit-confirm]')!.click(); await frames()
      ok(leaves.length === 1, '„Напусни“ uses the existing leave flow once')
      controller.destroy(); controller = mount(); calls.length = 0; leaves.length = 0

      // [4] Пауза след напускане.
      const pauseInput = (rev: number, leavers: string[], remainingMs = 2000) => {
        const input = betting(rev)
        const s = input.snapshot!
        const dist = (leaverId: string) => {
          const recipients = ['alice', 'bob', 'carol', 'dave'].filter((id) => id !== leaverId && !leavers.slice(0, leavers.indexOf(leaverId) + 1).includes(id))
          return { leaverId, free: 300, transfers: recipients.map((playerId) => ({ playerId, amount: 300 / recipients.length })), remainder: 0, remainderTo: null }
        }
        for (const id of leavers) s.seats.find((seat) => seat.playerId === id)!.status = 'exited'
        s.pause = { id: `pause-${leavers.join('-')}`, distributions: leavers.map(dist) }
        input.timing!.deadlines = [
          { kind: 'exit-pause', deadlineAt: now + remainingMs, remainingMs, playerId: null },
          { kind: 'turn', deadlineAt: RESULT_START + 9000 + 2000, remainingMs: 11000, playerId: 'bob' },
        ]
        return input
      }
      now = RESULT_START + 1000
      sharedServerClock.reset()
      const paused = pauseInput(40, ['dave'])
      send(paused); await frames()
      const notice = root.querySelector<HTMLElement>('[data-svara-exit-pause-notice]')
      ok(!!notice && text(notice) === 'Димо напусна играта. Разпределение на чиповете му.', 'pause notice (R27) with the leaver\'s name')
      inViewport(notice!, 'pause notice')
      const chipSelector = '[data-svara-exit-chip]'
      const recipients = new Set(Array.from(root.querySelectorAll<HTMLElement>(chipSelector)).map((el) => el.dataset.svaraExitChip))
      const dbg = JSON.stringify({ chips: root.querySelectorAll(chipSelector).length, profiles: root.querySelectorAll('[data-svara-scene-profile]').length, host: !!root.querySelector('[data-svara-scene-host]'), layer: !!root.querySelector('[data-svara-exit-chips]'), rect: JSON.stringify(root.querySelector('[data-svara-scene-profile="dave"]')?.getBoundingClientRect()), host: JSON.stringify(root.querySelector('[data-svara-scene-host]')?.getBoundingClientRect()), tl: JSON.stringify(controller && (sharedServerClock as any).getServerNow()) , now, pause: !!paused.snapshot.pause, seatsExited: paused.snapshot.seats.map((x: any) => x.status).join() })
      ok(root.querySelectorAll(chipSelector).length > 0 && ['alice', 'bob', 'carol'].every((id) => recipients.has(id)) && !recipients.has('dave'), 'chips fly to every recipient and never to the leaver ' + dbg)
      const chipCount = root.querySelectorAll(chipSelector).length
      ok(Array.from(root.querySelectorAll<HTMLButtonElement>('[data-svara-action-button], [data-svara-action-slot]')).every((b) => b.disabled), 'game actions are disabled during the pause')
      await wait(600); await shot('pause-chips')
      paused.snapshot.revision++; paused.timing.revision++
      send(paused); await frames()
      ok(root.querySelectorAll(chipSelector).length <= chipCount, 're-rendering the same pause never starts the chips again')
      // замразено представяне: пръстенът/сроковете не „отскачат“
      const snapshotNow = paused.snapshot, timingNow = paused.timing
      ok(svaraVisualNow(now, snapshotNow, timingNow) === now + 2000, 'presentation clock is frozen at the end of the pause while it lasts')
      ok(svaraVisualNow(now + 2500, snapshotNow, timingNow) === now + 2500 && svaraVisualNow(now, { ...snapshotNow, pause: null }, timingNow) === now, 'presentation clock is the real server clock without a pause / after it')
      // второ напускане по време на паузата: само новото се анимира
      now += 500
      const second = pauseInput(41, ['dave', 'carol'], 2000)
      send(second); await frames()
      const secondChips = Array.from(root.querySelectorAll<HTMLElement>(chipSelector))
      ok(text(root.querySelector('[data-svara-exit-pause-notice]')).includes('Калина напусна играта') && text(root.querySelector('[data-svara-exit-pause-notice]')).includes('Димо напусна играта'), 'second leaver: both distributions are shown (R49)')
      ok(secondChips.length > chipCount, 'second leaver: only the new leaver\'s chips are added; the first is not replayed')
      await wait(SVARA_EXIT_CHIP_FLIGHT_MS + 900)
      ok(root.querySelectorAll(chipSelector).length === 0, 'chips are removed after the flight')
      const after = betting(42); after.snapshot.seats.find((seat) => seat.playerId === 'dave')!.status = 'exited'; after.snapshot.seats.find((seat) => seat.playerId === 'carol')!.status = 'exited'
      send(after); await frames()
      ok(!root.querySelector('[data-svara-exit-pause-notice]') && !root.querySelector(chipSelector), 'after the pause: no notice, no chips')
      ok(!Array.from(root.querySelectorAll<HTMLButtonElement>('[data-svara-action-button]')).every((b) => b.disabled) || !after.snapshot.you.betting, 'actions are no longer disabled by the pause')
      // reconnect по средата на паузата
      controller.destroy(); controller = mount()
      now = RESULT_START + 5000
      sharedServerClock.reset()
      const mid = pauseInput(50, ['bob'], 600)
      send(mid); await frames()
      const mid1 = Array.from(root.querySelectorAll<HTMLElement>(chipSelector))
      const progress = mid1.flatMap((el) => el.getAnimations().map((a) => Number(a.effect?.getComputedTiming().progress ?? 0)))
      ok(mid1.length > 0 && progress.length > 0 && progress.every((p) => p >= 0.5), 'reconnect in the middle of the pause resumes the flight from the middle (no replay from the start) ' + JSON.stringify({ n: mid1.length, progress }))
      const lateInput = pauseInput(51, ['dave'], 0)
      lateInput.timing.deadlines[0]!.deadlineAt = now - 10
      controller.destroy(); controller = mount()
      send(lateInput); await frames()
      ok(root.querySelectorAll(chipSelector).length === 0, 'an already finished pause draws no chips')
      ok(svaraExitChipCount(100, 300) >= 1 && svaraExitChipCount(100, 300) <= 6 && svaraExitChipCount(0, 300) === 0 && svaraExitChipCount(300, 300) === 6, 'chip counts are bounded 1..6 and zero for nothing')

      // [5] Край на мача (R26) и плащане към напуснал (Р11).
      controller.destroy(); controller = mount(); now = RESULT_START
      sharedServerClock.reset()
      const end = betting(60)
      end.snapshot.phase = 'finished'; end.snapshot.round = null; end.snapshot.toActId = null
      end.snapshot.seats.find((seat) => seat.playerId === 'bob')!.status = 'exited'
      end.snapshot.result = { finished: true, closed: false, winnerId: 'alice', aborted: false, reason: 'opponent-left', message: null, leftPlayerId: 'bob' }
      end.table.phase = 'finished'; (end.table as any).payout = { status: 'paid', winnerId: 'alice', amount: 1600 }
      end.timing!.deadlines = []
      send(end); await frames(); await wait(300)
      const note = text(root.querySelector('.sme-note'))
      ok(/^Борис напусна играта\. Вие печелите 1.600 жълтици\.$/.test(note), `end popup note (R26): "${note}"`)
      inViewport(root.querySelector('.sme-card')!, 'end popup')
      await shot('end-popup')
      const unpaid = betting(61)
      unpaid.snapshot.phase = 'finished'; unpaid.snapshot.round = null
      unpaid.snapshot.result = { finished: true, closed: false, winnerId: 'alice', aborted: false, reason: 'opponent-left', message: null, leftPlayerId: 'bob' }
      unpaid.table.phase = 'finished'
      send(unpaid); await frames()
      ok(text(root.querySelector('.sme-note')) === 'Борис напусна играта.', 'unpaid/undecided payout: no amount invented by the client')
      controller.destroy(); controller = mount(); sharedServerClock.reset()
      const pay = svaraResultFixture(); setFixturePayout(pay)
      pay.table.players = ['alice', 'bob', 'carol', 'dave'].map((playerId, seatIndex) => ({ playerId, seatIndex, status: 'active', displayName: NAMES[playerId] })) as any
      now = RESULT_START + 3000 + 300
      send(pay as any); await frames()
      ok(root.querySelectorAll('[data-svara-win-bubble]').length > 0, 'control: the payout bubble is drawn for a present winner')
      controller.destroy(); controller = mount(); sharedServerClock.reset()
      const gone = svaraResultFixture(); setFixturePayout(gone)
      gone.table.players = ['alice', 'bob', 'carol', 'dave'].map((playerId, seatIndex) => ({ playerId, seatIndex, status: 'active', displayName: NAMES[playerId] })) as any
      gone.snapshot!.seats[1]!.status = 'exited'
      send(gone as any); await frames()
      ok(!Array.from(root.querySelectorAll<HTMLElement>('[data-svara-seat-index="1"] [data-svara-win-bubble]')).length, 'payout to an already departed player is not drawn')

      // [6] Админ настройка (Етап 5) — форма.
      controller.destroy(); root.innerHTML = ''
      const { renderAdminPanel } = await import(adminPath)
      const settings = { signupBonusYellowCoins: 1000, profileNameChangePrice: 50000, vipPrice30DaysCents: 789, vipPrice180DaysCents: 3989, vipPrice365DaysCents: 6989,
        pikaTeamDailyGiftLimit: 200000, marketingDailyGiftLimit: 200000, freeTopicsVipDays: 30, registrationVerificationMode: 'email_code', antiBadLuckThreshold: 5,
        physicalShuffleMode: 'RANDOM_INSERT', belotRandomTableWaitSeconds: 180, svaraAnteIncreaseIntervalMinutes: 10, svaraPublicAccessEnabled: false, svaraBotStrategy: 'normal' }
      // Останалите секции на панела не са предмет на проверката: непознатите полета на състоянието са безопасен „празен“ обект.
      const safe: any = new Proxy(function () {}, {
        get: (_t, key) => key === Symbol.toPrimitive ? () => '' : key === 'length' ? 0 : key === Symbol.iterator ? function* () {} : ['map', 'filter', 'flatMap'].includes(String(key)) ? () => [] : ['some', 'includes', 'every'].includes(String(key)) ? () => false : ['find', 'at'].includes(String(key)) ? () => undefined : ['join', 'toString'].includes(String(key)) ? () => '' : safe,
        apply: () => safe,
      })
      const handler = { get: (target: any, key: string | symbol) => key in target ? target[key] : typeof key === 'string' ? safe : undefined }
      const state = new Proxy({ isAdmin: true, adminSettings: settings, adminSettingsLoading: false, adminCoinPackages: [], adminSvaraHeld: { data: null, loading: false, errorText: null, pending: false }, adminBelotVisual: { enabled: false, tableBgDesktopUrl: null, tableBgMobileUrl: null, cardBackUrl: null }, adminBelotVisualLoading: false, adminBelotVisualBusy: false, adminBelotVisualErrorText: null, adminBelotVisualSuccessText: null, adminCoinPackagesLoading: false, signupBonusYellowCoins: 1000 }, handler)
      root.innerHTML = `<div style="padding:12px;box-sizing:border-box;background:#030303;color:#fff;">${renderAdminPanel(state, window.innerWidth < 768)}</div>`
      const select = root.querySelector<HTMLSelectElement>('select[name="svaraBotStrategy"]')!
      ok(!!select, 'admin panel: strategy select exists')
      ok(Array.from(select.options).map((o) => `${o.value}:${o.textContent!.trim()}`).join('|') === 'cautious:Предпазлива стратегия|normal:Нормална стратегия|aggressive:Агресивна стратегия (по подразбиране)', 'admin panel: three choices with the approved names')
      ok(select.value === 'normal', 'admin panel: current server value is selected')
      const defaults = { ...settings, svaraBotStrategy: undefined }
      root.innerHTML = `<div>${renderAdminPanel(new Proxy({ isAdmin: true, adminSettings: defaults, adminSettingsLoading: false, adminCoinPackages: [], adminSvaraHeld: { data: null, loading: false, errorText: null, pending: false }, adminBelotVisual: { enabled: false, tableBgDesktopUrl: null, tableBgMobileUrl: null, cardBackUrl: null }, adminBelotVisualLoading: false, adminBelotVisualBusy: false, adminBelotVisualErrorText: null, adminBelotVisualSuccessText: null, adminCoinPackagesLoading: false }, handler), window.innerWidth < 768)}</div>`
      ok(root.querySelector<HTMLSelectElement>('select[name="svaraBotStrategy"]')!.value === 'aggressive', 'admin panel: missing value shows the default (aggressive)')
      root.innerHTML = `<div style="padding:12px;box-sizing:border-box;background:#030303;color:#fff;">${renderAdminPanel(state, window.innerWidth < 768)}</div>`
      const field = root.querySelector<HTMLSelectElement>('select[name="svaraBotStrategy"]')!
      field.scrollIntoView({ block: 'center' })
      const rect = field.getBoundingClientRect()
      ok(rect.left >= 0 && rect.right <= window.innerWidth + 1 && rect.height >= 40, 'admin panel: select fits the width and is a comfortable touch target')
      const section = field.closest<HTMLElement>('[data-lobby-admin-svara-settings]')!
      ok(section.scrollWidth <= section.clientWidth + 1, 'admin panel: the Svara section has no horizontal overflow')
      await shot('admin-strategy')
      } catch (error) { throw new Error(String((error as Error).stack ?? error)) }
      Date.now = originalNow
      return checks
    })
    assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`)
    total += checks.length
    console.log(`  ✓ ${tag} — ${checks.length} checks`)
    await page.close()
  }
  console.log(`\nSvara bot takeover (browser): ${total} checks passed; screenshots in ${outDir}`)
} finally {
  await browser.close()
  await vite.close()
}
