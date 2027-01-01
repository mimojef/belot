// Абсолютни адреси на медията от сървъра за native билда (мобилен polish).
//
// Проблем: сървърът връща медийните адреси като ОТНОСИТЕЛНИ пътища —
//   /uploads/avatars/<файл>, /uploads/gift-items/…, /uploads/campaign-themes/…,
//   /api/profiles/<profileId>/gallery/<imageId>
// — и клиентът ги слага директно в <img src> / background-image (avatarUrl, imageUrl,
// iconUrl … ≈450 употреби). В браузъра те са същият origin като сайта. В Capacitor
// WebView страницата се сервира локално от `https://app.pika.bg` (виртуален хост на
// приложението), затова тези пътища се търсят в пакетираните ресурси и не стигат до
// game сървъра → счупени картинки.
//
// Решение (без да се пипат стотиците места за рендиране и без промени по сървъра):
// на ВХОДА на данните — HTTP JSON отговорите и WebSocket съобщенията — цели JSON
// низове, които са точно такъв относителен път, се заменят с абсолютен адрес към
// game сървъра. Пакетираните ресурси (/assets/…, напр. предварително зададените
// аватари /assets/avatars/…) НЕ се пипат — те се сервират локално от приложението.
//
// Само native: в уеб билда IS_NATIVE_APP е константа false и всички извиквания се изрязват.
// Не засяга удостоверяването — бисквитките се обработват от мрежовия слой, а тук се
// променят единствено низовите стойности на медийни адреси в тялото на отговора.

// Цял JSON низ (не ключ — след него няма `:`), който е точно един от двата вида пътища.
// Пътят не съдържа `"` и `\` (сървърът го строи с encodeURIComponent), затова не може да
// „излезе“ от низа.
const RELATIVE_SERVER_MEDIA_VALUE =
  /"(\/(?:uploads\/[^"\\]+|api\/profiles\/[^"\\/]+\/gallery\/[^"\\]+))"(?!\s*:)/g

/**
 * Замества относителните медийни адреси в JSON текст с абсолютни (serverOrigin + път).
 * serverOrigin е чист origin без завършващ "/" (напр. https://mobile-test.pika.bg).
 */
export function absolutizeServerMediaUrlsInJson(jsonText: string, serverOrigin: string): string {
  // Бърз изход: почти всички съобщения нямат такъв низ.
  if (!jsonText.includes('"/uploads/') && !jsonText.includes('"/api/profiles/')) return jsonText
  return jsonText.replace(RELATIVE_SERVER_MEDIA_VALUE, (_whole, path: string) => `"${serverOrigin}${path}"`)
}

function isRewritableJsonResponse(response: Response, serverOrigin: string): boolean {
  // Само истински отговори от game сървъра (синтетичните, напр. отказът на плащания, нямат url).
  if (!response.url.startsWith(`${serverOrigin}/`)) return false
  if (response.status < 200 || response.status > 599) return false
  if (response.status === 204 || response.status === 205 || response.status === 304) return false
  return (response.headers.get('content-type') ?? '').toLowerCase().includes('json')
}

/**
 * Обвива fetch: JSON отговорите от game сървъра минават през absolutizeServerMediaUrlsInJson.
 * Ако няма какво да се замести, се връща ОРИГИНАЛНИЯТ Response (непроменен). Иначе — нов
 * Response със същите status/statusText/headers и променено тяло.
 */
export function createNativeMediaUrlFetch(baseFetch: typeof fetch, serverOrigin: string): typeof fetch {
  return async function mediaUrlFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const response = await baseFetch(input, init)
    if (!isRewritableJsonResponse(response, serverOrigin)) return response

    let text: string
    try {
      text = await response.clone().text()
    } catch {
      return response
    }
    const fixed = absolutizeServerMediaUrlsInJson(text, serverOrigin)
    if (fixed === text) return response

    const headers = new Headers(response.headers)
    headers.delete('content-length') // дължината на тялото се промени
    return new Response(fixed, { status: response.status, statusText: response.statusText, headers })
  }
}

export function installNativeMediaUrlFetch(target: { fetch: typeof fetch }, serverOrigin: string): void {
  target.fetch = createNativeMediaUrlFetch(target.fetch.bind(target), serverOrigin)
}
