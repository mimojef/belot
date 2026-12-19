/**
 * devicePreviewServer.ts — Е3 (net-recovery): ЛОКАЛЕН, НАПЪЛНО ИЗОЛИРАН сървър за ръчни проверки на реални устройства
 * (docs/net-recovery/DEVICE-CHECKLIST.md) БЕЗ production deploy.
 *
 * Изолация (по конструкция на тестовата инфраструктура, не по уговорка):
 *  • нов backend процес от СОБСТВЕНО копие на `server/src`, `server/dist` и миграциите на подадения корен (`--root`), празна SQLite база във временна
 *    директория — никога production базата; средата на процеса е САМО allowlist (виж `backendTestEnv`): без Stripe/SMTP/LiveKit/други секрети;
 *  • клиентът е build-ът на подадения корен (за G1: worktree на commit `1ae1c2b2`, билднат БЕЗ `.env` — без analytics идентификатори и без публични ключове);
 *  • два тестови акаунта с ФИКСИРАНИ данни (`test1@pika.bg`, `test2@pika.bg`; парола `1234`, а ако валидаторът не я допуска — `Test1234!`), роля `pika_team`
 *    (лоби чатът е само за екипа) и играчески баланс. Базата е нова при всяко пускане — „постоянни“ са данните за вход, не базата;
 *  • регистрацията е затворена (`403`) след създаването на акаунтите; плащания няма как да минат (няма Stripe ключове);
 *  • и gateway-ят, и backend процесът слушат САМО на 127.0.0.1 (backend: `loopbackOnly` в тестовата инфраструктура — приложният код не е променян); отвън се стига единствено през tunnel → gateway с токен.
 *
 * Достъп през публичен tunnel (Cloudflare quick tunnel): всяка заявка и WebSocket upgrade изискват таен токен — първото отваряне с `/?k=<токен>`
 * слага HttpOnly бисквитка и препраща към адреса без токена; всичко без токен/бисквитка → `404` без съдържание; след 30 неуспешни опита/мин от един
 * клиент → `429`. Токенът е нов при всяко пускане. Сървърът сам спира след `--ttl-min` (по подразбиране 90, най-много 240); при спиране се чисти изолираната среда.
 *
 * Tunnel и QR (без външни услуги): ако `cloudflared` е инсталиран, сървърът сам го стартира, чете адреса му и ИЗЧЕРТАВА QR код за пълния адрес С токена
 * (вграден генератор, без зависимости; адресът не напуска машината). Ако `cloudflared` липсва или е пуснат ръчно — постави адреса на tunnel-а в този прозорец
 * (`https://…trycloudflare.com`) и Enter.
 *
 * Пуска се:  node server/node_modules/tsx/dist/cli.mjs scripts/devicePreviewServer.ts --root=<корен с `dist` и `server/dist`> [--ttl-min=90] [--no-tunnel] [--flags='{"ludoCtx":100}']
 * Само QR:   node server/node_modules/tsx/dist/cli.mjs scripts/devicePreviewServer.ts --qr="<текст или адрес>" [--qr-svg=qr.svg]      (печата QR — и SVG файл за браузър, ако терминалът не го показва добре — и излиза)
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createIsolatedSvaraRoot, startIsolatedSvaraBackend, startSvaraGateway } from './svaraRealIntegrationHarness'

// ═══ QR код — вграден генератор (режим „байтове“, корекция M, версии 1–10 = до 213 байта); без зависимости ═══════════════════
// Подредбата, маските и таблиците следват спецификацията ISO/IEC 18004 (като известните реализации с отворен код); проверява се със `--qr-selftest`.
const QR_ECC_M_PER_BLOCK = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26]
const QR_ECC_M_BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5]
const QR_MAX_VERSION = 10

function qrRawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64
  if (version >= 2) {
    const alignments = Math.floor(version / 7) + 2
    result -= (25 * alignments - 10) * alignments - 55
    if (version >= 7) result -= 36
  }
  return result
}
const qrDataCodewords = (version: number): number => Math.floor(qrRawDataModules(version) / 8) - QR_ECC_M_PER_BLOCK[version]! * QR_ECC_M_BLOCKS[version]!

function gfMultiply(x: number, y: number): number {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11D)
    z ^= ((y >>> i) & 1) * x
  }
  return z
}
function rsDivisor(degree: number): number[] {
  const result: number[] = new Array<number>(degree - 1).fill(0)
  result.push(1)
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMultiply(result[j]!, root)
      if (j + 1 < result.length) result[j] = result[j]! ^ result[j + 1]!
    }
    root = gfMultiply(root, 0x02)
  }
  return result
}
function rsRemainder(data: number[], divisor: number[]): number[] {
  const result = divisor.map(() => 0)
  for (const byte of data) {
    const factor = byte ^ result.shift()!
    result.push(0)
    divisor.forEach((coefficient, i) => { result[i] = result[i]! ^ gfMultiply(coefficient, factor) })
  }
  return result
}

function qrInterleave(data: number[], version: number): number[] {
  const blocksCount = QR_ECC_M_BLOCKS[version]!, eccLength = QR_ECC_M_PER_BLOCK[version]!
  const rawCodewords = Math.floor(qrRawDataModules(version) / 8)
  const shortBlocks = blocksCount - (rawCodewords % blocksCount)
  const shortLength = Math.floor(rawCodewords / blocksCount)
  const divisor = rsDivisor(eccLength)
  const blocks: number[][] = []
  for (let i = 0, k = 0; i < blocksCount; i++) {
    const chunk = data.slice(k, k + shortLength - eccLength + (i < shortBlocks ? 0 : 1))
    k += chunk.length
    const ecc = rsRemainder(chunk, divisor)
    if (i < shortBlocks) chunk.push(0)
    blocks.push(chunk.concat(ecc))
  }
  const result: number[] = []
  for (let i = 0; i < blocks[0]!.length; i++) {
    blocks.forEach((block, j) => { if (i !== shortLength - eccLength || j >= shortBlocks) result.push(block[i]!) })
  }
  return result
}

/** 15-битова информация за формата: корекция (L=1, M=0) и маска. */
function qrFormatBits(eccBits: number, mask: number): number {
  const data = (eccBits << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  return ((data << 10) | rem) ^ 0x5412
}
/** 18-битова информация за версията (версии ≥ 7). */
function qrVersionBits(version: number): number {
  let rem = version
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25)
  return (version << 12) | rem
}
function qrAlignmentPositions(version: number): number[] {
  if (version === 1) return []
  const count = Math.floor(version / 7) + 2
  const size = version * 4 + 17
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2
  const result = [6]
  for (let position = size - 7; result.length < count; position -= step) result.splice(1, 0, position)
  return result
}

type QrCode = { modules: boolean[][]; isFunction: boolean[][]; version: number; mask: number }

function qrEncode(text: string): QrCode {
  const bytes = Array.from(Buffer.from(text, 'utf8'))
  let version = 1
  while (version <= QR_MAX_VERSION && 4 + (version < 10 ? 8 : 16) + bytes.length * 8 > qrDataCodewords(version) * 8) version += 1
  if (version > QR_MAX_VERSION) throw new Error(`Текстът е твърде дълъг за вградения QR генератор (${bytes.length} байта; най-много 213).`)
  const capacityBits = qrDataCodewords(version) * 8
  const bits: number[] = []
  const push = (value: number, length: number): void => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1) }
  push(0b0100, 4)
  push(bytes.length, version < 10 ? 8 : 16)
  for (const byte of bytes) push(byte, 8)
  push(0, Math.min(4, capacityBits - bits.length))
  push(0, (8 - (bits.length % 8)) % 8)
  for (let pad = 0xEC; bits.length < capacityBits; pad ^= 0xEC ^ 0x11) push(pad, 8)
  const data: number[] = []
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2))
  const codewords = qrInterleave(data, version)

  const size = version * 4 + 17
  const modules: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const isFunction: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const setFunction = (x: number, y: number, dark: boolean): void => { modules[y]![x] = dark; isFunction[y]![x] = true }
  const bit = (value: number, i: number): boolean => ((value >>> i) & 1) !== 0

  const drawFormat = (mask: number): void => {
    const bitsValue = qrFormatBits(0, mask)
    for (let i = 0; i <= 5; i++) setFunction(8, i, bit(bitsValue, i))
    setFunction(8, 7, bit(bitsValue, 6))
    setFunction(8, 8, bit(bitsValue, 7))
    setFunction(7, 8, bit(bitsValue, 8))
    for (let i = 9; i < 15; i++) setFunction(14 - i, 8, bit(bitsValue, i))
    for (let i = 0; i < 8; i++) setFunction(size - 1 - i, 8, bit(bitsValue, i))
    for (let i = 8; i < 15; i++) setFunction(8, size - 15 + i, bit(bitsValue, i))
    setFunction(8, size - 8, true) // винаги тъмен модул
  }
  for (let i = 0; i < size; i++) { setFunction(6, i, i % 2 === 0); setFunction(i, 6, i % 2 === 0) }
  const finder = (cx: number, cy: number): void => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const distance = Math.max(Math.abs(dx), Math.abs(dy)), x = cx + dx, y = cy + dy
      if (x >= 0 && x < size && y >= 0 && y < size) setFunction(x, y, distance !== 2 && distance !== 4)
    }
  }
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4)
  const positions = qrAlignmentPositions(version)
  for (let i = 0; i < positions.length; i++) for (let j = 0; j < positions.length; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === positions.length - 1) || (i === positions.length - 1 && j === 0)) continue
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) setFunction(positions[i]! + dx, positions[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
  }
  drawFormat(0)
  if (version >= 7) {
    const versionBits = qrVersionBits(version)
    for (let i = 0; i < 18; i++) {
      const dark = bit(versionBits, i), a = size - 11 + (i % 3), b = Math.floor(i / 3)
      setFunction(a, b, dark); setFunction(b, a, dark)
    }
  }

  // Данните — зигзаг отдолу нагоре по двойки колони (колона 6 се прескача).
  let placed = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vertical = 0; vertical < size; vertical++) for (let j = 0; j < 2; j++) {
      const x = right - j, upward = ((right + 1) & 2) === 0, y = upward ? size - 1 - vertical : vertical
      if (!isFunction[y]![x]! && placed < codewords.length * 8) { modules[y]![x] = bit(codewords[placed >>> 3]!, 7 - (placed & 7)); placed += 1 }
    }
  }
  if (placed !== codewords.length * 8) throw new Error(`QR: поставени ${placed} бита вместо ${codewords.length * 8}`)

  const applyMask = (mask: number): void => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const invert = [(x + y) % 2 === 0, y % 2 === 0, x % 3 === 0, (x + y) % 3 === 0, (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
        ((x * y) % 2) + ((x * y) % 3) === 0, (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, ((((x + y) % 2) + ((x * y) % 3)) % 2) === 0][mask]!
      if (!isFunction[y]![x]! && invert) modules[y]![x] = !modules[y]![x]!
    }
  }
  const penalty = (): number => {
    let score = 0
    const lines: boolean[][] = []
    for (let i = 0; i < size; i++) { lines.push(modules[i]!.slice()); lines.push(modules.map((row) => row[i]!)) }
    for (const line of lines) {
      let run = 1
      for (let i = 1; i <= size; i++) {
        if (i < size && line[i] === line[i - 1]) run += 1
        else { if (run >= 5) score += run - 2; run = 1 }
      }
      const text = line.map((dark) => (dark ? '1' : '0')).join('')
      for (let i = 0; i + 11 <= size; i++) { const part = text.slice(i, i + 11); if (part === '10111010000' || part === '00001011101') score += 40 }
    }
    for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) {
      const c = modules[y]![x]!
      if (c === modules[y]![x + 1] && c === modules[y + 1]![x] && c === modules[y + 1]![x + 1]) score += 3
    }
    let dark = 0
    for (const row of modules) for (const cell of row) if (cell) dark += 1
    return score + (Math.ceil(Math.abs(dark * 20 - size * size * 10) / (size * size)) - 1) * 10
  }
  let bestMask = 0, bestScore = Infinity
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask); drawFormat(mask)
    const score = penalty()
    if (score < bestScore) { bestScore = score; bestMask = mask }
    applyMask(mask) // връщане
  }
  applyMask(bestMask); drawFormat(bestMask)
  return { modules, isFunction, version, mask: bestMask }
}

/** Печата QR с половинки блокове и ЯВНИ цветове (черно на бяло) — чете се и на тъмна тема. 1 символ = 1 модул по ширина; 2 реда модули = 1 ред текст. */
function qrToTerminal(modules: boolean[][]): string {
  const size = modules.length, quiet = 4
  const dark = (x: number, y: number): boolean => x >= 0 && y >= 0 && x < size && y < size && modules[y]![x]!
  const lines: string[] = []
  for (let y = -quiet; y < size + quiet; y += 2) {
    let line = ''
    for (let x = -quiet; x < size + quiet; x++) line += `\x1b[${dark(x, y) ? 30 : 97};${dark(x, y + 1) ? 40 : 107}m▀`
    lines.push(`${line}\x1b[0m`)
  }
  return lines.join('\n')
}

/** SVG (черно на бяло, с тиха зона) — за терминали без добър Unicode: отвори файла в браузър. */
function qrToSvg(modules: boolean[][]): string {
  const size = modules.length, quiet = 4, total = size + quiet * 2
  const cells: string[] = []
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (modules[y]![x]) cells.push(`M${x + quiet},${y + quiet}h1v1h-1z`)
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${cells.join('')}" fill="#000"/></svg>\n`
}

function qrSelfTest(): void {
  const assertEqual = (actual: unknown, expected: unknown, label: string): void => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`QR самопроверка „${label}“: ${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`)
  }
  // Известни вектори (ISO/IEC 18004 / публикувани примери).
  assertEqual(rsRemainder([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], rsDivisor(10)), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23], 'Reed–Solomon (1-M „HELLO WORLD“)')
  assertEqual(qrFormatBits(0, 0).toString(2).padStart(15, '0'), '101010000010010', 'формат M, маска 0')
  assertEqual(qrFormatBits(1, 0).toString(2).padStart(15, '0'), '111011111000100', 'формат L, маска 0')
  assertEqual(qrVersionBits(7).toString(2).padStart(18, '0'), '000111110010010100', 'информация за версия 7')
  assertEqual(qrAlignmentPositions(7), [6, 22, 38], 'подравняващи позиции, версия 7')
  // Структура: за всяка версия броят на НЕфункционалните модули е точно броят на модулите за данни; размер, фиксирани елементи.
  const capacities = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213]
  capacities.forEach((capacity, index) => {
    const version = index + 1
    assertEqual(qrDataCodewords(version) * 8 >= 4 + (version < 10 ? 8 : 16) + capacity * 8, true, `капацитет версия ${version}`)
    for (const length of [capacity, capacity + 1]) {
      if (version === QR_MAX_VERSION && length > capacity) continue
      const code = qrEncode('a'.repeat(length))
      const expectedVersion = length <= capacity ? version : version + 1
      assertEqual(code.version, expectedVersion, `версия за ${length} байта`)
      const size = code.version * 4 + 17
      assertEqual(code.modules.length, size, `размер за версия ${code.version}`)
      let free = 0
      for (const row of code.isFunction) for (const isFunction of row) if (!isFunction) free += 1
      assertEqual(free, qrRawDataModules(code.version), `свободни модули за версия ${code.version}`)
      assertEqual(code.modules[size - 8]![8], true, 'тъмният модул')
      assertEqual([0, 1, 2, 3, 4, 5, 6].map((i) => code.modules[0]![i]), [true, true, true, true, true, true, true], 'горен ред на търсача')
      assertEqual(code.modules[3]![3], true, 'център на търсача')
    }
  })
  const url = `https://example-tunnel-name.trycloudflare.com/?k=${'0123456789abcdef'.repeat(2)}`
  const sample = qrEncode(url)
  assertEqual(sample.version <= 7, true, 'типичният адрес се побира в ≤ версия 7')
  console.log(`QR самопроверка: OK (типичен адрес от ${url.length} знака → версия ${sample.version}, маска ${sample.mask}, ${sample.modules.length}×${sample.modules.length} модула)`)
}

// ═══ Режими без сървър ═════════════════════════════════════════════════════════════════════════════════════════════════
function arg(name: string, fallback: string | null = null): string | null {
  const prefix = `--${name}=`
  const found = process.argv.find((value) => value.startsWith(prefix))
  return found === undefined ? fallback : found.slice(prefix.length)
}
if (process.argv.includes('--qr-selftest')) { qrSelfTest(); process.exit(0) }
const qrOnly = arg('qr')
if (qrOnly !== null) {
  const code = qrEncode(qrOnly)
  console.log(`\n${qrToTerminal(code.modules)}\n\n${qrOnly}\n`)
  const svgPath = arg('qr-svg')
  if (svgPath !== null) { writeFileSync(svgPath, qrToSvg(code.modules), 'utf8'); console.log(`SVG: ${svgPath}`) }
  process.exit(0)
}

const root = resolve(arg('root', process.cwd())!)
const distDir = resolve(arg('dist', join(root, 'dist'))!)
const ttlMinutes = Math.min(240, Math.max(1, Number(arg('ttl-min', '90'))))
const flags = arg('flags')
// Фиксирани данни за вход; първата парола, която валидаторът приеме, важи и за двата акаунта.
const TEST_ACCOUNTS = [{ label: 'test1', email: 'test1@pika.bg', name: 'Test1' }, { label: 'test2', email: 'test2@pika.bg', name: 'Test2' }]
const PASSWORD_CANDIDATES = ['1234', 'Test1234!']

if (!existsSync(join(root, 'server', 'dist', 'index.js'))) { console.error(`Липсва ${join(root, 'server', 'dist', 'index.js')} — първо: tsc -p server/tsconfig.json в ${root}`); process.exit(2) }
if (!existsSync(join(distDir, 'index.html'))) { console.error(`Липсва ${join(distDir, 'index.html')} — първо: vite build в ${root}`); process.exit(2) }
if (flags !== null) { try { JSON.parse(flags) } catch { console.error('--flags трябва да е JSON обект'); process.exit(2) }; process.env.E2E_NET_FLAGS = flags }

const token = randomBytes(16).toString('hex')
const COOKIE = 'dp_gate'
const tokenBuffer = Buffer.from(token)
const sameToken = (candidate: string | null | undefined): boolean => {
  if (candidate === null || candidate === undefined) return false
  const buffer = Buffer.from(candidate)
  return buffer.length === tokenBuffer.length && timingSafeEqual(buffer, tokenBuffer)
}
const readCookie = (req: IncomingMessage): string | null => {
  const raw = req.headers.cookie
  if (typeof raw !== 'string') return null
  for (const part of raw.split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === COOKIE) return part.slice(index + 1).trim()
  }
  return null
}

// Неуспешни опити по клиент (Cloudflare праща истинския адрес в cf-connecting-ip; локално — loopback).
const misses = new Map<string, { count: number; windowStart: number }>()
const clientOf = (req: IncomingMessage): string => String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress ?? 'unknown')
function limited(req: IncomingMessage): boolean {
  const key = clientOf(req), now = Date.now()
  const entry = misses.get(key)
  if (entry === undefined || now - entry.windowStart > 60_000) { misses.set(key, { count: 1, windowStart: now }); return false }
  entry.count += 1
  return entry.count > 30
}

function guard(req: IncomingMessage, res: ServerResponse | null): boolean {
  if (sameToken(readCookie(req))) {
    // Регистрацията е затворена: акаунтите са създадени предварително.
    if (res !== null && req.method === 'POST' && (req.url ?? '').split('?')[0]!.startsWith('/api/auth/register')) {
      res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"message":"Регистрацията е затворена в тестовата среда."}')
      return false
    }
    return true
  }
  if (res !== null && req.method === 'GET') {
    const url = new URL(req.url ?? '/', 'http://gate')
    if (sameToken(url.searchParams.get('k'))) {
      url.searchParams.delete('k')
      const secure = String(req.headers['x-forwarded-proto'] ?? '').includes('https')
      res.writeHead(302, {
        Location: `${url.pathname}${url.search}`,
        'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttlMinutes * 60}${secure ? '; Secure' : ''}`,
        'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex',
      })
      res.end()
      return false
    }
  }
  if (limited(req)) { if (res !== null) { res.writeHead(429); res.end() } else (req.socket as { destroy: () => void }).destroy(); return false }
  if (res !== null) { res.writeHead(404, { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }); res.end() }
  return false
}

console.log('\ndevicePreviewServer — изолирана тестова среда за реални устройства\n')
console.log(`Корен на build-а:  ${root}`)
console.log(`Клиент (dist):     ${distDir}`)
const isolated = await createIsolatedSvaraRoot(root)
const backend = await startIsolatedSvaraBackend(isolated, { extraEnv: {
  // Нищо реално: LiveKit е насочен към затворен порт; няма Stripe/SMTP ключове (средата е allowlist).
  LIVEKIT_API_URL: 'http://127.0.0.1:9', LIVEKIT_WS_URL: 'ws://127.0.0.1:9',
  LIVEKIT_API_KEY: 'device-test-only', LIVEKIT_API_SECRET: 'device-test-only-not-a-real-secret-0000000000', VOICE_ROOM_NAMESPACE: 'devicetest',
}, loopbackOnly: true })
const api = `http://127.0.0.1:${backend.port}`
const db = <T>(fn: (d: DatabaseSync) => T): T => { const d = new DatabaseSync(isolated.dbFile, { timeout: 5_000 }); try { return fn(d) } finally { d.close() } }
db((d) => d.prepare("UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'").run())

let password: string | null = null
const accounts: Array<{ label: string; email: string; name: string }> = []
for (const account of TEST_ACCOUNTS) {
  let profileId: string | null = null
  for (const candidate of password === null ? PASSWORD_CANDIDATES : [password]) {
    db((d) => d.prepare('DELETE FROM registration_rate_limit_events').run())
    const response = await fetch(`${api}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: account.email, password: candidate, displayName: account.name, gender: 'male', visitorId: randomUUID() }) })
    if (response.status === 200) { password = candidate; profileId = (await response.json() as { session: { profile: { profileId: string } } }).session.profile.profileId; break }
    const body = await response.text()
    if (!/парол/i.test(body)) throw new Error(`register ${account.email}: ${response.status} ${body}`) // отказ по друга причина (напр. име/имейл) — не е за повторен опит с друга парола
  }
  if (profileId === null || password === null) throw new Error(`register ${account.email}: паролата не е приета (опитани: ${PASSWORD_CANDIDATES.join(' | ')})`)
  const id = profileId
  db((d) => { d.prepare('UPDATE accounts SET role = ? WHERE account_id = (SELECT account_id FROM profiles WHERE profile_id = ?)').run('pika_team', id) })
  db((d) => d.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 1000000) ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = 1000000').run(id))
  accounts.push(account)
}

const gateway = await startSvaraGateway(distDir, backend.port, { guard })

// На живо: само редовете, нужни за проверките (без бисквитки/тела) — в частност `[ludo-leave]` е доказателството за T-BG13.
let printed = 0
const watcher = setInterval(() => {
  const output = backend.output()
  if (output.length <= printed) return
  const fresh = output.slice(printed).split('\n')
  printed = output.length - (fresh.at(-1)?.length ?? 0) // непълният последен ред се чака
  for (const line of fresh.slice(0, -1)) if (/^\[(ludo-|ws-close|net-flags|net-diag)/.test(line)) console.log(`  ${new Date().toLocaleTimeString('bg-BG')}  ${line.slice(0, 300)}`)
}, 500)

let tunnel: ChildProcess | null = null
let stopping = false
async function shutdown(reason: string): Promise<void> {
  if (stopping) return
  stopping = true
  console.log(`\nСпиране (${reason}) — чистене на изолираната среда…`)
  clearInterval(watcher)
  try { tunnel?.kill() } catch { /* вече е спрял */ }
  await gateway.close().catch(() => undefined)
  await backend.stop().catch(() => undefined)
  await isolated.cleanup().catch(() => undefined)
  console.log('Готово.')
  process.exit(0)
}
process.on('SIGINT', () => { void shutdown('Ctrl+C') })
process.on('SIGTERM', () => { void shutdown('SIGTERM') })
setTimeout(() => { void shutdown(`изтекли ${ttlMinutes} мин`) }, ttlMinutes * 60_000).unref?.()

// Публичният адрес (tunnel) → пълен адрес с токена + QR. Вика се при автоматично стартиран tunnel или при поставен ръчно адрес.
let publicBase: string | null = null
function announcePublic(base: string): void {
  if (publicBase === base) return
  publicBase = base
  const full = `${base}/?k=${token}`
  console.log(`
───────────────────────────────────────────────────────────────────────────────
 ТЕЛЕФОН — сканирай QR кода с камерата (адресът не напуска тази машина):

${qrToTerminal(qrEncode(full).modules)}

 или отвори ръчно (съдържа таен токен — не го споделяй):
   ${full}
───────────────────────────────────────────────────────────────────────────────
`)
}

console.log(`
═══════════════════════════════════════════════════════════════════════════════
 ГОТОВО.
 Акаунти (само тестови; данните са едни и същи при всяко пускане):
${accounts.map((account) => `      ${account.email}   парола: ${password}   име: ${account.name}`).join('\n')}
 Сървърът сам спира след ${ttlMinutes} мин (Ctrl+C — по-рано; спира и tunnel-а).
 Изолация: backend (127.0.0.1:${backend.port}) и gateway (127.0.0.1:${gateway.port}) слушат само на loopback; празна база, без секрети;
           публичният вход е само през tunnel → gateway с таен токен (без него — 404).
 Проба на тази машина (Chrome/Edge):  http://device.localhost:${gateway.port}/?k=${token}
   (НЕ през 127.0.0.1/localhost — клиентът там търси API на порт 3001)
═══════════════════════════════════════════════════════════════════════════════
`)

if (!process.argv.includes('--no-tunnel')) {
  console.log(' Стартирам tunnel (cloudflared)…')
  const child = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${gateway.port}`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  tunnel = child
  const scan = (chunk: Buffer): void => { const found = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(chunk.toString()); if (found !== null) announcePublic(found[0]) }
  child.stdout?.on('data', scan)
  child.stderr?.on('data', scan)
  child.on('error', (error: NodeJS.ErrnoException) => {
    tunnel = null
    console.log(error.code === 'ENOENT'
      ? ' cloudflared не е намерен. Инсталирай го (winget install --id Cloudflare.cloudflared; после нов терминал) или го пусни ръчно:\n   cloudflared tunnel --url http://127.0.0.1:' + gateway.port + '\n и постави тук адреса му (https://….trycloudflare.com) + Enter — ще изчертая QR кода.'
      : ` cloudflared: ${error.message}`)
  })
  child.on('exit', (code) => { if (!stopping) console.log(` cloudflared спря (код ${code}). Телефонът губи достъп; пусни сървъра наново.`) })
}
// Ръчен вариант: постави адреса на tunnel-а в този прозорец.
process.stdin.setEncoding('utf8')
process.stdin.on('data', (text: string) => { const found = /https:\/\/[^\s/]+/.exec(text); if (found !== null) announcePublic(found[0]) })
process.stdin.resume()
