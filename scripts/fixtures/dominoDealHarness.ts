// Fixture за checkDominoDealAnimation.ts — РЕАЛНИЯТ екран на игровото поле на Домино върху изгледи от РЕАЛНИЯ двигател (подадени през window.__dm). Без сървър и без мрежа.
// За разлика от dominoBoardHarness: сървърният часовник върви В РЕАЛНО ВРЕМЕ (подравнява се с `alignClock`), а звуковият порт записва всеки щрак на раздаването с момента му — така се проверяват
// анимацията, броят и синхронът на звука в реално време.
import { createDominoMatchScreen, type DominoMatchAudioPort } from '/src/app/games/domino/board/createDominoMatchScreen.ts'

const profiles = new Map<string, { displayName: string; avatarUrl: string | null }>()
const commands: Array<{ matchId: string; command: Record<string, unknown>; requestId: string }> = []
const requests: string[] = []
const audio: Array<{ name: string; at: number }> = []
const genders = new Map<string, 'male' | 'female'>()
let clockOffset = 0

const params = new URLSearchParams(window.location.search)
const localProfileId = params.get('me') ?? 'ann'

const audioPort: DominoMatchAudioPort = {
  prime: () => { audio.push({ name: 'prime', at: performance.now() }) },
  tilePlaced: () => { audio.push({ name: 'place', at: performance.now() }) },
  tileDrawn: () => { audio.push({ name: 'draw', at: performance.now() }) },
  dealTick: () => { audio.push({ name: 'deal-tick', at: performance.now() }) },
  roundEnded: () => { audio.push({ name: 'round-end', at: performance.now() }) },
  matchEnded: () => { audio.push({ name: 'match-end', at: performance.now() }) },
  // Индикатор „Гледат“: звукът „зрител гледа“ при реален преход от 0 към ≥ 1 зрител.
  spectatorViewerAppears: () => { audio.push({ name: 'viewer-appears', at: performance.now() }) },
  // Пас (28.12.2026): записва се гласът с пола на профила (`pass:male|female|unknown`) и мигът му.
  pass: (gender) => { audio.push({ name: `pass:${gender ?? 'unknown'}`, at: performance.now() }) },
  isEnabled: () => true,
  setEnabled: () => { /* без значение */ },
  stop: () => { audio.push({ name: 'stop', at: performance.now() }) },
}

const screen = createDominoMatchScreen({
  localProfileId,
  getServerNow: () => Date.now() + clockOffset,
  loadProfile: async (id) => profiles.get(id) ?? null,
  // Пол на профилите за гласа „Пас“ (`window.__dm.setGenders`); липсващ → null (мъжки глас).
  loadGender: async (id) => genders.get(id) ?? null,
  knownProfiles: () => profiles,
  sendCommand: (matchId, command, requestId) => { commands.push({ matchId, command: command as unknown as Record<string, unknown>, requestId }); return true },
  requestState: (matchId) => { requests.push(matchId) },
  acknowledgeResult: (matchId) => { requests.push(`ack:${matchId}`) },
  onClose: () => { /* без значение */ },
  audio: audioPort,
})

;(window as unknown as Record<string, unknown>).__dm = {
  screen,
  commands,
  requests,
  audio,
  setProfiles(entries: Array<[string, { displayName: string; avatarUrl: string | null }]>) { profiles.clear(); for (const [id, info] of entries) profiles.set(id, info) },
  setGenders(entries: Array<[string, 'male' | 'female']>) { genders.clear(); for (const [id, gender] of entries) genders.set(id, gender) },
  /** Подравнява сървърния часовник: В ТОЗИ МИГ сървърното време е `serverTime`; оттам нататък върви в реално време. */
  alignClock(serverTime: number) { clockOffset = serverTime - Date.now() },
  serverNow: () => Date.now() + clockOffset,
  applyState: (message: Parameters<typeof screen.applyState>[0]) => screen.applyState(message),
}
