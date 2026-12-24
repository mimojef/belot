import sharp from 'sharp'
import { processImageAttachmentToWebp } from '../uploads/imageAttachments.js'

// Обработка на изображенията за „Празнични оферти“ (картинка на намаленията и
// банер оферти).
//
//   * Само PNG и WebP — проверява се ДЕЙСТВИТЕЛНИЯТ формат (магически байтове
//     + sharp metadata), не разширението и не декларираният MIME тип.
//   * Само статично изображение (анимиран WebP/APNG се отхвърля).
//   * Лимити: входен размер, размер на страна и общ брой пиксели
//     (decompression-bomb защита) преди каквото и да е декодиране на пиксели.
//   * Изходът е WebP със запазена прозрачност (alphaQuality 100),
//     пропорциите се запазват (fit:'inside', без уголемяване).
//   * sharp работи в libuv thread pool — не блокира event loop-а на игрите.
//
// Модулът НЕ записва нищо: връща буфер, който store-ът пази в
// shop_promotion_images (BLOB). Няма файл в публична директория.

export type PromotionImageKind = 'discount' | 'banner'

export const MAX_PROMOTION_IMAGE_INPUT_BYTES = 5_000_000
// base64 раздува с 4/3; плюс префикса "data:image/webp;base64,".
export const MAX_PROMOTION_IMAGE_JSON_BYTES = 7_500_000
export const MAX_PROMOTION_IMAGE_OUTPUT_BYTES = 2_000_000
export const MAX_PROMOTION_IMAGE_SOURCE_SIDE_PX = 4096
export const MAX_PROMOTION_IMAGE_SOURCE_PIXELS = 16_000_000
export const MIN_PROMOTION_IMAGE_SIDE_PX = 16

/** Максимална страна на изхода (квадратна кутия, пропорциите се запазват). */
export const PROMOTION_IMAGE_DIMENSION_PX: Record<PromotionImageKind, number> = {
  discount: 512,
  banner: 1600,
}

const OUTPUT_QUALITY_STEPS = [95, 85, 75] as const

export type ProcessedPromotionImage = {
  content: Buffer
  width: number
  height: number
}

export type PromotionImageResult =
  | { ok: true; image: ProcessedPromotionImage }
  | { ok: false; message: string; /** true = сървърът е зает с други обработки; опитайте по-късно. */ busy?: true }

// ─── Ограничаване на обработката ───
// Кодирането е в libuv thread pool-а на sharp (не блокира event loop-а на
// играта), но три последователни кодирания на 16 Mpx изображение са тежка CPU
// работа. Допуска се ЕДНА едновременна обработка и най-много 3 чакащи —
// администраторски поток не бива да може да изяде CPU-то на игровия процес.
const MAX_CONCURRENT_PROCESSING = 1
const MAX_QUEUED_PROCESSING = 3
let processingActive = 0
const processingQueue: Array<() => void> = []

function releaseProcessingSlot(): void {
  const next = processingQueue.shift()
  if (next !== undefined) {
    next() // слотът се предава директно на следващия чакащ
    return
  }
  processingActive -= 1
}

async function acquireProcessingSlot(): Promise<boolean> {
  if (processingActive < MAX_CONCURRENT_PROCESSING) {
    processingActive += 1
    return true
  }
  if (processingQueue.length >= MAX_QUEUED_PROCESSING) return false
  await new Promise<void>((resolve) => processingQueue.push(resolve))
  return true
}

/** За тестове: колко обработки текат / чакат в момента. */
export function getPromotionImageProcessingLoad(): { active: number; queued: number } {
  return { active: processingActive, queued: processingQueue.length }
}

const DATA_URL_PATTERN = /^data:image\/(png|webp);base64,([A-Za-z0-9+/]+={0,2})$/i
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function sniffImageFormat(buffer: Buffer): 'png' | 'webp' | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png'
  if (
    buffer.length >= 12
    && buffer.toString('ascii', 0, 4) === 'RIFF'
    && buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp'
  }
  return null
}

const INVALID_IMAGE_MESSAGE =
  `Поддържат се само PNG и WebP (статични) до ${Math.round(MAX_PROMOTION_IMAGE_INPUT_BYTES / 1_000_000)} MB и до ${MAX_PROMOTION_IMAGE_SOURCE_SIDE_PX}×${MAX_PROMOTION_IMAGE_SOURCE_SIDE_PX} px.`

export async function processPromotionImageDataUrl(
  dataUrl: unknown,
  kind: PromotionImageKind,
): Promise<PromotionImageResult> {
  // Очевидно невалидният вход се отхвърля преди слота (евтино, без опашка).
  if (typeof dataUrl !== 'string' || dataUrl.length === 0 || dataUrl.length > MAX_PROMOTION_IMAGE_JSON_BYTES) {
    return { ok: false, message: INVALID_IMAGE_MESSAGE }
  }
  if (!(await acquireProcessingSlot())) {
    return { ok: false, busy: true, message: 'Сървърът обработва други изображения в момента. Опитайте отново след малко.' }
  }
  try {
    return await processPromotionImageInSlot(dataUrl, kind)
  } finally {
    releaseProcessingSlot()
  }
}

async function processPromotionImageInSlot(
  dataUrl: string,
  kind: PromotionImageKind,
): Promise<PromotionImageResult> {
  if (typeof dataUrl !== 'string' || dataUrl.length === 0) {
    return { ok: false, message: INVALID_IMAGE_MESSAGE }
  }
  // Ранна горна граница преди regex/декодиране на огромен низ.
  if (dataUrl.length > MAX_PROMOTION_IMAGE_JSON_BYTES) {
    return { ok: false, message: INVALID_IMAGE_MESSAGE }
  }

  const match = DATA_URL_PATTERN.exec(dataUrl.trim())
  if (match === null) {
    return { ok: false, message: INVALID_IMAGE_MESSAGE }
  }

  const declared = (match[1] as string).toLowerCase()
  const buffer = Buffer.from(match[2] as string, 'base64')
  if (buffer.length === 0 || buffer.length > MAX_PROMOTION_IMAGE_INPUT_BYTES) {
    return { ok: false, message: INVALID_IMAGE_MESSAGE }
  }

  // Действителният формат трябва да съвпада и с декларирания.
  const sniffed = sniffImageFormat(buffer)
  if (sniffed === null || sniffed !== declared) {
    return { ok: false, message: INVALID_IMAGE_MESSAGE }
  }

  const metadata = await sharp(buffer, { limitInputPixels: MAX_PROMOTION_IMAGE_SOURCE_PIXELS })
    .metadata()
    .catch(() => null)
  if (metadata === null || (metadata.format !== 'png' && metadata.format !== 'webp')) {
    return { ok: false, message: INVALID_IMAGE_MESSAGE }
  }

  const width = metadata.width ?? 0
  const height = metadata.height ?? 0
  if (
    width < MIN_PROMOTION_IMAGE_SIDE_PX
    || height < MIN_PROMOTION_IMAGE_SIDE_PX
    || width > MAX_PROMOTION_IMAGE_SOURCE_SIDE_PX
    || height > MAX_PROMOTION_IMAGE_SOURCE_SIDE_PX
    || width * height > MAX_PROMOTION_IMAGE_SOURCE_PIXELS
  ) {
    return { ok: false, message: INVALID_IMAGE_MESSAGE }
  }

  // Анимирано изображение (повече от една страница/кадър) не е допустимо.
  if ((metadata.pages ?? 1) > 1) {
    return { ok: false, message: 'Анимирани изображения не се поддържат — качете статично PNG или WebP.' }
  }

  const dimensionPx = PROMOTION_IMAGE_DIMENSION_PX[kind]

  for (const quality of OUTPUT_QUALITY_STEPS) {
    const processed = await processImageAttachmentToWebp(buffer, {
      enforceSourcePixelLimit: true,
      dimensionPx,
      quality,
      alphaQuality: 100,
      smartSubsample: true,
      effort: 4,
    }).catch(() => null)

    if (processed === null) {
      return { ok: false, message: 'Изображението не може да бъде обработено.' }
    }

    // Прозрачността трябва да оцелее обработката.
    if (metadata.hasAlpha === true) {
      const outputMetadata = await sharp(processed.buffer).metadata().catch(() => null)
      if (outputMetadata === null || outputMetadata.hasAlpha !== true) {
        return { ok: false, message: 'Изображението не може да бъде обработено със запазена прозрачност.' }
      }
    }

    if (processed.buffer.length <= MAX_PROMOTION_IMAGE_OUTPUT_BYTES) {
      return {
        ok: true,
        image: { content: processed.buffer, width: processed.width, height: processed.height },
      }
    }
  }

  return {
    ok: false,
    message: 'Изображението е твърде сложно — след оптимизация остава над допустимия размер. Опростете го или го намалете.',
  }
}
