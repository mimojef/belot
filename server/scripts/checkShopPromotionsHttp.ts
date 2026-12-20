/**
 * checkShopPromotionsHttp.ts
 *
 * „Празнични оферти“, Етап 1 — HTTP слой през реален http.Server:
 * права за достъп (анонимен / играч / subadmin / admin), feature flag,
 * потвърждение при активиране, кодове за грешка, качване и обработка на
 * изображения (реален PNG с прозрачност; отхвърляне на JPEG/GIF/фалшиви
 * байтове), защита на непубликувани изображения, изолация на „Преглед“.
 *
 * Handler-ът е напълно инжектиран (сесия/четене на тяло/изпращане), затова
 * не се стартира index.ts и не се правят мрежови повиквания към външни услуги.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import sharp from 'sharp'
import {
  createShopPromotionsHttpHandler,
  type ShopPromotionsHttpSession,
} from '../src/shopPromotions/shopPromotionsHttp.js'
import { createShopPromotionStore } from '../src/shopPromotions/shopPromotionStore.js'
import { createShopPromotionService } from '../src/shopPromotions/shopPromotionService.js'
import { createClock, createTempDatabase, createTestRunner, TEST_CATALOG } from './shopPromotionsTestSupport.js'
import { DatabaseSync } from 'node:sqlite'

const t = createTestRunner('checkShopPromotionsHttp')

const SESSIONS: Record<string, ShopPromotionsHttpSession> = {
  admin1: { profileId: 'admin-1', isAdmin: true, displayName: 'Админ 1' },
  admin2: { profileId: 'admin-2', isAdmin: true, displayName: 'Админ 2' },
  subadmin: { profileId: 'sub-1', isAdmin: false, displayName: 'Помощник' },
  player: { profileId: 'p-1', isAdmin: false, displayName: 'Играч' },
}

const { databaseFilePath, cleanup } = await createTempDatabase()
const raw = new DatabaseSync(databaseFilePath)
for (const [id, name] of [['admin-1', 'админ 1'], ['admin-2', 'админ 2'], ['sub-1', 'помощник'], ['p-1', 'играч']]) {
  raw.prepare('INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)').run(id, name, name)
}

const clock = createClock('2027-03-01T10:00:00.000Z')
let enabled = true
const store = await createShopPromotionStore(databaseFilePath, { getCatalog: () => TEST_CATALOG, now: clock.now })
const service = createShopPromotionService({
  store,
  getCatalog: () => TEST_CATALOG,
  isEnabled: () => enabled,
  now: clock.now,
  hasActiveGameCommitment: () => false,
  setTimer: () => null,
  clearTimer: () => undefined,
})

async function readBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > maxBytes) throw new Error('payload_too_large')
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text.length === 0 ? {} : JSON.parse(text)
}

const handler = createShopPromotionsHttpHandler({
  service,
  store,
  getSession: (req) => {
    const key = req.headers['x-test-user']
    return typeof key === 'string' ? (SESSIONS[key] ?? null) : null
  },
  readJsonBody: readBody,
  sendJson: (res: ServerResponse, status, payload, headers) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...(headers ?? {}) })
    res.end(JSON.stringify(payload))
  },
  getCatalog: () => TEST_CATALOG,
})

const server: Server = createServer(async (req, res) => {
  const requestUrl = new URL(req.url ?? '/', 'http://localhost')
  const handled = await handler(req, res, requestUrl.pathname, requestUrl)
  if (!handled) {
    res.writeHead(404)
    res.end('unhandled')
  }
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

type Reply = { status: number; headers: Headers; json: Record<string, any> | null; bytes: Buffer }

async function call(
  method: string,
  path: string,
  user: string | null,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...extraHeaders }
  if (user !== null) headers['x-test-user'] = user
  let payload: string | undefined
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body: payload })
  const bytes = Buffer.from(await response.arrayBuffer())
  let json: Record<string, any> | null = null
  if ((response.headers.get('content-type') ?? '').includes('application/json')) {
    json = JSON.parse(bytes.toString('utf8')) as Record<string, any>
  }
  return { status: response.status, headers: response.headers, json, bytes }
}

const ADMIN = '/api/admin/shop-promotions'
const PUBLIC = '/api/shop/promotions'

async function pngWithAlpha(width = 64, height = 64): Promise<string> {
  const buffer = await sharp({ create: { width, height, channels: 4, background: { r: 220, g: 30, b: 30, alpha: 0.5 } } }).png().toBuffer()
  return `data:image/png;base64,${buffer.toString('base64')}`
}

async function webpWithAlpha(): Promise<string> {
  const buffer = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 30, g: 30, b: 220, alpha: 0.3 } } }).webp({ lossless: true }).toBuffer()
  return `data:image/webp;base64,${buffer.toString('base64')}`
}

async function createDraftDiscount(name: string, rules: unknown = { globalPercent: 25 }, dates: { startsAt?: string; endsAt?: string } = {}): Promise<string> {
  const reply = await call('POST', `${ADMIN}/discounts`, 'admin1', { name, rules, ...dates })
  if (reply.status !== 200) throw new Error(`create discount: ${reply.status} ${JSON.stringify(reply.json)}`)
  return reply.json!.result.campaignId as string
}

async function createDraftOffer(name: string): Promise<string> {
  const reply = await call('POST', `${ADMIN}/offers`, 'admin1', { name, coinsAmount: 2_000_000, vipDays: 7, priceCents: 999 })
  if (reply.status !== 200) throw new Error(`create offer: ${reply.status} ${JSON.stringify(reply.json)}`)
  return reply.json!.result.offerId as string
}

// ═══ Права за достъп ═══

await t.check('администраторски маршрути: 401 без сесия; 403 за играч и помощник; 200 за admin', async () => {
  for (const [method, path] of [
    ['GET', ADMIN], ['GET', `${ADMIN}/preview`], ['PUT', `${ADMIN}/preview`], ['GET', `${ADMIN}/events`],
    ['POST', `${ADMIN}/discounts`], ['POST', `${ADMIN}/offers`],
    ['POST', `${ADMIN}/discounts/00000000-0000-0000-0000-000000000000/activate`],
  ] as const) {
    t.assertEqual((await call(method, path, null, {})).status, 401, `${method} ${path} без сесия`)
    t.assertEqual((await call(method, path, 'player', {})).status, 403, `${method} ${path} играч`)
    t.assertEqual((await call(method, path, 'subadmin', {})).status, 403, `${method} ${path} помощник (не е пълна роля admin)`)
  }
  const ok = await call('GET', ADMIN, 'admin1')
  t.assertEqual(ok.status, 200, 'admin')
  t.assertEqual(ok.json?.enabled, true, 'enabled')
  t.assert(Array.isArray(ok.json?.catalog) && ok.json!.catalog.length === TEST_CATALOG.length, 'каталог')
})

await t.check('всички отговори са no-store (персонализирани — не се кешират)', async () => {
  for (const [method, path, user] of [
    ['GET', PUBLIC, null], ['GET', PUBLIC, 'player'], ['GET', `${PUBLIC}/banner-offers`, 'player'], ['GET', `${PUBLIC}/banner-offers`, null],
    ['GET', ADMIN, 'admin1'], ['GET', ADMIN, null], ['GET', `${ADMIN}/preview`, 'admin1'],
  ] as const) {
    const reply = await call(method, path, user)
    t.assertEqual(reply.headers.get('cache-control'), 'no-store', `${method} ${path} (${user ?? 'анонимен'})`)
  }
})

await t.check('изключен флаг: админ 403 feature_disabled; публично празно; без банери', async () => {
  const draftId = await createDraftDiscount('флаг тест')
  enabled = false
  // Финална корекция M2: при изключен флаг администраторът ВИЖДА състоянието (за да може да спира), но
  // не може да създава, редактира, активира, преглежда или чете журнала; спирането е позволено
  // (проверено в checkShopPromotionsFinalFixesHttp).
  const admin = await call('GET', ADMIN, 'admin1')
  t.assertEqual([admin.status, admin.json?.enabled], [200, false], 'админ вижда състоянието при изключен флаг')
  const createWhileOff = await call('POST', `${ADMIN}/discounts`, 'admin1', { name: 'X', rules: { globalPercent: 10 } })
  t.assertEqual([createWhileOff.status, createWhileOff.json?.code], [403, 'feature_disabled'], 'създаване при изключен флаг')
  t.assertEqual((await call('GET', `${ADMIN}/events`, 'admin1')).status, 403, 'журналът е забранен при изключен флаг')
  t.assertEqual((await call('POST', `${ADMIN}/discounts/${draftId}/activate`, 'admin1', { confirm: true })).status, 403, 'без активиране при изключен флаг')
  const pub = await call('GET', PUBLIC, 'player')
  t.assertEqual([pub.status, pub.json?.enabled, pub.json?.discount], [200, false, null], 'публично: изключено')
  const banners = await call('GET', `${PUBLIC}/banner-offers`, 'player')
  t.assertEqual([banners.status, banners.json?.enabled, banners.json?.offers], [200, false, []], 'без банери')
  enabled = true
  t.assertEqual((await call('GET', ADMIN, 'admin1')).status, 200, 'отново включен')
  await call('DELETE', `${ADMIN}/discounts/${draftId}`, 'admin1')
})

await t.check('публични маршрути: банерите изискват профил; грешни методи → 405', async () => {
  t.assertEqual((await call('GET', `${PUBLIC}/banner-offers`, null)).status, 401, 'анонимен: 401')
  t.assertEqual((await call('GET', `${PUBLIC}/banner-offers`, 'player')).status, 200, 'играч: 200')
  t.assertEqual((await call('POST', PUBLIC, 'player', {})).status, 405, 'POST /promotions')
  t.assertEqual((await call('POST', `${PUBLIC}/banner-offers`, 'player', {})).status, 405, 'POST /banner-offers')
  t.assertEqual((await call('POST', `${PUBLIC}/banner-offers/00000000-0000-0000-0000-000000000000/shown`, null, {})).status, 401, 'shown без сесия')
  t.assertEqual((await call('POST', `${PUBLIC}/banner-offers/00000000-0000-0000-0000-000000000000/shown`, 'player', {})).status, 404, 'shown за несъществуваща')
  t.assertEqual((await call('GET', `${PUBLIC}/unknown`, 'player')).status, 404, 'непознат маршрут')
})

// ═══ Жизнен цикъл през HTTP + кодове за грешка ═══

await t.check('кодове: 400 невалиден вход, 404 няма, 409 заключено/състояние/припокриване, 422 валидация/без картинка', async () => {
  t.assertEqual((await call('POST', `${ADMIN}/discounts`, 'admin1', { name: '', rules: { globalPercent: 10 } })).status, 400, 'празно име')
  t.assertEqual((await call('POST', `${ADMIN}/discounts`, 'admin1', { name: 'x', rules: { globalPercent: 95 } })).status, 400, 'процент 95')
  t.assertEqual((await call('POST', `${ADMIN}/offers`, 'admin1', { name: 'x', coinsAmount: 0, vipDays: 0, priceCents: 499 })).status, 400, 'без съдържание')
  t.assertEqual((await call('POST', `${ADMIN}/offers`, 'admin1', { name: 'x', coinsAmount: 10, vipDays: 0, priceCents: 49 })).status, 400, 'цена 49')
  t.assertEqual((await call('PUT', `${ADMIN}/discounts/00000000-0000-0000-0000-000000000000`, 'admin1', { name: 'x', rules: { globalPercent: 10 } })).status, 404, 'липсва')
  t.assertEqual((await call('DELETE', `${ADMIN}/discounts`, 'admin1')).status, 405, 'DELETE на колекция')
  t.assertEqual((await call('GET', `${ADMIN}/nowhere`, 'admin1')).status, 404, 'непознат админ маршрут')
  t.assertEqual((await call('POST', `${ADMIN}/discounts/00000000-0000-0000-0000-000000000000/explode`, 'admin1', {})).status, 404, 'непознато действие')

  const empty = await call('POST', `${ADMIN}/discounts`, 'admin1', { name: 'без правила' })
  const emptyId = empty.json!.result.campaignId as string
  const noConfirm = await call('POST', `${ADMIN}/discounts/${emptyId}/activate`, 'admin1', {})
  t.assertEqual([noConfirm.status, noConfirm.json?.reason], [400, 'confirmation_required'], 'без потвърждение')
  t.assertEqual((await call('POST', `${ADMIN}/discounts/${emptyId}/activate`, 'admin1', { confirm: 'true' })).status, 400, 'confirm трябва да е булев true')
  const invalid = await call('POST', `${ADMIN}/discounts/${emptyId}/activate`, 'admin1', { confirm: true })
  t.assertEqual([invalid.status, invalid.json?.reason], [422, 'validation_failed'], 'без правила')
  t.assert(Array.isArray(invalid.json?.details) && invalid.json!.details.length > 0, 'подробности')
  t.assertEqual((await call('POST', `${ADMIN}/discounts/${emptyId}/stop`, 'admin1', {})).status, 409, 'прекратяване на чернова')

  const offerId = await createDraftOffer('без картинка')
  const noImage = await call('POST', `${ADMIN}/offers/${offerId}/activate`, 'admin1', { confirm: true })
  t.assertEqual([noImage.status, noImage.json?.reason], [422, 'image_required'], 'без изображение')

  // Заключено + припокриване.
  const first = await createDraftDiscount('първа')
  const activated = await call('POST', `${ADMIN}/discounts/${first}/activate`, 'admin1', { confirm: true })
  t.assertEqual(activated.status, 200, 'активиране')
  t.assertEqual(activated.json?.result.campaign.status, 'active', 'active')
  const edit = await call('PUT', `${ADMIN}/discounts/${first}`, 'admin1', { name: 'хак', rules: { globalPercent: 90 } })
  t.assertEqual([edit.status, edit.json?.reason], [409, 'locked'], 'активна не се редактира')
  t.assertEqual((await call('DELETE', `${ADMIN}/discounts/${first}`, 'admin1')).status, 409, 'активна не се изтрива')
  const second = await createDraftDiscount('втора')
  const overlap = await call('POST', `${ADMIN}/discounts/${second}/activate`, 'admin1', { confirm: true })
  t.assertEqual([overlap.status, overlap.json?.reason], [409, 'overlap'], 'припокриване')
  t.assertEqual((await call('POST', `${ADMIN}/discounts/${first}/stop`, 'admin1', {})).status, 200, 'прекратяване')
  t.assertEqual((await call('POST', `${ADMIN}/discounts/${first}/activate`, 'admin1', { confirm: true })).status, 409, 'приключената не се активира повторно')
  const dup = await call('POST', `${ADMIN}/discounts/${first}/duplicate`, 'admin1', {})
  t.assertEqual([dup.status, dup.json?.result.status], [200, 'draft'], 'дублиране')
  t.assertEqual((await call('POST', `${ADMIN}/discounts/${first}/archive`, 'admin1', {})).status, 200, 'архивиране')
  t.assertEqual((await call('POST', `${ADMIN}/discounts/${first}/unarchive`, 'admin1', {})).status, 200, 'връщане от архив')
})

await t.check('журнал и история на цените през API (само admin)', async () => {
  const events = await call('GET', `${ADMIN}/events?limit=500`, 'admin1')
  t.assertEqual(events.status, 200, 'events')
  const types = new Set((events.json!.events as Array<{ eventType: string }>).map((e) => e.eventType))
  for (const expected of ['created', 'activated', 'stopped', 'duplicated', 'archived']) t.assert(types.has(expected), `журнал: ${expected}`)
  const filtered = await call('GET', `${ADMIN}/events?subjectType=banner_offer`, 'admin1')
  t.assert((filtered.json!.events as Array<{ subjectType: string }>).every((e) => e.subjectType === 'banner_offer'), 'филтър по вид')

  const history = await call('GET', `${ADMIN}/price-history?category=coins&productId=coin-a`, 'admin1')
  t.assertEqual(history.status, 200, 'price-history')
  t.assert('lowestLast30Days' in history.json!, 'най-ниска цена за 30 дни')
  t.assertEqual((await call('GET', `${ADMIN}/price-history?category=nope&productId=x`, 'admin1')).status, 400, 'невалидна категория')
  t.assertEqual((await call('GET', `${ADMIN}/price-history?category=coins`, 'player')).status, 403, 'играч: 403')
})

// ═══ Изображения ═══

await t.check('качване: реален PNG с прозрачност → WebP с прозрачност, оптимизиран', async () => {
  const campaignId = await createDraftDiscount('картинка PNG')
  const reply = await call('PUT', `${ADMIN}/discounts/${campaignId}/image`, 'admin1', { imageDataUrl: await pngWithAlpha(300, 200) })
  t.assertEqual(reply.status, 200, `качване: ${JSON.stringify(reply.json)}`)
  const imageId = reply.json!.result.imageId as string
  const stored = store.getImage(imageId)
  t.assert(stored !== null, 'записано')
  const meta = await sharp(stored!.content).metadata()
  t.assertEqual([meta.format, meta.hasAlpha], ['webp', true], 'WebP със запазена прозрачност')
  t.assert(stored!.content.length < 2_000_000, 'под лимита')
  const pixels = await sharp(stored!.content).ensureAlpha().raw().toBuffer()
  const alpha = pixels[3] as number
  t.assert(alpha > 90 && alpha < 170, `прозрачността е запазена (alpha=${alpha})`)
  t.assert(reply.json!.discounts.find((d: { campaignId: string }) => d.campaignId === campaignId).imageUrl.startsWith(`${PUBLIC}/images/discount/${campaignId}`), 'URL през удостоверен маршрут')
})

await t.check('качване: WebP с прозрачност се приема; банер изображението се мащабира до лимита', async () => {
  const offerId = await createDraftOffer('картинка WebP')
  const reply = await call('PUT', `${ADMIN}/offers/${offerId}/image`, 'admin1', { imageDataUrl: await webpWithAlpha() })
  t.assertEqual(reply.status, 200, `webp: ${JSON.stringify(reply.json)}`)
  const big = await call('PUT', `${ADMIN}/offers/${offerId}/image`, 'admin1', { imageDataUrl: await pngWithAlpha(3000, 2000) })
  t.assertEqual(big.status, 200, 'голям PNG в рамките на лимитите')
  const stored = store.getImage(big.json!.result.imageId as string)!
  const meta = await sharp(stored.content).metadata()
  t.assert((meta.width ?? 0) <= 1600 && (meta.height ?? 0) <= 1600, `свален до ≤1600 (${meta.width}x${meta.height})`)
  t.assertEqual(meta.hasAlpha, true, 'прозрачността оцелява')
})

await t.check('качване: JPEG, GIF, SVG, фалшиви байтове, несъответствие на формата и лимити → 400', async () => {
  const campaignId = await createDraftDiscount('отхвърляния')
  const put = (imageDataUrl: unknown) => call('PUT', `${ADMIN}/discounts/${campaignId}/image`, 'admin1', { imageDataUrl })
  const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg().toBuffer()
  const gif = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 1, g: 2, b: 3 } } }).gif().toBuffer()
  const png = Buffer.from((await pngWithAlpha()).split(',')[1]!, 'base64')
  const cases: Array<[string, unknown]> = [
    ['JPEG под image/jpeg', `data:image/jpeg;base64,${jpeg.toString('base64')}`],
    ['JPEG, обявен като PNG', `data:image/png;base64,${jpeg.toString('base64')}`],
    ['GIF под image/gif', `data:image/gif;base64,${gif.toString('base64')}`],
    ['GIF, обявен като PNG', `data:image/png;base64,${gif.toString('base64')}`],
    ['PNG, обявен като WebP', `data:image/webp;base64,${png.toString('base64')}`],
    ['SVG', `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>').toString('base64')}`],
    ['фалшиви байтове като PNG', `data:image/png;base64,${Buffer.from('това не е картинка, просто текст'.repeat(5)).toString('base64')}`],
    ['PNG заглавие, но счупено тяло', `data:image/png;base64,${Buffer.concat([png.subarray(0, 40), Buffer.from('счупено')]).toString('base64')}`],
    ['не е data URL', 'https://evil.example/x.png'],
    ['празен низ', ''],
    ['число', 42],
    ['празен payload', 'data:image/png;base64,'],
    ['твърде малко (8×8)', await pngWithAlpha(8, 8)],
    ['над лимита по страна (4097×20)', await pngWithAlpha(4097, 20)],
  ]
  for (const [label, value] of cases) {
    const reply = await put(value)
    t.assertEqual(reply.status, 400, `${label}: ${reply.status} ${JSON.stringify(reply.json?.message ?? null)}`)
  }
  t.assertEqual(store.getDiscountCampaign(campaignId)?.imageId, null, 'нищо не е записано след отхвърлянията')
})

await t.check('качване: не-чернова и непозната промоция се отказват преди обработката', async () => {
  const campaignId = await createDraftDiscount('заключена картинка')
  const attached = await call('PUT', `${ADMIN}/discounts/${campaignId}/image`, 'admin1', { imageDataUrl: await pngWithAlpha() })
  t.assertEqual(attached.status, 200, 'качване в чернова')
  const before = store.getDiscountCampaign(campaignId)!.imageId
  t.assertEqual((await call('POST', `${ADMIN}/discounts/${campaignId}/activate`, 'admin1', { confirm: true })).status, 200, 'активиране')
  const locked = await call('PUT', `${ADMIN}/discounts/${campaignId}/image`, 'admin1', { imageDataUrl: await pngWithAlpha() })
  t.assertEqual([locked.status, locked.json?.reason], [409, 'locked'], 'активна не приема изображение')
  const unlock = await call('PUT', `${ADMIN}/discounts/${campaignId}/image`, 'admin1', { imageDataUrl: null })
  t.assertEqual(unlock.status, 409, 'активна не губи изображение')
  t.assertEqual(store.getDiscountCampaign(campaignId)!.imageId, before, 'изображението е непроменено')
  t.assertEqual((await call('PUT', `${ADMIN}/discounts/00000000-0000-0000-0000-000000000000/image`, 'admin1', { imageDataUrl: await pngWithAlpha() })).status, 404, 'непозната')
  t.assertEqual((await call('PUT', `${ADMIN}/discounts/${campaignId}/image`, 'player', { imageDataUrl: await pngWithAlpha() })).status, 403, 'играч не качва')
  t.assertEqual((await call('POST', `${ADMIN}/discounts/${campaignId}/stop`, 'admin1', {})).status, 200, 'почистване')
})

await t.check('защита на непубликувани изображения: 404 за анонимен/играч/помощник; достъпно за admin', async () => {
  const campaignId = await createDraftDiscount('непублична картинка')
  const upload = await call('PUT', `${ADMIN}/discounts/${campaignId}/image`, 'admin1', { imageDataUrl: await pngWithAlpha() })
  const imageId = upload.json!.result.imageId as string
  const route = `${PUBLIC}/images/discount/${campaignId}`

  for (const [label, user] of [['анонимен', null], ['играч', 'player'], ['помощник', 'subadmin']] as const) {
    const reply = await call('GET', route, user)
    t.assertEqual(reply.status, 404, `${label}: 404`)
    t.assertEqual(reply.headers.get('cache-control'), 'no-store', `${label}: не се кешира`)
  }
  // Познаването на непредвидимия идентификатор НЕ е защита.
  t.assertEqual((await call('GET', `${route}?v=${imageId}`, null)).status, 404, 'с познат imageId пак 404')
  t.assertEqual((await call('GET', `${PUBLIC}/images/discount/${imageId}`, null)).status, 404, 'imageId вместо campaignId: 404')
  t.assertEqual((await call('GET', `${PUBLIC}/images/offer/${campaignId}`, 'admin1')).status, 404, 'грешен вид: 404')
  t.assertEqual((await call('GET', `${PUBLIC}/images/discount/not-a-uuid`, 'admin1')).status, 404, 'невалиден идентификатор')
  t.assertEqual((await call('GET', `${PUBLIC}/uploads/${imageId}`, null)).status, 404, 'няма файлов път')

  const admin = await call('GET', route, 'admin1')
  t.assertEqual(admin.status, 200, 'admin: 200')
  t.assertEqual(admin.headers.get('content-type'), 'image/webp', 'content-type')
  t.assertEqual(admin.headers.get('x-content-type-options'), 'nosniff', 'nosniff')
  t.assertEqual(admin.headers.get('cache-control'), 'private, no-cache', 'без споделен кеш')
  t.assertEqual((await sharp(admin.bytes).metadata()).format, 'webp', 'истинско WebP съдържание')
  t.assertEqual((await call('POST', route, 'admin1', {})).status, 405, 'само GET')

  // Изключен флаг → недостъпно дори за admin.
  enabled = false
  t.assertEqual((await call('GET', route, 'admin1')).status, 404, 'изключен флаг: 404 и за admin')
  enabled = true
})

await t.check('публично изображение: достъпно докато кампанията е активна; ETag/304; след спиране → 404', async () => {
  const campaignId = await createDraftDiscount('публична картинка')
  await call('PUT', `${ADMIN}/discounts/${campaignId}/image`, 'admin1', { imageDataUrl: await pngWithAlpha() })
  const route = `${PUBLIC}/images/discount/${campaignId}`
  t.assertEqual((await call('GET', route, null)).status, 404, 'чернова: 404')
  t.assertEqual((await call('POST', `${ADMIN}/discounts/${campaignId}/activate`, 'admin1', { confirm: true })).status, 200, 'активиране')

  const anonymous = await call('GET', route, null)
  t.assertEqual(anonymous.status, 200, 'активна: 200 за анонимен')
  const etag = anonymous.headers.get('etag')
  t.assert(etag !== null && etag.length > 2, 'ETag')
  const revalidated = await call('GET', route, null, undefined, { 'if-none-match': etag! })
  t.assertEqual([revalidated.status, revalidated.bytes.length], [304, 0], '304 без тяло')
  const stale = await call('GET', route, null, undefined, { 'if-none-match': '"other"' })
  t.assertEqual(stale.status, 200, 'грешен ETag → пълен отговор')

  t.assertEqual((await call('POST', `${ADMIN}/discounts/${campaignId}/stop`, 'admin1', {})).status, 200, 'прекратяване')
  t.assertEqual((await call('GET', route, null)).status, 404, 'прекратена: 404 за анонимен')
  t.assertEqual((await call('GET', route, 'player')).status, 404, 'прекратена: 404 за играч')
  t.assertEqual((await call('GET', route, 'admin1')).status, 200, 'прекратена: admin вижда архива')
})

// ═══ Публично представяне на намалението ═══

await t.check('публично намаление: цени от ядрото; без вътрешни полета; не излиза чернова', async () => {
  const campaignId = await createDraftDiscount('публична', { globalPercent: 20, products: [{ category: 'coins', productId: 'coin-b', fixedPriceCents: 500 }] })
  const before = await call('GET', PUBLIC, 'player')
  t.assertEqual(before.json?.discount, null, 'чернова не е публична')
  await call('POST', `${ADMIN}/discounts/${campaignId}/activate`, 'admin1', { confirm: true })
  const reply = await call('GET', PUBLIC, 'player')
  const discount = reply.json!.discount
  t.assertEqual(discount.campaignId, campaignId, 'активна')
  t.assertEqual(discount.isPreview, false, 'не е преглед')
  const price = (id: string) => discount.items.find((i: { productId: string }) => i.productId === id)
  t.assertEqual([price('coin-a').salePriceCents, price('coin-b').salePriceCents, price('coin-b').regularPriceCents], [399, 500, 999], 'цени и приоритети (ръчна > обща)')
  // H1: историята на току-що създадената база не покрива 30 дни → без сравнителна цена и процент.
  t.assertEqual([price('coin-a').comparison, price('coin-b').comparison], [null, null], 'непълна история → без сравнение (само таксуваната цена)')
  t.assert(!('percent' in price('coin-a')), 'публичният изглед не носи процент на правило')
  const text = JSON.stringify(reply.json)
  for (const leaked of ['createdByProfileId', 'rules', 'stats', 'duplicatedFromId', 'admin-1']) t.assert(!text.includes(leaked), `не изтича ${leaked}`)
  t.assertEqual((await call('GET', PUBLIC, null)).json?.discount?.campaignId, campaignId, 'виждат го и анонимни (витрина)')
  await call('POST', `${ADMIN}/discounts/${campaignId}/stop`, 'admin1', {})
  t.assertEqual((await call('GET', PUBLIC, 'player')).json?.discount, null, 'след спиране — няма')
})

// ═══ Преглед ═══

await t.check('преглед: изолиран по администратор; не излиза за играчи; не пише честота; не се кешира', async () => {
  const draftId = await createDraftDiscount('преглед', { globalPercent: 50 })
  await call('PUT', `${ADMIN}/discounts/${draftId}/image`, 'admin1', { imageDataUrl: await pngWithAlpha() })
  const offerId = await createDraftOffer('оферта за преглед')
  await call('PUT', `${ADMIN}/offers/${offerId}/image`, 'admin1', { imageDataUrl: await pngWithAlpha(200, 100) })

  t.assertEqual((await call('GET', PUBLIC, 'admin1')).json?.discount, null, 'без избор — няма преглед')
  const set = await call('PUT', `${ADMIN}/preview`, 'admin1', { discountCampaignId: draftId, offerIds: [offerId] })
  t.assertEqual([set.status, set.json?.preview], [200, { discountCampaignId: draftId, offerIds: [offerId] }], 'зададен преглед')

  const adminView = await call('GET', PUBLIC, 'admin1')
  t.assertEqual([adminView.json?.discount?.campaignId, adminView.json?.discount?.isPreview], [draftId, true], 'admin1 вижда прегледа')
  t.assertEqual(adminView.headers.get('cache-control'), 'no-store', 'не се кешира')
  const adminBanners = await call('GET', `${PUBLIC}/banner-offers`, 'admin1')
  t.assertEqual(adminBanners.json?.offers.map((o: { offerId: string; isPreview: boolean }) => [o.offerId, o.isPreview]), [[offerId, true]], 'admin1 вижда банера')

  for (const user of ['admin2', 'player', 'subadmin', null]) {
    const reply = await call('GET', PUBLIC, user)
    t.assertEqual(reply.json?.discount, null, `${user ?? 'анонимен'} не вижда прегледа`)
  }
  for (const user of ['admin2', 'player', 'subadmin']) {
    t.assertEqual((await call('GET', `${PUBLIC}/banner-offers`, user)).json?.offers, [], `${user} не вижда банера`)
  }
  t.assertEqual((await call('GET', `${ADMIN}/preview`, 'admin2')).json?.preview, { discountCampaignId: null, offerIds: [] }, 'admin2 няма преглед')

  // Изображенията на прегледа: само admin1 (както всеки admin за непубликувано).
  t.assertEqual((await call('GET', `${PUBLIC}/images/discount/${draftId}`, 'player')).status, 404, 'играч: 404')
  t.assertEqual((await call('GET', `${PUBLIC}/images/offer/${offerId}`, null)).status, 404, 'анонимен: 404')
  t.assertEqual((await call('GET', `${PUBLIC}/images/offer/${offerId}`, 'admin1')).status, 200, 'admin: 200')

  // Показването в преглед не пише честота.
  const shown = await call('POST', `${PUBLIC}/banner-offers/${offerId}/shown`, 'admin1', {})
  t.assertEqual(shown.status, 200, 'preview shown приет')
  t.assertEqual(store.getLastShownAt('admin-1', [offerId]).size, 0, 'без запис на честота за преглед')
  t.assertEqual((await call('POST', `${PUBLIC}/banner-offers/${offerId}/shown`, 'player', {})).status, 404, 'играч: чужда чернова → 404')

  // Невалидни избори.
  t.assertEqual((await call('PUT', `${ADMIN}/preview`, 'admin1', { discountCampaignId: 'няма', offerIds: [] })).status, 400, 'непозната кампания')
  t.assertEqual((await call('PUT', `${ADMIN}/preview`, 'admin1', { discountCampaignId: null, offerIds: Array.from({ length: 21 }, () => offerId) })).status, 400, 'над лимита')
  t.assertEqual((await call('PUT', `${ADMIN}/preview`, 'player', { discountCampaignId: draftId, offerIds: [] })).status, 403, 'играч не задава преглед')

  const cleared = await call('DELETE', `${ADMIN}/preview`, 'admin1')
  t.assertEqual(cleared.json?.preview, { discountCampaignId: null, offerIds: [] }, 'изчистен')
  t.assertEqual((await call('GET', PUBLIC, 'admin1')).json?.discount, null, 'след изчистване няма преглед')
})

await t.check('банери: публична оферта е видима за играч; „shown“ записва честота; покупката е възможна само за публично активна', async () => {
  const offerId = await createDraftOffer('публичен банер')
  await call('PUT', `${ADMIN}/offers/${offerId}/image`, 'admin1', { imageDataUrl: await pngWithAlpha(200, 100) })
  t.assertEqual((await call('GET', `${PUBLIC}/banner-offers`, 'player')).json?.offers, [], 'чернова не се вижда')
  t.assertEqual(service.assertOfferPurchasable(offerId), { ok: false, reason: 'not_active' }, 'чернова не се купува')
  t.assertEqual((await call('POST', `${ADMIN}/offers/${offerId}/activate`, 'admin1', { confirm: true })).status, 200, 'активиране')
  const list = await call('GET', `${PUBLIC}/banner-offers`, 'player')
  const offer = list.json!.offers[0]
  t.assertEqual([list.json!.offers.length, offer.offerId, offer.priceCents, offer.coinsAmount, offer.vipDays, offer.isPreview], [1, offerId, 999, 2_000_000, 7, false], 'публичен банер')
  t.assert(!JSON.stringify(list.json).includes('"name"'), 'без вътрешното име на офертата')
  t.assertEqual((await call('POST', `${PUBLIC}/banner-offers/${offerId}/shown`, 'player', {})).status, 200, 'shown')
  t.assertEqual(store.getLastShownAt('p-1', [offerId]).size, 1, 'честотата е записана за профила')
  t.assertEqual((await call('GET', `${PUBLIC}/banner-offers`, 'player')).json?.offers, [], 'веднъж дневно: вече е показан днес')
  t.assertEqual(service.assertOfferPurchasable(offerId).ok, true, 'активната се купува')
  t.assertEqual((await call('POST', `${ADMIN}/offers/${offerId}/stop`, 'admin1', {})).status, 200, 'прекратяване')
  t.assertEqual(service.assertOfferPurchasable(offerId), { ok: false, reason: 'not_active' }, 'прекратената не се купува')
})

await t.check('зает обработчик на изображения → 429 с ясно съобщение (нищо не се записва)', async () => {
  const busyHandler = createShopPromotionsHttpHandler({
    service,
    store,
    getSession: (req) => SESSIONS[String(req.headers['x-test-user'])] ?? null,
    readJsonBody: readBody,
    sendJson: (res: ServerResponse, status, payload, headers) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...(headers ?? {}) })
      res.end(JSON.stringify(payload))
    },
    getCatalog: () => TEST_CATALOG,
    processImage: async () => ({ ok: false, busy: true, message: 'Сървърът обработва други изображения в момента. Опитайте отново след малко.' }),
  })
  const busyServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!(await busyHandler(req, res, url.pathname, url))) { res.writeHead(404); res.end() }
  })
  await new Promise<void>((resolve) => busyServer.listen(0, '127.0.0.1', resolve))
  try {
    const campaignId = await createDraftDiscount('зает')
    const port = (busyServer.address() as AddressInfo).port
    const response = await fetch(`http://127.0.0.1:${port}${ADMIN}/discounts/${campaignId}/image`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'admin1' },
      body: JSON.stringify({ imageDataUrl: await pngWithAlpha() }),
    })
    const json = (await response.json()) as { reason?: string; message?: string }
    t.assertEqual([response.status, json.reason], [429, 'busy'], 'статус и причина')
    t.assert((json.message ?? '').includes('Опитайте отново'), 'ясно съобщение')
    t.assertEqual(store.getDiscountCampaign(campaignId)?.imageId, null, 'нищо не е записано')
  } finally {
    busyServer.close()
  }
})

await t.check('история на цените през API: потвърдена само при пълно покритие', async () => {
  const reply = await call('GET', `${ADMIN}/price-history?category=coins&productId=coin-a`, 'admin1')
  t.assertEqual(reply.status, 200, 'price-history')
  const lowest = reply.json!.lowestLast30Days as { confirmed: boolean; coverage: string }
  t.assertEqual(typeof lowest.confirmed, 'boolean', 'има булево поле confirmed')
  t.assertEqual(lowest.confirmed, lowest.coverage === 'full', 'confirmed = пълно покритие')
})

// ═══ Етап 3: авторитетен преглед на цените на кампания (само четене) ═══

await t.check('GET /discounts/:id/prices: права, 404, само за кампании, авторитетни цени, без странични ефекти', async () => {
  const campaignId = await createDraftDiscount('преглед на цени', {
    globalPercent: 10,
    products: [{ category: 'coins', productId: 'coin-a', fixedPriceCents: 250 }, { category: 'vip', productId: 'vip_30', excluded: true }],
  })
  const path = `${ADMIN}/discounts/${campaignId}/prices`
  t.assertEqual((await call('GET', path, null)).status, 401, 'без сесия')
  t.assertEqual((await call('GET', path, 'player')).status, 403, 'играч')
  t.assertEqual((await call('GET', path, 'subadmin')).status, 403, 'помощник')
  t.assertEqual((await call('GET', path, 'admin1', undefined)).status, 200, 'admin')
  t.assertEqual((await call('POST', path, 'admin1', {})).status, 405, 'само GET')
  t.assertEqual((await call('GET', `${ADMIN}/discounts/00000000-0000-0000-0000-000000000000/prices`, 'admin1')).status, 404, 'липсваща кампания')
  const offerId = await createDraftOffer('оферта без цени')
  t.assertEqual((await call('GET', `${ADMIN}/offers/${offerId}/prices`, 'admin1')).status, 404, 'оферта няма преглед на цени')

  const before = JSON.stringify(store.getDiscountCampaign(campaignId))
  const reply = await call('GET', path, 'admin1')
  t.assertEqual(reply.json?.ok, true, 'ok')
  t.assertEqual(reply.json?.errors, [], 'без грешки')
  const rows = reply.json?.prices as Array<Record<string, any>>
  t.assertEqual(rows.length, TEST_CATALOG.length, 'ред за всеки продукт от каталога')
  const byId = new Map(rows.map((row) => [`${row.category}/${row.productId}`, row]))
  t.assertEqual(byId.get('coins/coin-a')?.salePriceCents, 250, 'ръчната цена печели')
  t.assertEqual(byId.get('coins/coin-a')?.source, 'fixed', 'източник fixed')
  t.assertEqual(byId.get('coins/coin-b')?.salePriceCents, 899, 'общ процент 10% от 999 → 899 (закръглено от сървъра)')
  t.assertEqual(byId.get('vip/vip_30')?.discounted, false, 'изключеният не е намален')
  t.assertEqual(byId.get('vip/vip_30')?.salePriceCents, 789, 'изключеният остава на редовна цена')
  t.assertEqual(byId.get('coins/coin-a')?.title, 'Малък', 'заглавие от каталога')
  t.assertEqual(reply.json?.discountedCount, rows.filter((row) => row.discounted).length, 'броят съвпада')
  t.assert(Array.isArray(reply.json?.warnings), 'има списък с предупреждения')
  t.assertEqual(JSON.stringify(store.getDiscountCampaign(campaignId)), before, 'четенето не променя кампанията')

  // Чернова без правила: прегледът връща грешките, които биха блокирали активирането.
  const emptyId = await createDraftDiscount('празна', null)
  const empty = await call('GET', `${ADMIN}/discounts/${emptyId}/prices`, 'admin1')
  t.assertEqual(empty.status, 200, 'празна кампания → 200')
  t.assert((empty.json?.errors as string[]).length > 0, 'празна кампания → грешки за активиране')
})

// Последна: сървърът затваря връзката при твърде голямо тяло.
await t.check('твърде голямо тяло на заявката за изображение → 400 и нищо не се записва', async () => {
  const campaignId = await createDraftDiscount('голямо тяло')
  // Сървърът отговаря 400 и може да затвори връзката, докато клиентът още качва:
  // и двата изхода (400 или прекъсната връзка) значат „отхвърлено“.
  let outcome: number | 'connection-closed'
  try {
    outcome = (await call('PUT', `${ADMIN}/discounts/${campaignId}/image`, 'admin1', { imageDataUrl: `data:image/png;base64,${'A'.repeat(8_000_000)}` }, { Connection: 'close' })).status
  } catch {
    outcome = 'connection-closed'
  }
  t.assert(outcome === 400 || outcome === 'connection-closed', `над лимита на тялото: ${String(outcome)}`)
  t.assertEqual(store.getDiscountCampaign(campaignId)?.imageId, null, 'без запис')
})

server.close()
service.dispose()
store.close()
raw.close()
await cleanup()
t.finish()
