// Домино — стилове на игровото поле (Етап 7Б). Синьо-лилав дизайн по одобрения макет; всички размери са в „пиксели на макета“, умножени по `--k` (px на пиксел от макета, задава се от екрана
// според размера на прозореца — така полето е еднакво на телефон и на десктоп). Плочките се мащабират от `--u` (дебелина на плочка в px).

const BG_MOBILE = '/images/games/domino-bg-mobile.webp'
const BG_DESKTOP = '/images/games/domino-bg-desktop.webp'

/** Размер от макета (px) → CSS израз. */
const p = (n: number): string => `calc(var(--k)*${n}px)`
/** Като `p`, но допълнително умножен по `--dm-d` (десктоп 0.8 = −20 % за заглавие, аватари, скоринг табло и таймер; на телефон е 1). */
const pd = (n: number): string => `calc(var(--k)*var(--dm-d,1)*${n}px)`

const GOLD = '#f4c95b'
const GREEN = '#3dff6b'
const RED = '#ff3d3d'

const css = `
/* Safe areas (изрез, островче, лента за жестове): вътрешни полета на корена — фонът остава на цял екран, съдържанието е в безопасната зона. Стойностите са 0, когато страницата не е с viewport-fit=cover; --dm-test-* е куката за проверките. */
.dmx { --dm-sat:var(--dm-test-sat,env(safe-area-inset-top,0px)); --dm-sab:var(--dm-test-sab,env(safe-area-inset-bottom,0px)); --dm-sal:var(--dm-test-sal,env(safe-area-inset-left,0px)); --dm-sar:var(--dm-test-sar,env(safe-area-inset-right,0px)); position:fixed; inset:0; z-index:1500; display:flex; flex-direction:column; overflow:hidden; padding:var(--dm-sat) var(--dm-sar) var(--dm-sab) var(--dm-sal); color:#fff; font-family:inherit; background:#0a1668 center/cover no-repeat; -webkit-tap-highlight-color:transparent; touch-action:none; user-select:none; -webkit-user-select:none; overscroll-behavior:none; box-sizing:border-box; }
/* Докато полето е отворено, страницата зад него не се скролира (нито дърпане за опресняване, нито свиване на адресната лента). */
html.dmx-open, html.dmx-open body { overflow:hidden; overscroll-behavior:none; }
.dmx *, .dmx *::before, .dmx *::after { box-sizing:border-box; }
.dmx[data-dm-bg="mobile"] { background-image:url(${BG_MOBILE}); }
.dmx[data-dm-bg="desktop"] { background-image:url(${BG_DESKTOP}); }
.dmx button { font-family:inherit; color:inherit; cursor:pointer; }

/* ── Горна лента ── */
.dmx-head { position:relative; flex:0 0 auto; height:${pd(160)}; }
.dmx-round { position:absolute; top:${p(20)}; width:${p(92)}; height:${p(92)}; border-radius:50%; border:${p(4)} solid rgba(137,170,255,.85); background:radial-gradient(circle at 35% 28%,#4a6cf0 0%,#2037b4 62%,#16248a 100%); box-shadow:0 ${p(6)} ${p(14)} rgba(0,0,40,.55), inset 0 ${p(3)} ${p(4)} rgba(255,255,255,.35); display:flex; align-items:center; justify-content:center; padding:0; }
.dmx-round::before { content:''; position:absolute; inset:-7px; border-radius:50%; }
.dmx-round svg { width:${p(46)}; height:${p(46)}; }
.dmx-back { left:${p(28)}; }
.dmx-menu { right:${p(28)}; }
.dmx-brand { position:absolute; left:50%; top:${pd(6)}; transform:translateX(-50%); display:flex; flex-direction:column; align-items:center; pointer-events:none; }
.dmx-brand-row { display:flex; align-items:center; gap:${pd(10)}; }
.dmx-brand-crown { display:inline-block; width:${pd(50)}; height:${pd(50)}; color:${GOLD}; }
.dmx-logo { height:${pd(58)}; width:auto; display:block; filter:drop-shadow(0 ${pd(3)} ${pd(4)} rgba(0,0,40,.6)); }
.dmx-title { margin-top:${pd(6)}; display:flex; align-items:center; gap:${pd(16)}; height:${pd(84)}; padding:0 ${pd(40)}; border-radius:999px; background:linear-gradient(180deg,#27449f 0%,#14236f 100%); border:${pd(4)} solid #6f93ff; box-shadow:0 ${pd(6)} ${pd(14)} rgba(0,0,40,.55), inset 0 ${pd(3)} ${pd(4)} rgba(255,255,255,.25); font-size:${pd(60)}; font-weight:800; line-height:1; white-space:nowrap; }
.dmx-title svg { height:100%; width:auto; }
.dmx-title-laurel { display:inline-block; width:${pd(34)}; height:${pd(60)}; }
.dmx-title-laurel--r { transform:scaleX(-1); }
/* Иконка до „Домино“: истинска домино плочка (същият програмен рисунък като на масата), леко завъртяна. */
.dmx-title-tile { display:inline-flex; align-items:center; justify-content:center; flex:0 0 auto; width:${pd(40)}; height:${pd(64)}; transform:rotate(-14deg); }
.dmx-title-tile .dt { --u:${pd(26)}; width:var(--u); height:calc(var(--u)*2); }
.dmx-laurel { color:${GOLD}; }

/* ── Редове: горен, среден (маса), долен ── */
.dmx-top { position:relative; flex:0 0 auto; display:flex; justify-content:center; align-items:flex-start; min-height:calc(var(--k)*var(--dm-d,1)*(76px + var(--rows,4)*45px)); padding:0 ${p(20)}; }
.dmx-top .dmx-score { position:absolute; left:${p(20)}; top:${p(8)}; z-index:4; }
.dmx-mid { position:relative; flex:1 1 auto; min-height:0; }
.dmx-bottom { position:relative; flex:0 0 auto; padding:0 ${p(24)} var(--dm-bottom-pad,${p(44)}); }

/* ── Скоринг табло ── */
.dmx-score { width:${pd(272)}; border-radius:${pd(22)}; border:${pd(4)} solid ${GOLD}; background:linear-gradient(180deg,rgba(18,34,128,.94) 0%,rgba(8,16,84,.94) 100%); box-shadow:0 ${pd(8)} ${pd(18)} rgba(0,0,40,.55), inset 0 ${pd(2)} 0 rgba(255,255,255,.18); overflow:hidden; }
.dmx-score-head { display:flex; align-items:center; justify-content:center; gap:${pd(10)}; padding:${pd(8)} 0 ${pd(6)}; font-size:${pd(42)}; font-weight:800; line-height:1.1; border-bottom:${pd(2)} solid rgba(137,170,255,.4); }
.dmx-score-head svg { width:${pd(46)}; height:${pd(46)}; color:${GOLD}; }
.dmx-score-row { display:flex; align-items:center; gap:${pd(12)}; padding:${pd(5)} ${pd(16)}; font-size:${pd(32)}; font-weight:600; line-height:1.1; }
.dmx-score-row + .dmx-score-row { border-top:${pd(2)} solid rgba(137,170,255,.28); }
.dmx-dot { flex:0 0 auto; width:${pd(24)}; height:${pd(24)}; border-radius:50%; background:#fff; box-shadow:inset 0 ${pd(-3)} ${pd(4)} rgba(0,0,0,.25); }
.dmx-dot--turn { background:${GREEN}; box-shadow:0 0 ${pd(12)} ${GREEN}; }
.dmx-score-row--gone { opacity:.5; }
.dmx-score-row--gone .dmx-dot { background:#8a93c8; }
.dmx-score-row--self .dmx-score-name { color:${GOLD}; }
.dmx-score-name { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dmx-score-val { flex:0 0 auto; font-weight:800; font-variant-numeric:tabular-nums; }

/* ── Места на играчите ── */
.dmx-seat { position:absolute; display:flex; flex-direction:column; align-items:center; z-index:3; }
.dmx-seat--top { position:relative; top:${p(0)}; }
.dmx-seat--left { left:${p(26)}; top:${p(40)}; transform-origin:top left; }
.dmx-seat--right { right:${p(26)}; top:${p(40)}; transform-origin:top right; }
.dmx-who { display:flex; align-items:center; gap:${p(14)}; }
.dmx-seat--top .dmx-who { flex-direction:row; }
.dmx-who-text { display:flex; flex-direction:column; align-items:flex-start; gap:${p(6)}; min-width:0; }
.dmx-seat--left .dmx-who, .dmx-seat--right .dmx-who { flex-direction:column; gap:${p(6)}; }
.dmx-seat--left .dmx-who-text, .dmx-seat--right .dmx-who-text { align-items:center; }
.dmx-avatar { position:relative; flex:0 0 auto; width:${pd(122)}; height:${pd(122)}; border-radius:50%; border:${pd(6)} solid ${GOLD}; background:#1b2a7a center/cover no-repeat; box-shadow:0 ${pd(6)} ${pd(14)} rgba(0,0,40,.55); display:flex; align-items:center; justify-content:center; font-size:${pd(54)}; font-weight:800; overflow:hidden; }
.dmx-avatar--turn { box-shadow:0 0 0 ${p(5)} ${GREEN}, 0 0 ${p(28)} ${GREEN}; }
.dmx-avatar--gone { filter:grayscale(.85) brightness(.8); }
.dmx-name { max-width:${p(250)}; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:${p(36)}; font-weight:700; text-shadow:0 ${p(2)} ${p(4)} rgba(0,0,40,.7); }
.dmx-seat--left .dmx-name, .dmx-seat--right .dmx-name { max-width:${p(190)}; }
.dmx-pill { display:inline-flex; align-items:center; gap:${p(10)}; padding:${p(4)} ${p(24)}; border-radius:999px; background:rgba(8,16,78,.9); border:${p(3)} solid rgba(137,170,255,.4); font-size:${p(46)}; font-weight:800; font-variant-numeric:tabular-nums; line-height:1.15; }
.dmx-pill svg { width:${p(46)}; height:${p(46)}; color:${GOLD}; }
.dmx-badge { display:inline-flex; align-items:center; gap:${p(8)}; padding:${p(2)} ${p(16)}; border-radius:999px; background:rgba(8,16,78,.9); border:${p(3)} solid rgba(137,170,255,.45); font-size:${p(28)}; font-weight:700; color:#cfe0ff; }
.dmx-backs { position:relative; display:flex; margin-top:${p(14)}; }
.dmx-seat--top .dmx-backs { flex-direction:row; padding-right:${p(40)}; }
.dmx-seat--left .dmx-backs, .dmx-seat--right .dmx-backs { flex-direction:column; padding-bottom:${p(32)}; margin-top:${p(18)}; }
.dmx-seat--top .dtb { width:${p(56)}; height:${p(88)}; margin-right:${p(-4)}; }
.dmx-seat--left .dtb, .dmx-seat--right .dtb { width:${p(96)}; height:${p(60)}; margin-bottom:${p(-4)}; }
.dmx-count { position:absolute; right:0; bottom:0; min-width:${p(68)}; height:${p(52)}; padding:0 ${p(14)}; border-radius:999px; background:linear-gradient(180deg,#2c4cc8,#17268f); border:${p(4)} solid #7fa0ff; font-size:${p(38)}; font-weight:800; display:flex; align-items:center; justify-content:center; box-shadow:0 ${p(4)} ${p(8)} rgba(0,0,40,.5); }
.dmx-seat--left .dmx-count, .dmx-seat--right .dmx-count { right:50%; transform:translateX(50%); }
.dmx-seat-timer { margin-top:${p(10)}; }

/* ── Таймер ── */
.dmx-timer { position:relative; display:inline-flex; align-items:center; gap:${pd(14)}; height:${pd(88)}; padding:0 ${pd(44)}; border-radius:999px; background:rgba(6,14,64,.92); border:${pd(5)} solid ${GREEN}; box-shadow:0 0 ${pd(18)} rgba(61,255,107,.55), inset 0 ${pd(2)} 0 rgba(255,255,255,.12); font-size:${pd(58)}; font-weight:800; font-variant-numeric:tabular-nums; overflow:hidden; white-space:nowrap; }
.dmx-timer svg { width:${pd(52)}; height:${pd(52)}; }
.dmx-timer::after { content:''; position:absolute; left:${pd(24)}; bottom:${pd(4)}; height:${pd(7)}; width:calc((100% - ${pd(48)})*var(--frac,1)); border-radius:99px; background:${GREEN}; box-shadow:0 0 ${pd(8)} ${GREEN}; }
.dmx-timer--low { border-color:#ff6b5d; box-shadow:0 0 ${p(18)} rgba(255,107,93,.6); }
.dmx-timer--low::after { background:#ff6b5d; box-shadow:0 0 ${p(8)} #ff6b5d; }
.dmx-timer--other { border-color:rgba(137,170,255,.75); box-shadow:none; height:${pd(60)}; padding:0 ${pd(26)}; font-size:${pd(38)}; }
.dmx-timer--other svg { width:${pd(34)}; height:${pd(34)}; }
.dmx-timer--other::after { background:#8fb0ff; box-shadow:none; height:${pd(5)}; left:${pd(16)}; width:calc((100% - ${pd(32)})*var(--frac,1)); }
.dmx-me-row { display:flex; align-items:center; justify-content:flex-start; gap:${p(26)}; margin-bottom:${p(22)}; min-height:${pd(130)}; }
.dmx-me-id { display:flex; align-items:center; gap:${p(16)}; min-width:0; }
.dmx-me-text { display:flex; flex-direction:column; align-items:flex-start; gap:${p(6)}; min-width:0; }
.dmx-me-row .dmx-name { max-width:${p(300)}; }

/* ── Масата с веригата ── */
.dmx-chain { position:absolute; top:0; bottom:calc(max(${p(80)},28px) + var(--dm-chain-extra,0px)); left:var(--dm-side-l,${p(30)}); right:var(--dm-side-r,${p(30)}); }
.dmx-chain .dt { position:absolute; }
.dmx-note { position:absolute; left:50%; top:50%; transform:translate(-50%,-50%); padding:${p(10)} ${p(28)}; border-radius:999px; background:rgba(8,16,78,.72); border:${p(3)} solid rgba(137,170,255,.35); font-size:${p(34)}; font-weight:700; color:#d6e3ff; white-space:nowrap; pointer-events:none; }
.dmx-end { position:absolute; z-index:6; display:flex; align-items:center; justify-content:center; border-radius:50%; border:3px solid ${GREEN}; background:rgba(61,255,107,.2); box-shadow:0 0 18px ${GREEN}, inset 0 0 12px rgba(61,255,107,.55); color:#fff; font-weight:900; padding:0; animation:dmx-pulse 1s ease-in-out infinite; }
.dmx-end span { font-size:calc(var(--u)*.62); line-height:1; text-shadow:0 0 6px ${GREEN}; }
/* Червен знак „−“ при ход със задължително теглене: същият вид и анимация като зеления „+“, само цветът и знакът; не е интерактивен. */
.dmx-end--stop { border-color:${RED}; background:rgba(255,61,61,.2); box-shadow:0 0 18px ${RED}, inset 0 0 12px rgba(255,61,61,.55); pointer-events:none; cursor:default; }
.dmx-end--stop span { text-shadow:0 0 6px ${RED}; }
@keyframes dmx-pulse { 0%,100% { transform:scale(1); } 50% { transform:scale(1.12); } }

/* ── Плочки: гланцови бели 3D ── */
.dt { position:relative; display:flex; border:0; padding:0; border-radius:calc(var(--u)*.2); background:linear-gradient(155deg,#ffffff 0%,#f6f8fd 40%,#dde2ef 100%); box-shadow:0 calc(var(--u)*.09) 0 #b9c0d6, 0 calc(var(--u)*.16) calc(var(--u)*.22) rgba(5,10,60,.55), inset 0 calc(var(--u)*.05) 0 rgba(255,255,255,.95), inset 0 calc(var(--u)*-.05) calc(var(--u)*.08) rgba(120,132,170,.4); overflow:visible; font-size:0; color:#111; flex:0 0 auto; }
.dt::after { content:''; position:absolute; inset:0; border-radius:inherit; pointer-events:none; background:linear-gradient(180deg,rgba(255,255,255,.7) 0%,rgba(255,255,255,0) 46%); }
.dt-h { flex-direction:row; }
.dt-v { flex-direction:column; }
.dt-half { position:relative; z-index:2; flex:1 1 0; min-width:0; min-height:0; }
.dt-line { position:absolute; background:linear-gradient(0deg,#9aa3bd,#6c7592); border-radius:99px; box-shadow:0 1px 0 rgba(255,255,255,.9); z-index:2; }
.dt-h .dt-line { left:50%; top:12%; bottom:12%; width:max(2px,calc(var(--u)*.05)); transform:translateX(-50%); }
.dt-v .dt-line { top:50%; left:12%; right:12%; height:max(2px,calc(var(--u)*.05)); transform:translateY(-50%); }
.dp { position:absolute; width:calc(var(--u)*.215); height:calc(var(--u)*.215); margin:calc(var(--u)*-.1075) 0 0 calc(var(--u)*-.1075); border-radius:50%; background:radial-gradient(circle at 34% 28%,#777 0%,#1a1a1a 38%,#000 100%); box-shadow:inset 0 calc(var(--u)*-.025) calc(var(--u)*.03) rgba(255,255,255,.18), 0 calc(var(--u)*.012) 0 rgba(255,255,255,.7); }
.dt--playable { box-shadow:0 0 0 calc(var(--u)*.055) ${GREEN}, 0 0 calc(var(--u)*.34) calc(var(--u)*.08) rgba(61,255,107,.85), 0 calc(var(--u)*.09) 0 #b9c0d6, 0 calc(var(--u)*.16) calc(var(--u)*.22) rgba(5,10,60,.55); cursor:pointer; }
.dt { transition:transform .12s ease-out; }
.dt--selected { transform:translateY(calc(var(--u)*-.28)); box-shadow:0 0 0 calc(var(--u)*.07) #fff, 0 0 calc(var(--u)*.42) calc(var(--u)*.12) rgba(61,255,107,.95), 0 calc(var(--u)*.16) calc(var(--u)*.22) rgba(5,10,60,.55); }
.dt--idle { filter:brightness(.95); }
/* Плочка в полет (поставяне/теглене): над масата, ръката и прозорците; движи се само с transform (виж dominoMoveAnimations.ts). */
.dmx-flying { z-index:60; }
button.dt { cursor:pointer; }
button.dt:not(.dt--playable) { cursor:default; }

/* ── Гърбове ── */
.dtb { position:relative; border-radius:${p(14)}; background:linear-gradient(160deg,#3b5df0 0%,#2038b6 55%,#16247f 100%); border:${p(3)} solid #7ea0ff; box-shadow:0 ${p(4)} ${p(7)} rgba(0,0,40,.55), inset 0 ${p(3)} ${p(4)} rgba(255,255,255,.35); color:#9fbcff; display:flex; align-items:center; justify-content:center; padding:0; flex:0 0 auto; }
.dtb-crown { width:62%; height:auto; max-height:62%; opacity:.9; }
button.dtb { cursor:pointer; }
button.dtb:hover { filter:brightness(1.15); }
/* Гърбът върху плочка по средата на обръщането (покрива лицето през първата половина на полета). */
.dmx-flip-back { position:absolute; inset:0; width:auto; height:auto; margin:0; z-index:6; pointer-events:none; border-radius:inherit; border-width:max(1.5px,calc(var(--u,40px)*.05)); }
/* Изтеглена позиция в прозореца за теглене: остава празна на мястото си, докато продължава същият ход (останалите не се местят). */
.dtb--empty { background:rgba(8,16,78,.22); border:${p(3)} dashed rgba(137,170,255,.3); box-shadow:none; }
/* Избраната позиция, докато се чака отговорът на сървъра: леко вдигната (плочката излита от нея). */
.dtb--picked { translate:0 ${p(-10)}; box-shadow:0 0 ${p(24)} rgba(61,255,107,.7), 0 ${p(4)} ${p(7)} rgba(0,0,40,.55), inset 0 ${p(3)} ${p(4)} rgba(255,255,255,.35); }

/* ── Ръка ── */
.dmx-hand { display:flex; flex-wrap:wrap; justify-content:center; align-items:flex-end; gap:calc(var(--hu,50px)*.16) calc(var(--hu,50px)*.18); min-height:calc(var(--hu,50px)*2.35); margin:0 auto; max-width:calc(var(--hu,50px)*(1.18*var(--cols,99) - .18) + 1px); }
.dmx-hand .dt { --u:var(--hu,50px); width:var(--hu,50px); height:calc(var(--hu,50px)*2); }
/* Зрител: ръката на мястото долу е от гърбове (скритите плочки никога не се показват) — същия размер като лицевите плочки на участника. */
.dmx-hand .dtb { width:var(--hu,50px); height:calc(var(--hu,50px)*2); }
/* Светещата поставка: ПРЕДИ ръката в дървото (зад плочките) и малко по-ниско — плочките стъпват върху нея, а тя не закрива долния им ръб, нито зеленото осветяване. Горният ѝ ръб е точно под долния ръб на плочката (бордът на 3D плочката е ~.09 от дебелината) — 20 % от височината ѝ остава скрита зад борда, така че плочката опира в нея. */
.dmx-bottom { --dm-bottom-pad:${p(44)}; }
.dmx-hand-rail { position:absolute; left:${p(36)}; right:${p(36)}; bottom:calc(var(--dm-bottom-pad) - var(--hu,50px)*.09 - ${p(8)}); height:${p(10)}; border-radius:99px; background:linear-gradient(90deg,rgba(60,90,230,.2),rgba(110,140,255,.9),rgba(60,90,230,.2)); box-shadow:0 0 ${p(16)} rgba(100,140,255,.6); pointer-events:none; }

/* ── Диалози ── */
.dmx-modal { position:absolute; inset:0; z-index:40; display:flex; align-items:center; justify-content:center; padding:calc(${p(40)} + var(--dm-sat)) calc(${p(40)} + var(--dm-sar)) calc(${p(40)} + var(--dm-sab)) calc(${p(40)} + var(--dm-sal)); background:rgba(4,9,50,.62); }
.dmx-card { width:min(100%,calc(var(--k)*760px)); max-height:100%; overflow:auto; overscroll-behavior:contain; touch-action:pan-y; border-radius:${p(34)}; border:${p(5)} solid ${GOLD}; background:linear-gradient(180deg,rgba(26,46,150,.97) 0%,rgba(10,20,96,.97) 100%); box-shadow:0 ${p(14)} ${p(40)} rgba(0,0,40,.7); padding:${p(36)} ${p(40)}; text-align:center; }
.dmx-card h2 { margin:0 0 ${p(14)}; font-size:${p(56)}; font-weight:800; line-height:1.15; }
.dmx-card p { margin:0 0 ${p(20)}; font-size:${p(36)}; line-height:1.4; color:#dbe6ff; }
.dmx-actions { display:flex; gap:${p(20)}; justify-content:center; flex-wrap:wrap; margin-top:${p(22)}; }
.dmx-btn { min-width:${p(250)}; height:max(${p(92)},44px); padding:0 ${p(36)}; border-radius:${p(22)}; border:${p(4)} solid rgba(137,170,255,.7); background:linear-gradient(180deg,#314fc8,#1a2c92); font-size:${p(38)}; font-weight:800; box-shadow:0 ${p(6)} ${p(12)} rgba(0,0,40,.5); }
.dmx-btn--gold { border-color:${GOLD}; background:linear-gradient(180deg,#f6d27a,#c98f13); color:#1a1200; }
.dmx-btn--danger { border-color:#ff8f8f; background:linear-gradient(180deg,#d6453d,#8e1f1a); }
.dmx-btn[disabled] { opacity:.55; cursor:default; }
.dmx-trophy { font-size:${p(120)}; line-height:1; margin-bottom:${p(8)}; }
.dmx-campaign { display:flex; align-items:center; justify-content:center; gap:${p(14)}; margin:0 0 ${p(18)}; font-size:${p(40)}; font-weight:800; color:${GOLD}; }
.dmx-campaign img { width:${p(56)}; height:${p(56)}; object-fit:contain; }
/* Прозорец „Победа!“: реално изплатената награда (от сървъра, след комисионата) — златист ред с общата иконка за жълтици. */
.dmx-prize { display:flex; flex-direction:column; align-items:center; gap:${p(6)}; margin:${p(8)} 0 ${p(18)}; padding:${p(14)} ${p(30)}; border-radius:${p(28)}; border:${p(3)} solid rgba(244,201,91,.7); background:rgba(244,201,91,.13); font-weight:800; line-height:1.15; }
.dmx-prize-label { font-size:max(${p(38)},13px); color:#ffe8a3; }
.dmx-prize-amount { display:inline-flex; align-items:center; justify-content:center; gap:${p(12)}; font-size:max(${p(54)},18px); color:${GOLD}; text-shadow:0 ${p(2)} ${p(10)} rgba(244,201,91,.4); }
.dmx-prize-amount b { font-weight:900; font-variant-numeric:tabular-nums; }
.dmx-coin { width:max(${p(62)},20px); height:max(${p(62)},20px); object-fit:contain; flex:0 0 auto; display:block; }
.dmx-table { width:100%; border-collapse:collapse; margin:${p(14)} 0 ${p(6)}; font-size:${p(34)}; }
.dmx-table td { padding:${p(7)} ${p(10)}; border-top:${p(2)} solid rgba(137,170,255,.3); text-align:left; }
.dmx-table td:last-child { text-align:right; font-weight:800; font-variant-numeric:tabular-nums; }
.dmx-table tr.is-win td { color:${GOLD}; }
.dmx-draw-grid { display:flex; flex-wrap:wrap; justify-content:center; gap:${p(18)}; margin:${p(22)} 0 ${p(10)}; }
.dmx-draw-grid .dtb { width:${p(100)}; height:${p(156)}; }
/* Край на рунда: „Няма повече ходове“ / „Край на раздаването“ за 2 s — след кацането на последната плочка, преди резултатите. Текстът е на един ред; шрифтът се смалява адаптивно (createDominoMatchScreen.fitRoundEndBanner), така че да се побира вътре в рамката, без да я уголемява (максимум 92 % от екрана). */
.dmx-round-banner { position:absolute; left:50%; top:50%; transform:translate(-50%,-50%); z-index:45; width:max-content; max-width:92%; padding:${p(28)} ${p(72)}; border-radius:${p(36)}; border:${p(5)} solid ${GOLD}; background:linear-gradient(180deg,rgba(26,46,150,.97) 0%,rgba(10,20,96,.97) 100%); box-shadow:0 ${p(14)} ${p(40)} rgba(0,0,40,.7); font-size:${p(66)}; font-weight:800; line-height:1.15; text-align:center; white-space:nowrap; pointer-events:none; }
.dmx-round-banner-text { display:inline-block; white-space:nowrap; }
.dmx-toast { position:absolute; left:50%; bottom:calc(${p(380)} + var(--dm-sab)); transform:translateX(-50%); z-index:50; max-width:86%; padding:${p(16)} ${p(34)}; border-radius:${p(22)}; background:rgba(8,16,82,.96); border:${p(4)} solid #7fa0ff; box-shadow:0 ${p(8)} ${p(20)} rgba(0,0,40,.6); font-size:${p(34)}; font-weight:700; text-align:center; pointer-events:none; }
.dmx-toast--error { border-color:#ff8f8f; }
.dmx-menu-sheet { position:absolute; right:calc(${p(24)} + var(--dm-sar)); top:calc(${p(124)} + var(--dm-sat)); z-index:45; min-width:${p(420)}; border-radius:${p(24)}; border:${p(4)} solid #7fa0ff; background:rgba(10,20,96,.98); box-shadow:0 ${p(12)} ${p(30)} rgba(0,0,40,.7); padding:${p(12)}; }
.dmx-menu-sheet button { display:block; width:100%; text-align:left; padding:${p(22)} ${p(28)}; border:0; background:transparent; font-size:${p(38)}; font-weight:700; border-radius:${p(16)}; }
.dmx-menu-sheet button:hover { background:rgba(120,150,255,.2); }

/* ── Общуване (Етап 7В): бутоните от макета (чат, емотикони) + гласовият бутон на общата гласова услуга; чатът и емотиконите са върху постоянен слой, който не се прерисува със състоянието ── */
.dmx-layer { position:absolute; inset:0; z-index:30; pointer-events:none; }
.dmx-layer[data-dm-layer-hidden="1"] { display:none; }
.dmx-ctl-col { position:absolute; right:calc(${p(28)} + var(--dm-sar)); bottom:var(--dm-ctl-bottom,${p(300)}); display:flex; flex-direction:column; align-items:center; gap:${p(16)}; pointer-events:auto; }
.dmx-ctl { position:relative; flex:0 0 auto; width:max(${p(92)},42px); height:max(${p(92)},42px); border-radius:50%; border:${p(4)} solid rgba(137,170,255,.85); background:radial-gradient(circle at 35% 28%,#4a6cf0 0%,#2037b4 62%,#16248a 100%); box-shadow:0 ${p(6)} ${p(14)} rgba(0,0,40,.55), inset 0 ${p(3)} ${p(4)} rgba(255,255,255,.35); display:flex; align-items:center; justify-content:center; padding:0; color:#fff; }
.dmx-ctl svg { width:${p(48)}; height:${p(48)}; min-width:22px; min-height:22px; }
.dmx-ctl--busy { opacity:.55; }
.dmx-ctl[aria-expanded="true"] { border-color:${GOLD}; }
.dmx-unread { position:absolute; top:${p(-6)}; right:${p(-6)}; min-width:max(${p(38)},18px); height:max(${p(38)},18px); padding:0 ${p(8)}; border-radius:999px; background:#ff5a5a; border:${p(3)} solid #fff; color:#fff; font-size:max(${p(24)},11px); font-weight:800; line-height:1; display:flex; align-items:center; justify-content:center; }
.dmx-unread[hidden] { display:none; }
/* Гласовият бутон (общата гласова услуга) стои до бутоните „Чат“ и „Емотикони“: в портрет — вляво от „Емотикони“ (в свободното място до таймера), в хоризонтален изглед — първи в реда; празен (мач без глас) — скрит. */
.dmx-voice-slot { position:absolute; right:calc(100% + ${p(16)}); bottom:0; }
.dmx-voice-slot:empty { display:none; }
.dmx[data-dm-layout="landscape"] .dmx-voice-slot, .dmx[data-dm-ctl-stack="1"] .dmx-voice-slot { position:relative; right:auto; bottom:auto; }
.dmx[data-dm-ctl-stack="1"] .dmx-voice-slot { order:-1; }
.dmx-voice-slot .pvg.pvg--anchored { position:relative; width:100%; height:100%; margin:0; border:0; background:transparent; box-shadow:none; border-radius:50%; }
.dmx-voice-slot .pvg.pvg--anchored svg { width:52%; height:52%; }
/* Индикатор „Гледат“ (само при участник): иконата е под бутона „Меню“, а списъкът — под иконата; под бутона няма друго съдържание нито в портрет, нито в хоризонтален изглед. */
.dmx-viewers { position:absolute; right:calc(${p(28)} + var(--dm-sar)); top:calc(${p(124)} + var(--dm-sat)); width:max(${p(88)},40px); height:max(${p(88)},40px); pointer-events:auto; }
.dmx-viewers[hidden] { display:none; }
.dmx-viewers-btn { position:relative; z-index:2; display:block; width:100%; height:100%; border:0; background:transparent; padding:0; margin:0; cursor:pointer; -webkit-tap-highlight-color:transparent; }
.dmx-viewers-btn img { width:100%; height:100%; object-fit:contain; display:block; pointer-events:none; }
.dmx-viewers-backdrop { position:fixed; inset:0; z-index:1; background:transparent; }
.dmx-viewers-pop { position:absolute; top:calc(100% + 6px); right:0; z-index:3; width:max-content; max-width:min(280px,calc(100vw - 24px)); max-height:240px; overflow-y:auto; box-sizing:border-box; padding:8px 14px; background:rgba(15,23,42,.98); border:1px solid rgba(212,165,32,.4); border-radius:12px; box-shadow:0 12px 32px rgba(0,0,0,.5); font-family:Inter,system-ui,sans-serif; text-align:left; }
.dmx-viewer-row { padding:8px 0; border-bottom:1px solid rgba(255,255,255,.08); color:#f0e6cf; font-size:13px; font-weight:400; line-height:1.4; }
.dmx-viewer-row:last-child { border-bottom:0; }
.dmx-viewer-name { font-weight:700; color:#d4a520; }
.dmx-av { position:relative; display:flex; flex:0 0 auto; }
.dmx-sheet-backdrop { position:absolute; left:0; right:0; top:var(--dm-vv-top,0px); height:var(--dm-vv-h,100%); display:flex; align-items:flex-start; justify-content:center; padding:calc(max(${p(180)},56px) + var(--dm-sat)) calc(${p(20)} + var(--dm-sar)) calc(${p(20)} + var(--dm-sab)) calc(${p(20)} + var(--dm-sal)); background:rgba(4,9,50,.45); pointer-events:auto; }
.dmx-sheet-backdrop[hidden] { display:none; }
.dmx-sheet { width:min(100%,430px); max-height:100%; display:flex; flex-direction:column; border-radius:${p(30)}; border:${p(5)} solid ${GOLD}; background:linear-gradient(180deg,#1a2e96 0%,#0a1460 100%); box-shadow:0 ${p(14)} ${p(40)} rgba(0,0,40,.7); overflow:hidden; }
.dmx-sheet-head { display:flex; align-items:center; justify-content:space-between; padding:${p(14)} ${p(28)}; font-size:max(${p(40)},15px); font-weight:800; }
.dmx-sheet-close { width:max(${p(64)},32px); height:max(${p(64)},32px); border-radius:50%; border:${p(3)} solid rgba(137,170,255,.8); background:rgba(8,16,78,.9); color:#fff; font-size:max(${p(40)},16px); line-height:1; padding:0; display:flex; align-items:center; justify-content:center; }
.dmx-sheet .tcp--inline { height:min(300px,calc(var(--dm-vv-h,100dvh)*.46)); border-radius:0; border:0; }
.dmx-sheet .tcp-head { display:none; }
.dmx-sheet .tcp { grid-template-rows:minmax(0,1fr) auto auto; }
.dmx-emoji-picker { position:absolute; display:grid; gap:4px; padding:10px; border-radius:16px; background:rgba(14,22,96,.97); border:2px solid rgba(137,170,255,.7); box-shadow:0 8px 28px rgba(0,0,40,.6); pointer-events:auto; max-height:min(60dvh,340px); overflow-y:auto; overscroll-behavior:contain; touch-action:pan-y; z-index:2; }
.dmx-emoji-picker[hidden] { display:none; }
.dmx-emoji-pick { width:46px; height:46px; border:0; border-radius:10px; background:transparent; padding:2px; display:flex; align-items:center; justify-content:center; }
.dmx-emoji-pick:hover { background:rgba(255,255,255,.16); }
.dmx-emoji-pick img { width:100%; height:100%; object-fit:contain; pointer-events:none; }
.dmx-bubble { position:absolute; z-index:3; border-radius:50%; background:rgba(255,255,255,.96); box-shadow:0 4px 16px rgba(0,0,0,.28); display:flex; align-items:center; justify-content:center; pointer-events:none; animation:dmx-emoji-fade 4000ms linear both; }
.dmx-bubble img { width:94%; height:94%; object-fit:contain; }
@keyframes dmx-emoji-fade { 0% { opacity:0; transform:scale(.7); } 6% { opacity:1; transform:scale(1); } 90% { opacity:1; } 100% { opacity:0; } }
/* Пас: малко диалогово балонче „ПАС“ до аватара на играча за 1,5 s (размерът на шрифта се задава от скрипта по размера на аватара; опашката сочи аватара). Появата е с \`scale\` (не \`transform\`). */
.dmx-pass { position:absolute; z-index:4; display:flex; align-items:center; justify-content:center; padding:.28em .72em; border-radius:.75em; background:#fff; color:#1b2a9a; font-weight:900; letter-spacing:.05em; line-height:1; white-space:nowrap; box-shadow:0 4px 14px rgba(0,0,0,.32); pointer-events:none; animation:dmx-pass-pop 1500ms ease-out both; }
.dmx-pass::after { content:''; position:absolute; width:.6em; height:.6em; background:#fff; transform:rotate(45deg); border-radius:.1em; }
.dmx-pass[data-side="above"]::after { left:50%; bottom:-.3em; margin-left:-.3em; }
.dmx-pass[data-side="below"]::after { left:50%; top:-.3em; margin-left:-.3em; }
.dmx-pass[data-side="right"]::after { left:-.3em; top:50%; margin-top:-.3em; }
.dmx-pass[data-side="left"]::after { right:-.3em; top:50%; margin-top:-.3em; }
@keyframes dmx-pass-pop { 0% { opacity:0; scale:.6; } 12% { opacity:1; scale:1.08; } 22% { scale:1; } 86% { opacity:1; } 100% { opacity:0; } }
/* Подаръци между играчите: слой под чата/емотиконите (z 30) и под прозорците на играта (z 40); не хваща натискания — само иконите са натискаеми. Иконата е същата като в „Човече“ и Белот (злато върху тъмно), подаръкът върху аватара — кръгъл, за 60 s. */
.dmx-gifts { position:absolute; inset:0; z-index:29; pointer-events:none; }
.dmx .dmx-gift-btn { position:absolute; display:flex; align-items:center; justify-content:center; padding:0; margin:0; border-radius:10px; background:linear-gradient(180deg,rgba(28,28,28,.97) 0%,rgba(10,10,10,.98) 100%); border:2px solid rgba(255,224,128,.96); color:rgba(255,224,128,.98); box-shadow:0 6px 14px rgba(0,0,0,.4),0 0 6px rgba(255,224,128,.28); cursor:pointer; pointer-events:auto; -webkit-tap-highlight-color:transparent; touch-action:manipulation; transition:background .15s ease,border-color .15s ease; }
.dmx .dmx-gift-btn::after { content:''; position:absolute; inset:-5px; }
.dmx .dmx-gift-btn:hover { background:linear-gradient(180deg,rgba(48,48,48,.98) 0%,rgba(22,22,22,.99) 100%); border-color:#ffe080; }
.dmx .dmx-gift-btn svg { width:62%; height:62%; pointer-events:none; }
.dmx .dmx-gift-ov { position:absolute; display:none; border-radius:50%; overflow:hidden; pointer-events:none; }
.dmx .dmx-gift-ov img { width:100%; height:100%; object-fit:cover; display:block; }

/* Нисък хоризонтален екран (телефон в пейзаж): по-широка карта, за да не се скролира в нея (напр. 14 плочки за теглене) */
@media (orientation:landscape) and (max-height:520px) { .dmx-card { width:min(100%,560px); } .dmx-card h2 { font-size:max(${p(56)},20px); } .dmx-card p { font-size:max(${p(36)},14px); } .dmx-trophy { font-size:max(${p(120)},40px); } .dmx-draw-grid .dtb { width:max(${p(100)},34px); height:max(${p(156)},52px); } }

/* ── Хоризонтален (десктоп) изглед: същата структура, по-малка височина на редовете ── */
/* Десктоп: бутоните са в горната лента, вляво от „Меню“ (долу вдясно ръката и страничните панели заемат мястото на широк и на малък екран) */
.dmx[data-dm-layout="landscape"] .dmx-ctl-col { flex-direction:row; right:calc(var(--k)*136px + var(--dm-sar)); bottom:auto; top:calc(${p(20)} + var(--dm-sat)); gap:${p(16)}; }
.dmx[data-dm-layout="landscape"] .dmx-bottom { --dm-bottom-pad:${p(34)}; }
.dmx[data-dm-layout="landscape"] .dmx-chain { bottom:calc(max(${p(72)},40px) + var(--dm-chain-extra,0px)); }
.dmx[data-dm-layout="landscape"] .dmx-seat--left .dtb, .dmx[data-dm-layout="landscape"] .dmx-seat--right .dtb { margin-bottom:${p(-22)}; }
.dmx[data-dm-layout="landscape"] .dmx-seat--left .dmx-backs, .dmx[data-dm-layout="landscape"] .dmx-seat--right .dmx-backs { padding-bottom:${p(26)}; margin-top:${p(12)}; }
.dmx[data-dm-layout="landscape"] .dmx-bottom { display:flex; align-items:flex-end; justify-content:center; gap:${p(60)}; }
.dmx[data-dm-layout="landscape"] .dmx-me-row { margin-bottom:${p(10)}; flex:0 0 auto; }
.dmx[data-dm-layout="landscape"] .dmx-hand { flex:0 1 auto; }
.dmx[data-dm-layout="landscape"] .dmx-hand-rail { left:20%; right:20%; }
`

let injected = false
export function ensureDominoBoardStyles(): void {
  if (injected || typeof document === 'undefined') return
  if (document.getElementById('domino-board-styles') !== null) { injected = true; return }
  const style = document.createElement('style')
  style.id = 'domino-board-styles'
  style.textContent = css
  document.head.appendChild(style)
  injected = true
}

export const DOMINO_BOARD_BACKGROUNDS = { mobile: BG_MOBILE, desktop: BG_DESKTOP } as const
export const DOMINO_BOARD_CSS = css
