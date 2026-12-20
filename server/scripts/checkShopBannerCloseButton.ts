/**
 * checkShopBannerCloseButton.ts
 *
 * Банер офертата („Празнични оферти“): бутонът за затваряне (✕) трябва да е ИЗЦЯЛО видим, на поне 10 px от
 * всеки край на екрана и достатъчно голям за пръст — при 320/360/390/430 px ширина (мобилно, височина 642),
 * при няколко пропорции на изображението. Десктопът е непроменен (бутонът излиза 14 px извън ъгъла).
 * Размерът и позицията на самия банер не се променят.
 *
 * Реален Chromium (Playwright). Само клиентска разметка; без сървър и без мрежа.
 *   node node_modules/tsx/dist/cli.mjs scripts/checkShopBannerCloseButton.ts
 *   --print  → само печата измерванията.
 */
import { chromium } from 'playwright'
import { renderShopBannerOfferPopup } from '../../src/app/lobby/renderShopBannerOfferPopup.js'
import type { ShopBannerOffer } from '../../src/app/network/createGameServerClient.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerCloseButton')
const printOnly = process.argv.includes('--print')

function svgImage(width: number, height: number): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#2a6"/></svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

const baseOffer = (imageUrl: string): ShopBannerOffer => ({
  offerId: 'o1',
  imageUrl,
  coinsAmount: 500000,
  vipDays: 7,
  priceCents: 999,
  currency: 'EUR',
  isPreview: false,
} as unknown as ShopBannerOffer)

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number }
type Measure = { close: Rect; banner: Rect; viewport: { w: number; h: number }; scrollW: number }

const images: Array<[string, number, number]> = [['широк 1200x630', 1200, 630], ['квадрат 800x800', 800, 800], ['висок 600x900', 600, 900], ['малък 300x200', 300, 200]]
const viewports: Array<[number, number]> = [[320, 642], [360, 642], [390, 642], [430, 642], [320, 568], [1280, 800]]

const browser = await chromium.launch({ headless: true })
try {
  for (const [label, iw, ih] of images) {
    for (const [w, h] of viewports) {
      const page = await browser.newPage({ viewport: { width: w, height: h } })
      const offer = baseOffer(svgImage(iw, ih))
      const html = renderShopBannerOfferPopup({ offerId: 'o1', phase: 'banner', busy: false, message: null, blocked: false }, [offer], false)
      await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0}</style></head><body>${html}</body></html>`)
      await page.waitForSelector('[data-banner-offer-image]')
      // Низови изрази: tsx инжектира __name в сериализираните функции и те се чупят в браузъра.
      await page.evaluate(`new Promise(function (resolve) {
        var img = document.querySelector('[data-banner-offer-image]');
        if (img.complete) resolve(); else img.addEventListener('load', function () { resolve(); });
      })`)
      const m = await page.evaluate(`(function () {
        function rect(el) { var r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; }
        return {
          close: rect(document.querySelector('[data-banner-offer-close]')),
          banner: rect(document.querySelector('[data-banner-offer-open]')),
          viewport: { w: window.innerWidth, h: window.innerHeight },
          scrollW: document.documentElement.scrollWidth
        };
      })()`) as Measure
      const f = (n: number): string => n.toFixed(1)
      const gapRight = m.viewport.w - m.close.right
      const gapTop = m.close.top
      const gapLeft = m.close.left
      const info = `${label} @${w}x${h}: ✕ gapR=${f(gapRight)} gapT=${f(gapTop)} gapL=${f(gapLeft)} size=${f(m.close.width)}x${f(m.close.height)} | банер ${f(m.banner.left)},${f(m.banner.top)} ${f(m.banner.width)}x${f(m.banner.height)} | scrollW=${m.scrollW}`
      if (printOnly) console.log(info)
      else {
        const mobile = w <= 430
        await t.check(`${label} @${w}x${h}: ✕ изцяло видим, ≥10 px от краищата, ≥36×36, без хоризонтален скрол${mobile ? '' : ', десктопът непроменен'}`, () => {
          t.assert(m.close.width >= 36 && m.close.height >= 36, `бутонът е ≥36×36 (${f(m.close.width)}×${f(m.close.height)})`)
          t.assert(gapRight >= 9.95 && gapTop >= 9.95 && gapLeft >= 9.95, `✕ на ≥10 px от краищата (R ${f(gapRight)}, T ${f(gapTop)}, L ${f(gapLeft)})`)
          t.assert(m.scrollW <= w, `без хоризонтален скрол (${m.scrollW})`)
          if (!mobile) t.assert(Math.abs(m.close.right - (m.banner.right + 14)) < 1.5, 'десктопът е непроменен (✕ 14 px извън ъгъла)')
        })
      }
      await page.close()
    }
  }
} finally {
  await browser.close()
}
if (!printOnly) t.finish()
