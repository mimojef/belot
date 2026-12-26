// „Домино“ — админ изглед САМО ЗА ЧЕТЕНЕ на чакащите маси и активните мачове (Админ → Настройки; Етап 9А, раздел 53 на docs/domino-architecture.md).
//
// GET /api/admin/domino/overview е единственият източник: сървърът праща САМО публични данни (профили, места, статус и управление, точки, номер на рунда, условия на масата) — никога ръце или купчина — и
// само към пълен администратор. Изгледът няма действия върху мачове (в Домино няма админ уреждане — раздел 27.1); настройките на играта са във формата „Настройки“ по-горе.
// Самостоятелен модул: заявката е по натискане на „Обнови“ (без периодично опресняване), последният получен изглед се пази между прерисуванията на панела.

export type AdminDominoOverview = {
  serverNow: number
  module: { state: string }
  settings: {
    featureFlagEnabled: boolean
    newMatchesEnabled: boolean
    publicAccessEnabled: boolean
    targetScore2Players: number
    targetScore4Players: number
    paidMatchesOpen: boolean
  }
  tables: {
    tables: Array<{ roomId: string; creatorProfileId: string; capacity: 2 | 4; entryFee: number; startMode: string; turnSeconds: number; locked: boolean; voiceEnabled: boolean; expiresAt: number; startState: string; memberProfileIds: string[] }>
    truncated: boolean
  }
  matches: {
    available: boolean
    truncated: boolean
    matches: Array<{
      matchId: string
      tableId: string
      creatorProfileId: string
      entryFee: number
      capacity: 2 | 4
      turnSeconds: number
      targetScore: number
      startedAt: number
      runtime: 'active' | 'recovering'
      phase: string | null
      roundNo: number | null
      currentPlayerId: string | null
      players: Array<{ profileId: string; seat: number; status: string; control: string | null; score: number | null }>
    }>
  }
  names: Record<string, string | null>
}

const esc = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
const amount = (value: number): string => new Intl.NumberFormat('bg-BG').format(value)
const shortId = (value: string): string => (value.length > 8 ? `${value.slice(0, 8)}…` : value)
const time = (ms: number): string => {
  try { return new Date(ms).toLocaleString('bg-BG', { timeZone: 'Europe/Sofia', hour12: false }) } catch { return String(ms) }
}

const MODULE_STATE_TEXT: Record<string, string> = {
  ready: 'Готов', disabled: 'Изключен (няма схема и флагът е изключен)', failed: 'ПОВРЕДЕН (нови мачове не започват)', initialization: 'Стартира', recovering: 'Възстановява мачовете', stopping: 'Спира', stopped: 'Спрян',
}
const PHASE_TEXT: Record<string, string> = { 'round-active': 'рунд в ход', 'round-pause': 'пауза между рундовете', finished: 'приключил' }
const STATUS_TEXT: Record<string, string> = { active: 'играе', leaving: 'напуска', eliminated: 'отпаднал' }

const tableStyle = 'width:100%;border-collapse:collapse;font-size:12px;color:#e5e7eb;'
const cellStyle = 'padding:6px 8px;border-bottom:1px solid rgba(255,255,255,0.08);text-align:left;vertical-align:top;'

let lastOverview: { data: AdminDominoOverview; loadedAt: number } | null = null
let lastError: string | null = null

function nameOf(data: AdminDominoOverview, profileId: string): string {
  const name = data.names[profileId]
  return name ? esc(name) : `<span style="color:rgba(255,255,255,0.5);">${esc(shortId(profileId))}</span>`
}

export function renderAdminDominoOverviewBody(data: AdminDominoOverview): string {
  const s = data.settings
  const summary = `Модул: <b>${esc(MODULE_STATE_TEXT[data.module.state] ?? data.module.state)}</b> · Нови мачове: <b>${s.newMatchesEnabled ? 'разрешени' : 'СПРЕНИ'}</b> · Публичен достъп: <b>${s.publicAccessEnabled ? 'включен' : 'изключен'}</b> · Тестов флаг: <b>${s.featureFlagEnabled ? 'включен' : 'изключен'}</b> · Платени мачове: <b>${s.paidMatchesOpen ? 'отворени' : 'затворени'}</b> · Цел: <b>${s.targetScore2Players}</b> (2 играча) / <b>${s.targetScore4Players}</b> (4 играча)`
  const tables = data.tables.tables
  const tableRows = tables.map((table) => `<tr>
      <td style="${cellStyle}">${esc(shortId(table.roomId))}</td>
      <td style="${cellStyle}">${nameOf(data, table.creatorProfileId)}</td>
      <td style="${cellStyle}">${table.memberProfileIds.length}/${table.capacity}</td>
      <td style="${cellStyle}">${amount(table.entryFee)}</td>
      <td style="${cellStyle}">${table.startMode === 'manual' ? 'ръчен' : 'при запълване'}${table.locked ? ' · заключена' : ''}${table.voiceEnabled ? ' · глас' : ''}${table.startState === 'idle' ? '' : ` · старт: ${esc(table.startState)}`}</td>
      <td style="${cellStyle}">${table.turnSeconds} s</td>
      <td style="${cellStyle}">${esc(time(table.expiresAt))}</td>
    </tr>`).join('')
  const matches = data.matches.matches
  const matchRows = matches.map((match) => {
    const players = match.players.map((player) => {
      const turn = match.currentPlayerId === player.profileId ? ' ▶' : ''
      const control = player.control === 'bot' ? ' · бот' : ''
      return `${nameOf(data, player.profileId)}${turn} <span style="color:rgba(255,255,255,0.55);">(${esc(STATUS_TEXT[player.status] ?? player.status)}${control}${player.score === null ? '' : ` · ${player.score} т.`})</span>`
    }).join('<br>')
    const state = match.runtime === 'recovering' ? 'възстановява се' : `${esc(PHASE_TEXT[match.phase ?? ''] ?? match.phase ?? '—')}${match.roundNo === null ? '' : ` · рунд ${match.roundNo}`}`
    return `<tr>
      <td style="${cellStyle}">${esc(shortId(match.matchId))}</td>
      <td style="${cellStyle}">${players}</td>
      <td style="${cellStyle}">${state}</td>
      <td style="${cellStyle}">${amount(match.entryFee)}</td>
      <td style="${cellStyle}">${match.targetScore} т. · ${match.turnSeconds} s</td>
      <td style="${cellStyle}">${esc(time(match.startedAt))}</td>
    </tr>`
  }).join('')
  const head = (labels: string[]): string => `<tr>${labels.map((label) => `<th style="${cellStyle}color:#d4a520;font-size:11px;text-transform:uppercase;letter-spacing:0.06em;">${label}</th>`).join('')}</tr>`
  return `<div style="font-size:12px;font-weight:700;color:rgba(255,255,255,0.78);line-height:1.5;">${summary}</div>
    <div style="font-size:13px;font-weight:900;color:#f8fafc;margin-top:6px;">Чакащи маси (${tables.length}${data.tables.truncated ? '+' : ''})</div>
    ${tables.length === 0 ? '<div style="font-size:12px;color:rgba(255,255,255,0.5);">Няма чакащи маси.</div>' : `<div style="overflow-x:auto;"><table style="${tableStyle}">${head(['Маса', 'Създател', 'Места', 'Вход', 'Старт', 'Ход', 'Изтича'])}${tableRows}</table></div>`}
    <div style="font-size:13px;font-weight:900;color:#f8fafc;margin-top:6px;">Активни мачове (${matches.length}${data.matches.truncated ? '+' : ''})</div>
    ${!data.matches.available
      ? '<div style="font-size:12px;font-weight:800;color:#fecaca;">Хранилището на мачовете не е достъпно — празният списък НЕ е доказателство, че няма мачове.</div>'
      : matches.length === 0 ? '<div style="font-size:12px;color:rgba(255,255,255,0.5);">Няма активни мачове.</div>'
        : `<div style="overflow-x:auto;"><table style="${tableStyle}">${head(['Мач', 'Играчи', 'Състояние', 'Вход', 'Цел · ход', 'Започнал'])}${matchRows}</table></div>`}`
}

/** Секцията (в „Настройки“): заглавие, бутон „Обнови“ и последно получения изглед (ако има). */
export function renderAdminDominoOverviewSection(): string {
  const body = lastError !== null
    ? `<div data-admin-domino-overview-error="1" style="font-size:12px;font-weight:800;color:#fecaca;">${esc(lastError)}</div>`
    : lastOverview === null
      ? '<div style="font-size:12px;color:rgba(255,255,255,0.5);">Натисни „Обнови“, за да видиш чакащите маси и активните мачове.</div>'
      : `<div style="font-size:11px;color:rgba(255,255,255,0.45);">Към ${esc(time(lastOverview.loadedAt))}</div>${renderAdminDominoOverviewBody(lastOverview.data)}`
  return `<div data-admin-domino-overview-section="1" style="border-top:1px solid rgba(212,165,32,0.22);margin-top:8px;padding-top:14px;display:grid;gap:10px;">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
      <div style="font-size:15px;font-weight:900;color:#f8fafc;">Домино — чакащи маси и активни мачове</div>
      <button type="button" data-admin-domino-overview-reload="1" style="height:36px;padding:0 14px;border:1px solid rgba(212,165,32,0.34);border-radius:8px;background:#050505;color:#f4c95b;font-size:13px;font-weight:900;cursor:pointer;">Обнови</button>
    </div>
    <div data-admin-domino-overview-body="1" style="display:grid;gap:6px;">${body}</div>
    <div style="font-size:11px;font-weight:700;color:rgba(255,255,255,0.42);">Само преглед: публични данни за масите и мачовете (без плочките на играчите). Мачовете в Домино не се уреждат ръчно — невъзстановим мач се анулира автоматично с връщане на входовете.</div>
  </div>`
}

/** Закача „Обнови“: заявка към сървъра и прерисуване само на тялото на секцията. Повторно натискане по време на заявка се игнорира. */
export function bindAdminDominoOverviewSection(root: HTMLElement, apiBaseUrl: string): void {
  const button = root.querySelector<HTMLButtonElement>('[data-admin-domino-overview-reload="1"]')
  const body = root.querySelector<HTMLElement>('[data-admin-domino-overview-body="1"]')
  if (button === null || body === null) return
  let busy = false
  button.addEventListener('click', () => {
    if (busy) return
    busy = true
    button.disabled = true
    void (async () => {
      try {
        const response = await fetch(`${apiBaseUrl}/api/admin/domino/overview`, { credentials: 'include' })
        const data = (await response.json()) as { ok?: boolean; message?: string } & Partial<AdminDominoOverview>
        if (!response.ok || data.ok !== true) throw new Error(data.message ?? 'Прегледът не беше зареден.')
        lastOverview = { data: data as AdminDominoOverview, loadedAt: Date.now() }
        lastError = null
      } catch (error) {
        lastError = error instanceof Error && error.message !== '' ? error.message : 'Няма връзка със сървъра.'
      } finally {
        busy = false
        if (body.isConnected) {
          body.innerHTML = lastError !== null
            ? `<div data-admin-domino-overview-error="1" style="font-size:12px;font-weight:800;color:#fecaca;">${esc(lastError)}</div>`
            : lastOverview === null ? '' : `<div style="font-size:11px;color:rgba(255,255,255,0.45);">Към ${esc(time(lastOverview.loadedAt))}</div>${renderAdminDominoOverviewBody(lastOverview.data)}`
          button.disabled = false
        }
      }
    })()
  })
}
