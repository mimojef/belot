// Етап 12.2: прибраните карти се махат след действителния край на анимацията,
// а резервният таймер не засяга картите от следващо раздаване.
// Chromium component тест с протоколни fixtures; не е HTTP/auth/WS интеграция.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const vite = await createServer({ configFile: false, root: resolve('.'), logLevel: 'error',
  optimizeDeps: { noDiscovery: true, entries: [] }, server: { host: '127.0.0.1', port: 0 },
  plugins: [{ name: 'svara-card-collect-qa', configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.url !== '/__svara_card_collect_qa') return next()
      res.setHeader('Content-Type', 'text/html')
      res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#030303}</style><div id="root"></div>')
    })
  } }],
})
await vite.listen()
const address = vite.httpServer!.address()
assert(address && typeof address !== 'string')
const browser = await chromium.launch({ headless: true })
const errors: string[] = []
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.addInitScript('globalThis.__name = (target) => target')
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (entry) => { if (/^(PASS|FAIL) /.test(entry.text())) console.log(`  ${entry.text()}`) })
  await page.goto(`http://127.0.0.1:${address.port}/__svara_card_collect_qa`)
  const failures = await page.evaluate(async () => {
    const controllerPath = '/src/app/games/svara/createSvaraLobbyController.ts'
    const fixturePath = '/scripts/fixtures/svaraResultFixtures.ts'
    const { createSvaraLobbyController } = await import(controllerPath)
    const { svaraResultFixture } = await import(fixturePath)
    const root = document.querySelector<HTMLElement>('#root')!
    const failures: string[] = []
    const check = (value: unknown, label: string) => { if (!value) failures.push(label); console.log(`${value ? 'PASS' : 'FAIL'} ${label}`) }
    const frame = () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

    // Анимациите на прибираните карти: довършени или отменени преди края.
    const collects: Array<{ el: HTMLElement; animation: Animation; finished: boolean; canceled: boolean }> = []
    const animate = Element.prototype.animate
    Element.prototype.animate = function (this: Element, ...args: Parameters<typeof animate>) {
      const animation = animate.apply(this, args)
      const el = this as HTMLElement
      if (el.dataset.svaraCardCollecting === '1') {
        const record = { el, animation, finished: false, canceled: false }
        collects.push(record)
        void animation.finished.then(() => { record.finished = true }, () => { record.canceled = true })
      }
      return animation
    }

    const cardEls = () => Array.from(root.querySelectorAll<HTMLElement>('[data-svara-sprite-kind="card"]:not([data-svara-sprite^="deck-"])'))
    const cards = () => cardEls().length
    const sprites = () => root.querySelectorAll('[data-svara-sprite]').length

    type State = { revision: number; roundId?: string; folded?: string[]; dealing?: boolean }
    const base = svaraResultFixture()
    const players = ['alice', 'bob', 'carol', 'dave']
    function message({ revision, roundId = 'r1', folded = [], dealing = false }: State) {
      const snapshot = structuredClone(base.snapshot!) as any
      snapshot.revision = revision
      snapshot.you.looked = false
      snapshot.toActId = 'carol'
      snapshot.seats = snapshot.seats.map((seat: any) => ({ ...seat, allIn: false, folded: folded.includes(seat.playerId), cardCount: folded.includes(seat.playerId) ? 0 : 3 }))
      snapshot.round = { kind: 'ordinary', roundId, dealerId: 'alice', potId: null, participants: players, currentBet: 0,
        blind: { status: 'available', lastBlindTotal: 0 }, carriedIn: 0, potTotal: 40, provisionalPots: [], isFourthHeadsUp: false,
        noBetAllowed: false, dealing,
        actions: folded.map((playerId) => ({ playerId, kind: 'fold', total: 0, added: 0, allIn: false, blind: false, voluntary: true })) }
      return snapshot
    }
    const timingFor = (revision: number, dealing: boolean) => ({ type: 'svara_match_timing', matchId: 'result-test', revision, serverNow: Date.now(),
      deadlines: [dealing
        ? { kind: 'dealing', deadlineAt: Date.now() + 5000, remainingMs: 5000, playerId: null }
        : { kind: 'turn', deadlineAt: Date.now() + 600000, remainingMs: 600000, playerId: 'carol' }] })

    const controller = createSvaraLobbyController({ root, localProfileId: 'alice', onRefresh() {}, onCreate() {}, onJoin() {}, onLeave() {}, onStart() {}, onRequestTableState() {}, onSubmitCommand() {} })
    let revision = 20
    const deliver = (state: Omit<State, 'revision'> = {}) => {
      revision += 1
      controller.setSnapshot(message({ ...state, revision }))
      controller.setTiming(timingFor(revision, state.dealing ?? false))
    }

    controller.setMyTable(structuredClone(base.table))
    deliver()
    await frame()
    await sleep(700)
    check(cards() === 12, `начална маса: 12 карти (${cards()})`)

    collects.length = 0
    deliver({ folded: ['bob'] })
    // Натоварен кадър веднага след пускането: анимацията тръгва късно.
    await new Promise<void>((done) => requestAnimationFrame(() => { const until = performance.now() + 600; while (performance.now() < until) { /* зает */ } done() }))
    await sleep(900)
    const own = collects.filter((record, index) => collects.findIndex((other) => other.el === record.el) === index)
    check(own.length === 3, `отказ: три прибирани карти (${own.length})`)
    check(collects.every((record) => record.finished && !record.canceled), `късно тръгнала анимация не се прекъсва (отменени ${collects.filter((r) => r.canceled).length}/${collects.length})`)
    check(own.every((record) => !record.el.isConnected) && cards() === 9, `след края картите са махнати (${cards()})`)

    collects.length = 0
    deliver({ folded: ['bob', 'carol'] })
    await frame()
    for (const record of collects) record.animation.pause()
    await sleep(1000)
    check(cards() === 9, `незавършила анимация: картите още са там (${cards()})`)
    await sleep(2000)
    check(cards() === 6, `резервен таймер: махнати без край на анимацията (${cards()})`)

    collects.length = 0
    deliver({ folded: ['bob', 'carol', 'dave'] })
    await frame()
    root.style.width = '900px' // нов размер → settle() отменя анимациите
    await sleep(300)
    check(cards() === 3, `отмяна по средата: без остатъчни карти (${cards()})`)
    root.style.width = ''
    await sleep(300)

    // Резервният таймер на предишна ръка срещу следващото раздаване.
    deliver({ roundId: 'old' })
    await sleep(900)
    collects.length = 0
    deliver({ roundId: 'old', folded: ['bob'] })
    await frame()
    for (const record of collects) record.animation.pause()
    const stuck = collects.map((record) => record.el)
    deliver({ roundId: 'next', dealing: true })
    check(stuck.length >= 3 && stuck.every((el) => el.isConnected), 'новото раздаване започва, докато резервният таймер още чака')
    const dealt = cardEls().filter((el) => el.dataset.svaraSprite!.startsWith('card-next-'))
    check(dealt.length === 12, `новото раздаване има 12 карти (${dealt.length})`)
    await sleep(3500) // отвъд зададения край + резервните 2000 ms
    check(stuck.every((el) => !el.isConnected), 'резервният таймер е махнал картите от старата ръка')
    check(dealt.every((el) => el.isConnected) && cards() === 12, `картите от новото раздаване са непокътнати (${cards()})`)

    deliver({ roundId: 'cycle-0' })
    await sleep(900)
    const baseline = sprites()
    for (let i = 1; i <= 8; i += 1) { deliver({ roundId: `cycle-${i}` }); await sleep(i % 2 ? 120 : 30) }
    await sleep(1200)
    check(cards() === 12, `бързи поредни раздавания: точно 12 карти (${cards()})`)
    check(sprites() <= baseline + 4, `без натрупване на DOM елементи (${baseline} → ${sprites()})`)
    controller.destroy()
    check(root.innerHTML === '' && !document.querySelector('[data-svara-sprite]'), 'напускане: без останали спрайтове')

    Element.prototype.animate = animate
    return failures
  })
  assert.deepEqual(errors, [], 'no uncaught Chromium errors')
  assert.deepEqual(failures, [], 'all checks pass')
  console.log('Svara card collection: all checks passed')
} finally {
  await browser.close()
  await vite.close()
}
