// Native-only инициализация (Етап 1А). Импортира се като ПЪРВИ страничен
// ефект в main.ts, за да е на място преди която и да е мрежова заявка.
// В уеб билда IS_NATIVE_APP е константа false → целият модул се изрязва.

import { IS_NATIVE_APP, getNativeServerOrigin } from './runtimeConfig'
import { installNativePaymentsGuard } from './nativePaymentsGuard'
import { installNativeMediaUrlFetch } from './nativeMediaUrls'

if (IS_NATIVE_APP) {
  installNativePaymentsGuard(window)

  // Мобилен polish: медийните адреси от HTTP JSON отговорите (аватари, галерия, подаръци…) стават
  // абсолютни към game сървъра. Поставя се СЛЕД защитата на плащанията, т.е. я обвива отвън:
  // отказаните плащания са синтетичен Response без url и минават непроменени.
  const serverOrigin = getNativeServerOrigin()
  if (serverOrigin !== null) installNativeMediaUrlFetch(window, serverOrigin)
}
