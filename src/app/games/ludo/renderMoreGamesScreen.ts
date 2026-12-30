// "Игри" — lobby sub-screen. Засега съдържа една feature-flagged карта:
// "Не се сърди човече" — кликуем банер (бутонът "ИГРАЙ" е нарисуван вътре
// в самото изображение), обвит в златната рамка на action-card езика от
// лобито (renderStakeSection и съседните rules/strategy карти).
//
// "Свара" — кликуем банер по същия модел ("ИГРАЙ" е в изображението), видим
// САМО при showSvara (server-derived session.svaraTestAccess, виж
// app/games/svara/svaraAccess.ts). При false HTML-ът изобщо не съдържа
// картата; самата страница /games/svara пак проверява достъпа в сървъра.
//
// "Домино" — за регистриран по сървърния сигнал dominoTestAccess; за ГОСТ само при публичния
// сигнал dominoOpenToAll („достъпно за всички“, /api/settings/public) и само като вход към
// прозореца „нужен е профил“ (data-lobby-guest-game="domino"), като „Свара“ и „Човече“.

//
// light — светлият мобилен дизайн (renderLobbyScreen.ts,
// GUEST_MOBILE_LIGHT_INFO_VIEWS), общ за гост и регистриран. Ludo лобито
// изисква профил, затова за гост картата е data-lobby-guest-game
// (подканата за вход), както "Създай игра" в гост лобито; за регистриран
// (isMember) — data-ludo-play-button.
// Картите на игрите са в обща мрежа: по 2 на ред при достатъчно ширина
// (десктоп/таблет), по 1 на тесен екран; всяка следваща игра автоматично
// продължава на нов ред. Колоните са с еднаква ширина (auto-fill), картите не
// се разтягат по височина (align-items:start), изображенията пазят пропорциите
// си (width:100%;height:auto).
import { renderDominoCardBanner } from '../domino/dominoBanners'

const GAMES_GRID_STYLE ='display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr));align-items:start;'

export function renderMoreGamesScreen(useMobileLayout = false, showLudo = true, showSvara = false, light = false, isMember = false, showDomino = false, dominoOpenToAll = false): string {
  // Гост (без профил/сесия): „Свара“ и „Човече“ се виждат, но картите само
  // отварят прозореца „нужен е профил“ (data-lobby-guest-game) — не играта.
  // Регистриран: досегашното поведение (Свара — само при showSvara).
  if (!isMember) showSvara = true
  // „Домино“: регистриран — само със сървърния сигнал за достъп (Етап 7А). Гост — банерът се показва САМО когато Домино е достъпно за всички регистрирани
  // (публичният сигнал dominoOpenToAll от /api/settings/public) и води само към прозореца „нужен е профил“ (data-lobby-guest-game), никога към играта.
  showDomino = isMember ? showDomino : dominoOpenToAll
  if (light) return renderLightMoreGamesScreen(showLudo, showSvara, isMember, showDomino)
  const padding = useMobileLayout ? '14px 12px 40px' : '28px 40px 60px'

  return `
    <article style="padding:${padding};max-width:720px;box-sizing:border-box;">
      <img
        src="/images/games/games-banner.webp"
        alt="Игри в Pika.bg"
        style="display:block;width:100%;height:auto;margin-bottom:${useMobileLayout ? '18px' : '26px'};border-radius:14px;"
      />

      <div data-more-games-grid="1" style="${GAMES_GRID_STYLE}gap:${useMobileLayout ? '14px' : '18px'};">
      ${showLudo ? `<div
        data-ludo-play-card="1"
        ${playAttributes('ludo', isMember)}
        role="button"
        tabindex="0"
        aria-label="Играй Не се сърди човече"
        style="
          background:#000000;
          border:2px solid rgba(212,165,32,0.78);
          border-radius:14px;
          padding:0;
          overflow:hidden;
          cursor:pointer;
          line-height:0;
        "
      ><img
          src="/images/games/ludo-banner.webp"
          alt="Не се сърди човече — играй"
          style="display:block;width:100%;height:auto;border-radius:12px;"
        /></div>` : ''}${showSvara ? `

      <div
        data-svara-play-card="1"
        ${playAttributes('svara', isMember)}
        role="button"
        tabindex="0"
        aria-label="Играй Свара"
        style="
          background:#000000;
          border:2px solid rgba(212,165,32,0.78);
          border-radius:14px;
          padding:0;
          overflow:hidden;
          cursor:pointer;
          line-height:0;
        "
      ><img
          src="/images/games/svara-banner.webp"
          alt="Свара — играй"
          style="display:block;width:100%;height:auto;border-radius:12px;"
        /></div>` : ''}${showDomino ? `

      <div
        data-domino-play-card="1"
        ${playAttributes('domino', isMember)}
        role="button"
        tabindex="0"
        aria-label="Играй Домино"
        style="
          background:#000000;
          border:2px solid rgba(212,165,32,0.78);
          border-radius:14px;
          padding:0;
          overflow:hidden;
          cursor:pointer;
          line-height:0;
        "
      >${renderDominoCardBanner('12px')}</div>` : ''}
      </div>
    </article>
  `
}

function renderLightMoreGamesScreen(showLudo: boolean, showSvara: boolean, isMember: boolean, showDomino: boolean): string {
  const card = 'background:#FFFFFF;border:1px solid rgba(20,20,43,0.05);border-radius:12px;box-shadow:0 6px 18px rgba(34,30,80,0.07);box-sizing:border-box;'
  return `
    <article data-more-games-light="1" style="padding:2px 0 8px;box-sizing:border-box;">
      <div style="${card}padding:8px;">
        <img
          src="/images/games/games-banner.webp"
          alt="Игри в Pika.bg"
          style="display:block;width:100%;height:auto;border-radius:8px;"
        />
      </div>

      <div data-more-games-grid="1" style="${GAMES_GRID_STYLE}gap:14px;margin-top:14px;">
      ${showLudo ? `<button
        type="button"
        data-ludo-play-card="1"
        ${playAttributes('ludo', isMember)}
        aria-label="Играй Не се сърди човече"
        style="${card}display:block;width:100%;padding:8px;cursor:pointer;line-height:0;font:inherit;text-align:left;"
      ><img
          src="/images/games/ludo-banner.webp"
          alt="Не се сърди човече — играй"
          style="display:block;width:100%;height:auto;border-radius:8px;"
        /></button>` : ''}${showSvara ? `

      <div
        data-svara-play-card="1"
        ${playAttributes('svara', isMember)}
        role="button"
        tabindex="0"
        aria-label="Играй Свара"
        style="${card}display:block;width:100%;padding:8px;cursor:pointer;line-height:0;"
      ><img
          src="/images/games/svara-banner.webp"
          alt="Свара — играй"
          style="display:block;width:100%;height:auto;border-radius:8px;"
        /></div>` : ''}${showDomino ? `

      <div
        data-domino-play-card="1"
        ${playAttributes('domino', isMember)}
        role="button"
        tabindex="0"
        aria-label="Играй Домино"
        style="${card}display:block;width:100%;padding:8px;cursor:pointer;line-height:0;"
      >${renderDominoCardBanner('8px')}</div>` : ''}
      </div>
    </article>
  `
}

/** Регистриран — досегашните куки на играта; гост — само прозорецът „нужен е профил“ (renderLobbyScreen.ts). */
function playAttributes(game: 'ludo' | 'svara' | 'domino', isMember: boolean): string {
  if (!isMember) return `data-lobby-guest-game="${game}"`
  return game === 'ludo' ? 'data-ludo-play-button="1"' : game === 'svara' ? 'data-svara-play-button="1"' : 'data-domino-play-button="1"'
}
