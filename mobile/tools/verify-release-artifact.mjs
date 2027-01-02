#!/usr/bin/env node
// verify-release-artifact.mjs — проверки за Android release (Етап 1 „release hardening“).
//
// Два режима (без зависимости, само Node ≥ 22):
//
//   1) --preflight   Преди билда: канал/origin, версия, външен keystore.properties, чисто работно дърво.
//   2) --artifact    След билда: проверка на .aab (препоръчително) или .apk:
//        • applicationId, versionCode/versionName, targetSdk;
//        • разрешения (точно разрешеният списък), allowBackup=false, без cleartext, без debuggable,
//          само MainActivity е exported;
//        • capacitor.config.json (без server.url, без debugging, без mixed content);
//        • вграденият origin на сървъра: production → само https://www.pika.bg или https://pika.bg,
//          staging → под-домейн на pika.bg; никакви тестови тунели; никакви чужди *.pika.bg адреси в production;
//        • забранени файлове (keystore, .env, google-services.json, sourcemaps…) и сканиране за тайни;
//        • подпис: подписан ли е и НЕ е с debug сертификата.
//
// Сканирането за тайни НИКОГА не отпечатва намереното — само име на правило, файл и отместване.
// Скриптът не създава, не чете съдържанието на и не копира keystore (в preflight се проверяват само
// наличието на ключовете и пътищата; стойностите на паролите не се отпечатват и не се връщат).
//
// Употреба:
//   node mobile/tools/verify-release-artifact.mjs --preflight --channel production --origin https://www.pika.bg \
//        --keystore-properties C:\secure\pika\keystore.properties
//   node mobile/tools/verify-release-artifact.mjs --artifact app-release.aab --channel production --origin https://www.pika.bg
//
// Изходен код: 0 = всичко минава, 1 = поне една проверка пада, 2 = грешни аргументи.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(HERE, '..', '..')
export const ANDROID_DIR = join(REPO_ROOT, 'mobile', 'android')
const ANDROID_NS = 'http://schemas.android.com/apk/res/android'

export function loadPolicy() {
  return JSON.parse(readFileSync(join(HERE, 'release-policy.json'), 'utf8'))
}

// ═══════════════════════════ Origin / версия ═══════════════════════════

/** Проверка на origin спрямо канала. Връща { ok, reason }. */
export function validateOriginForChannel(channel, origin, policy = loadPolicy()) {
  let url
  try {
    url = new URL(origin)
  } catch {
    return { ok: false, reason: `не е валиден адрес: ${origin}` }
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'трябва да е https://' }
  if (url.origin !== origin) return { ok: false, reason: 'трябва да е чист origin (малки букви, без път, без завършващ "/", без query/hash/credentials/порт)' }
  const host = url.hostname
  const bad = policy.forbiddenHostSubstrings.find((s) => host.includes(s))
  if (bad) return { ok: false, reason: `тестов/локален адрес (${bad}) не е допустим за release` }
  if (channel === 'production') {
    return policy.channels.production.origins.includes(origin)
      ? { ok: true, reason: 'production origin' }
      : { ok: false, reason: `production каналът допуска само ${policy.channels.production.origins.join(' или ')}` }
  }
  if (channel === 'staging') {
    const { hostSuffix, excludedHosts } = policy.channels.staging
    if (excludedHosts.includes(host)) return { ok: false, reason: `${host} е production/виртуалният хост на приложението — не е staging` }
    if (!host.endsWith(hostSuffix) || host.split('.').length !== 3) {
      return { ok: false, reason: `staging origin трябва да е под-домейн от вида <име>${hostSuffix} (Вариант А за удостоверяването изисква same-site)` }
    }
    return { ok: true, reason: 'staging origin' }
  }
  return { ok: false, reason: `непознат канал: ${channel}` }
}

/** Проверка на versionCode/versionName. */
export function validateVersion(versionCode, versionName, policy = loadPolicy()) {
  const problems = []
  const codeText = String(versionCode)
  if (!/^\d+$/.test(codeText)) problems.push('versionCode не е цяло число')
  else {
    const n = Number(codeText)
    if (n < policy.version.codeMin || n > policy.version.codeMax) problems.push(`versionCode е извън ${policy.version.codeMin}..${policy.version.codeMax}`)
  }
  const name = String(versionName ?? '')
  if (!new RegExp(policy.version.namePattern).test(name)) problems.push(`versionName "${name}" не е във формат x.y или x.y.z`)
  return { ok: problems.length === 0, problems }
}

/** Парсва Java .properties (достатъчно за version.properties и keystore.properties). */
export function parseProperties(text) {
  const out = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s+/, '')
    if (line === '' || line.startsWith('#') || line.startsWith('!')) continue
    const m = /^((?:\\.|[^=:\s\\])+)\s*[=:]?\s*(.*)$/.exec(line)
    if (!m) continue
    const unescape = (s) => s.replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c))
    out[unescape(m[1])] = unescape(m[2].replace(/\s+$/, ''))
  }
  return out
}

export function readVersionProperties(file = join(ANDROID_DIR, 'version.properties')) {
  const props = parseProperties(readFileSync(file, 'utf8'))
  return { versionCode: props.VERSION_CODE, versionName: props.VERSION_NAME }
}

function isInside(parent, child) {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Проверява външния keystore.properties БЕЗ да връща/печата стойности на пароли.
 * Условия: абсолютен път, съществува, извън репото; четирите ключа са непразни; storeFile съществува и е извън репото.
 */
export function validateKeystoreProperties(propsPath, { repoRoot = REPO_ROOT, allowDebugKeystore = false } = {}) {
  if (!propsPath) return { ok: false, reason: 'не е зададен keystore.properties (параметър или PIKA_KEYSTORE_PROPERTIES)' }
  if (!isAbsolute(propsPath)) return { ok: false, reason: 'пътят до keystore.properties трябва да е абсолютен' }
  if (!existsSync(propsPath) || !statSync(propsPath).isFile()) return { ok: false, reason: 'keystore.properties не съществува' }
  const realRepo = realpathSync(repoRoot)
  const realProps = realpathSync(propsPath)
  if (isInside(realRepo, realProps)) return { ok: false, reason: 'keystore.properties е ВЪТРЕ в репото — забранено; премести го извън него' }
  const props = parseProperties(readFileSync(propsPath, 'utf8'))
  const missing = ['storeFile', 'storePassword', 'keyAlias', 'keyPassword'].filter((k) => !(props[k] ?? '').trim())
  if (missing.length > 0) return { ok: false, reason: `липсват/празни ключове: ${missing.join(', ')}` }
  const storeFile = isAbsolute(props.storeFile.trim()) ? props.storeFile.trim() : resolve(dirname(propsPath), props.storeFile.trim())
  if (!existsSync(storeFile) || !statSync(storeFile).isFile()) return { ok: false, reason: 'storeFile не съществува' }
  if (isInside(realRepo, realpathSync(storeFile))) return { ok: false, reason: 'keystore файлът е ВЪТРЕ в репото — забранено; премести го извън него' }
  if (!allowDebugKeystore && /(^|[\\/])debug\.keystore$/i.test(storeFile)) return { ok: false, reason: 'това е debug.keystore — не е upload ключ за Google Play' }
  return { ok: true, reason: 'keystore.properties е извън репото, ключовете са налични (стойностите не се показват)' }
}

// ═══════════════════════════ ZIP (.aab/.apk) ═══════════════════════════

/** Чете централната директория на ZIP. Връща Map име → { method, compressedSize, size, offset }. */
export function readZipEntries(buf) {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('не е ZIP (липсва край на централната директория)')
  const count = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('ZIP64 не се поддържа')
  const entries = new Map()
  let p = cdOffset
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('повредена централна директория')
    const method = buf.readUInt16LE(p + 10)
    const compressedSize = buf.readUInt32LE(p + 20)
    const size = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const offset = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    entries.set(name, { method, compressedSize, size, offset })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

export function readZipEntryData(buf, entry) {
  if (buf.readUInt32LE(entry.offset) !== 0x04034b50) throw new Error('повреден локален хедър')
  const nameLen = buf.readUInt16LE(entry.offset + 26)
  const extraLen = buf.readUInt16LE(entry.offset + 28)
  const start = entry.offset + 30 + nameLen + extraLen
  const raw = buf.subarray(start, start + entry.compressedSize)
  if (entry.method === 0) return Buffer.from(raw)
  if (entry.method === 8) return inflateRawSync(raw)
  throw new Error(`неподдържан метод на компресия ${entry.method}`)
}

// ═══════════════════════════ proto манифест на AAB ═══════════════════════════

function readVarint(buf, state) {
  let shift = 0
  let result = 0
  for (;;) {
    const byte = buf[state.pos++]
    if (byte === undefined) throw new Error('непълен protobuf')
    result += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) break
    shift += 7
  }
  return result
}

/** Разбива protobuf съобщение на Map поле → списък от стойности (число за varint, Buffer за bytes). */
export function parseProtoFields(buf) {
  const fields = new Map()
  const state = { pos: 0 }
  while (state.pos < buf.length) {
    const tag = readVarint(buf, state)
    const field = Math.floor(tag / 8)
    const wire = tag % 8
    let value
    if (wire === 0) value = readVarint(buf, state)
    else if (wire === 2) {
      const len = readVarint(buf, state)
      value = buf.subarray(state.pos, state.pos + len)
      state.pos += len
    } else if (wire === 1) { state.pos += 8; continue }
    else if (wire === 5) { state.pos += 4; continue }
    else throw new Error(`неподдържан wire type ${wire}`)
    if (!fields.has(field)) fields.set(field, [])
    fields.get(field).push(value)
  }
  return fields
}

const str = (v) => (v === undefined ? '' : Buffer.from(v).toString('utf8'))

function decodeCompiledItem(buf) {
  // aapt.pb.Item: str=2 (String{value=1}), prim=7 (Primitive: int_decimal_value=6, boolean_value=8)
  const item = parseProtoFields(buf)
  if (item.has(2)) return str(parseProtoFields(item.get(2)[0]).get(1)?.[0])
  if (item.has(7)) {
    const prim = parseProtoFields(item.get(7)[0])
    if (prim.has(8)) return prim.get(8)[0] ? 'true' : 'false'
    if (prim.has(6)) return String(prim.get(6)[0])
  }
  return ''
}

/** Декодира aapt2 proto XmlNode (base/manifest/AndroidManifest.xml в AAB) до дърво { name, attrs, children }. */
export function decodeProtoXml(buf) {
  const node = parseProtoFields(buf)
  const elementBuf = node.get(1)?.[0]
  if (!elementBuf) return null
  const el = parseProtoFields(elementBuf)
  const attrs = {}
  for (const a of el.get(4) ?? []) {
    const f = parseProtoFields(a)
    const ns = str(f.get(1)?.[0])
    const name = str(f.get(2)?.[0])
    let value = str(f.get(3)?.[0])
    if (value === '' && f.has(6)) value = decodeCompiledItem(f.get(6)[0])
    attrs[ns === ANDROID_NS ? `android:${name}` : name] = value
  }
  const children = []
  for (const c of el.get(5) ?? []) {
    const child = decodeProtoXml(c)
    if (child) children.push(child)
  }
  return { name: str(el.get(3)?.[0]), attrs, children }
}

/** Факти от манифеста (дърво от decodeProtoXml). */
export function collectManifestFacts(root) {
  const byName = (node, name) => node.children.filter((c) => c.name === name)
  const application = byName(root, 'application')[0]
  const sdk = byName(root, 'uses-sdk')[0]
  const components = application ? application.children.filter((c) => ['activity', 'activity-alias', 'service', 'receiver', 'provider'].includes(c.name)) : []
  return {
    applicationId: root.attrs.package ?? '',
    versionCode: root.attrs['android:versionCode'] ?? '',
    versionName: root.attrs['android:versionName'] ?? '',
    minSdk: sdk?.attrs['android:minSdkVersion'] ?? '',
    targetSdk: sdk?.attrs['android:targetSdkVersion'] ?? '',
    usesPermissions: [...byName(root, 'uses-permission'), ...byName(root, 'uses-permission-sdk-23')].map((p) => p.attrs['android:name']).filter(Boolean),
    declaredPermissions: byName(root, 'permission').map((p) => p.attrs['android:name']).filter(Boolean),
    debuggable: application?.attrs['android:debuggable'] ?? '',
    testOnly: application?.attrs['android:testOnly'] ?? root.attrs['android:testOnly'] ?? '',
    allowBackup: application?.attrs['android:allowBackup'] ?? '',
    usesCleartextTraffic: application?.attrs['android:usesCleartextTraffic'] ?? '',
    exportedComponents: components.filter((c) => c.attrs['android:exported'] === 'true').map((c) => c.attrs['android:name']),
    exportedPermissions: Object.fromEntries(
      components.filter((c) => c.attrs['android:exported'] === 'true').map((c) => [c.attrs['android:name'], c.attrs['android:permission'] ?? '']),
    ),
  }
}

/** Оценка на фактите от манифеста спрямо политиката и очакванията. Връща списък от { label, ok, detail }. */
export function evaluateManifestFacts(facts, expected, policy = loadPolicy()) {
  const out = []
  const add = (label, ok, detail = '') => out.push({ label, ok, detail })
  add('applicationId', facts.applicationId === expected.applicationId, `${facts.applicationId} (очаквано ${expected.applicationId})`)
  add('versionCode', String(facts.versionCode) === String(expected.versionCode), `${facts.versionCode} (очаквано ${expected.versionCode})`)
  add('versionName', facts.versionName === expected.versionName, `${facts.versionName} (очаквано ${expected.versionName})`)
  const target = Number(facts.targetSdk)
  add('targetSdk', Number.isFinite(target) && target >= policy.minTargetSdk, `${facts.targetSdk} (минимум ${policy.minTargetSdk})`)
  const allowed = new Set([...policy.allowedPermissions, `${expected.applicationId}${policy.internalPermissionSuffix}`])
  const unexpected = [...new Set([...facts.usesPermissions, ...facts.declaredPermissions])].filter((p) => !allowed.has(p))
  add('разрешения — само разрешеният списък', unexpected.length === 0, unexpected.length === 0 ? [...new Set(facts.usesPermissions)].join(', ') : `неочаквани: ${unexpected.join(', ')}`)
  add('без debuggable', facts.debuggable !== 'true', facts.debuggable || 'не е зададено')
  add('без testOnly', facts.testOnly !== 'true', facts.testOnly || 'не е зададено')
  add('allowBackup=false', facts.allowBackup === 'false', facts.allowBackup || 'не е зададено')
  add('usesCleartextTraffic=false', facts.usesCleartextTraffic === 'false', facts.usesCleartextTraffic || 'не е зададено')
  // exported е допустим само за MainActivity и за изрично изброени библиотечни компоненти, ЗАЩИТЕНИ със системно разрешение
  // (напр. androidx.profileinstaller.ProfileInstallReceiver → android:permission=DUMP, достъпно само за shell/системата).
  const exported = facts.exportedComponents ?? []
  const exportedPerms = facts.exportedPermissions ?? {}
  const protectedAllowed = policy.exportedProtectedComponents ?? {}
  const isAllowedExport = (c) => policy.exportedComponents.includes(c) || (protectedAllowed[c] !== undefined && exportedPerms[c] === protectedAllowed[c])
  const badExported = exported.filter((c) => !isAllowedExport(c))
  add(
    'exported компоненти — само MainActivity (и изброени защитени библиотечни)',
    badExported.length === 0,
    badExported.length === 0 ? exported.map((c) => (exportedPerms[c] ? `${c} [permission ${exportedPerms[c]}]` : c)).join(', ') : `неочаквани/незащитени: ${badExported.join(', ')}`,
  )
  return out
}

// ═══════════════════════════ Тайни и забранени файлове ═══════════════════════════

/** Сканира съдържание за тайни. Връща [{ rule, entry, offset }] — НИКОГА самата намерена стойност. */
export function scanSecrets(entryName, data, policy = loadPolicy()) {
  const ext = entryName.includes('.') ? entryName.split('.').pop().toLowerCase() : ''
  if (policy.binaryExtensionsSkippedBySecretScan.includes(ext)) return []
  const text = Buffer.from(data).toString('latin1')
  const findings = []
  for (const rule of policy.secretPatterns) {
    const re = new RegExp(rule.regex, 'g')
    let m
    let n = 0
    while ((m = re.exec(text)) !== null && n < 3) {
      findings.push({ rule: rule.name, entry: entryName, offset: m.index })
      n++
      if (m.index === re.lastIndex) re.lastIndex++
    }
  }
  return findings
}

export function findForbiddenFileNames(names, policy = loadPolicy()) {
  const res = policy.forbiddenFileNamePatterns.map((p) => new RegExp(p, 'i'))
  const allowed = new Set(policy.allowedFileNames ?? [])
  return names.filter((n) => !allowed.has(n) && res.some((re) => re.test(n)))
}

// ═══════════════════════════ Проверка на самия артефакт ═══════════════════════════

function uniq(list) { return [...new Set(list)] }

/**
 * Намира origin-ите на сървъра, вградени от Vite `define` (getNativeServerOrigin): модулна променлива с низ
 * `https://…`, веднага следвана от функция, която я връща. Независимо от имената на идентификаторите и вида кавички.
 */
export function extractInlinedServerOrigins(jsText) {
  const re = /(?:var|let|const)\s+([\w$]+)\s*=\s*([`"'])(https:\/\/[^`"'\s]+)\2\s*;\s*function\s+[\w$]+\(\)\s*\{\s*return\s+\1\s*\}/g
  return uniq([...jsText.matchAll(re)].map((m) => m[3]))
}

function findTool(name, { javaHome, androidHome } = {}) {
  const isWin = process.platform === 'win32'
  const candidates = []
  if (javaHome) candidates.push(join(javaHome, 'bin', isWin ? `${name}.exe` : name))
  if (process.env.JAVA_HOME) candidates.push(join(process.env.JAVA_HOME, 'bin', isWin ? `${name}.exe` : name))
  const sdk = androidHome ?? process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT
  if (sdk && existsSync(join(sdk, 'build-tools'))) {
    for (const v of readdirSync(join(sdk, 'build-tools')).sort().reverse()) {
      candidates.push(join(sdk, 'build-tools', v, isWin ? (name === 'apksigner' ? 'apksigner.bat' : `${name}.exe`) : name))
    }
  }
  return candidates.find((c) => existsSync(c)) ?? null
}

/** Подпис: AAB през keytool -printcert -jarfile. Връща { signed, owner, sha256 }. */
export function readAabSignature(artifactPath, opts = {}) {
  const keytool = findTool('keytool', opts) ?? 'keytool'
  const r = spawnSync(keytool, ['-printcert', '-jarfile', artifactPath], { encoding: 'utf8' })
  if (r.error || r.status !== 0) return { signed: false, owner: '', sha256: '', note: r.error ? `keytool не е достъпен (${r.error.message})` : 'няма валиден JAR подпис' }
  const owner = /Owner:\s*(.+)/.exec(r.stdout)?.[1]?.trim() ?? ''
  const sha256 = /SHA256:\s*([0-9A-F:]+)/i.exec(r.stdout)?.[1] ?? ''
  return { signed: owner !== '', owner, sha256, note: '' }
}

function readApkBadging(artifactPath, opts = {}) {
  const aapt2 = findTool('aapt2', opts)
  if (!aapt2) return null
  const r = spawnSync(aapt2, ['dump', 'badging', artifactPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) return null
  const pick = (re) => re.exec(r.stdout)?.[1] ?? ''
  const pkg = /package: name='([^']*)' versionCode='([^']*)' versionName='([^']*)'/.exec(r.stdout) ?? []
  return {
    applicationId: pkg[1] ?? '',
    versionCode: pkg[2] ?? '',
    versionName: pkg[3] ?? '',
    minSdk: pick(/^sdkVersion:'(\d+)'/m),
    targetSdk: pick(/^targetSdkVersion:'(\d+)'/m),
    usesPermissions: [...r.stdout.matchAll(/^uses-permission: name='([^']*)'/gm)].map((m) => m[1]),
    declaredPermissions: [],
    debuggable: /^application-debuggable/m.test(r.stdout) ? 'true' : '',
    testOnly: '',
    allowBackup: null, // aapt2 badging не го показва
    usesCleartextTraffic: null,
    exportedComponents: null,
  }
}

/**
 * Проверява артефакт. `ctx`: { channel, origin, applicationId, versionCode, versionName, allowDebugCert, allowDebuggable, javaHome }.
 * Връща { checks, summary }.
 */
export function verifyArtifact(artifactPath, ctx, policy = loadPolicy()) {
  const checks = []
  const add = (label, ok, detail = '', level = 'fail') => checks.push({ label, ok, detail, level })
  const buf = readFileSync(artifactPath)
  const sha256 = createHash('sha256').update(buf).digest('hex')
  const entries = readZipEntries(buf)
  const names = [...entries.keys()]
  const isAab = entries.has('base/manifest/AndroidManifest.xml')
  const isApk = entries.has('AndroidManifest.xml')
  const assets = isAab ? 'base/assets/' : 'assets/'
  add('тип артефакт', isAab || isApk, isAab ? 'AAB' : isApk ? 'APK' : 'не е нито AAB, нито APK')
  const summary = { artifact: basename(artifactPath), type: isAab ? 'aab' : 'apk', sizeBytes: buf.length, sha256, channel: ctx.channel, origin: ctx.origin }

  // ── канал и origin
  const originCheck = validateOriginForChannel(ctx.channel, ctx.origin, policy)
  add(`origin за канал "${ctx.channel}"`, originCheck.ok, originCheck.ok ? ctx.origin : originCheck.reason)

  // ── манифест
  let facts = null
  if (isAab) {
    try {
      facts = collectManifestFacts(decodeProtoXml(readZipEntryData(buf, entries.get('base/manifest/AndroidManifest.xml'))))
    } catch (e) {
      add('манифест (AAB)', false, `не може да се декодира: ${e.message}`)
    }
  } else if (isApk) {
    facts = readApkBadging(artifactPath, ctx)
    if (!facts) add('манифест (APK)', false, 'aapt2 не е намерен (задай ANDROID_HOME) — манифестът не е проверен')
  }
  if (facts) {
    for (const c of evaluateManifestFacts(facts, ctx, policy)) {
      if (c.label === 'без debuggable' && ctx.allowDebuggable) { add(c.label, true, `${c.detail} (позволено с --allow-debuggable)`); continue }
      if (!isAab && ['allowBackup=false', 'usesCleartextTraffic=false'].includes(c.label) && facts.allowBackup === null) { add(c.label, true, 'не се проверява за APK (използвай AAB)', 'warn'); continue }
      if (!isAab && c.label.startsWith('exported') && facts.exportedComponents === null) { add(c.label, true, 'не се проверява за APK (използвай AAB)', 'warn'); continue }
      add(c.label, c.ok, c.detail)
    }
    summary.applicationId = facts.applicationId
    summary.versionCode = facts.versionCode
    summary.versionName = facts.versionName
    summary.targetSdk = facts.targetSdk
    summary.permissions = uniq(facts.usesPermissions)
  }

  // ── capacitor.config.json
  const capEntry = entries.get(`${assets}capacitor.config.json`)
  if (!capEntry) add('capacitor.config.json', false, 'липсва в артефакта')
  else {
    const cap = JSON.parse(readZipEntryData(buf, capEntry).toString('utf8'))
    add('capacitor: appId', cap.appId === policy.applicationId, String(cap.appId))
    add('capacitor: server.hostname/androidScheme', cap.server?.hostname === policy.capacitor.hostname && cap.server?.androidScheme === policy.capacitor.androidScheme, `${cap.server?.androidScheme}://${cap.server?.hostname}`)
    add('capacitor: без server.url / cleartext (live reload)', !cap.server?.url && !cap.server?.cleartext, cap.server?.url ? 'има server.url' : 'няма')
    add('capacitor: webContentsDebuggingEnabled не е true', cap.android?.webContentsDebuggingEnabled !== true, String(cap.android?.webContentsDebuggingEnabled ?? 'не е зададено (следва debuggable флага)'))
    add('capacitor: allowMixedContent не е true', cap.android?.allowMixedContent !== true, String(cap.android?.allowMixedContent ?? 'не е зададено'))
  }

  // ── уеб bundle: вграден origin, PWA, маркери
  const jsNames = names.filter((n) => n.startsWith(`${assets}public/assets/`) && n.endsWith('.js'))
  add('уеб bundle присъства', jsNames.length > 0, `${jsNames.length} JS файла`)
  const jsText = jsNames.map((n) => readZipEntryData(buf, entries.get(n)).toString('utf8')).join('\n')
  // Origin-ът на сървъра се вгражда от Vite `define` и след минификация е модулна променлива с getter:
  //   var e=`https://…`;function t(){return e}   (getNativeServerOrigin). Търсим ТОЧНО тази структура — просто срещане на низа
  // не доказва нищо (напр. константата https://www.pika.bg в SEO кода). Ако структурата не се разпознае → проверката пада.
  const inlined = extractInlinedServerOrigins(jsText)
  add(
    'вграденият origin на сървъра (структурно) е точно подаденият',
    inlined.length > 0 && inlined.every((o) => o === ctx.origin),
    inlined.length === 0 ? 'не може да се определи (промяна в минификацията? провери ръчно)' : `вграден: ${inlined.join(', ')}; очакван: ${ctx.origin}`,
  )
  const tunnels = policy.forbiddenInBundleText.filter((s) => jsText.includes(s))
  add('няма тестови тунели в bundle', tunnels.length === 0, tunnels.length === 0 ? 'няма' : tunnels.join(', '))
  const pikaHosts = uniq([...jsText.matchAll(/https:\/\/((?:[a-z0-9-]+\.)*pika\.bg)\b/g)].map((m) => m[1]))
  if (ctx.channel === 'production') {
    const extra = pikaHosts.filter((h) => !policy.channels.production.allowedHostsInWebBundle.includes(h))
    add('production: няма чужди *.pika.bg адреси (напр. staging)', extra.length === 0, extra.length === 0 ? pikaHosts.join(', ') : `чужди: ${extra.join(', ')}`)
  } else {
    add('staging: вграденият origin е сред *.pika.bg адресите', pikaHosts.includes(new URL(ctx.origin).hostname), pikaHosts.join(', '), 'warn')
  }
  const missingMarkers = policy.webBundle.requiredMarkers.filter((m) => !jsText.includes(m))
  add('guard срещу Stripe checkout в native е вграден (покупките в Android минават само през Google Play)', missingMarkers.length === 0, missingMarkers.length === 0 ? policy.webBundle.requiredMarkers.join(', ') : `липсва: ${missingMarkers.join(', ')}`)
  const pwa = names.filter((n) => n.startsWith(`${assets}public/`) && (policy.webBundle.forbiddenFiles.includes(basename(n)) || policy.webBundle.forbiddenFilePrefixes.some((p) => basename(n).startsWith(p))))
  add('няма PWA/Service Worker файлове', pwa.length === 0, pwa.length === 0 ? 'няма' : pwa.join(', '))

  // ── забранени файлове и тайни
  const forbidden = findForbiddenFileNames(names, policy)
  add('няма забранени файлове (keystore, .env, google-services.json, sourcemaps…)', forbidden.length === 0, forbidden.length === 0 ? 'няма' : forbidden.slice(0, 5).join(', '))
  const findings = []
  for (const [name, entry] of entries) {
    if (name.endsWith('/')) continue
    try {
      findings.push(...scanSecrets(name, readZipEntryData(buf, entry), policy))
    } catch { /* неподдържан запис — пропуска се */ }
  }
  add('няма тайни (сканирани са всички не-медийни записи)', findings.length === 0, findings.length === 0 ? `${entries.size} записа` : findings.slice(0, 5).map((f) => `${f.rule} @ ${f.entry}:${f.offset}`).join('; '))

  // ── подпис
  if (isAab) {
    const sig = readAabSignature(artifactPath, ctx)
    add('артефактът е подписан', sig.signed, sig.signed ? sig.owner : sig.note)
    if (sig.signed) {
      const isDebug = /CN=Android Debug/i.test(sig.owner)
      add('подписът НЕ е debug сертификат', !isDebug || ctx.allowDebugCert === true, isDebug ? (ctx.allowDebugCert ? 'debug сертификат (позволено само за тест на pipeline-а)' : 'това е debug сертификат — Google Play го отхвърля') : 'upload сертификат')
      summary.signerSha256 = sig.sha256
    }
  } else {
    add('подпис на APK', true, 'не се проверява от този скрипт (използвай apksigner)', 'warn')
  }
  return { checks, summary }
}

// ═══════════════════════════ CLI ═══════════════════════════

function parseArgs(argv) {
  const args = { flags: new Set(), values: {} }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) throw new Error(`неочакван аргумент: ${a}`)
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) args.flags.add(key)
    else { args.values[key] = next; i++ }
  }
  return args
}

function gitDirty(repoRoot) {
  const r = spawnSync('git', ['-C', repoRoot, 'status', '--porcelain'], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim().length > 0 : null
}

function print(ok, label, detail, level = 'fail') {
  const mark = ok ? (level === 'warn' ? 'WARN' : 'PASS') : 'FAIL'
  console.log(`  ${mark}  ${label}${detail ? ` — ${detail}` : ''}`)
}

function runPreflight(args) {
  const policy = loadPolicy()
  const results = []
  const add = (label, ok, detail) => { results.push(ok); print(ok, label, detail) }
  const channel = args.values.channel
  const origin = args.values.origin
  const o = validateOriginForChannel(channel, origin ?? '', policy)
  add(`origin за канал "${channel}"`, o.ok, o.ok ? origin : o.reason)
  const version = readVersionProperties()
  const v = validateVersion(version.versionCode, version.versionName, policy)
  add('version.properties', v.ok, v.ok ? `versionCode=${version.versionCode}, versionName=${version.versionName}` : v.problems.join('; '))
  if (args.values['expect-version-code'] !== undefined) add('versionCode е очакваният', String(version.versionCode) === args.values['expect-version-code'], `${version.versionCode} (очаквано ${args.values['expect-version-code']})`)
  if (args.values['last-uploaded-version-code'] !== undefined) add('versionCode е по-голям от последно качения', Number(version.versionCode) > Number(args.values['last-uploaded-version-code']), `${version.versionCode} > ${args.values['last-uploaded-version-code']}`)
  const ks = validateKeystoreProperties(args.values['keystore-properties'], { allowDebugKeystore: args.flags.has('allow-debug-cert') })
  add('keystore.properties', ks.ok, ks.reason)
  const dirty = gitDirty(REPO_ROOT)
  if (dirty === null) add('git статус', false, 'не може да се прочете')
  else if (dirty && !args.flags.has('allow-dirty')) add('работното дърво е чисто', false, 'има некомитнати промени (release се билдва от комит; използвай -AllowDirty само за тест)')
  else add('работното дърво', true, dirty ? 'ПРОМЕНЕНО (позволено с -AllowDirty)' : 'чисто')
  return results.every(Boolean)
}

async function main() {
  let args
  try { args = parseArgs(process.argv.slice(2)) } catch (e) { console.error(e.message); process.exit(2) }
  if (args.flags.has('preflight')) {
    if (!args.values.channel || !args.values.origin) { console.error('--preflight изисква --channel и --origin'); process.exit(2) }
    console.log('Preflight за Android release:')
    process.exit(runPreflight(args) ? 0 : 1)
  }
  const artifact = args.values.artifact
  if (!artifact || !args.values.channel || !args.values.origin) {
    console.error('Употреба: --artifact <файл> --channel production|staging --origin <https://…> [--application-id …] [--version-code N --version-name X] [--allow-debug-cert] [--allow-debuggable] [--json <файл>]')
    process.exit(2)
  }
  const policy = loadPolicy()
  const version = readVersionProperties()
  const ctx = {
    channel: args.values.channel,
    origin: args.values.origin,
    applicationId: args.values['application-id'] ?? policy.applicationId,
    versionCode: args.values['version-code'] ?? version.versionCode,
    versionName: args.values['version-name'] ?? version.versionName,
    allowDebugCert: args.flags.has('allow-debug-cert'),
    allowDebuggable: args.flags.has('allow-debuggable'),
    javaHome: args.values['java-home'],
  }
  console.log(`Проверка на ${artifact} (канал ${ctx.channel}, origin ${ctx.origin}):`)
  const { checks, summary } = verifyArtifact(resolve(artifact), ctx, policy)
  for (const c of checks) print(c.ok, c.label, c.detail, c.level)
  const failed = checks.filter((c) => !c.ok)
  console.log(`\nsha256: ${summary.sha256}\nразмер: ${summary.sizeBytes} байта${summary.signerSha256 ? `\nsigner SHA-256: ${summary.signerSha256}` : ''}`)
  console.log(failed.length === 0 ? '\nРЕЗУЛТАТ: всички проверки минават.' : `\nРЕЗУЛТАТ: ${failed.length} проверка(и) пада(т).`)
  if (args.values.json) writeFileSync(args.values.json, JSON.stringify({ ...summary, ok: failed.length === 0, checks: checks.map(({ label, ok, detail, level }) => ({ label, ok, level, detail })) }, null, 2))
  process.exit(failed.length === 0 ? 0 : 1)
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main()
}
