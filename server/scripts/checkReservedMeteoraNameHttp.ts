import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Реален HTTP тест на /api/profile/check-name (резервирани имена МЕТЕОРА и Silence):
// копира server/src в изолирана временна папка с празна база, пуска истински
// процес на свободен порт и не праща имейли (режим на регистрация 'direct').
// Собственикът се симулира САМО в тестовата база (profile_id се пренаписва).
const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OWNER_ID = '2491bc81-8aea-4412-82c5-463da34d089e' // МЕТЕОРА
const SILENCE_OWNER_ID = '72d4189e-c4c1-49a4-a57d-d1478a12850e' // Silence
const RESERVED_MESSAGE = 'Това име е резервирано и не може да бъде използвано.'
const PASSWORD = 'CheckNameReal1!'

let passed = 0
let failed = 0
function assert(c: boolean, m: string): void { if (!c) throw new Error(m) }
async function check(label: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); passed++; console.log(`PASS ${label}`) } catch (e) { failed++; console.error(`FAIL ${label}: ${e instanceof Error ? e.message : e}`) }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      if (!a || typeof a === 'string') { s.close(() => rej(new Error('no port'))); return }
      s.close(() => res(a.port))
    })
  })
}

type Running = { child: ChildProcessWithoutNullStreams; output: () => string }
function startServer(serverDir: string, port: number): Running {
  const chunks: string[] = []
  const child = spawn(process.execPath, [join('node_modules', 'tsx', 'dist', 'cli.mjs'), join('src', 'index.ts')], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: String(port),
      EMAIL_VERIFICATION_CODE_SECRET: 'check-name-real-secret-0123456789abcdef-xyz',
      BELOT_GAME_WORKER_TICK_MODE: 'worker-candidate',
      BELOT_GAME_WORKER_COUNT: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
  child.stdout.on('data', (c: string) => chunks.push(c)); child.stderr.on('data', (c: string) => chunks.push(c))
  return { child, output: () => chunks.join('') }
}
async function stopServer(s: Running): Promise<void> {
  if (s.child.exitCode !== null) return
  s.child.kill('SIGTERM')
  await new Promise<void>((res) => {
    const t = setTimeout(() => { s.child.kill('SIGKILL'); res() }, 10_000)
    s.child.once('exit', () => { clearTimeout(t); res() })
  })
}
async function waitReady(port: number, s: Running): Promise<void> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (s.child.exitCode !== null) throw new Error(`exited early:\n${s.output().slice(-2000)}`)
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return } catch { /* retry */ }
    await sleep(150)
  }
  throw new Error(`not ready:\n${s.output().slice(-2000)}`)
}

async function post(port: number, path: string, body: unknown): Promise<{ status: number; body: any; cookie: string | null }> {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return { status: r.status, body: await r.json().catch(() => ({})), cookie: r.headers.get('set-cookie')?.split(';')[0] ?? null }
}
async function checkName(port: number, name: string, cookie?: string): Promise<{ status: number; raw: string }> {
  const r = await fetch(`http://127.0.0.1:${port}/api/profile/check-name?name=${encodeURIComponent(name)}`, cookie ? { headers: { Cookie: cookie } } : {})
  return { status: r.status, raw: await r.text() }
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'belot-check-name-real-'))
  const serverDir = join(root, 'server')
  await mkdir(serverDir, { recursive: true })
  await cp(join(serverRoot, 'src'), join(serverDir, 'src'), { recursive: true })
  await mkdir(join(serverDir, 'database', 'data'), { recursive: true })
  await cp(join(serverRoot, 'database', 'migrations'), join(serverDir, 'database', 'migrations'), { recursive: true })
  await cp(join(serverRoot, 'package.json'), join(serverDir, 'package.json'))
  try { await cp(join(serverRoot, 'dist'), join(serverDir, 'dist'), { recursive: true }) } catch { /* optional */ }
  await symlink(join(serverRoot, 'node_modules'), join(serverDir, 'node_modules'), 'junction')
  await symlink(join(serverRoot, '..', 'node_modules'), join(root, 'node_modules'), 'junction')
  const dbFile = join(serverDir, 'database', 'data', 'belot-v2.sqlite')

  let server: Running | null = null
  try {
    // 1) Първи старт: регистрираме „собственик-кандидат“ и обикновен играч.
    let port = await getFreePort()
    server = startServer(serverDir, port)
    await waitReady(port, server)
    await stopServer(server)
    const seed = new DatabaseSync(dbFile)
    seed.prepare(`INSERT INTO admin_settings (setting_key, setting_value) VALUES ('registration_verification_mode','direct') ON CONFLICT(setting_key) DO UPDATE SET setting_value='direct'`).run()
    seed.close()
    port = await getFreePort()
    server = startServer(serverDir, port)
    await waitReady(port, server)
    const regOwner = await post(port, '/api/auth/register', { email: 'owner@example.test', password: PASSWORD, displayName: 'Owner Candidate', gender: 'male', visitorId: randomUUID() })
    assert(regOwner.status === 200 && regOwner.body.ok === true, `register owner: ${regOwner.status} ${regOwner.body.message}`)
    const regPlain = await post(port, '/api/auth/register', { email: 'plain@example.test', password: PASSWORD, displayName: 'Plain Player', gender: 'male', visitorId: randomUUID() })
    assert(regPlain.status === 200 && regPlain.body.ok === true, `register plain: ${regPlain.status} ${regPlain.body.message}`)
    const regSilence = await post(port, '/api/auth/register', { email: 'silence@example.test', password: PASSWORD, displayName: 'Silence Candidate', gender: 'male', visitorId: randomUUID() })
    assert(regSilence.status === 200 && regSilence.body.ok === true, `register silence: ${regSilence.status} ${regSilence.body.message}`)
    const oldOwnerId: string = regOwner.body.session.profile.profileId
    const oldSilenceOwnerId: string = regSilence.body.session.profile.profileId
    await stopServer(server)

    // 2) Само в ТЕСТОВАТА база: даваме на кандидата истинския profile_id на собственика.
    const db = new DatabaseSync(dbFile)
    db.exec('PRAGMA foreign_keys = OFF;')
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>
    for (const { name } of tables) {
      const cols = db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>
      if (cols.some((c) => c.name === 'profile_id')) {
        db.prepare(`UPDATE "${name}" SET profile_id = ? WHERE profile_id = ?`).run(OWNER_ID, oldOwnerId)
        db.prepare(`UPDATE "${name}" SET profile_id = ? WHERE profile_id = ?`).run(SILENCE_OWNER_ID, oldSilenceOwnerId)
      }
    }
    const check1 = db.prepare(`SELECT display_name FROM profiles WHERE profile_id = ?`).get(OWNER_ID) as { display_name: string } | undefined
    assert(check1?.display_name === 'Owner Candidate', 'owner id remap failed')
    const check2 = db.prepare(`SELECT display_name FROM profiles WHERE profile_id = ?`).get(SILENCE_OWNER_ID) as { display_name: string } | undefined
    assert(check2?.display_name === 'Silence Candidate', 'silence owner id remap failed')
    db.close()

    // 3) Втори старт и вход.
    port = await getFreePort()
    server = startServer(serverDir, port)
    await waitReady(port, server)
    const ownerLogin = await post(port, '/api/auth/login', { email: 'owner@example.test', password: PASSWORD })
    assert(ownerLogin.status === 200 && ownerLogin.cookie !== null, `owner login ${ownerLogin.status}`)
    assert(ownerLogin.body.session.profile.profileId === OWNER_ID, `session profile=${ownerLogin.body.session.profile.profileId}`)
    const plainLogin = await post(port, '/api/auth/login', { email: 'plain@example.test', password: PASSWORD })
    assert(plainLogin.status === 200 && plainLogin.cookie !== null, 'plain login')
    const silenceLogin = await post(port, '/api/auth/login', { email: 'silence@example.test', password: PASSWORD })
    assert(silenceLogin.status === 200 && silenceLogin.cookie !== null, 'silence login')
    assert(silenceLogin.body.session.profile.profileId === SILENCE_OWNER_ID, `silence session profile=${silenceLogin.body.session.profile.profileId}`)
    const silenceCookie = silenceLogin.cookie!
    const ownerCookie = ownerLogin.cookie!
    const plainCookie = plainLogin.cookie!

    const reservedBody = JSON.stringify({ available: false, reason: 'reserved', message: RESERVED_MESSAGE })

    await check('[1] анонимен: резервирани варианти → available:false + reason + точното съобщение', async () => {
      for (const name of ['МЕТЕОРА', 'METEOPA', 'метеора', 'meteopa', 'М Е Т Е О Р А', 'МEТЕОРА', 'ＭＥＴＥＯＰＡ']) {
        const r = await checkName(port, name)
        assert(r.status === 200 && r.raw === reservedBody, `${name}: ${r.status} ${r.raw}`)
      }
    })

    await check('[2] обикновен потребител (сесия): същият отказ', async () => {
      for (const name of ['МЕТЕОРА', 'METEOPA', 'мЕтЕоРа']) {
        const r = await checkName(port, name, plainCookie)
        assert(r.status === 200 && r.raw === reservedBody, `${name}: ${r.status} ${r.raw}`)
      }
    })

    await check('[3] истинският собственик (сесия): без отказ за резервирано; смесеният остава забранен', async () => {
      for (const name of ['МЕТЕОРА', 'METEOPA', 'метеора']) {
        const r = await checkName(port, name, ownerCookie)
        assert(r.status === 200 && r.raw === JSON.stringify({ available: true }), `${name}: ${r.status} ${r.raw}`)
      }
      const mixed = await checkName(port, 'МEТЕОРА', ownerCookie)
      assert(mixed.status === 200 && mixed.raw === JSON.stringify({ available: false }), `mixed: ${mixed.status} ${mixed.raw}`)
    })

    await check('[4] фалшива бисквитка не дава права на собственик', async () => {
      const r = await checkName(port, 'МЕТЕОРА', 'belot_session=forged-token')
      assert(r.status === 200 && r.raw === reservedBody, `${r.status} ${r.raw}`)
    })

    // Silence: 8 азбучни варианта (e,c,e ↔ кирилски е,с,е) × горен/долен/редуващ се регистър.
    const silenceForms: string[] = []
    for (let mask = 0; mask < 8; mask++) {
      const letters = ['S', 'i', 'l', mask & 1 ? 'е' : 'e', 'n', mask & 2 ? 'с' : 'c', mask & 4 ? 'е' : 'e']
      const base = letters.join('')
      silenceForms.push(
        base,
        base.toLocaleUpperCase('bg-BG'),
        base.toLocaleLowerCase('bg-BG'),
        Array.from(base).map((ch, i) => (i % 2 === 0 ? ch.toLocaleLowerCase('bg-BG') : ch.toLocaleUpperCase('bg-BG'))).join(''),
      )
    }

    await check('[S1] Silence, анонимен: 8 варианта × регистри (+ интервали, fullwidth) → резервирано', async () => {
      assert(new Set(silenceForms).size === 32, `distinct forms=${new Set(silenceForms).size}`)
      for (const name of [...silenceForms, 'S i l e n c e', 'Ｓｉｌｅｎｃｅ', 'Silеnсе']) {
        const r = await checkName(port, name)
        assert(r.status === 200 && r.raw === reservedBody, `${name}: ${r.status} ${r.raw}`)
      }
    })

    await check('[S2] Silence, обикновен потребител, собственик на МЕТЕОРА и фалшива бисквитка → резервирано', async () => {
      for (const name of silenceForms) {
        for (const cookie of [plainCookie, ownerCookie, 'belot_session=forged-token']) {
          const r = await checkName(port, name, cookie)
          assert(r.status === 200 && r.raw === reservedBody, `${name}: ${r.status} ${r.raw}`)
        }
      }
    })

    await check('[S3] Silence, истинският собственик: без отказ за резервирано; смесеният остава забранен; няма кръстосано изключение', async () => {
      for (const name of ['Silence', 'SILENCE', 'silence']) {
        const r = await checkName(port, name, silenceCookie)
        assert(r.status === 200 && r.raw === JSON.stringify({ available: true }), `${name}: ${r.status} ${r.raw}`)
      }
      const mixed = await checkName(port, 'Silеnce', silenceCookie)
      assert(mixed.status === 200 && mixed.raw === JSON.stringify({ available: false }), `mixed: ${mixed.status} ${mixed.raw}`)
      const crossMeteora = await checkName(port, 'МЕТЕОРА', silenceCookie)
      assert(crossMeteora.status === 200 && crossMeteora.raw === reservedBody, `cross: ${crossMeteora.raw}`)
      const crossSilence = await checkName(port, 'Silence', ownerCookie)
      assert(crossSilence.status === 200 && crossSilence.raw === reservedBody, `cross2: ${crossSilence.raw}`)
    })

    await check('[S4] Silence: близки имена не се засягат (точно съвпадение)', async () => {
      for (const name of ['Silence2', 'Silent', 'Silence Pro']) {
        const r = await checkName(port, name)
        assert(r.status === 200 && r.raw === JSON.stringify({ available: true }), `${name}: ${r.status} ${r.raw}`)
      }
    })

    await check('[5] обикновени имена: форматът на отговора е непроменен', async () => {
      const free = await checkName(port, 'Свободно Име')
      assert(free.status === 200 && free.raw === JSON.stringify({ available: true }), `free: ${free.status} ${free.raw}`)
      const taken = await checkName(port, 'plain player')
      assert(taken.status === 200 && taken.raw === JSON.stringify({ available: false }), `taken: ${taken.status} ${taken.raw}`)
      const ownTakenBySelf = await checkName(port, 'Plain Player', plainCookie)
      assert(ownTakenBySelf.status === 200 && ownTakenBySelf.raw === JSON.stringify({ available: true }), `own: ${ownTakenBySelf.raw}`)
      const invalid = await checkName(port, 'Иван-Петров')
      assert(invalid.status === 200 && invalid.raw === JSON.stringify({ available: false }), `invalid: ${invalid.raw}`)
      const pika = await checkName(port, 'PIKABG')
      assert(pika.status === 200 && pika.raw === JSON.stringify({ available: false }), `pika: ${pika.raw}`)
      const near = await checkName(port, 'Метеор')
      assert(near.status === 200 && near.raw === JSON.stringify({ available: true }), `near: ${near.raw}`)
    })
  } finally {
    if (server) await stopServer(server)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
  console.log(`\ncheck-name real HTTP: ${passed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
}
await main()
