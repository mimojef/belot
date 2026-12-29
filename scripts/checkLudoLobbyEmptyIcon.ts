/**
 * checkLudoLobbyEmptyIcon — иконата при празен списък с маси в „Не се сърди човече“ (чист статичен преглед, без браузър и без мрежа).
 *
 *   [1] Файлът: WebP 256×256 с алфа канал (VP8X флаг + ALPH част), оптимизиран; артуъркът е центриран и в рамките на платното
 *   [2] Размерът и мястото: същият <img> като при „Свара“ (64×64 светъл мобилен, 80×80 тъмен/десктоп) в контейнер с еднакви отстъпи/разстояние
 *   [3] Без други визуални промени: старата рисувана SVG икона е махната само от празното състояние; заглавната икона и контейнерите са непроменени
 *
 * Пускане (от корена): npm run check:ludo-lobby-empty-icon
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (...parts: string[]): Buffer => readFileSync(join(root, ...parts))
const source = (...parts: string[]): string => read(...parts).toString('utf8').replace(/\r\n/g, '\n')
let passed = 0
let failed = 0
function check(label: string, fn: () => void): void {
  try { fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}

const LUDO_CONTROLLER = ['src', 'app', 'games', 'ludo', 'createLudoLobbyController.ts']
const SVARA_CONTROLLER = ['src', 'app', 'games', 'svara', 'createSvaraLobbyController.ts']
const ICON_SRC = '/assets/lobby-mobile/icons/icon-private-tables-ludo-empty.webp'
const iconFile = ['public', ...ICON_SRC.split('/').filter(Boolean)]

/** Тялото на `renderEmptyState` (от дефиницията до първото затваряне на функцията на ниво 2). */
function emptyStateBody(file: string[]): string {
  const text = source(...file)
  const start = text.indexOf('  function renderEmptyState(text: string): string {')
  assert.notEqual(start, -1, `${file.join('/')}: renderEmptyState не е намерена`)
  return text.slice(start, text.indexOf('\n  }\n', start))
}

check('[1] файлът: WebP 256×256 с прозрачен фон, оптимизиран, като иконата на „Свара“', () => {
  const webp = read(...iconFile)
  assert.equal(webp.toString('ascii', 0, 4), 'RIFF')
  assert.equal(webp.toString('ascii', 8, 12), 'WEBP')
  assert.equal(webp.toString('ascii', 12, 16), 'VP8X', 'разширен WebP (с флагове)')
  assert.ok((webp[20]! & 0x10) !== 0, 'флагът „има алфа канал“ е вдигнат')
  assert.ok(webp.includes(Buffer.from('ALPH')), 'има ALPH част (прозрачният фон е запазен)')
  assert.equal(1 + webp.readUIntLE(24, 3), 256, 'ширина 256')
  assert.equal(1 + webp.readUIntLE(27, 3), 256, 'височина 256')
  assert.ok(webp.length <= 40 * 1024, `оптимизиран размер (${webp.length} B)`)
  const svaraIcon = read('public', 'assets', 'lobby-mobile', 'icons', 'icon-private-tables-svara.webp')
  assert.equal(1 + svaraIcon.readUIntLE(24, 3), 256)
  assert.equal(1 + svaraIcon.readUIntLE(27, 3), 256)
})

check('[2] размерът и мястото: същият <img> и контейнер като при „Свара“ (64×64 светъл мобилен, 80×80 тъмен/десктоп)', () => {
  const ludo = emptyStateBody(LUDO_CONTROLLER)
  const svara = emptyStateBody(SVARA_CONTROLLER)
  const imgs = (text: string, srcExpr: string): string[] => (text.match(/<img [^>]*>/g) ?? []).map((tag) => tag.replace(srcExpr, '<SRC>'))
  const ludoImgs = imgs(ludo, '${EMPTY_LIST_ICON_URL}')
  const svaraImgs = imgs(svara, '${LIGHT_EMPTY_ICON_URL}')
  assert.equal(ludoImgs.length, 2, 'две изображения: светъл и тъмен изглед')
  assert.deepEqual(ludoImgs, svaraImgs, 'същите width/height/decoding/style като при „Свара“')
  assert.ok(ludoImgs[0]!.includes('width="64" height="64"') && ludoImgs[0]!.includes('width:64px;height:64px;display:block;object-fit:contain;opacity:.9;'), 'светъл мобилен: 64×64')
  assert.ok(ludoImgs[1]!.includes('width="80" height="80"') && ludoImgs[1]!.includes('width:80px;height:80px;display:block;object-fit:contain;'), 'тъмен/десктоп: 80×80')
  assert.ok(source(...LUDO_CONTROLLER).includes(`const EMPTY_LIST_ICON_URL = '${ICON_SRC}'`), 'константата сочи към новия файл')
  for (const layout of [
    'padding:28px 16px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:12px;', // светъл мобилен контейнер
    'padding:clamp(28px,5vw,44px) 20px;', // тъмен контейнер: отстъп
    'display:flex;flex-direction:column;align-items:center;text-align:center;gap:14px;', // тъмен контейнер: подредба
    'font-size:15px;font-weight:700;color:#667085;line-height:1.45;', // светъл текст
    'font-size:17px;font-weight:800;color:#fff;', // тъмен текст
  ]) {
    assert.ok(ludo.includes(layout) && svara.includes(layout), `еднакво като при „Свара“: ${layout}`)
  }
})

check('[3] без други визуални промени: рисуваната иконка е махната само от празното състояние', () => {
  const ludo = emptyStateBody(LUDO_CONTROLLER)
  assert.equal(ludo.includes('<svg'), false, 'старата рисувана икона (зарове/кръгове) вече не е при празния списък')
  assert.equal(ludo.includes('dieFill') || ludo.includes('dieStroke'), false, 'няма останали цветове на старата икона')
  const controller = source(...LUDO_CONTROLLER)
  assert.ok(controller.includes("const LIGHT_TITLE_ICON_URL = '/assets/lobby-mobile/icons/icon-private-tables-ludo.webp'"), 'заглавната икона е непроменена (същият файл)')
  assert.equal((controller.match(/renderEmptyState\(/g) ?? []).length, 4, 'една дефиниция и три извиквания (чакащи / играещи / приключили)')
})

console.log(`\nLudo lobby empty icon (checkLudoLobbyEmptyIcon): ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
