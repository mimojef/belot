// Генерира Android launcher иконите и splash иконата от СЪЩЕСТВУВАЩАТА PWA икона.
//
// Без нов дизайн: единственият вход е public/icons/pwa-512x512.png (байт по
// байт същият файл като pwa-maskable-512x512.png). Оригиналните PWA файлове
// само се четат — никога не се променят.
//
// Какво се прави с изображението:
//   * кръгла изрезка около пиката (без рамката и черните ъгли на PWA иконата),
//     с мек преход към прозрачно — за да няма шев върху плътния фон;
//   * adaptive foreground (108dp платно, пиката ≈54dp — вътре в safe зоната 66dp);
//   * legacy ic_launcher / ic_launcher_round — същата композиция върху плътния фон;
//   * splash_icon (288dp платно за Android 12+ и за layer-list splash преди 12).
//
// Пускане:  node mobile/tools/generate-android-assets.mjs
// Изисква `sharp` — ползва се инсталацията от server/node_modules (npm ci в server/).

import { createRequire } from 'node:module'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const sharp = require('../../server/node_modules/sharp')

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const SOURCE_ICON = join(repoRoot, 'public', 'icons', 'pwa-512x512.png')
const RES_DIR = join(repoRoot, 'mobile', 'android', 'app', 'src', 'main', 'res')

// ── Измерено върху pwa-512x512.png ───────────────────────────────────────────
// Златото (пиката) заема x 90–422, y 50–440 (височина 390 px); вътрешният фон
// на иконата е ≈ #0C0C07, извън рамката ъглите са чисто черни.
const BACKGROUND_HEX = '#0C0C07'
const BACKGROUND_RGB = { r: 0x0c, g: 0x0c, b: 0x07 }
const SPADE_HEIGHT_PX = 390
// Квадратна изрезка, центрирана върху пиката, изцяло вътре в рамката.
const CROP = { left: 40, top: 32, size: 432 }
// Мек преход: пълна непрозрачност до 200/216 от радиуса (върхът на пиката е на ~198 px).
const FADE_START = 200 / 216

// ── Размери ──────────────────────────────────────────────────────────────────
const ADAPTIVE_DP = 108
const ADAPTIVE_SPADE_DP = 54
const ADAPTIVE_VISIBLE_DP = 72
const SPLASH_CANVAS_DP = 288
const SPLASH_SPADE_DP = 132
const SPLASH_DENSITY = 3 // drawable-xxhdpi

const DENSITIES = [
  { name: 'mdpi', scale: 1 },
  { name: 'hdpi', scale: 1.5 },
  { name: 'xhdpi', scale: 2 },
  { name: 'xxhdpi', scale: 3 },
  { name: 'xxxhdpi', scale: 4 },
]

function smoothstep(t) {
  const c = Math.min(1, Math.max(0, t))
  return c * c * (3 - 2 * c)
}

/** Кръгла изрезка от иконата с мек преход; diameter = страната на резултата в px. */
async function roundArtwork(diameter) {
  const { data, info } = await sharp(SOURCE_ICON)
    .extract({ left: CROP.left, top: CROP.top, width: CROP.size, height: CROP.size })
    .resize(diameter, diameter, { kernel: 'lanczos3' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const radius = diameter / 2
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const d = Math.hypot(x + 0.5 - radius, y + 0.5 - radius) / radius
      const a = d <= FADE_START ? 1 : 1 - smoothstep((d - FADE_START) / (1 - FADE_START))
      data[(y * info.width + x) * 4 + 3] = Math.round(255 * a)
    }
  }
  return sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer()
}

/** Диаметър на изрезката в px, така че пиката да е spadeDp висока при pxPerDp. */
function artworkDiameter(spadeDp, pxPerDp) {
  return Math.round((CROP.size * spadeDp * pxPerDp) / SPADE_HEIGHT_PX)
}

async function transparentCanvasWith(art, canvasPx) {
  return sharp({ create: { width: canvasPx, height: canvasPx, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: art, gravity: 'center' }])
    .png()
    .toBuffer()
}

async function adaptiveForeground(scale) {
  const canvas = Math.round(ADAPTIVE_DP * scale)
  return transparentCanvasWith(await roundArtwork(artworkDiameter(ADAPTIVE_SPADE_DP, scale)), canvas)
}

/** Legacy иконата = видимата част (72dp) на adaptive композицията върху плътния фон, с маска. */
async function legacyIcon(targetPx, shape) {
  const k = 10
  const art = await roundArtwork(artworkDiameter(ADAPTIVE_SPADE_DP, k))
  const full = await sharp({ create: { width: ADAPTIVE_DP * k, height: ADAPTIVE_DP * k, channels: 4, background: { ...BACKGROUND_RGB, alpha: 1 } } })
    .composite([{ input: art, gravity: 'center' }])
    .png()
    .toBuffer()
  const inset = ((ADAPTIVE_DP - ADAPTIVE_VISIBLE_DP) / 2) * k
  const visible = await sharp(full)
    .extract({ left: inset, top: inset, width: ADAPTIVE_VISIBLE_DP * k, height: ADAPTIVE_VISIBLE_DP * k })
    .resize(targetPx, targetPx, { kernel: 'lanczos3' })
    .png()
    .toBuffer()
  const r = shape === 'round' ? targetPx / 2 : targetPx * 0.19
  const mask = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${targetPx}" height="${targetPx}"><rect width="${targetPx}" height="${targetPx}" rx="${r}" ry="${r}" fill="#fff"/></svg>`,
  )
  return sharp(visible).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer()
}

async function splashIcon() {
  const canvas = SPLASH_CANVAS_DP * SPLASH_DENSITY
  return transparentCanvasWith(await roundArtwork(artworkDiameter(SPLASH_SPADE_DP, SPLASH_DENSITY)), canvas)
}

async function emit(relativePath, buffer) {
  const target = join(RES_DIR, relativePath)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, buffer)
  const meta = await sharp(buffer).metadata()
  console.log(`  ${relativePath}  ${meta.width}x${meta.height}  ${buffer.length} B`)
}

console.log(`Източник (само четене): ${SOURCE_ICON}`)
console.log(`Фон на adaptive иконата: ${BACKGROUND_HEX}`)
const legacyPx = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 }
for (const { name, scale } of DENSITIES) {
  await emit(`mipmap-${name}/ic_launcher_foreground.png`, await adaptiveForeground(scale))
  await emit(`mipmap-${name}/ic_launcher.png`, await legacyIcon(legacyPx[name], 'square'))
  await emit(`mipmap-${name}/ic_launcher_round.png`, await legacyIcon(legacyPx[name], 'round'))
}
await emit('drawable-xxhdpi/splash_icon.png', await splashIcon())
console.log('Готово.')
