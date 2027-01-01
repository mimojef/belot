// Native-only инициализация (Етап 1А). Импортира се като ПЪРВИ страничен
// ефект в main.ts, за да е на място преди която и да е мрежова заявка.
// В уеб билда IS_NATIVE_APP е константа false → целият модул се изрязва.

import { IS_NATIVE_APP } from './runtimeConfig'
import { installNativePaymentsGuard } from './nativePaymentsGuard'

if (IS_NATIVE_APP) {
  installNativePaymentsGuard(window)
}
