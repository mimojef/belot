// Централен feature flag за „Домино“ (Етап 5А). ЕДИНСТВЕНОТО място, което чете DOMINO_TEST_ENABLED — всички други модули минават през isDominoTestFeatureEnabled()
// (по образеца на games/svara/svaraFeatureFlag.ts: „не разпръсквай env проверки из много файлове“).
//
// Изключен по подразбиране: активен САМО при точно "1". При OFF достъпът до Домино се отказва на ВСИЧКИ, включително на служебните роли (виж evaluateDominoAccess).
// Не включвай в production — разработката на Домино е затворена (раздел 38.1 на docs/domino-architecture.md).
//
// Чете се при всяко извикване (не се кешира при старт), за да могат стартираните тестови сървъри и check-скриптове да го включват чрез env.

const ENV_FLAG_NAME = 'DOMINO_TEST_ENABLED'
const ENV_FLAG_ENABLED_VALUE = '1'

export function isDominoTestFeatureEnabled(): boolean {
  return process.env[ENV_FLAG_NAME] === ENV_FLAG_ENABLED_VALUE
}
