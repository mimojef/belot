// Google Play Billing v1 — конфигурация САМО от външни променливи на средата.
//
// В репото няма стойности, ключове или service-account файлове. Всичко е изключено по подразбиране:
// без GOOGLE_PLAY_BILLING_ENABLED=1 нито един /api/play/* маршрут не е активен и поведението на сървъра е непроменено.
//
//   GOOGLE_PLAY_BILLING_ENABLED         1 → включва модула (по подразбиране изключен)
//   GOOGLE_PLAY_PACKAGE_NAME            applicationId на приложението в Play (напр. bg.pika.app)
//   GOOGLE_PLAY_SERVICE_ACCOUNT_FILE    АБСОЛЮТЕН път до service-account JSON ИЗВЪН репото (самият файл не се чете тук)
//   GOOGLE_PLAY_OBFUSCATION_KEY         таен ключ (≥ 32 знака) за HMAC на obfuscatedAccountId
//   GOOGLE_PLAY_ACCEPT_TEST_PURCHASES   1 → приема покупки от license testers (САМО за тестова среда)
//   GOOGLE_PLAY_MAINTENANCE_INTERVAL_MS интервал (ms) за консумиране на некончени покупки и проверка на voided purchases;
//                                       0 / липсва → изключено

import { isAbsolute } from 'node:path'

export type PlayBillingConfig = {
  packageName: string
  serviceAccountFile: string
  obfuscationKey: string
  acceptTestPurchases: boolean
  maintenanceIntervalMs: number
}

export type PlayBillingConfigResult =
  | { enabled: false; reason: 'disabled' }
  | { enabled: false; reason: 'invalid'; problems: string[] }
  | { enabled: true; config: PlayBillingConfig }

const PACKAGE_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/
const MIN_OBFUSCATION_KEY_LENGTH = 32
const MIN_MAINTENANCE_INTERVAL_MS = 60_000

function isTruthyFlag(value: string | undefined): boolean {
  return (value ?? '').trim() === '1'
}

/** Чете и валидира конфигурацията. Не хвърля: при грешка модулът остава изключен, а проблемите се връщат за лог. */
export function readPlayBillingConfig(env: Record<string, string | undefined> = process.env): PlayBillingConfigResult {
  if (!isTruthyFlag(env.GOOGLE_PLAY_BILLING_ENABLED)) return { enabled: false, reason: 'disabled' }

  const problems: string[] = []
  const packageName = (env.GOOGLE_PLAY_PACKAGE_NAME ?? '').trim()
  const serviceAccountFile = (env.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE ?? '').trim()
  const obfuscationKey = env.GOOGLE_PLAY_OBFUSCATION_KEY ?? ''

  if (!PACKAGE_NAME_PATTERN.test(packageName)) problems.push('GOOGLE_PLAY_PACKAGE_NAME липсва или не е валиден applicationId')
  if (serviceAccountFile === '' || !isAbsolute(serviceAccountFile)) problems.push('GOOGLE_PLAY_SERVICE_ACCOUNT_FILE трябва да е абсолютен път')
  if (obfuscationKey.length < MIN_OBFUSCATION_KEY_LENGTH) problems.push(`GOOGLE_PLAY_OBFUSCATION_KEY трябва да е поне ${MIN_OBFUSCATION_KEY_LENGTH} знака`)

  const intervalRaw = (env.GOOGLE_PLAY_MAINTENANCE_INTERVAL_MS ?? '').trim()
  let maintenanceIntervalMs = 0
  if (intervalRaw !== '' && intervalRaw !== '0') {
    const parsed = Number(intervalRaw)
    if (!Number.isInteger(parsed) || parsed < MIN_MAINTENANCE_INTERVAL_MS) {
      problems.push(`GOOGLE_PLAY_MAINTENANCE_INTERVAL_MS трябва да е цяло число ≥ ${MIN_MAINTENANCE_INTERVAL_MS} или 0`)
    } else {
      maintenanceIntervalMs = parsed
    }
  }

  if (problems.length > 0) return { enabled: false, reason: 'invalid', problems }

  return {
    enabled: true,
    config: {
      packageName,
      serviceAccountFile,
      obfuscationKey,
      acceptTestPurchases: isTruthyFlag(env.GOOGLE_PLAY_ACCEPT_TEST_PURCHASES),
      maintenanceIntervalMs,
    },
  }
}
