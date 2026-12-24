/**
 * checkDraftStore.ts — S1В-1 (net-recovery, D8): модулни проверки на `src/app/drafts/draftStore.ts`.
 *
 * Чисти проверки (виртуален часовник + фалшиво хранилище), без браузър. Покрива T-DR3…T-DR12:
 *   [U1]  запис с debounce (коалесира бързото писане); flush при pagehide / скриване
 *   [U2]  изолация по профил: еднакъв friendshipId при два профила; чужди записи се изтриват
 *   [U3]  T-DR4  нов текст по време на изпращане → успехът го НЕ изтрива (UI и хранилище)
 *   [U4]  T-DR5  застъпващи се изпращания (и в двата реда на завършване)
 *   [U5]  T-DR6  смяна/изход на профил по време на изпращане → закъснял callback се игнорира изцяло
 *   [U6]  T-DR7  неуспех → черновата остава; успех изчиства само своя слот
 *   [U7]  T-DR9  TTL 24 ч; ≤4 KB; ≤20 записа на профил (изхвърля се най-старият)
 *   [U8]  T-DR8  недостъпно/хвърлящо хранилище, квота, повредени и неочаквани стойности → без грешка
 *   [U9]  T-DR10 закъснял debounce след изчистване / смяна на профил не „възкресява“ черновата
 *   [U10] изход (logout) при чакащ debounce: записът се анулира, записите на профила се изтриват
 *   [U11] празен/интервален текст изтрива записа; възстановяването не променя версията и не пише
 *   [U12] ключът е с кодирани компоненти (двоеточие в идентификатор не смесва профили)
 *   [U13] T-DR12 без флагове/netFlags/reconnect импорти; в хранилището има само текст `{ t, at }`
 *   [U14] интеграция в лобито: без флагове; само текст; ключови куки (restore/sync/ticket) на място
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkDraftStore.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  DRAFT_DEBOUNCE_MS,
  DRAFT_KEY_PREFIX,
  DRAFT_MAX_ENTRIES_PER_PROFILE,
  DRAFT_MAX_ENTRY_BYTES,
  DRAFT_TTL_MS,
  LOBBY_DRAFT_ID,
  attachDraftLifecycle,
  createDraftStore,
  type DraftStorage,
} from '../src/app/drafts/draftStore'

let passed = 0
let failed = 0
function check(label: string, run: () => void): void {
  try { run(); passed++; console.log(`  PASS  ${label}`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 600) : String(error)}`) }
}

class FakeStorage implements DraftStorage {
  readonly map = new Map<string, string>()
  failSet = false
  failGet = false
  setCalls = 0
  get length(): number { return this.map.size }
  key(index: number): string | null { return [...this.map.keys()][index] ?? null }
  getItem(key: string): string | null { if (this.failGet) throw new Error('get failed'); return this.map.get(key) ?? null }
  setItem(key: string, value: string): void { this.setCalls++; if (this.failSet) throw new DOMException('quota', 'QuotaExceededError'); this.map.set(key, value) }
  removeItem(key: string): void { this.map.delete(key) }
}

function setup(initialProfile: string | null = 'p1') {
  let now = 1_000_000
  let profile: string | null = initialProfile
  let storage: FakeStorage | null = new FakeStorage()
  let storageThrows = false
  const timers: Array<{ id: number; at: number; fn: () => void }> = []
  let nextId = 1
  const store = createDraftStore({
    getProfileId: () => profile,
    getStorage: () => { if (storageThrows) throw new Error('storage blocked'); return storage },
    now: () => now,
    timers: {
      setTimeout: (fn, ms) => { const id = nextId++; timers.push({ id, at: now + ms, fn }); return id },
      clearTimeout: (handle) => { const index = timers.findIndex((timer) => timer.id === handle); if (index >= 0) timers.splice(index, 1) },
    },
  })
  const advance = (ms: number): void => {
    const target = now + ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const next = timers[0]
      if (next === undefined || next.at > target) break
      timers.shift()
      now = Math.max(now, next.at)
      next.fn()
    }
    now = target
  }
  return {
    store,
    advance,
    timers,
    get now() { return now },
    set now(value: number) { now = value },
    get storage() { return storage!.map.size >= 0 ? storage! : storage! },
    dropStorage() { storage = null },
    setStorageThrows(value: boolean) { storageThrows = value },
    setProfile(value: string | null) { profile = value },
    keyOf: (p: string, kind: string, id: string) => `${DRAFT_KEY_PREFIX}${encodeURIComponent(p)}:${kind}:${encodeURIComponent(id)}`,
  }
}

console.log('\ncheckDraftStore\n')

check('[U1] запис с debounce: бързото писане коалесира; flush (pagehide / hidden) записва веднага', () => {
  const t = setup()
  const key = t.keyOf('p1', 'personal', 'fr-1')
  t.store.setText('personal', 'fr-1', 'з')
  t.store.setText('personal', 'fr-1', 'зд')
  t.store.setText('personal', 'fr-1', 'здр')
  assert.equal(t.storage.map.size, 0, 'преди debounce няма запис')
  t.advance(DRAFT_DEBOUNCE_MS - 1)
  assert.equal(t.storage.map.size, 0)
  t.advance(1)
  assert.equal(t.storage.setCalls, 1, 'един запис за три натискания')
  assert.deepEqual(JSON.parse(t.storage.map.get(key)!), { t: 'здр', at: t.now })
  // flush
  t.store.setText('personal', 'fr-1', 'здраве')
  t.store.flush()
  assert.equal(JSON.parse(t.storage.map.get(key)!).t, 'здраве', 'flush записва веднага')
  assert.equal(t.timers.length, 0, 'чакащият таймер е отменен')
  // lifecycle слушатели
  const events: Record<string, () => void> = {}
  const win = { addEventListener: (name: string, fn: () => void) => { events[`w:${name}`] = fn }, removeEventListener: () => {} }
  let visibility: 'hidden' | 'visible' = 'visible'
  const doc = { get visibilityState() { return visibility }, addEventListener: (name: string, fn: () => void) => { events[`d:${name}`] = fn }, removeEventListener: () => {} }
  attachDraftLifecycle(t.store, win as never, doc as never)
  t.store.setText('personal', 'fr-1', 'нов текст')
  events['d:visibilitychange']!() // visible → не записва
  assert.equal(JSON.parse(t.storage.map.get(key)!).t, 'здраве')
  visibility = 'hidden'
  events['d:visibilitychange']!()
  assert.equal(JSON.parse(t.storage.map.get(key)!).t, 'нов текст', 'hidden → flush')
  t.store.setText('personal', 'fr-1', 'при pagehide')
  events['w:pagehide']!()
  assert.equal(JSON.parse(t.storage.map.get(key)!).t, 'при pagehide', 'pagehide → flush')
})

check('[U2] T-DR3/T-DR11 изолация по профил: еднакъв friendshipId; чужди записи се изтриват; възстановяване само на текущия', () => {
  const t = setup('p1')
  t.store.setText('personal', 'fr-1', 'чернова на p1')
  t.store.setText('lobby', LOBBY_DRAFT_ID, 'лоби на p1')
  t.store.flush()
  assert.equal(t.store.restore('personal', 'fr-1'), 'чернова на p1')
  t.setProfile('p2')
  assert.equal(t.store.restore('personal', 'fr-1'), null, 'p2 не вижда черновата на p1 (същият friendshipId)')
  assert.equal(t.store.restore('lobby', LOBBY_DRAFT_ID), null)
  assert.equal([...t.storage.map.keys()].filter((k) => k.includes(encodeURIComponent('p1'))).length, 0, 'записите на p1 са изтрити при смяната')
  t.store.setText('personal', 'fr-1', 'чернова на p2')
  t.store.flush()
  assert.equal(t.store.restore('personal', 'fr-1'), 'чернова на p2')
  // чужд запис, останал в хранилището (напр. от предишна страница) → boot изтриване
  const t2 = setup('p2')
  t2.storage.map.set(t2.keyOf('p1', 'personal', 'fr-1'), JSON.stringify({ t: 'чужда', at: t2.now }))
  t2.store.syncSession()
  assert.equal(t2.storage.map.has(t2.keyOf('p1', 'personal', 'fr-1')), false, 'чужд запис се изтрива при boot')
})

check('[U3] T-DR4 нов текст по време на изпращане: успехът НЕ го изтрива (UI и хранилище)', () => {
  const t = setup()
  const key = t.keyOf('p1', 'personal', 'fr-1')
  t.store.setText('personal', 'fr-1', 'първо')
  t.store.flush()
  const ticket = t.store.beginSend('personal', 'fr-1')!
  t.store.setText('personal', 'fr-1', 'първо плюс ново')
  assert.equal(t.store.completeSend(ticket, 'ok'), 'newer', 'версията се е променила → UI не се чисти')
  t.advance(DRAFT_DEBOUNCE_MS)
  assert.equal(JSON.parse(t.storage.map.get(key)!).t, 'първо плюс ново', 'по-новият текст е записан')
  // без нов текст → cleared
  const t2 = setup()
  t2.store.setText('personal', 'fr-1', 'само това')
  t2.store.flush()
  const ticket2 = t2.store.beginSend('personal', 'fr-1')!
  assert.equal(t2.store.completeSend(ticket2, 'ok'), 'cleared')
  assert.equal(t2.storage.map.has(t2.keyOf('p1', 'personal', 'fr-1')), false)
  t2.advance(DRAFT_DEBOUNCE_MS * 3)
  assert.equal(t2.storage.map.size, 0, 'нищо не се „възкресява“ след изчистването')
})

check('[U4] T-DR5 застъпващи се изпращания: закъснял callback на първото не трие по-нова чернова (и в двата реда)', () => {
  for (const order of ['first-then-second', 'second-then-first'] as const) {
    const t = setup()
    const key = t.keyOf('p1', 'personal', 'fr-1')
    t.store.setText('personal', 'fr-1', 'А')
    const first = t.store.beginSend('personal', 'fr-1')!
    t.store.setText('personal', 'fr-1', 'АБ')
    const second = t.store.beginSend('personal', 'fr-1')!
    t.store.setText('personal', 'fr-1', 'АБВ') // още по-нов текст след второто
    if (order === 'first-then-second') {
      assert.equal(t.store.completeSend(first, 'ok'), 'newer')
      assert.equal(t.store.completeSend(second, 'ok'), 'newer')
    } else {
      assert.equal(t.store.completeSend(second, 'ok'), 'newer')
      assert.equal(t.store.completeSend(first, 'ok'), 'newer')
    }
    t.advance(DRAFT_DEBOUNCE_MS)
    assert.equal(JSON.parse(t.storage.map.get(key)!).t, 'АБВ', `по-новата чернова остава (${order})`)
  }
})

check('[U5] T-DR6 смяна/изход на профил по време на изпращане → закъснял callback се игнорира изцяло', () => {
  const t = setup('p1')
  t.store.setText('personal', 'fr-1', 'на p1')
  t.store.flush()
  const ticket = t.store.beginSend('personal', 'fr-1')!
  t.setProfile('p2')
  t.store.setText('personal', 'fr-1', 'на p2')
  t.store.flush()
  const p2key = t.keyOf('p2', 'personal', 'fr-1')
  assert.equal(t.store.completeSend(ticket, 'ok'), 'stale', 'смяна на профил → stale')
  assert.equal(JSON.parse(t.storage.map.get(p2key)!).t, 'на p2', 'чернова на новия профил е недокосната')
  assert.equal(t.store.completeSend(ticket, 'failed'), 'stale')
  // изход → после вход на същия профил: старото поколение не е валидно
  const t2 = setup('p1')
  t2.store.setText('personal', 'fr-1', 'x')
  const old = t2.store.beginSend('personal', 'fr-1')!
  t2.setProfile(null)
  t2.store.syncSession()
  t2.setProfile('p1')
  t2.store.syncSession()
  t2.store.setText('personal', 'fr-1', 'нова сесия')
  t2.store.flush()
  assert.equal(t2.store.completeSend(old, 'ok'), 'stale', 'ново поколение на същия профил → стар callback се игнорира')
  assert.equal(JSON.parse(t2.storage.map.get(t2.keyOf('p1', 'personal', 'fr-1'))!).t, 'нова сесия')
})

check('[U6] T-DR7 неуспех → черновата остава; успех изчиства само своя слот', () => {
  const t = setup()
  t.store.setText('personal', 'fr-1', 'едно')
  t.store.setText('personal', 'fr-2', 'две')
  t.store.setText('lobby', LOBBY_DRAFT_ID, 'лоби')
  t.store.flush()
  const failing = t.store.beginSend('personal', 'fr-1')!
  assert.equal(t.store.completeSend(failing, 'failed'), 'kept')
  assert.equal(t.store.restore('personal', 'fr-1'), 'едно', 'неуспехът пази черновата')
  const ok = t.store.beginSend('personal', 'fr-1')!
  assert.equal(t.store.completeSend(ok, 'ok'), 'cleared')
  assert.equal(t.store.restore('personal', 'fr-1'), null)
  assert.equal(t.store.restore('personal', 'fr-2'), 'две', 'друг разговор — недокоснат')
  assert.equal(t.store.restore('lobby', LOBBY_DRAFT_ID), 'лоби', 'лоби черновата — недокосната')
})

check('[U7] T-DR9 TTL 24 ч; ≤4 KB; ≤20 записа на профил', () => {
  // TTL
  const t = setup()
  t.store.setText('personal', 'fr-1', 'стара')
  t.store.flush()
  t.now += DRAFT_TTL_MS - 1000
  assert.equal(t.store.restore('personal', 'fr-1'), 'стара', 'преди TTL — валидна')
  t.now += 2000
  assert.equal(t.store.restore('personal', 'fr-1'), null, 'след TTL — изтекла')
  assert.equal(t.storage.map.size, 0, 'изтеклият запис е изтрит')
  // размер: над 4 KB не се записва и старият (по-кратък) запис не остава да върне остарял текст
  const big = setup()
  const key = big.keyOf('p1', 'personal', 'fr-1')
  big.store.setText('personal', 'fr-1', 'кратко')
  big.store.flush()
  big.store.setText('personal', 'fr-1', 'я'.repeat(DRAFT_MAX_ENTRY_BYTES)) // 2 байта на буква → над лимита
  big.store.flush()
  assert.equal(big.storage.map.has(key), false, 'над лимита → не се пази; остарелият запис е премахнат')
  // точно в лимита
  const edge = setup()
  const overhead = JSON.stringify({ t: '', at: edge.now }).length
  edge.store.setText('personal', 'fr-1', 'a'.repeat(DRAFT_MAX_ENTRY_BYTES - overhead))
  edge.store.flush()
  assert.equal(edge.storage.map.has(edge.keyOf('p1', 'personal', 'fr-1')), true, 'точно 4096 байта се приема')
  edge.store.setText('personal', 'fr-1', 'a'.repeat(DRAFT_MAX_ENTRY_BYTES - overhead + 1))
  edge.store.flush()
  assert.equal(edge.storage.map.has(edge.keyOf('p1', 'personal', 'fr-1')), false, '4097 байта се отхвърля')
  // 20 записа: 21-вият изхвърля най-стария
  const many = setup()
  for (let index = 1; index <= DRAFT_MAX_ENTRIES_PER_PROFILE + 1; index++) {
    many.now += 1000
    many.store.setText('personal', `fr-${index}`, `текст ${index}`)
    many.store.flush()
  }
  const keys = [...many.storage.map.keys()]
  assert.equal(keys.length, DRAFT_MAX_ENTRIES_PER_PROFILE)
  assert.equal(many.storage.map.has(many.keyOf('p1', 'personal', 'fr-1')), false, 'най-старият е изхвърлен')
  assert.equal(many.storage.map.has(many.keyOf('p1', 'personal', `fr-${DRAFT_MAX_ENTRIES_PER_PROFILE + 1}`)), true)
  // презапис на съществуващ не изхвърля друг
  many.store.setText('personal', 'fr-5', 'променен')
  many.store.flush()
  assert.equal([...many.storage.map.keys()].length, DRAFT_MAX_ENTRIES_PER_PROFILE)
})

check('[U8] T-DR8 недостъпно/хвърлящо хранилище, квота, повредени и неочаквани стойности → без грешка', () => {
  // хранилището липсва
  const none = setup()
  none.dropStorage()
  none.store.setText('personal', 'fr-1', 'без хранилище')
  none.store.flush()
  none.advance(DRAFT_DEBOUNCE_MS * 2)
  assert.equal(none.store.restore('personal', 'fr-1'), null)
  assert.ok(none.store.beginSend('personal', 'fr-1') !== null)
  // хранилището хвърля при достъп до getStorage (SecurityError)
  const thrown = setup()
  thrown.setStorageThrows(true)
  thrown.store.setText('personal', 'fr-1', 'x')
  thrown.store.flush()
  thrown.advance(DRAFT_DEBOUNCE_MS * 2)
  assert.equal(thrown.store.restore('personal', 'fr-1'), null)
  // квота при setItem → безшумно (и опит за освобождаване на място)
  const quota = setup()
  quota.storage.failSet = true
  quota.store.setText('personal', 'fr-1', 'квота')
  quota.store.flush()
  assert.equal(quota.storage.map.size, 0)
  quota.storage.failSet = false
  quota.store.setText('personal', 'fr-1', 'пак')
  quota.store.flush()
  assert.equal(quota.store.restore('personal', 'fr-1'), 'пак', 'след квотата работи нормално')
  // getItem хвърля
  const get = setup()
  get.store.setText('personal', 'fr-1', 'y')
  get.store.flush()
  get.storage.failGet = true
  assert.equal(get.store.restore('personal', 'fr-1'), null)
  // повредени / неочаквани стойности
  const bad = setup()
  const k = bad.keyOf('p1', 'personal', 'fr-1')
  for (const raw of ['{не е json', 'null', '"текст"', '{"t":5,"at":1}', '{"t":"x"}', '{"t":"x","at":"вчера"}', '[]', '{"t":"x","at":' + (bad.now + 10 * 60_000) + '}']) {
    bad.storage.map.set(k, raw)
    assert.equal(bad.store.restore('personal', 'fr-1'), null, `повредена стойност: ${raw.slice(0, 30)}`)
    assert.equal(bad.storage.map.has(k), false, 'повреденият запис е изтрит')
  }
})

check('[U9] T-DR10 закъснял debounce след изчистване / смяна на профил не „възкресява“ черновата', () => {
  const t = setup()
  t.store.setText('personal', 'fr-1', 'чакащ запис')
  t.store.clear('personal', 'fr-1') // изчистване, докато debounce още тече
  t.advance(DRAFT_DEBOUNCE_MS * 3)
  assert.equal(t.storage.map.size, 0, 'след изчистване нищо не се записва')
  // успешно изпращане с чакащ по-стар debounce
  const s = setup()
  s.store.setText('personal', 'fr-1', 'в ход')
  const ticket = s.store.beginSend('personal', 'fr-1')!
  assert.equal(s.store.completeSend(ticket, 'ok'), 'cleared')
  s.advance(DRAFT_DEBOUNCE_MS * 3)
  assert.equal(s.storage.map.size, 0, 'чакащият таймер е отменен при успех')
  // смяна на профил с чакащ таймер
  const p = setup('p1')
  p.store.setText('personal', 'fr-1', 'за p1')
  p.setProfile('p2')
  p.advance(DRAFT_DEBOUNCE_MS * 3)
  assert.equal(p.storage.map.size, 0, 'таймерът на p1 не пише нито под p1, нито под p2')
})

check('[U10] изход (logout) при чакащ debounce: записът е анулиран; записите на профила са изтрити', () => {
  const t = setup('p1')
  t.store.setText('personal', 'fr-1', 'вече записан')
  t.store.flush()
  t.store.setText('personal', 'fr-2', 'чака debounce')
  t.store.setText('lobby', LOBBY_DRAFT_ID, 'и лоби')
  assert.ok(t.timers.length >= 2)
  t.setProfile(null) // logout: сесията изчезва
  t.advance(DRAFT_DEBOUNCE_MS * 3) // таймерите задействат syncSession → анулират се
  assert.equal(t.storage.map.size, 0, 'нищо не е записано след изхода, записите на профила са изтрити')
  assert.equal(t.timers.length, 0)
  t.store.setText('personal', 'fr-3', 'гост')
  t.store.flush()
  assert.equal(t.storage.map.size, 0, 'без профил не се пише')
  assert.equal(t.store.beginSend('personal', 'fr-3'), null, 'без профил няма билет')
})

check('[U11] празен/интервален текст изтрива записа; restore не променя версията и не пише', () => {
  const t = setup()
  t.store.setText('personal', 'fr-1', 'нещо')
  t.store.flush()
  const key = t.keyOf('p1', 'personal', 'fr-1')
  t.store.setText('personal', 'fr-1', '   ')
  assert.equal(t.storage.map.has(key), false, 'интервален текст изтрива записа веднага')
  t.store.setText('personal', 'fr-1', 'пак')
  t.store.flush()
  t.store.setText('personal', 'fr-1', '')
  assert.equal(t.storage.map.has(key), false)
  // restore: чете, не пише
  const r = setup()
  r.storage.map.set(r.keyOf('p1', 'personal', 'fr-1'), JSON.stringify({ t: 'възстановен', at: r.now }))
  const before = r.storage.setCalls
  assert.equal(r.store.restore('personal', 'fr-1'), 'възстановен')
  r.advance(DRAFT_DEBOUNCE_MS * 3)
  assert.equal(r.storage.setCalls, before, 'възстановяването не пише и не насрочва запис')
  const ticket = r.store.beginSend('personal', 'fr-1')!
  assert.equal(r.store.completeSend(ticket, 'ok'), 'cleared', 'изпращане на възстановена, непроменена чернова → cleared')
  assert.equal(r.storage.map.size, 0)
  // сесия без профил (непотвърдена) → нищо
  const u = setup(null)
  u.storage.map.set(u.keyOf('p1', 'personal', 'fr-1'), JSON.stringify({ t: 'x', at: u.now }))
  assert.equal(u.store.restore('personal', 'fr-1'), null)
})

check('[U12] ключът е с кодирани компоненти: двоеточие в идентификатор не смесва профили', () => {
  const t = setup('a:b')
  t.store.setText('personal', 'c', 'на a:b')
  t.store.flush()
  const first = [...t.storage.map.keys()][0]!
  assert.ok(first.startsWith(DRAFT_KEY_PREFIX))
  assert.equal(first.split(':').length, 4, 'prefix(pika.draft.v1) + 3 компонента без вътрешни двоеточия')
  t.setProfile('a')
  assert.equal(t.store.restore('personal', 'b:c'), null, 'профил „a“ с идентификатор „b:c“ не е профил „a:b“ с „c“')
})

check('[U13] T-DR12 модулът няма флагове/netFlags/reconnect импорти; в хранилището има само текст { t, at }', () => {
  const source = readFileSync('src/app/drafts/draftStore.ts', 'utf8')
  const code = source.split(/\r?\n/).filter((line) => !/^\s*\/\//.test(line)).join('\n')
  assert.equal(/^\s*import\b/m.test(code), false, 'модулът няма импорти')
  for (const forbidden of ['netFlags', 'net-flags', 'ReloadGate', 'reconnect', 'featureFlag', 'localStorage', 'override']) {
    assert.equal(code.toLowerCase().includes(forbidden.toLowerCase()), false, `„${forbidden}“ не се споменава в кода`)
  }
  const t = setup()
  t.store.setText('personal', 'fr-1', 'само текст')
  t.store.flush()
  const stored = JSON.parse([...t.storage.map.values()][0]!) as Record<string, unknown>
  assert.deepEqual(Object.keys(stored).sort(), ['at', 't'])
  assert.equal(typeof stored.t, 'string')
})

check('[U14] интеграция в лобито: без флагове; изпращането е версионно; възстановяването не изпраща', () => {
  const lobby = readFileSync('src/app/lobby/createLobbyFlowController.ts', 'utf8')
  const lines = lobby.split(/\r?\n/)
  const draftLines = lines.filter((line) => /_drafts\b|syncDraftSession|restorePersonalDraft|attachDraftLifecycle|createDraftStore|_lobbyChatSendTicket|draftTicket|draftOutcome/.test(line) && !/^\s*\/\//.test(line))
  assert.ok(draftLines.length >= 20, 'куките са на място')
  for (const line of draftLines) {
    assert.equal(/netFlags|featureFlag|override|localStorage|isFeatureEnabled/i.test(line), false, `без флагове в куките: ${line.trim()}`)
  }
  assert.ok(lobby.includes("attachDraftLifecycle(_drafts, window, document)"), 'pagehide/hidden flush')
  assert.ok(/draftTicket = _drafts\.beginSend\('personal', friendshipId\)/.test(lobby), 'личен чат: билет при изпращане')
  assert.ok(/completeSend\(draftTicket, 'ok'\)/.test(lobby), 'личен чат: версионно изчистване при успех')
  assert.ok(/_drafts\.beginSend\('lobby', LOBBY_DRAFT_ID\)/.test(lobby) && /completeSend\(sendTicket, 'ok'\)/.test(lobby), 'лоби чат: версионно изчистване при успех')
  assert.ok(/completeSend\(_lobbyChatSendTicket\.ticket, 'failed'\)/.test(lobby), 'лоби чат: неуспех пази черновата')
  assert.ok(/render\(\): void \{\n?\r?\n?\s*syncDraftSession\(\)/.test(lobby), 'render() сверява профила първо')
  assert.ok(/function resetToLobby\(\): void \{[\s\S]{0,260}syncDraftSession\(\)/.test(lobby), 'logout/login (resetToLobby) сверява профила')
  // възстановяването само слага текст в полето: никакво изпращане от restore*/syncDraftSession
  const restoreBodies = lobby.match(/function restorePersonalDraftNow[\s\S]*?\n  function updateLobbyChatDraft/)![0]
  assert.equal(/sendChatMessage|onChatSend|onLobbyChatSend|submitLobbyChatMessage/.test(restoreBodies), false, 'възстановяването не изпраща')
  const main = readFileSync('src/main.ts', 'utf8')
  assert.ok(/isAuthSessionConfirmed: \(\) => isAuthSessionServerConfirmed/.test(main), 'профилът е от потвърдената сесия')
  // в createLobbyFlowController няма флаг за чернови
  assert.equal(/draftsEnabled|DRAFTS_ENABLED|netFlags\.drafts/i.test(lobby + main), false)
})

console.log(`\n${passed} passed, ${failed} failed\n`)
if (failed > 0) process.exit(1)
