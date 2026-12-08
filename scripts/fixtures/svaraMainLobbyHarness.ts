// Fixture за checkSvaraMainLobbyEntry.ts — РЕАЛНИЯТ createLobbyFlowController
// + renderLobbyScreen (през Vite), регистриран профил без backend.
// ?access=1|0 — сървърният сигнал session.svaraTestAccess (true = флаг + роля
// или „Достъпна за всички“); ?role=player|admin. WS съобщенията идват през
// controller.handleServerMessage — същия път като в main.ts.
// ?caps=1 — сървър с Етап 6Б6Б (connected.svaraWaitingTablesCount); без него —
// стар сървър. Записват се и двата вида абонамент (onSvaraTablesOpen /
// onSvaraWaitingTablesCountSubscribe) — checkSvaraTablesSubscriptionClient.ts.
import '/src/style.css'
import { createLobbyFlowController } from '/src/app/lobby/createLobbyFlowController.ts'
import { __setLudoFeatureFlagOverrideForTests } from '/src/app/games/ludo/ludoFeatureFlag.ts'

const params = new URLSearchParams(window.location.search)
__setLudoFeatureFlagOverrideForTests(true)

const calls: string[] = []
// Сървърният сигнал за достъп — сменяем (опреснена сесия: публичен достъп/роля).
let access = params.get('access') === '1'
const root = document.getElementById('app') as HTMLElement
const controller = createLobbyFlowController({
  root,
  joinMatchmaking: () => {},
  leaveMatchmaking: () => {},
  onMatchFound: () => {},
  getAuthSession: () => ({
    account: { role: params.get('role') ?? 'player' },
    profile: { profileId: 'harness-player', displayName: 'Играч', level: 1, yellowCoinsBalance: 120000 },
    svaraTestAccess: access,
  }) as any,
  onMatchRoomsLoad: () => Promise.resolve({ ok: true as const, rooms: [{ stakeAmount: 5000, minLevel: 1, prizeAmount: 8000, isEnabled: true }] }),
  onSvaraTablesOpen: () => { calls.push('onSvaraTablesOpen') },
  onSvaraWaitingTablesCountSubscribe: () => { calls.push('onSvaraWaitingTablesCountSubscribe') },
} as any)

controller.setConnected(true)
const connect = (clientId: string, caps: boolean) => {
  controller.setConnected(true)
  controller.handleServerMessage({ type: 'connected', clientId, message: 'ok', ...(caps ? { svaraWaitingTablesCount: true } : {}) } as any)
}
connect('harness-client', params.get('caps') === '1')
// Както main.ts: навигацията е готова (адресът на харнеса не е маршрут — без преход).
controller.navigateInitialPath()

const table = (matchId: string, phase: 'lobby' | 'in-progress') => ({
  matchId, phase, capacity: 2, entryFee: 5000, startMode: 'auto', creatorId: 'other', players: [{ playerId: 'other', status: 'active' }],
})

;(window as any).__svaraMainLobby = {
  calls,
  sendTables: (phases: Array<'lobby' | 'in-progress'>) => {
    controller.handleServerMessage({ type: 'svara_tables_list', tables: phases.map((phase, i) => table(`m${i}`, phase)), finished: [] } as any)
  },
  sendCount: (count: number) => { controller.handleServerMessage({ type: 'svara_waiting_tables_count', count } as any) },
  connect,
  disconnect: () => { controller.setConnected(false) },
  /** Навигация като Назад/Напред в браузъра (popstate → navigateFromPath). */
  go: (path: string) => { history.pushState({}, '', path); window.dispatchEvent(new PopStateEvent('popstate', { state: {} })) },
  screen: () => controller.getCurrentScreen(),
  /** Опреснена сесия с нов сигнал за достъп + рендер (както след /api/auth/me). */
  setAccess: (value: boolean) => { access = value; controller.render() },
  /** Собствената маса на локалния играч (сървърното svara_table_updated). */
  sendOwnTable: (matchId: string, phase: 'lobby' | 'in-progress') => {
    controller.handleServerMessage({ type: 'svara_table_updated', table: { ...table(matchId, phase), players: [{ playerId: 'harness-player', status: 'active', seat: 0 }, { playerId: 'other', status: 'active', seat: 1 }] } } as any)
  },
  sendTableLeft: (matchId: string) => { controller.handleServerMessage({ type: 'svara_table_left', matchId } as any) },
}
