/**
 * checkAndroidRelease.ts
 *
 * Проверки за Android release hardening и release pipeline (Етап 1):
 *
 *  A) Конфигурация в кода: applicationId/namespace, версия от version.properties, манифест (разрешения,
 *     allowBackup, cleartext, exported), Capacitor конфигурация (без debugging/live reload), .gitignore,
 *     проследени файлове, Gradle подпис само от външен файл, тестове с правилния package, без FCM/Billing/google-services.
 *  B) Guardrails на release скрипта (source-text): никога не създава/копира keystore, production само с потвърждение.
 *  C) Поведение на mobile/tools/verify-release-artifact.mjs върху синтетични данни (без реални тайни и без keystore):
 *     origin/канал, версия, keystore.properties (извън репото), ZIP/proto манифест, сканиране за тайни
 *     (резултатът никога не съдържа намерената стойност), забранени файлове и пълна проверка на синтетичен AAB.
 *
 * Изпълнява се в Node.js чрез tsx, без build, без Android SDK и без мрежа:
 *   node server/node_modules/tsx/dist/cli.mjs scripts/checkAndroidRelease.ts
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'
import {
  collectManifestFacts,
  decodeProtoXml,
  evaluateManifestFacts,
  extractInlinedServerOrigins,
  findForbiddenFileNames,
  loadPolicy,
  parseProperties,
  readVersionProperties,
  readZipEntries,
  readZipEntryData,
  scanSecrets,
  validateKeystoreProperties,
  validateOriginForChannel,
  validateVersion,
  verifyArtifact,
} from '../mobile/tools/verify-release-artifact.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..')
const ANDROID = join(REPO_ROOT, 'mobile', 'android')
const policy = loadPolicy()

let passed = 0
let failed = 0
function pass(label: string): void {
  passed++
  console.log(`  PASS  ${label}`)
}
function fail(label: string, reason: string): void {
  failed++
  console.error(`  FAIL  ${label}: ${reason}`)
}
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    pass(label)
  } catch (err) {
    fail(label, err instanceof Error ? err.message : String(err))
  }
}
function assert(condition: boolean, msg: string): void {
  if (!condition) throw new Error(msg)
}
const read = (...p: string[]): string => readFileSync(join(REPO_ROOT, ...p), 'utf8')
function git(args: string[]): { status: number; stdout: string } {
  const r = spawnSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8' })
  return { status: r.status ?? 1, stdout: r.stdout ?? '' }
}

// ════════════════════════════ A) Конфигурация в кода ════════════════════════════

const gradle = read('mobile', 'android', 'app', 'build.gradle')
const manifest = read('mobile', 'android', 'app', 'src', 'main', 'AndroidManifest.xml')
const capConfig = JSON.parse(read('mobile', 'capacitor.config.json')) as {
  appId?: string
  server?: { hostname?: string; androidScheme?: string; url?: string; cleartext?: boolean }
  android?: { allowMixedContent?: boolean; webContentsDebuggingEnabled?: boolean }
  plugins?: Record<string, unknown>
}

console.log('\nA) Конфигурация')

await check('[A1] applicationId, namespace и debug суфикс съвпадат с политиката', () => {
  assert(gradle.includes(`namespace = "${policy.namespace}"`), 'namespace')
  assert(gradle.includes(`applicationId "${policy.applicationId}"`), 'applicationId')
  assert(gradle.includes(`applicationIdSuffix "${policy.debugApplicationIdSuffix}"`), 'debug applicationIdSuffix')
  assert(capConfig.appId === policy.applicationId, `capacitor appId=${capConfig.appId}`)
})

await check('[A2] версията идва от version.properties и е валидна', () => {
  assert(/versionCode appVersionCode/.test(gradle) && /versionName appVersionName/.test(gradle), 'build.gradle не чете версията от version.properties')
  assert(!/versionCode\s+\d/.test(gradle) && !/versionName\s+"/.test(gradle), 'останала е твърдо закодирана версия')
  const v = readVersionProperties()
  const r = validateVersion(v.versionCode, v.versionName, policy)
  assert(r.ok, r.problems.join('; '))
})

await check('[A3] манифест: точно разрешеният списък разрешения', () => {
  const perms = [...manifest.matchAll(/<uses-permission[^>]*android:name="([^"]+)"/g)].map((m) => m[1]!)
  // Source манифестът декларира САМО INTERNET; BILLING идва от Play Billing Library при merge и е допуснат от политиката.
  assert(perms.join() === 'android.permission.INTERNET' && perms.every((p) => policy.allowedPermissions.includes(p)), `намерени: ${perms.join(', ')}`)
  assert(!/POST_NOTIFICATIONS|BILLING|RECORD_AUDIO|MODIFY_AUDIO_SETTINGS|READ_EXTERNAL|WRITE_EXTERNAL|CAMERA|ACCESS_.*LOCATION/.test(manifest), 'в манифеста има разрешение извън Етап 1')
})

await check('[A4] манифест: allowBackup=false, без cleartext, без debuggable/testOnly, само MainActivity е exported', () => {
  assert(/android:allowBackup="false"/.test(manifest), 'allowBackup не е false')
  assert(/android:usesCleartextTraffic="false"/.test(manifest), 'usesCleartextTraffic не е false')
  assert(!/android:debuggable|android:testOnly|requestLegacyExternalStorage/.test(manifest), 'debuggable/testOnly/legacy storage в манифеста')
  const exported = [...manifest.matchAll(/<(activity|service|receiver|provider)\b[^>]*android:exported="true"[^>]*>/g)]
  assert(exported.length === 1 && /\.MainActivity/.test(exported[0]![0]), `exported компоненти: ${exported.length}`)
})

await check('[A5] Capacitor: без debugging флаг true, без live reload, без mixed content; само SystemBars', () => {
  assert(capConfig.android?.webContentsDebuggingEnabled !== true, 'webContentsDebuggingEnabled е true')
  assert(capConfig.android?.allowMixedContent === false, 'allowMixedContent не е false')
  assert(!capConfig.server?.url && !capConfig.server?.cleartext, 'server.url/cleartext')
  assert(capConfig.server?.hostname === policy.capacitor.hostname && capConfig.server?.androidScheme === policy.capacitor.androidScheme, 'server.hostname/androidScheme')
  assert(Object.keys(capConfig.plugins ?? {}).join() === 'SystemBars', `plugins: ${Object.keys(capConfig.plugins ?? {}).join()}`)
})

await check('[A6] debug остава инспектируем: debugging се определя от debuggable флага на Capacitor', () => {
  const capJava = join(REPO_ROOT, 'mobile', 'node_modules', '@capacitor', 'android', 'capacitor', 'src', 'main', 'java', 'com', 'getcapacitor', 'CapConfig.java')
  if (!existsSync(capJava)) return // без mobile/node_modules няма какво да се сравни
  const src = readFileSync(capJava, 'utf8')
  assert(/getBoolean\(configJSON, "android\.webContentsDebuggingEnabled", isDebug\)/.test(src), 'Capacitor вече не следва debuggable флага по подразбиране — провери debug/release поведението')
})

await check('[A7] .gitignore: *.jks, *.keystore, keystore.properties (root и mobile/android) — реално игнорирани от git', () => {
  for (const f of [join('.gitignore'), join('mobile', 'android', '.gitignore')]) {
    const text = read(f)
    for (const p of ['*.jks', '*.keystore', 'keystore.properties']) assert(text.split(/\r?\n/).includes(p), `${f} няма ${p}`)
  }
  for (const sample of ['mobile/android/app/upload.jks', 'somewhere/release.keystore', 'mobile/android/keystore.properties']) {
    assert(git(['check-ignore', '-q', '--no-index', sample]).status === 0, `git не игнорира ${sample}`)
  }
  for (const sample of ['mobile/android/version.properties', 'mobile/tools/release-policy.json', 'mobile/tools/build-release-aab.ps1']) {
    assert(git(['check-ignore', '-q', '--no-index', sample]).status !== 0, `${sample} е игнориран погрешно`)
  }
})

await check('[A8] в Git няма keystore, keystore.properties, google-services.json, .env, .aab/.apk; и няма такива файлове в mobile/', () => {
  const tracked = git(['ls-files']).stdout.split('\n').filter(Boolean)
  const bad = tracked.filter((f) => /\.(jks|keystore|aab|apk|p12|pfx)$|(^|\/)keystore\.properties$|(^|\/)google-services\.json$|(^|\/)\.env$/i.test(f))
  assert(bad.length === 0, `проследени: ${bad.join(', ')}`)
  for (const f of ['mobile/android/app/google-services.json', 'mobile/android/keystore.properties', 'mobile/android/app/keystore.properties']) {
    assert(!existsSync(join(REPO_ROOT, f)), `съществува ${f}`)
  }
})

await check('[A9] Gradle: release подпис само от външен PIKA_KEYSTORE_PROPERTIES; без твърдо закодирани пароли; guard за неподписан release', () => {
  assert(gradle.includes("System.getenv('PIKA_KEYSTORE_PROPERTIES')"), 'не чете PIKA_KEYSTORE_PROPERTIES')
  assert(/isInsideRepo/.test(gradle) && /вътре в репото/.test(gradle), 'няма проверка „извън репото“')
  assert(!/(storePassword|keyPassword|keyAlias|storeFile)\s+['"][^'"]+['"]/.test(gradle), 'твърдо закодиран подпис')
  assert(/gradle\.taskGraph\.whenReady/.test(gradle) && /\(bundle\|assemble\|package\|sign\)Release/.test(gradle), 'няма guard за release артефакт')
  assert(!/signingConfig\s+signingConfigs\.debug/.test(gradle), 'release е подписан с debug')
  assert(/minifyEnabled true/.test(gradle), 'release не е с minify')
})

await check('[A10] без FCM/push/google-services; единствената нова native зависимост е Play Billing Library (Етап 2)', () => {
  const pkg = JSON.parse(read('mobile', 'package.json')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).sort().join()
  assert(deps === '@capacitor/android,@capacitor/cli,@capacitor/core', `зависимости: ${deps}`)
  assert(!/firebase|push-notifications/i.test(gradle + manifest), 'има firebase/push в Gradle или манифеста')
  assert(!/com\.android\.vending/i.test(manifest), 'разрешението BILLING идва от библиотеката (merge), не от source манифеста')
  const implementations = [...gradle.matchAll(/implementation\s+"([^"]+)"/g)].map((m) => m[1]!).filter((d) => /billing/i.test(d))
  assert(implementations.length === 1 && implementations[0] === 'com.android.billingclient:billing:$playBillingVersion', `billing зависимости: ${implementations.join(', ')}`)
  assert(/apply plugin: 'com\.google\.gms\.google-services'/.test(gradle) && /google-services\.json/.test(gradle), 'очакваният условен шаблонен блок липсва')
})

await check('[A13] Play Billing: версия ≥ 8 от variables.gradle; плъгинът има точно 4 метода, никога не прави acknowledge/consume и е регистриран преди super.onCreate', () => {
  const variables = read('mobile', 'android', 'variables.gradle')
  const version = /playBillingVersion\s*=\s*'(\d+)\.(\d+)\.(\d+)'/.exec(variables)
  assert(version !== null && Number(version[1]) >= 8, `playBillingVersion: ${version?.[0] ?? 'липсва'}`)
  const plugin = read('mobile', 'android', 'app', 'src', 'main', 'java', 'bg', 'pika', 'app', 'billing', 'PikaBillingPlugin.java')
  const methods = [...plugin.matchAll(/@PluginMethod\s+public void (\w+)\(/g)].map((m) => m[1]!).sort().join()
  assert(methods === 'isReady,launchPurchase,queryProductDetails,queryUnconsumed', `native методи: ${methods}`)
  assert(/@CapacitorPlugin\(name = "PikaBilling"\)/.test(plugin), 'име на плъгина')
  const code = plugin.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  assert(!/acknowledgePurchase|AcknowledgePurchaseParams|consumeAsync|ConsumeParams|\.consume\(/.test(code), 'плъгинът не бива да прави acknowledge/consume — това е на сървъра')
  assert(!/https?:\/\//.test(code) && !/HttpURLConnection|OkHttp/.test(code), 'плъгинът не прави мрежови заявки')
  const main = read('mobile', 'android', 'app', 'src', 'main', 'java', 'bg', 'pika', 'app', 'MainActivity.java')
  const registerAt = main.indexOf('registerPlugin(PikaBillingPlugin.class)')
  assert(registerAt > 0 && registerAt < main.indexOf('super.onCreate(savedInstanceState)'), 'регистрацията трябва да е преди super.onCreate')
})

await check('[A11] остатъчните тестове са в package bg.pika.app', () => {
  for (const f of [
    ['androidTest', 'ExampleInstrumentedTest.java'],
    ['test', 'ExampleUnitTest.java'],
  ] as const) {
    const path = join('mobile', 'android', 'app', 'src', f[0], 'java', 'bg', 'pika', 'app', f[1])
    assert(existsSync(join(REPO_ROOT, path)), `липсва ${path}`)
    assert(/^package bg\.pika\.app;/m.test(read(path)), `${f[1]} няма package bg.pika.app`)
    assert(!existsSync(join(REPO_ROOT, 'mobile', 'android', 'app', 'src', f[0], 'java', 'com', 'getcapacitor')), `остатъчна папка com/getcapacitor в ${f[0]}`)
  }
})

await check('[A12] production guard на native билда, защитата на плащанията и login/API кодът не са отслабени (source-text)', () => {
  const vite = read('vite.config.ts')
  assert(/PRODUCTION_HOSTNAMES = new Set\(\['pika\.bg', 'www\.pika\.bg'\]\)/.test(vite) && /PIKA_NATIVE_ALLOW_PRODUCTION !== '1'/.test(vite), 'production guard във vite.config.ts')
  assert(/installNativePaymentsGuard\(window\)/.test(read('src', 'platform', 'nativeBootstrap.ts')), 'защитата на плащанията не е включена в native')
})

// ════════════════════════════ B) Guardrails на release скрипта ════════════════════════════

console.log('\nB) Release скрипт')
const ps1Full = read('mobile', 'tools', 'build-release-aab.ps1')
// Само изпълнимият код (без блока с документацията и без коментарните редове), за да не „броят“ споменавания в коментари.
const ps1 = ps1Full.replace(/<#[\s\S]*?#>/, '').replace(/^\s*#.*$/gm, '')

await check('[B1] скриптът никога не създава/копира keystore и не печата пароли', () => {
  assert(!/-genkey|-genkeypair|keytool\s+-(?!printcert)|New-Item[^\r\n]*\.(jks|keystore)|Copy-Item[^\r\n]*(\.jks|\.keystore|keystore)|Set-Content[^\r\n]*keystore/i.test(ps1), 'има команда, която създава/копира keystore')
  assert(!/Write-(Host|Output)[^\r\n]*(Password|\$KeystoreProperties\s*\|)/i.test(ps1), 'печата парола/съдържание на keystore.properties')
  assert(!/Get-Content[^\r\n]*\$KeystoreProperties/i.test(ps1), 'чете съдържанието на keystore.properties')
})

await check('[B2] скриптът нищо не комитва/качва/deploy-ва', () => {
  assert(!/\bgit\s+(add|commit|push|merge|tag)\b|\bscp\b|\bssh\b|Invoke-WebRequest|Invoke-RestMethod|pm2|deploy/i.test(ps1.replace(/^\s*#.*$/gm, '').replace(/<#[\s\S]*?#>/, '')), 'има git/ssh/upload/deploy команда')
})

await check('[B3] PIKA_NATIVE_ALLOW_PRODUCTION=1 само в production канала, който изисква -ConfirmProduction', () => {
  assert(/if \(\$Channel -eq 'production'\) \{ \$env:PIKA_NATIVE_ALLOW_PRODUCTION = '1' \} else \{ Remove-Item/.test(ps1), 'ALLOW_PRODUCTION не е ограничен до production')
  assert((ps1.match(/PIKA_NATIVE_ALLOW_PRODUCTION = '1'/g) ?? []).length === 1, 'повече от едно задаване на ALLOW_PRODUCTION')
  assert(/\$Channel -eq 'production' -and -not \$ConfirmProduction/.test(ps1), 'няма -ConfirmProduction гейт')
})

await check('[B4] редът: preflight → статични проверки → билд → проверка на AAB; env се връща във finally', () => {
  const order = ['--preflight', 'checkAndroidRelease.ts', 'checkNativePlatform.ts', 'prepare:android', 'bundleRelease', '--artifact']
  let last = -1
  for (const marker of order) {
    const idx = ps1.indexOf(marker)
    assert(idx > last, `редът е нарушен при "${marker}"`)
    last = idx
  }
  assert(/finally \{\s*foreach \(\$n in \$saved\.Keys\)/.test(ps1), 'env не се връща във finally')
})

// ════════════════════════════ C) Поведение на верификатора ════════════════════════════

console.log('\nC) Верификатор на артефакти')

await check('[C1] origin по канал: production само www/apex; staging само <име>.pika.bg; никакви тунели/localhost/http/път', () => {
  const ok = (ch: string, o: string) => validateOriginForChannel(ch, o, policy).ok
  assert(ok('production', 'https://www.pika.bg') && ok('production', 'https://pika.bg'), 'production трябва да приема www и apex')
  for (const bad of ['https://mobile-test.pika.bg', 'https://app.pika.bg', 'http://www.pika.bg', 'https://www.pika.bg/', 'https://www.pika.bg/api', 'https://WWW.pika.bg', 'https://www.pika.bg:444', 'https://x.trycloudflare.com', 'https://localhost', 'www.pika.bg', '']) {
    assert(!ok('production', bad), `production не трябва да приема ${JSON.stringify(bad)}`)
  }
  assert(ok('staging', 'https://mobile-test.pika.bg'), 'staging трябва да приема mobile-test.pika.bg')
  for (const bad of ['https://www.pika.bg', 'https://pika.bg', 'https://app.pika.bg', 'https://a.b.pika.bg', 'https://example.com', 'https://evil-pika.bg', 'http://mobile-test.pika.bg', 'https://x.trycloudflare.com', 'https://10.0.2.2']) {
    assert(!ok('staging', bad), `staging не трябва да приема ${bad}`)
  }
  assert(!ok('other', 'https://www.pika.bg'), 'непознат канал')
})

await check('[C2] версия: валидира versionCode (цяло 1..2100000000) и versionName (x.y / x.y.z, без суфикси)', () => {
  assert(validateVersion(1, '1.0', policy).ok && validateVersion('42', '2.3.4', policy).ok && validateVersion(2100000000, '1.0.0', policy).ok, 'валидни версии')
  for (const [c, n] of [[0, '1.0'], [-1, '1.0'], [2100000001, '1.0'], ['1.5', '1.0'], ['abc', '1.0'], [1, '1.0-debug'], [1, 'v1.0'], [1, ''], [1, '1']] as const) {
    assert(!validateVersion(c, n, policy).ok, `невалидна версия ${c}/${n}`)
  }
})

await check('[C3] parseProperties: коментари, = и :, интервали, escape на \\', () => {
  const p = parseProperties('# коментар\nA=1\nB : two words \nstoreFile=C:\\\\keys\\\\up.jks\n\nEMPTY=\n')
  assert(p.A === '1' && p.B === 'two words' && p.storeFile === 'C:\\keys\\up.jks' && p.EMPTY === '', JSON.stringify(p))
})

await check('[C4] keystore.properties: приема валиден външен файл; отказва вътре в репото, относителен път, липсващи ключове, debug.keystore', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pika-ks-test-'))
  try {
    const fakeStore = join(dir, 'fake-store.bin') // празен заместител, не е истински keystore
    writeFileSync(fakeStore, 'not-a-real-keystore')
    const props = join(dir, 'keystore.properties')
    const writeProps = (extra: Record<string, string>) =>
      writeFileSync(props, Object.entries({ storeFile: fakeStore.replaceAll('\\', '/'), storePassword: 'x', keyAlias: 'up', keyPassword: 'y', ...extra }).map(([k, v]) => `${k}=${v}`).join('\n'))
    writeProps({})
    const good = validateKeystoreProperties(props)
    assert(good.ok, good.reason)
    assert(!JSON.stringify(good).includes('"x"'), 'резултатът не бива да съдържа пароли')
    assert(!validateKeystoreProperties('relative/keystore.properties').ok, 'относителен път')
    assert(!validateKeystoreProperties(join(dir, 'missing.properties')).ok, 'липсващ файл')
    assert(!validateKeystoreProperties(join(REPO_ROOT, 'mobile', 'android', 'version.properties')).ok, 'файл вътре в репото')
    assert(/ВЪТРЕ в репото/.test(validateKeystoreProperties(join(REPO_ROOT, 'mobile', 'android', 'version.properties')).reason), 'причина „вътре в репото“')
    writeProps({ keyPassword: '' })
    assert(!validateKeystoreProperties(props).ok, 'празна парола')
    const debugStore = join(dir, 'debug.keystore')
    writeFileSync(debugStore, 'x')
    writeProps({ storeFile: debugStore.replaceAll('\\', '/') })
    assert(!validateKeystoreProperties(props).ok, 'debug.keystore трябва да се отказва')
    assert(validateKeystoreProperties(props, { allowDebugKeystore: true }).ok, 'debug.keystore само с изричен тестов флаг')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── помощници за синтетични ZIP и protobuf данни ──
function varint(n: number): Buffer {
  const out: number[] = []
  let v = n
  while (v > 0x7f) { out.push((v % 128) | 0x80); v = Math.floor(v / 128) }
  out.push(v)
  return Buffer.from(out)
}
const lenField = (field: number, data: Buffer | string): Buffer => {
  const b = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  return Buffer.concat([varint(field * 8 + 2), varint(b.length), b])
}
const ANDROID_NS = 'http://schemas.android.com/apk/res/android'
type XAttr = { name: string; value?: string; boolItem?: boolean }
function xmlNode(name: string, attrs: XAttr[], children: Buffer[] = []): Buffer {
  const attrBufs = attrs.map((a) => {
    const isAndroid = a.name.startsWith('android:')
    const parts = [lenField(1, isAndroid ? ANDROID_NS : ''), lenField(2, isAndroid ? a.name.slice(8) : a.name)]
    if (a.value !== undefined) parts.push(lenField(3, a.value))
    if (a.boolItem !== undefined) parts.push(lenField(6, lenField(7, Buffer.concat([varint(8 * 8), varint(a.boolItem ? 1 : 0)]))))
    return lenField(4, Buffer.concat(parts))
  })
  const element = Buffer.concat([lenField(3, name), ...attrBufs, ...children.map((c) => lenField(5, c))])
  return lenField(1, element)
}
function manifestProto(opts: { id?: string; code?: string; name?: string; perms?: string[]; app?: XAttr[]; components?: Buffer[]; target?: string } = {}): Buffer {
  const id = opts.id ?? 'bg.pika.app'
  const perms = (opts.perms ?? ['android.permission.INTERNET', `${id}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`]).map((p) => xmlNode('uses-permission', [{ name: 'android:name', value: p }]))
  const app = xmlNode(
    'application',
    opts.app ?? [{ name: 'android:allowBackup', value: 'false' }, { name: 'android:usesCleartextTraffic', value: 'false' }],
    opts.components ?? [xmlNode('activity', [{ name: 'android:name', value: 'bg.pika.app.MainActivity' }, { name: 'android:exported', value: 'true' }])],
  )
  return xmlNode(
    'manifest',
    [{ name: 'package', value: id }, { name: 'android:versionCode', value: opts.code ?? '1' }, { name: 'android:versionName', value: opts.name ?? '1.0' }],
    [xmlNode('uses-sdk', [{ name: 'android:minSdkVersion', value: '26' }, { name: 'android:targetSdkVersion', value: opts.target ?? '37' }]), ...perms, app],
  )
}
function makeZip(files: Array<{ name: string; data: Buffer | string; deflate?: boolean }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const f of files) {
    const data = typeof f.data === 'string' ? Buffer.from(f.data, 'utf8') : f.data
    const body = f.deflate ? deflateRawSync(data) : data
    const name = Buffer.from(f.name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(f.deflate ? 8 : 0, 8)
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(f.deflate ? 8 : 0, 10)
    central.writeUInt32LE(body.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42)
    locals.push(local, name, body)
    centrals.push(central, name)
    offset += 30 + name.length + body.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, eocd])
}

await check('[C5] ZIP: чете записи (stored и deflate) и връща точното съдържание', () => {
  const zip = makeZip([
    { name: 'a.txt', data: 'hello' },
    { name: 'dir/b.json', data: '{"x":1}'.repeat(50), deflate: true },
  ])
  const entries = readZipEntries(zip)
  assert([...entries.keys()].join() === 'a.txt,dir/b.json', [...entries.keys()].join())
  assert(readZipEntryData(zip, entries.get('a.txt')!).toString() === 'hello', 'stored')
  assert(readZipEntryData(zip, entries.get('dir/b.json')!).toString() === '{"x":1}'.repeat(50), 'deflate')
  let threw = false
  try { readZipEntries(Buffer.from('not a zip at all, definitely not')) } catch { threw = true }
  assert(threw, 'не-ZIP трябва да хвърля')
})

await check('[C6] proto манифест: декодира факти; приема boolean само като compiled_item; откриваме нарушения', () => {
  const expected = { applicationId: 'bg.pika.app', versionCode: '1', versionName: '1.0' }
  const evalOf = (buf: Buffer) => evaluateManifestFacts(collectManifestFacts(decodeProtoXml(buf)), expected, policy)
  const failing = (buf: Buffer) => evalOf(buf).filter((c) => !c.ok).map((c) => c.label)
  assert(failing(manifestProto()).length === 0, `добрият манифест пада: ${failing(manifestProto()).join(', ')}`)
  // boolean стойности, записани само като compiled_item (без низ)
  const onlyItem = manifestProto({ app: [{ name: 'android:allowBackup', boolItem: false }, { name: 'android:usesCleartextTraffic', boolItem: false }] })
  assert(failing(onlyItem).length === 0, `compiled_item boolean не се чете: ${failing(onlyItem).join(', ')}`)
  assert(failing(manifestProto({ perms: ['android.permission.INTERNET', 'android.permission.CAMERA'] })).some((l) => l.startsWith('разрешения')), 'CAMERA не е отказано')
  assert(failing(manifestProto({ app: [{ name: 'android:allowBackup', value: 'true' }, { name: 'android:usesCleartextTraffic', value: 'false' }] })).includes('allowBackup=false'), 'allowBackup=true не е отказано')
  assert(failing(manifestProto({ app: [{ name: 'android:allowBackup', value: 'false' }] })).includes('usesCleartextTraffic=false'), 'липсващ cleartext не е отказан')
  assert(failing(manifestProto({ app: [{ name: 'android:allowBackup', value: 'false' }, { name: 'android:usesCleartextTraffic', value: 'false' }, { name: 'android:debuggable', value: 'true' }] })).includes('без debuggable'), 'debuggable не е отказано')
  assert(failing(manifestProto({ id: 'bg.pika.app.debug' })).includes('applicationId'), 'грешен applicationId не е отказан')
  assert(failing(manifestProto({ code: '2' })).includes('versionCode'), 'грешен versionCode не е отказан')
  assert(failing(manifestProto({ name: '1.0-debug' })).includes('versionName'), 'грешен versionName не е отказан')
  assert(failing(manifestProto({ target: '34' })).includes('targetSdk'), 'нисък targetSdk не е отказан')
  const exportedService = xmlNode('service', [{ name: 'android:name', value: 'x.Svc' }, { name: 'android:exported', value: 'true' }])
  assert(failing(manifestProto({ components: [exportedService] })).some((l) => l.startsWith('exported')), 'exported service не е отказан')
  // Библиотечният ProfileInstallReceiver е exported, но защитен със системното разрешение DUMP → допустим само така.
  const mainActivity = xmlNode('activity', [{ name: 'android:name', value: 'bg.pika.app.MainActivity' }, { name: 'android:exported', value: 'true' }])
  const profileInstall = (permission?: string) =>
    xmlNode('receiver', [
      { name: 'android:name', value: 'androidx.profileinstaller.ProfileInstallReceiver' },
      { name: 'android:exported', value: 'true' },
      ...(permission ? [{ name: 'android:permission', value: permission }] : []),
    ])
  assert(failing(manifestProto({ components: [mainActivity, profileInstall('android.permission.DUMP')] })).length === 0, 'защитеният ProfileInstallReceiver трябва да е допустим')
  assert(failing(manifestProto({ components: [mainActivity, profileInstall()] })).some((l) => l.startsWith('exported')), 'незащитен ProfileInstallReceiver не е отказан')
  assert(failing(manifestProto({ components: [mainActivity, profileInstall('android.permission.INTERNET')] })).some((l) => l.startsWith('exported')), 'ProfileInstallReceiver с грешно разрешение не е отказан')
  const otherReceiver = xmlNode('receiver', [{ name: 'android:name', value: 'x.Other' }, { name: 'android:exported', value: 'true' }, { name: 'android:permission', value: 'android.permission.DUMP' }])
  assert(failing(manifestProto({ components: [mainActivity, otherReceiver] })).some((l) => l.startsWith('exported')), 'непознат exported receiver (дори със защита) не е отказан')
})

await check('[C7] тайни: откриват се синтетични стойности, резултатът НЕ съдържа намереното; обикновен текст и медия не дават фалшиви тревоги', () => {
  const fakeStripe = `${'sk'}_${'live'}_${'A1b2C3d4E5f6G7h8I9j0K1l2'}`
  const fakeKeyBlock = `-----BEGIN ${'RSA'} PRIVATE KEY-----`
  const fakeGoogle = `${'AIza'}${'Sy'}${'A'.repeat(33)}`
  const fakeEnv = `${'STRIPE'}_SECRET_KEY=${'abcd1234efgh5678'}`
  const text = `var a="x";\n${fakeStripe}\n${fakeKeyBlock}\n${fakeGoogle}\n${fakeEnv}\nstorePassword=abc123\n`
  const findings = scanSecrets('base/assets/public/assets/index.js', Buffer.from(text), policy)
  const rules = new Set(findings.map((f) => f.rule))
  for (const r of ['stripe-secret-or-restricted-key', 'private-key-block', 'google-api-key', 'server-env-assignment', 'gradle-signing-password']) assert(rules.has(r), `не е намерено правило ${r}`)
  const serialized = JSON.stringify(findings)
  for (const secret of [fakeStripe, fakeGoogle, 'abcd1234efgh5678', 'abc123']) assert(!serialized.includes(secret), 'резултатът съдържа намерена стойност')
  assert(scanSecrets('base/assets/public/assets/index.js', Buffer.from('const publishable="pk_live_notasecret"; fetch("/api/shop")'), policy).length === 0, 'фалшива тревога (publishable ключ/обикновен код)')
  assert(scanSecrets('base/assets/x.png', Buffer.from(text), policy).length === 0, 'медийните файлове не се сканират')
  // Регресия: празна стойност следвана от нов ред (типично за .env.example) не е тайна — правилото не бива да прескача редове.
  assert(scanSecrets('server/.env.example', Buffer.from('STRIPE_SECRET_KEY=\nSTRIPE_WEBHOOK_SECRET=\nBREVO_API_KEY=\nCONTACT_TO_EMAIL=\n'), policy).length === 0, 'фалшива тревога при празни стойности на отделни редове')
})

await check('[C8] забранени файлове: keystore, .env, google-services.json, sourcemaps, ключове — да; обикновени ресурси — не', () => {
  const bad = findForbiddenFileNames(['base/assets/.env', 'base/assets/x/google-services.json', 'release.jks', 'a/b/upload.keystore', 'base/assets/public/assets/index-abc.js.map', 'keystore.properties', 'base/assets/id_rsa', 'base/assets/x.pem', 'base/assets/db.sqlite'], policy)
  assert(bad.length === 9, `очаквани 9, намерени ${bad.length}: ${bad.join(', ')}`)
  const good = findForbiddenFileNames(['base/assets/public/assets/index-abc.js', 'base/assets/public/favicon.svg', 'base/assets/capacitor.config.json', 'base/manifest/AndroidManifest.xml', 'base/dex/classes.dex', 'base/res/mipmap-hdpi/ic_launcher.png', 'base/assets/public/assets/environment.json'], policy)
  assert(good.length === 0, `фалшива тревога: ${good.join(', ')}`)
  // R8 mapping файлът на AGP е очакван от Google Play (разшифроване на crash отчети) — разрешен поименно; други .map остават забранени.
  assert(findForbiddenFileNames(['BUNDLE-METADATA/com.android.tools.build.obfuscation/proguard.map'], policy).length === 0, 'proguard.map на AGP трябва да е разрешен')
  assert(findForbiddenFileNames(['BUNDLE-METADATA/other/proguard.map', 'base/assets/public/assets/index.js.map'], policy).length === 2, 'други .map файлове трябва да са забранени')
})

// ── пълна проверка на синтетичен AAB ──
type AabOpts = { origin?: string; extraJs?: string; omitMarker?: boolean; textOnlyOrigin?: boolean; config?: Record<string, unknown>; manifest?: Buffer; extraFiles?: Array<{ name: string; data: string }> }
function syntheticAab(o: AabOpts = {}): string {
  const origin = o.origin ?? 'https://www.pika.bg'
  const cfg = o.config ?? { appId: 'bg.pika.app', appName: 'Pika.bg', server: { hostname: 'app.pika.bg', androidScheme: 'https' }, android: { allowMixedContent: false } }
  // Реалистичен bundle: origin-ът на сървъра е вграден структурно (модулна променлива + getter, както след минификация),
  // а константата https://www.pika.bg от SEO кода присъства винаги и НЕ е origin на сървъра.
  const inlined = o.textOnlyOrigin ? `const O="${origin}";` : `var e=\`${origin}\`;function t(){return e}function n(){return r(e)}`
  const js = `${inlined}const B="https://www.pika.bg";const L="https://www.pika.bg/privacy";${o.omitMarker ? '' : 'const G="native_payments_disabled";'}${o.extraJs ?? ''}`
  const zip = makeZip([
    { name: 'base/manifest/AndroidManifest.xml', data: o.manifest ?? manifestProto() },
    { name: 'base/assets/capacitor.config.json', data: JSON.stringify(cfg) },
    { name: 'base/assets/public/index.html', data: '<html></html>' },
    { name: 'base/assets/public/assets/index-abc123.js', data: js, deflate: true },
    { name: 'base/dex/classes.dex', data: Buffer.from('dex\n035\0fake') },
    ...(o.extraFiles ?? []),
  ])
  const dir = mkdtempSync(join(tmpdir(), 'pika-aab-test-'))
  const file = join(dir, 'app-release.aab')
  writeFileSync(file, zip)
  return file
}
const ctxOf = (channel: string, origin: string) => ({ channel, origin, applicationId: 'bg.pika.app', versionCode: '1', versionName: '1.0' })
const failedLabels = (file: string, channel: string, origin: string): string[] =>
  verifyArtifact(file, ctxOf(channel, origin), policy).checks.filter((c: { ok: boolean }) => !c.ok).map((c: { label: string }) => c.label)
const cleanup = (file: string) => rmSync(dirname(file), { recursive: true, force: true })

await check('[C8b] extractInlinedServerOrigins: намира само структурно вградения origin (различни кавички/имена), не обикновени низове', () => {
  assert(extractInlinedServerOrigins('var e=`https://a.pika.bg`;function t(){return e}function n(){return r(e)}').join() === 'https://a.pika.bg', 'backtick')
  assert(extractInlinedServerOrigins('const $k="https://b.pika.bg";function _x(){return $k}').join() === 'https://b.pika.bg', 'двойни кавички, $ в името')
  assert(extractInlinedServerOrigins("let q = 'https://c.pika.bg' ; function g(){ return q }").join() === 'https://c.pika.bg', "единични кавички и интервали")
  assert(extractInlinedServerOrigins('const BASE="https://www.pika.bg";fetch(BASE+"/x")').length === 0, 'обикновена константа без getter')
  // адрес с път се връща ЦЕЛИЯТ (не се „подрязва“ до origin) → разминава се с очаквания чист origin и проверката пада
  assert(extractInlinedServerOrigins('var e="https://a.pika.bg/path";function t(){return e}').join() === 'https://a.pika.bg/path', 'адрес с път трябва да се върне непроменен')
  assert(extractInlinedServerOrigins('var e="http://a.pika.bg";function t(){return e}').length === 0, 'http не се приема')
})

await check('[C9] синтетичен production AAB: всичко минава, освен подписа (не е подписан)', () => {
  const f = syntheticAab()
  try {
    const failedOnes = failedLabels(f, 'production', 'https://www.pika.bg')
    assert(failedOnes.length === 1 && failedOnes[0] === 'артефактът е подписан', `пада: ${failedOnes.join(' | ')}`)
  } finally { cleanup(f) }
})

await check('[C10] production AAB със staging/тунел адрес, липсващ маркер, тайна, забранен файл или debug в конфигурацията → пада', () => {
  const cases: Array<[string, AabOpts, string, string]> = [
    ['staging origin в production канал', { origin: 'https://mobile-test.pika.bg' }, 'production', 'https://www.pika.bg'],
    ['чужд *.pika.bg адрес в production bundle', { extraJs: 'const S="https://mobile-test.pika.bg";' }, 'production', 'https://www.pika.bg'],
    ['тунел в bundle', { extraJs: 'const T="https://abc.trycloudflare.com";' }, 'production', 'https://www.pika.bg'],
    ['тайна в bundle', { extraJs: `const K="${'sk'}_${'live'}_${'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2'}";` }, 'production', 'https://www.pika.bg'],
    ['.env в артефакта', { extraFiles: [{ name: 'base/assets/.env', data: 'A=1' }] }, 'production', 'https://www.pika.bg'],
    ['google-services.json в артефакта', { extraFiles: [{ name: 'base/assets/google-services.json', data: '{}' }] }, 'production', 'https://www.pika.bg'],
    ['service worker в артефакта', { extraFiles: [{ name: 'base/assets/public/sw.js', data: '//sw' }] }, 'production', 'https://www.pika.bg'],
    ['debugging=true в конфигурацията', { config: { appId: 'bg.pika.app', server: { hostname: 'app.pika.bg', androidScheme: 'https' }, android: { webContentsDebuggingEnabled: true } } }, 'production', 'https://www.pika.bg'],
    ['live reload (server.url)', { config: { appId: 'bg.pika.app', server: { hostname: 'app.pika.bg', androidScheme: 'https', url: 'http://10.0.2.2:5173' } } }, 'production', 'https://www.pika.bg'],
    ['липсва native защита на плащанията', { omitMarker: true }, 'production', 'https://www.pika.bg'],
    ['origin само като текст, не е вграден като origin на сървъра', { textOnlyOrigin: true }, 'production', 'https://www.pika.bg'],
    ['staging билд, проверяван като production (константата www.pika.bg не бива да заблуждава)', { origin: 'https://mobile-test.pika.bg' }, 'production', 'https://www.pika.bg'],
    ['грешен applicationId в манифеста', { manifest: manifestProto({ id: 'com.example.other' }) }, 'production', 'https://www.pika.bg'],
    ['допълнително разрешение (CAMERA) в манифеста', { manifest: manifestProto({ perms: ['android.permission.INTERNET', 'android.permission.CAMERA'] }) }, 'production', 'https://www.pika.bg'],
  ]
  for (const [label, opts, ch, origin] of cases) {
    const f = syntheticAab(opts)
    try {
      const bad = failedLabels(f, ch, origin).filter((l) => l !== 'артефактът е подписан')
      assert(bad.length > 0, `„${label}“ не е отхвърлено`)
    } finally { cleanup(f) }
  }
})

await check('[C11] синтетичен staging AAB: приема staging origin; production origin в staging канал се отказва', () => {
  const f = syntheticAab({ origin: 'https://mobile-test.pika.bg' })
  try {
    const okOnes = failedLabels(f, 'staging', 'https://mobile-test.pika.bg').filter((l) => l !== 'артефактът е подписан')
    assert(okOnes.length === 0, `staging пада: ${okOnes.join(' | ')}`)
    assert(failedLabels(f, 'staging', 'https://www.pika.bg').some((l) => l.startsWith('origin за канал')), 'production origin в staging канал не е отказан')
  } finally { cleanup(f) }
})

console.log(`\nPassed: ${passed}, Failed: ${failed}`)
if (failed > 0) {
  process.exit(1)
}
