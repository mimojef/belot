// Домино — маси: основа на Етап 5А (достъп, флаг, конфигурация на масата, каталог само за четене, преграда за платени мачове).
// Чисти модули без състояние, без база и без WebSocket; не са включени в сървъра (index.ts на сървъра) — свързването е Етап 5В и по-нататък.
export * from './dominoFeatureFlag.js'
export * from './dominoAccess.js'
export * from './dominoTableConfig.js'
export * from './dominoPaidMatchGate.js'
export * from './dominoEntryCatalog.js'
