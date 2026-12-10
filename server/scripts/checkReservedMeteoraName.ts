import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import {
  OFFICIAL_METEORA_PROFILE_ID,
  OFFICIAL_PIKA_PROFILE_ID,
  OFFICIAL_SILENCE_PROFILE_ID,
  PROFILE_DISPLAY_NAME_MIXED_ALPHABETS_MESSAGE,
  PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE,
  getReservedLookalikeDisplayNameKey,
  validateProfileDisplayName,
} from '../src/db/normalizeProfileIdentityText.js'
import { createAuthStore } from '../src/db/authStore.js'
import { createPlayerProgressStore } from '../src/db/playerProgressStore.js'

// Резервации на имената МЕТЕОРА (128 кирилица/латиница варианта) и Silence
// (8 варианта × 128 регистъра = 1024) — виж RESERVED_DISPLAY_NAME_RULES в
// normalizeProfileIdentityText.ts.

const TEST_REGISTRATION_SECRET = 'reserved-meteora-name-test-secret-0123456789'
const FORMER_ZAKONA_PROFILE_ID = '5559ea81-7a04-42c3-9fa8-7c46782d6960'
const OTHER_PROFILE_ID = '0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const migrationsDir = resolve(serverRoot, 'database/migrations')

let passed = 0
let failed = 0

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed++
    console.log(`PASS ${label}`)
  } catch (error) {
    failed++
    console.error(`FAIL ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function applyMigrations(databaseFilePath: string): Promise<void> {
  const db = new DatabaseSync(databaseFilePath, { open: true, enableForeignKeyConstraints: true })
  db.exec('PRAGMA foreign_keys = ON;')
  const migrationFiles = readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort()
  for (const file of migrationFiles) {
    db.exec(await readFile(join(migrationsDir, file), 'utf8'))
  }
  db.close()
}

const CYRILLIC_LETTERS = Array.from('МЕТЕОРА')
const LATIN_LETTERS = Array.from('METEOPA')

/** Всичките 2^7 = 128 комбинации (маска: бит i = 1 → кирилската буква на позиция i). */
function buildAllVariants(): string[] {
  const variants: string[] = []
  for (let mask = 0; mask < 128; mask++) {
    variants.push(
      CYRILLIC_LETTERS.map((cyr, index) => (((mask >> index) & 1) === 1 ? cyr : LATIN_LETTERS[index])).join(''),
    )
  }
  return variants
}

const SILENCE_LATIN = Array.from('Silence')
// Позиции със заместител: e(3) → е, c(5) → с, e(6) → е.
const SILENCE_CYRILLIC_SUBSTITUTES = new Map<number, string>([[3, 'е'], [5, 'с'], [6, 'е']])

/** 2^3 = 8 азбучни варианта × 2^7 = 128 комбинации от регистър = 1024 низа. */
function buildAllSilenceForms(): { letterVariants: string[]; forms: string[] } {
  const letterVariants: string[] = []
  const substitutedPositions = [3, 5, 6]
  for (let mask = 0; mask < 8; mask++) {
    letterVariants.push(
      SILENCE_LATIN.map((ch, index) => {
        const bit = substitutedPositions.indexOf(index)
        return bit >= 0 && ((mask >> bit) & 1) === 1 ? (SILENCE_CYRILLIC_SUBSTITUTES.get(index) as string) : ch
      }).join(''),
    )
  }
  const forms: string[] = []
  for (const variant of letterVariants) {
    const letters = Array.from(variant.toLocaleLowerCase('bg-BG'))
    for (let caseMask = 0; caseMask < 128; caseMask++) {
      forms.push(
        letters.map((ch, index) => (((caseMask >> index) & 1) === 1 ? ch.toLocaleUpperCase('bg-BG') : ch)).join(''),
      )
    }
  }
  return { letterVariants, forms }
}

function alternateCase(value: string): string {
  return Array.from(value)
    .map((ch, index) => (index % 2 === 0 ? ch.toLocaleLowerCase('bg-BG') : ch.toLocaleUpperCase('bg-BG')))
    .join('')
}

function isPureScript(value: string): boolean {
  return value === 'МЕТЕОРА' || value === 'METEOPA'
}

async function main(): Promise<void> {
  const variants = buildAllVariants()

  await check('[1] точно 128 различни комбинации; ключът им е един', () => {
    assert(variants.length === 128, `variants=${variants.length}`)
    assert(new Set(variants).size === 128, 'duplicates in variants')
    for (const variant of variants) {
      for (const form of [variant, variant.toLocaleLowerCase('bg-BG'), alternateCase(variant)]) {
        const key = getReservedLookalikeDisplayNameKey(form)
        assert(key === 'METEOPA', `key(${form})=${key}`)
      }
    }
  })

  await check('[2] всички 128 × (главни, малки, смесен регистър) са отхвърлени за не-собственик', () => {
    let rejected = 0
    for (const variant of variants) {
      for (const form of [variant, variant.toLocaleLowerCase('bg-BG'), alternateCase(variant)]) {
        for (const profileId of [undefined, null, OTHER_PROFILE_ID, FORMER_ZAKONA_PROFILE_ID, 'not-a-uuid', '']) {
          const result = validateProfileDisplayName(form, { profileId })
          assert(!result.ok, `accepted ${form} for ${String(profileId)}`)
          if (!result.ok) {
            assert(result.code === 'RESERVED_NAME', `${form}: code=${result.code}`)
            assert(result.reason === 'reserved-name', `${form}: reason=${result.reason}`)
            assert(result.message === PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE, `${form}: message=${result.message}`)
          }
        }
        rejected++
      }
    }
    assert(rejected === 128 * 3, `rejected=${rejected}`)
    assert(
      PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE === 'Това име е резервирано и не може да бъде използвано.',
      'message text differs from the required one',
    )
  })

  await check('[3] интервали и невидими символи не заобикалят резервацията', () => {
    const reservedForms = [
      'М Е Т Е О Р А',
      'M E T E O P A',
      'МЕТ  ЕОРА',
      'ME TEOPA', // NBSP → интервал след NFKC
      'МЕТ　ЕОРА', // идеографски интервал
      'ＭＥＴＥＯＰＡ', // fullwidth → NFKC
      'метеора',
      'meteopa',
      '  МЕТЕОРА  ',
    ]
    for (const name of reservedForms) {
      const result = validateProfileDisplayName(name, { profileId: OTHER_PROFILE_ID })
      assert(!result.ok && result.code === 'RESERVED_NAME', `${JSON.stringify(name)} → ${result.ok ? 'ok' : result.code}`)
    }

    // Невидимите/комбиниращите символи не минават форматната проверка (и в никой
    // случай не се приемат).
    const hidden = ['МЕТ​ЕОРА', 'МЕТ‍ЕОРА', 'МЕТ﻿ЕОРА', 'МЕТ­ЕОРА', 'МЕТ⁠ЕОРА', 'МЕТЕО́РА', 'МЕТ\u0000ЕОРА']
    for (const name of hidden) {
      const result = validateProfileDisplayName(name, { profileId: OTHER_PROFILE_ID })
      assert(!result.ok, `hidden-char name accepted: ${JSON.stringify(name)}`)
    }
    // Самият ключ също игнорира невидими символи (защита в дълбочина).
    assert(getReservedLookalikeDisplayNameKey('М​Е́Т Е О Р А') === 'METEOPA', 'key does not strip hidden chars')
  })

  await check('[4] точно съвпадение: други имена не се засягат', () => {
    for (const name of ['Метеор', 'Meteor', 'МЕТЕОРА2', 'METEOPA1', 'Метеора Про', 'Мега METEOPA', 'Мария', 'Teodora', 'Иван Петров']) {
      const result = validateProfileDisplayName(name, { profileId: OTHER_PROFILE_ID })
      // „Мега METEOPA“ е смесено → отхвърлено от старото правило, не от резервацията.
      if (name === 'Мега METEOPA') {
        assert(!result.ok && result.code === 'MIXED_ALPHABETS', `${name}: ${result.ok ? 'ok' : result.code}`)
      } else {
        assert(result.ok, `${name} rejected: ${result.ok ? '' : `${result.code} ${result.message}`}`)
      }
    }
  })

  await check('[5] собственикът (само доверен profile_id) използва варианти, които минават останалите правила', () => {
    for (const variant of variants) {
      for (const form of [variant, variant.toLocaleLowerCase('bg-BG'), alternateCase(variant)]) {
        const result = validateProfileDisplayName(form, { profileId: OFFICIAL_METEORA_PROFILE_ID })
        const pure = isPureScript(variant)
        if (pure) {
          assert(result.ok, `owner rejected pure ${form}: ${result.ok ? '' : result.code}`)
        } else {
          // Смесването остава забранено и за собственика.
          assert(!result.ok && result.code === 'MIXED_ALPHABETS', `owner mixed ${form}: ${result.ok ? 'ok' : result.code}`)
          if (!result.ok) assert(result.message === PROFILE_DISPLAY_NAME_MIXED_ALPHABETS_MESSAGE, 'mixed message changed')
        }
      }
    }
    const upper = validateProfileDisplayName('МЕТЕОРА', { profileId: OFFICIAL_METEORA_PROFILE_ID.toUpperCase() })
    assert(upper.ok, 'UUID case must not matter for the trusted id')
  })

  await check('[6] PIKA защитата е непроменена', () => {
    const other = validateProfileDisplayName('PIKABG', { profileId: OTHER_PROFILE_ID })
    assert(!other.ok && other.code === 'RESERVED_PIKA_NAME', 'PIKABG not reserved for others')
    const spaced = validateProfileDisplayName('П И К А Б Г', { profileId: OTHER_PROFILE_ID })
    assert(!spaced.ok && spaced.code === 'RESERVED_PIKA_NAME', 'ПИКАБГ not reserved for others')
    const official = validateProfileDisplayName('PIKABG', {
      profileId: OFFICIAL_PIKA_PROFILE_ID,
      officialPikaProfileId: OFFICIAL_PIKA_PROFILE_ID,
    })
    assert(official.ok, 'official PIKA lost its exception')
    // Собственикът на МЕТЕОРА няма изключение за PIKA и обратното.
    const meteoraOwnerPika = validateProfileDisplayName('PIKABG', {
      profileId: OFFICIAL_METEORA_PROFILE_ID,
      officialPikaProfileId: OFFICIAL_PIKA_PROFILE_ID,
    })
    assert(!meteoraOwnerPika.ok && meteoraOwnerPika.code === 'RESERVED_PIKA_NAME', 'METEORA owner got a PIKA exception')
    const pikaOwnerMeteora = validateProfileDisplayName('МЕТЕОРА', {
      profileId: OFFICIAL_PIKA_PROFILE_ID,
      officialPikaProfileId: OFFICIAL_PIKA_PROFILE_ID,
    })
    assert(!pikaOwnerMeteora.ok && pikaOwnerMeteora.code === 'RESERVED_NAME', 'PIKA owner got a METEORA exception')
  })

  await check('[7] check-name: сървърът връща reason/message и запазва `available`', async () => {
    const source = await readFile(resolve(serverRoot, 'src/index.ts'), 'utf8')
    const start = source.indexOf("requestUrl.pathname !== '/api/profile/check-name'")
    assert(start >= 0, 'check-name handler not found')
    const body = source.slice(start, start + 2600)
    assert(body.includes('excludedProfileId'), 'owner is not derived from the session id')
    assert(body.includes("nameValidation.code === 'RESERVED_NAME'"), 'reserved branch missing')
    assert(body.includes('available: false'), 'available:false missing in reserved response')
    assert(body.includes("reason: 'reserved'") && body.includes('message: nameValidation.message'), 'reason/message missing')
    assert(body.includes('sendJsonResponse(res, 200, { available })'), 'plain { available } response changed')

    const client = await readFile(resolve(serverRoot, '../src/app/lobby/renderLobbyScreen.ts'), 'utf8')
    assert(client.includes("data.reason === 'reserved'"), 'client does not show the reserved message')
  })

  const silence = buildAllSilenceForms()

  await check('[S1] Silence: 8 азбучни варианта × 128 регистъра = 1024 различни низа с един ключ', () => {
    assert(silence.letterVariants.length === 8, `letterVariants=${silence.letterVariants.length}`)
    assert(new Set(silence.letterVariants).size === 8, 'duplicate letter variants')
    assert(silence.forms.length === 1024, `forms=${silence.forms.length}`)
    assert(new Set(silence.forms).size === 1024, `distinct forms=${new Set(silence.forms).size}`)
    for (const form of silence.forms) {
      const key = getReservedLookalikeDisplayNameKey(form)
      assert(key === 'SILENCE', `key(${form})=${key}`)
    }
  })

  await check('[S2] Silence: всички 1024 са отхвърлени за не-собственик с точния код и съобщение', () => {
    for (const form of silence.forms) {
      for (const profileId of [undefined, null, OTHER_PROFILE_ID, OFFICIAL_METEORA_PROFILE_ID, 'not-a-uuid', '']) {
        const result = validateProfileDisplayName(form, { profileId })
        assert(!result.ok, `accepted ${form} for ${String(profileId)}`)
        if (!result.ok) {
          assert(result.code === 'RESERVED_NAME' && result.reason === 'reserved-name', `${form}: ${result.code}/${result.reason}`)
          assert(result.message === PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE, `${form}: message=${result.message}`)
        }
      }
    }
  })

  await check('[S3] Silence: интервали, NFKC и невидими символи не заобикалят резервацията', () => {
    const reservedForms = [
      'S i l e n c e',
      'Si lеn се', // кирилски е, с
      'Sil  ence',
      'Sil\u00A0ence', // NBSP
      'Sil\u3000ence', // идеографски интервал
      'Ｓｉｌｅｎｃｅ', // fullwidth → NFKC
      '  Silence  ',
      'SILENCE',
      'silence',
    ]
    for (const name of reservedForms) {
      const result = validateProfileDisplayName(name, { profileId: OTHER_PROFILE_ID })
      assert(!result.ok && result.code === 'RESERVED_NAME', `${JSON.stringify(name)} → ${result.ok ? 'ok' : result.code}`)
    }
    const hidden = ['Sil\u200Bence', 'Sil\u200Dence', 'Sil\uFEFFence', 'Sil\u00ADence', 'Sil\u2060ence', 'Sile\u0301nce', 'Sil\u0000ence']
    for (const name of hidden) {
      const result = validateProfileDisplayName(name, { profileId: OTHER_PROFILE_ID })
      assert(!result.ok, `hidden-char name accepted: ${JSON.stringify(name)}`)
    }
    assert(getReservedLookalikeDisplayNameKey('S\u200Bi l\u0338е n с е') === 'SILENCE', 'key does not strip hidden chars')
  })

  await check('[S4] Silence: точно съвпадение — други имена не се засягат', () => {
    for (const name of ['Silence2', 'Silent', 'Silence Pro', 'Силенсе', 'Silent Night', 'Sience']) {
      const result = validateProfileDisplayName(name, { profileId: OTHER_PROFILE_ID })
      assert(result.ok, `${name} rejected: ${result.ok ? '' : `${result.code} ${result.message}`}`)
    }
  })

  await check('[S5] Silence: собственикът ползва само чистата латиница; смесването остава забранено', () => {
    for (const form of silence.forms) {
      const result = validateProfileDisplayName(form, { profileId: OFFICIAL_SILENCE_PROFILE_ID })
      const isPureLatin = form.toLocaleLowerCase('bg-BG') === 'silence'
      if (isPureLatin) {
        assert(result.ok, `owner rejected pure ${form}: ${result.ok ? '' : result.code}`)
      } else {
        assert(!result.ok && result.code === 'MIXED_ALPHABETS', `owner mixed ${form}: ${result.ok ? 'ok' : result.code}`)
        if (!result.ok) assert(result.message === PROFILE_DISPLAY_NAME_MIXED_ALPHABETS_MESSAGE, 'mixed message changed')
      }
    }
    assert(validateProfileDisplayName('Silence', { profileId: OFFICIAL_SILENCE_PROFILE_ID.toUpperCase() }).ok, 'UUID case must not matter')
  })

  await check('[S6] изключенията не се смесват; МЕТЕОРА и PIKA са непроменени от добавянето на Silence', () => {
    const silenceOwnerMeteora = validateProfileDisplayName('МЕТЕОРА', { profileId: OFFICIAL_SILENCE_PROFILE_ID })
    assert(!silenceOwnerMeteora.ok && silenceOwnerMeteora.code === 'RESERVED_NAME', 'Silence owner got a METEORA exception')
    const meteoraOwnerSilence = validateProfileDisplayName('Silence', { profileId: OFFICIAL_METEORA_PROFILE_ID })
    assert(!meteoraOwnerSilence.ok && meteoraOwnerSilence.code === 'RESERVED_NAME', 'METEORA owner got a Silence exception')
    const pikaOwnerSilence = validateProfileDisplayName('Silence', {
      profileId: OFFICIAL_PIKA_PROFILE_ID,
      officialPikaProfileId: OFFICIAL_PIKA_PROFILE_ID,
    })
    assert(!pikaOwnerSilence.ok && pikaOwnerSilence.code === 'RESERVED_NAME', 'PIKA owner got a Silence exception')
    const silenceOwnerPika = validateProfileDisplayName('PIKABG', {
      profileId: OFFICIAL_SILENCE_PROFILE_ID,
      officialPikaProfileId: OFFICIAL_PIKA_PROFILE_ID,
    })
    assert(!silenceOwnerPika.ok && silenceOwnerPika.code === 'RESERVED_PIKA_NAME', 'Silence owner got a PIKA exception')
    assert(getReservedLookalikeDisplayNameKey('МЕТЕОРА') === 'METEOPA', 'METEORA key changed')
    assert(getReservedLookalikeDisplayNameKey('Метеор') === 'METEOP', 'unrelated key changed')
    const owner = validateProfileDisplayName('МЕТЕОРА', { profileId: OFFICIAL_METEORA_PROFILE_ID })
    assert(owner.ok, 'METEORA owner exception lost')
  })

  const tempDir = await mkdtemp(join(tmpdir(), 'belot-reserved-meteora-'))
  const dbPath = join(tempDir, 'reserved.sqlite')
  let progressStore: Awaited<ReturnType<typeof createPlayerProgressStore>> | null = null
  let authStore: Awaited<ReturnType<typeof createAuthStore>> | null = null
  let db: DatabaseSync | null = null

  try {
    await applyMigrations(dbPath)
    progressStore = await createPlayerProgressStore(dbPath)
    authStore = await createAuthStore(dbPath, progressStore, {
      registrationVerificationCodeSecret: TEST_REGISTRATION_SECRET,
    })
    db = new DatabaseSync(dbPath, { open: true })
    const localDb = db
    const localProgress = progressStore
    const localAuth = authStore

    function insertProfile(profileId: string, displayName: string): void {
      localDb.prepare(`
        INSERT INTO profiles (
          profile_id, account_id, profile_kind, username, normalized_username,
          display_name, normalized_display_name, status
        ) VALUES (?, NULL, 'human', ?, ?, ?, ?, 'active');
      `).run(profileId, displayName, displayName.toLocaleLowerCase('bg-BG'), displayName, displayName.toLocaleLowerCase('bg-BG'))
    }

    function balanceOf(profileId: string): number {
      const row = localDb.prepare(`SELECT yellow_coins_balance FROM profile_wallets WHERE profile_id = ?`).get(profileId) as
        | { yellow_coins_balance: number }
        | undefined
      return row?.yellow_coins_balance ?? -1
    }

    /** Брой редове във ВСИЧКИ таблици — доказва липса на каквито и да е записи. */
    function snapshotRowCounts(): string {
      const tables = localDb
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;`)
        .all() as Array<{ name: string }>
      const counts: Record<string, number> = {}
      for (const { name } of tables) {
        const row = localDb.prepare(`SELECT COUNT(*) AS c FROM "${name}";`).get() as { c: number }
        counts[name] = row.c
      }
      return JSON.stringify(counts)
    }

    function seedPayingProfile(profileId: string, displayName: string, coins: number): void {
      insertProfile(profileId, displayName)
      // Създава портфейла през същия код като реалното преименуване (цена 0).
      const ensured = localProgress.changeProfileDisplayName(profileId, `${displayName} Init`, 0)
      assert(ensured.ok, `seed rename failed for ${displayName}`)
      localDb.prepare(`UPDATE profile_wallets SET yellow_coins_balance = ? WHERE profile_id = ?`).run(coins, profileId)
    }

    await check('[8] платено преименуване: отказ преди удържане — без монети и без никакви записи', () => {
      seedPayingProfile(OTHER_PROFILE_ID, 'Plain Player', 500)
      const beforeBalance = balanceOf(OTHER_PROFILE_ID)
      const beforeRows = snapshotRowCounts()
      let attempts = 0
      for (const variant of variants) {
        for (const form of [variant, variant.toLocaleLowerCase('bg-BG')]) {
          const result = localProgress.changeProfileDisplayName(OTHER_PROFILE_ID, form, 100)
          assert(!result.ok, `rename to ${form} succeeded`)
          if (!result.ok) {
            assert(result.code === 'RESERVED_NAME', `${form}: code=${result.code}`)
            assert(result.message === PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE, `${form}: message=${result.message}`)
          }
          attempts++
        }
      }
      assert(attempts === 256, `attempts=${attempts}`)
      assert(balanceOf(OTHER_PROFILE_ID) === beforeBalance, `balance changed ${beforeBalance} → ${balanceOf(OTHER_PROFILE_ID)}`)
      assert(snapshotRowCounts() === beforeRows, 'rows were written by rejected renames')
      const row = localDb.prepare(`SELECT display_name FROM profiles WHERE profile_id = ?`).get(OTHER_PROFILE_ID) as { display_name: string }
      assert(row.display_name === 'Plain Player Init', `display_name changed to ${row.display_name}`)
    })

    await check('[9] админ преименуване на резервирано име е отхвърлено, без записи', () => {
      const beforeRows = snapshotRowCounts()
      for (const name of ['МЕТЕОРА', 'METEOPA', 'метеора', 'М Е Т Е О Р А', 'МETЕОРА']) {
        const result = localProgress.adminRenameProfileDisplayName(OTHER_PROFILE_ID, name)
        assert(!result.ok, `admin rename to ${name} succeeded`)
        if (!result.ok) {
          assert(result.code === 'RESERVED_NAME', `${name}: code=${result.code}`)
          assert(result.message === PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE, `${name}: message`)
        }
      }
      assert(snapshotRowCounts() === beforeRows, 'rows were written by rejected admin renames')
    })

    await check('[10] регистрация и смяна на име в pending регистрация са отхвърлени, без pending ред', () => {
      const before = snapshotRowCounts()
      for (const name of ['МЕТЕОРА', 'METEOPA', 'метеора', 'МEТЕОРА', 'М Е Т Е О Р А']) {
        const result = localAuth.register({
          email: `reserved-${randomUUID()}@example.test`,
          password: 'secret1',
          displayName: name,
          gender: 'male',
          visitorId: randomUUID(),
        })
        assert(!result.ok, `registration with ${name} succeeded`)
        if (!result.ok) {
          assert(result.code === 'RESERVED_NAME', `${name}: code=${result.code}`)
          assert(result.message === PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE, `${name}: message=${result.message}`)
        }
      }
      assert(snapshotRowCounts() === before, 'rejected registrations wrote rows')

      const pending = localAuth.register({
        email: `pending-${randomUUID()}@example.test`,
        password: 'secret1',
        displayName: 'Pending Normal',
        gender: 'female',
        visitorId: randomUUID(),
      })
      assert(pending.ok, 'normal pending registration failed')
      if (pending.ok) {
        const update = localAuth.updatePendingRegistrationDisplayName({
          pendingRegistrationId: pending.pendingRegistrationId,
          displayName: 'METEOPA',
          ipAddress: null,
        })
        assert(!update.ok, 'pending name update to reserved succeeded')
        if (!update.ok) {
          assert(update.reason === 'invalid_display_name', `reason=${update.reason}`)
          if (update.reason === 'invalid_display_name') {
            assert(update.code === 'RESERVED_NAME', `update code=${update.code}`)
            assert(update.message === PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE, 'update message')
          }
        }
      }
    })

    await check('[11] проверката за наличност (isDisplayNameAvailable) не пропуска резервирано име', () => {
      for (const name of ['МЕТЕОРА', 'METEOPA', 'метеора', 'М Е Т Е О Р А']) {
        assert(localProgress.isDisplayNameAvailable(name, OTHER_PROFILE_ID) === false, `${name} available for non-owner`)
        assert(localProgress.isDisplayNameAvailable(name) === false, `${name} available anonymously`)
      }
    })

    await check('[12] собственикът преименува на МЕТЕОРА срещу такса; смесен вариант остава забранен', () => {
      seedPayingProfile(OFFICIAL_METEORA_PROFILE_ID, 'Owner Placeholder', 500)

      const mixed = localProgress.changeProfileDisplayName(OFFICIAL_METEORA_PROFILE_ID, 'МEТЕОРА', 100)
      assert(!mixed.ok && mixed.code === 'MIXED_ALPHABETS', 'owner mixed variant was not blocked by the global rule')
      assert(balanceOf(OFFICIAL_METEORA_PROFILE_ID) === 500, 'owner debited on rejected rename')

      const result = localProgress.changeProfileDisplayName(OFFICIAL_METEORA_PROFILE_ID, 'МЕТЕОРА', 100)
      assert(result.ok, `owner rename failed: ${result.ok ? '' : result.message}`)
      if (result.ok) assert(result.profile.displayName === 'МЕТЕОРА', `displayName=${result.profile.displayName}`)
      assert(balanceOf(OFFICIAL_METEORA_PROFILE_ID) === 400, `owner balance=${balanceOf(OFFICIAL_METEORA_PROFILE_ID)}`)
      assert(localProgress.isDisplayNameAvailable('МЕТЕОРА', OFFICIAL_METEORA_PROFILE_ID) === true, 'owner own name unavailable')
    })

    await check('[13] другите профили не могат да вземат/пресъздадат името и след като собственикът го е заел', () => {
      const result = localProgress.changeProfileDisplayName(OTHER_PROFILE_ID, 'Метеора', 100)
      assert(!result.ok && result.code === 'RESERVED_NAME', `code=${result.ok ? 'ok' : result.code}`)
    })

    await check('[14] съществуващ профил със стар вариант не се променя автоматично', () => {
      insertProfile(FORMER_ZAKONA_PROFILE_ID, 'METEOPA')
      const before = localDb.prepare(`SELECT display_name, normalized_display_name FROM profiles WHERE profile_id = ?`).get(FORMER_ZAKONA_PROFILE_ID)
      // Нова инстанция на хранилището = „рестарт“; нищо не бива да пипа реда.
      const reopened = createPlayerProgressStore(dbPath)
      return reopened.then((store) => {
        try {
          const after = localDb.prepare(`SELECT display_name, normalized_display_name FROM profiles WHERE profile_id = ?`).get(FORMER_ZAKONA_PROFILE_ID)
          assert(JSON.stringify(before) === JSON.stringify(after), 'legacy profile row changed on store start')
          assert(JSON.stringify(after) === JSON.stringify({ display_name: 'METEOPA', normalized_display_name: 'meteopa' }), 'legacy row unexpected')
          const visible = store.getPublicProfile(FORMER_ZAKONA_PROFILE_ID)
          assert(visible?.displayName === 'METEOPA', `public name=${visible?.displayName}`)
        } finally {
          store.close()
        }
      })
    })

    await check('[15] профилът със стар вариант може да смени към друго име, но не обратно към резервирано', () => {
      localProgress.changeProfileDisplayName(FORMER_ZAKONA_PROFILE_ID, 'Keep Warm', 0) // създава портфейл
      localDb.prepare(`UPDATE profile_wallets SET yellow_coins_balance = 300 WHERE profile_id = ?`).run(FORMER_ZAKONA_PROFILE_ID)
      const back = localProgress.changeProfileDisplayName(FORMER_ZAKONA_PROFILE_ID, 'METEOPA', 100)
      assert(!back.ok && back.code === 'RESERVED_NAME', 'former holder could take the reserved name back')
      assert(balanceOf(FORMER_ZAKONA_PROFILE_ID) === 300, 'debited on rejected rename')
      const renamed = localProgress.changeProfileDisplayName(FORMER_ZAKONA_PROFILE_ID, 'GooSystems', 100)
      assert(renamed.ok, `rename to GooSystems failed: ${renamed.ok ? '' : renamed.message}`)
      assert(balanceOf(FORMER_ZAKONA_PROFILE_ID) === 200, `balance=${balanceOf(FORMER_ZAKONA_PROFILE_ID)}`)
    })

    await check('[S7] Silence (DB): платено преименуване — отказ преди удържане, без записи; админ, регистрация, наличност', () => {
      // OTHER_PROFILE_ID е 'Plain Player Init' с 500 монети от [8].
      const beforeBalance = balanceOf(OTHER_PROFILE_ID)
      const beforeRows = snapshotRowCounts()
      for (const form of silence.forms) {
        const result = localProgress.changeProfileDisplayName(OTHER_PROFILE_ID, form, 100)
        assert(!result.ok, `rename to ${form} succeeded`)
        if (!result.ok) {
          assert(result.code === 'RESERVED_NAME', `${form}: code=${result.code}`)
          assert(result.message === PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE, `${form}: message=${result.message}`)
        }
      }
      assert(balanceOf(OTHER_PROFILE_ID) === beforeBalance, 'balance changed by rejected Silence renames')
      assert(snapshotRowCounts() === beforeRows, 'rows were written by rejected Silence renames')

      for (const name of ['Silence', 'SILENCE', 'Silеncе', 'S i l e n c e', 'silenсe']) {
        const admin = localProgress.adminRenameProfileDisplayName(OTHER_PROFILE_ID, name)
        assert(!admin.ok && admin.code === 'RESERVED_NAME', `admin rename to ${name}: ${admin.ok ? 'ok' : admin.code}`)
        assert(localProgress.isDisplayNameAvailable(name, OTHER_PROFILE_ID) === false, `${name} available for non-owner`)
        assert(localProgress.isDisplayNameAvailable(name) === false, `${name} available anonymously`)
        const reg = localAuth.register({
          email: `silence-${randomUUID()}@example.test`,
          password: 'secret1',
          displayName: name,
          gender: 'male',
          visitorId: randomUUID(),
        })
        assert(!reg.ok && reg.code === 'RESERVED_NAME' && reg.message === PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE, `register ${name}: ${reg.ok ? 'ok' : reg.code}`)
      }
      assert(snapshotRowCounts() === beforeRows, 'rows were written by rejected admin/register attempts')

      const pending = localAuth.register({
        email: `pending-silence-${randomUUID()}@example.test`,
        password: 'secret1',
        displayName: 'Pending Silence Test',
        gender: 'female',
        visitorId: randomUUID(),
      })
      assert(pending.ok, 'normal pending registration failed')
      if (pending.ok) {
        const update = localAuth.updatePendingRegistrationDisplayName({
          pendingRegistrationId: pending.pendingRegistrationId,
          displayName: 'Silеnce',
          ipAddress: null,
        })
        assert(!update.ok && update.reason === 'invalid_display_name', 'pending name update to Silence succeeded')
        if (!update.ok && update.reason === 'invalid_display_name') {
          assert(update.code === 'RESERVED_NAME' && update.message === PROFILE_DISPLAY_NAME_RESERVED_NAME_MESSAGE, 'pending update code/message')
        }
      }
    })

    await check('[S8] Silence (DB): собственикът преименува срещу такса; смесен вариант е блокиран; МЕТЕОРА непроменена', () => {
      seedPayingProfile(OFFICIAL_SILENCE_PROFILE_ID, 'Silence Placeholder', 500)
      const mixed = localProgress.changeProfileDisplayName(OFFICIAL_SILENCE_PROFILE_ID, 'Silеnce', 100)
      assert(!mixed.ok && mixed.code === 'MIXED_ALPHABETS', 'owner mixed variant not blocked by the global rule')
      assert(balanceOf(OFFICIAL_SILENCE_PROFILE_ID) === 500, 'owner debited on rejected rename')

      const result = localProgress.changeProfileDisplayName(OFFICIAL_SILENCE_PROFILE_ID, 'Silence', 100)
      assert(result.ok, `owner rename failed: ${result.ok ? '' : result.message}`)
      if (result.ok) assert(result.profile.displayName === 'Silence', `displayName=${result.profile.displayName}`)
      assert(balanceOf(OFFICIAL_SILENCE_PROFILE_ID) === 400, `owner balance=${balanceOf(OFFICIAL_SILENCE_PROFILE_ID)}`)

      // Собственикът на МЕТЕОРА не може да вземе Silence и обратно.
      const meteoraOwnerTakesSilence = localProgress.changeProfileDisplayName(OFFICIAL_METEORA_PROFILE_ID, 'Silence', 100)
      assert(!meteoraOwnerTakesSilence.ok && meteoraOwnerTakesSilence.code === 'RESERVED_NAME', 'METEORA owner took Silence')
      const silenceOwnerTakesMeteora = localProgress.changeProfileDisplayName(OFFICIAL_SILENCE_PROFILE_ID, 'МЕТЕОРА', 100)
      assert(!silenceOwnerTakesMeteora.ok && silenceOwnerTakesMeteora.code === 'RESERVED_NAME', 'Silence owner took МЕТЕОРА')
      assert(balanceOf(OFFICIAL_SILENCE_PROFILE_ID) === 400, 'balance changed by cross-owner attempts')
    })

    await check('[S9] Silence (DB): съществуващ профил с вариант на името не се променя автоматично', () => {
      const legacyId = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
      insertProfile(legacyId, 'Silеnce') // кирилско е — наследен вариант (суров SQL)
      const before = JSON.stringify(localDb.prepare(`SELECT display_name, normalized_display_name FROM profiles WHERE profile_id = ?`).get(legacyId))
      return createPlayerProgressStore(dbPath).then((store) => {
        try {
          const after = JSON.stringify(localDb.prepare(`SELECT display_name, normalized_display_name FROM profiles WHERE profile_id = ?`).get(legacyId))
          assert(before === after, 'legacy Silence-variant row changed on store start')
          assert(store.getPublicProfile(legacyId)?.displayName === 'Silеnce', 'public name changed')
        } finally {
          store.close()
        }
      })
    })
  } finally {
    authStore?.close()
    progressStore?.close()
    db?.close()
    await rm(tempDir, { recursive: true, force: true })
  }

  console.log(`\nReserved display name checks (МЕТЕОРА, Silence): ${passed} passed, ${failed} failed`)
  if (failed > 0) process.exitCode = 1
}

await main()
