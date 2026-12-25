// Домино — банери и икона на екраните (Етап 7А).
//
// Банерите на играта ще бъдат предоставени отделно от собственика. До тогава се рисува ЗАМЕСТИТЕЛ със същите пропорции като банерите на „Свара“ и „Не се сърди човече“, за да
// не се променя подредбата при подмяната. Подмяната е едно място: задай пътя на файла (файлът се качва в public/images/games/) — нищо друго не се променя.
//   • картата в „Игри“ — 1587×548 (като svara-banner.webp / ludo-banner.webp)
//   • банерът в лобито — 1643×458 (като svara-lobby-banner.webp / ludo-lobby-banner.webp)

export const DOMINO_CARD_BANNER_SRC: string | null = null // напр. '/images/games/domino-banner.webp'
export const DOMINO_LOBBY_BANNER_SRC: string | null = null // напр. '/images/games/domino-lobby-banner.webp'

/** Иконата на играта в заглавията (общата чакалня и списъкът) — вграден SVG (плочка домино), докато няма предоставена икона. */
export const DOMINO_ICON_URL = `data:image/svg+xml;utf8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="14" y="4" width="36" height="56" rx="7" fill="#F8F5EE" stroke="#1B1B2F" stroke-width="3"/>'
  + '<line x1="19" y1="32" x2="45" y2="32" stroke="#1B1B2F" stroke-width="3"/>'
  + '<g fill="#1B1B2F"><circle cx="24" cy="14" r="3.2"/><circle cx="40" cy="26" r="3.2"/><circle cx="32" cy="20" r="3.2"/>'
  + '<circle cx="24" cy="44" r="3.2"/><circle cx="40" cy="44" r="3.2"/><circle cx="24" cy="54" r="3.2"/><circle cx="40" cy="54" r="3.2"/></g></svg>',
)}`

function placeholderTile(rotate: number, left: string): string {
  return `<span aria-hidden="true" style="position:absolute;top:50%;left:${left};width:9%;aspect-ratio:1/1.8;transform:translate(-50%,-50%) rotate(${rotate}deg);border-radius:10%;background:linear-gradient(160deg,#FFFFFF 0%,#E7E2D6 100%);box-shadow:0 6px 14px rgba(0,0,0,.45);"><span style="position:absolute;left:12%;right:12%;top:50%;height:2px;background:#1B1B2F;"></span></span>`
}

/** Заместител на банера (без изображение): пропорциите на предоставения банер, заглавие и подкана. `aspect` е `ширина/височина`. */
function renderPlaceholderBanner(aspect: string, title: string, subtitle: string, radius: string): string {
  return `<div data-domino-banner-placeholder="1" role="img" aria-label="${title}" style="position:relative;display:block;width:100%;aspect-ratio:${aspect};border-radius:${radius};overflow:hidden;line-height:1.1;background:radial-gradient(120% 140% at 20% 20%,#2A1B52 0%,#14102B 55%,#07060F 100%);color:#FFFFFF;font-family:inherit;">`
    + `${placeholderTile(-18, '72%')}${placeholderTile(14, '84%')}${placeholderTile(-6, '94%')}`
    + `<span style="position:absolute;left:6%;top:50%;transform:translateY(-50%);display:flex;flex-direction:column;gap:6px;">`
    + `<span style="font-size:clamp(22px,7vw,40px);font-weight:900;letter-spacing:.08em;color:#F4C95B;">${title}</span>`
    + `<span style="font-size:clamp(11px,3vw,15px);font-weight:700;color:rgba(255,255,255,.78);">${subtitle}</span></span></div>`
}

/** Съдържанието на картата в „Игри“ (вътре в рамката на картата; рамката е на извикващия). */
export function renderDominoCardBanner(radius: string): string {
  if (DOMINO_CARD_BANNER_SRC !== null) {
    return `<img src="${DOMINO_CARD_BANNER_SRC}" alt="Домино — играй" style="display:block;width:100%;height:auto;border-radius:${radius};" />`
  }
  return renderPlaceholderBanner('1587/548', 'ДОМИНО', 'Играй', radius)
}

/** Банерът в горната част на лобито (вътре в рамката на извикващия). */
export function renderDominoLobbyBanner(radius: string): string {
  if (DOMINO_LOBBY_BANNER_SRC !== null) {
    return `<img src="${DOMINO_LOBBY_BANNER_SRC}" alt="Домино" style="display:block;width:100%;height:auto;border-radius:${radius};">`
  }
  return renderPlaceholderBanner('1643/458', 'ДОМИНО', 'Частни маси', radius)
}
