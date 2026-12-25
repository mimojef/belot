// Обща форма „Нова маса“ за „Свара“ и „Не се сърди човече“ (Етап 4).
//
// Само тялото на формата и четенето ѝ: обвивката на диалога, отварянето и
// изпращането остават в контролера на всяка игра. Видът е този на Белот
// (mobileCreateForm.ts — светъл мобилен и тъмен десктоп вариант) и на
// одобрения избор на вход (mobileEntryPicker.ts). Формата на Белот не се
// ползва и не се променя.
//
// Сървърът е авторитетен: стойностите са само предложение (сървърът ги
// проверява отново), наградите са сървърни, а входът се удържа при старта.

import {
  MOBILE_CREATE_ICONS,
  renderMobileCreateSelect,
  renderMobileCreateSubmit,
  renderMobileCreateToggleRow,
} from '../lobby/mobileCreateForm'
import {
  renderMobileEntryPickerField,
  renderMobileEntryPickerScreen,
  type MobileEntryPickerConfig,
  type MobileEntryPickerState,
} from '../lobby/mobileEntryPicker'

/** Времето за изчакване на играчи (Етап 3Б) — формата го изпраща винаги изрично. */
export const TABLE_CREATE_WAIT_MINUTES = [5, 10, 15, 30] as const
export type TableCreateWaitMinutes = (typeof TABLE_CREATE_WAIT_MINUTES)[number]
export const TABLE_CREATE_DEFAULT_WAIT_MINUTES: TableCreateWaitMinutes = 15

/** Времето за реакция при ход (Етап 3В) — формата го изпраща винаги изрично. */
export const TABLE_CREATE_TURN_SECONDS = [15, 20, 30] as const
export type TableCreateTurnSeconds = (typeof TABLE_CREATE_TURN_SECONDS)[number]
export const TABLE_CREATE_DEFAULT_TURN_SECONDS: TableCreateTurnSeconds = 15

/**
 * „Заключена маса“ във формата — включено с Етап 5 (общите чакални и поканите
 * в „Свара“ и „Човече“). По подразбиране масата е отключена; заключена — само
 * при изричен избор. Сървърът (Етап 3А) проверява правото за сядане.
 */
export const TABLE_CREATE_LOCKED_OPTION_ENABLED: boolean = true

/** `T` — допустимите стойности на времето за реакция (по подразбиране 15/20/30; „Домино“ — 5/10/15/20/30). */
export type TableCreateDraft<T extends number = TableCreateTurnSeconds> = {
  playerCount: number
  entry: number | null
  manualStart: boolean
  locked: boolean
  waitMinutes: TableCreateWaitMinutes
  turnSeconds: T
  /** Етап 6: гласов чат (само игра с гласова маса — „Свара“); по подразбиране изключен. */
  voiceEnabled: boolean
}

export function createDefaultTableCreateDraft(playerCount: number, entry: number | null = null): TableCreateDraft {
  return {
    playerCount,
    entry,
    manualStart: false,
    locked: false,
    waitMinutes: TABLE_CREATE_DEFAULT_WAIT_MINUTES,
    turnSeconds: TABLE_CREATE_DEFAULT_TURN_SECONDS,
    voiceEnabled: false,
  }
}

/** Вход от сървъра: награда по брой играчи (null — недостъпна) и изисквано ниво, ако играта го прилага. */
export type TableCreateEntry = {
  value: number
  prizeByPlayerCount: Partial<Record<number, number | null>>
  minLevel?: number | null
}

/**
 * Гласов чат (общите правила на Белот — GET /api/voice/create-option):
 * 'hidden' — режимът не го показва; 'coming-soon' — игра без гласова маса
 * (само информация, без поле; в момента не се ползва); 'available' — истински
 * избор („Свара“ — Етап 6, „Човече“ — Етап 7); 'vip-required' — заключен ред, който отваря VIP.
 * Правото (VIP/режим/лимит) проверява сървърът при създаването.
 */
export type TableCreateVoiceOption = 'hidden' | 'coming-soon' | 'available' | 'vip-required'

export type TableCreateFormConfig<T extends number = TableCreateTurnSeconds> = {
  /** Атрибутът на <form> (data-* на играта — пазят се съществуващите куки). */
  formAttribute: string
  theme: 'light' | 'dark'
  /** Имената на полетата за брой играчи и вход в тази игра (напр. capacity/entryFee). */
  fieldNames: { playerCount: string; entry: string }
  playerCounts: readonly number[]
  iconUrl: string
  draft: TableCreateDraft<T>
  /** Опциите за „Време за реакция“; липсва → общите 15/20/30 (досегашното поведение на „Свара“ и „Човече“). */
  turnSecondsOptions?: readonly T[]
  entries: readonly TableCreateEntry[]
  balance: number | null
  level: number | null
  entryPicker: MobileEntryPickerState
  /** Допълнителен ред под входа (напр. чипове и анте в „Свара“). */
  infoHtml?: string
  voice: TableCreateVoiceOption
  /** Заявката е изпратена — бутонът е заключен до отговора (без двойно създаване). */
  pending: boolean
  errorText: string | null
  submitLabel: string
  submitClass: string
}

export function tableCreateEntryPickerConfig<T extends number = TableCreateTurnSeconds>(config: TableCreateFormConfig<T>): MobileEntryPickerConfig {
  return {
    fieldName: config.fieldNames.entry,
    iconUrl: config.iconUrl,
    selected: config.draft.entry ?? config.entries[0]?.value ?? null,
    variant: String(config.draft.playerCount),
    variantFieldName: config.fieldNames.playerCount,
    variantUnavailableText: 'Недостъпен за {n} играчи',
    open: config.entryPicker.open,
    pending: config.entryPicker.pending,
    theme: config.theme,
    rows: config.entries.map((entry) => ({
      value: entry.value,
      prizes: Object.fromEntries(config.playerCounts.map((count) => [String(count), entry.prizeByPlayerCount[count] ?? null])),
      unavailableReason: tableCreateEntryUnavailableReason(entry, config.balance, config.level),
    })),
  }
}

/** Същите ограничения като сървърните при създаване (ниво — само ако играта го прилага; баланс). */
export function tableCreateEntryUnavailableReason(entry: TableCreateEntry, balance: number | null, level: number | null): string | null {
  if (typeof entry.minLevel === 'number' && entry.minLevel > (level ?? 1)) return `Изисква ниво ${entry.minLevel}`
  if (balance !== null && balance < entry.value) return 'Недостатъчен баланс'
  return null
}

const VIP_BADGE = '<span style="display:inline-flex;align-items:center;height:18px;padding:0 7px;border-radius:999px;background:linear-gradient(180deg,#F8D978 0%,#D9A520 100%);color:#3B2600;font-size:10px;font-weight:900;letter-spacing:0.04em;">VIP</span>'
// Същият катинар като в заключения ред „Гласов чат“ на Белот (renderLobbyScreen.ts).
const VOICE_ROW_LOCK_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>'

function renderVoiceRow(voice: TableCreateVoiceOption, checked: boolean): string {
  if (voice === 'available') {
    return renderMobileCreateToggleRow(`name="voiceEnabled" data-table-create-voice="available"${checked ? ' checked' : ''}`, MOBILE_CREATE_ICONS.mic, `Гласов чат ${VIP_BADGE}`, 'Разговор с микрофон между играчите на масата')
  }
  if (voice === 'vip-required') {
    return `<button type="button" class="mcf-row" data-table-create-voice="vip-required">
      <span class="mcf-row-icon">${MOBILE_CREATE_ICONS.mic}</span>
      <span class="mcf-row-text"><span class="mcf-row-title">Гласов чат ${VIP_BADGE}</span><span class="mcf-row-hint">Създаването на гласова маса е VIP привилегия.</span></span>
      <span class="mcf-row-lock">${VOICE_ROW_LOCK_ICON}</span>
    </button>`
  }
  if (voice !== 'coming-soon') return ''
  // Само информация: без поле във формата и без действие — гласът за тази игра
  // ще бъде включен, когато сървърът може да го обслужи (Етапи 6/7).
  return `<div class="mcf-row" data-table-create-voice="coming-soon" aria-disabled="true" style="cursor:default;opacity:0.62;">
      <span class="mcf-row-icon">${MOBILE_CREATE_ICONS.mic}</span>
      <span class="mcf-row-text"><span class="mcf-row-title">Гласов чат ${VIP_BADGE}</span><span class="mcf-row-hint">Скоро и в тази игра</span></span>
      <span class="mcf-row-lock">${VOICE_ROW_LOCK_ICON}</span>
    </div>`
}

/** Съдържанието на формата + екранът „Избери вход“ (пряк наследник на картата). */
export function renderTableCreateForm<T extends number = TableCreateTurnSeconds>(config: TableCreateFormConfig<T>): { formHtml: string; pickerScreenHtml: string } {
  const picker = tableCreateEntryPickerConfig(config)
  const d = config.draft
  const option = (value: number, label: string, selected: boolean): string => `<option value="${value}"${selected ? ' selected' : ''}>${label}</option>`
  const submit = renderMobileCreateSubmit(config.pending ? 'Създаване…' : config.submitLabel, config.submitClass)
    .replace('<button type="submit"', `<button type="submit" data-table-create-submit="1"${config.pending ? ' disabled aria-busy="true"' : ''}`)
  // Ръчен старт — редът с превключвател на Белот. Полето остава startMode:
  // включено → "manual"; изключено → не се изпраща = "auto" (readTableCreateForm).
  const manualStartRow = renderMobileCreateToggleRow(`name="startMode" value="manual" data-table-create-manual-start="1"${d.manualStart ? ' checked' : ''}`, MOBILE_CREATE_ICONS.play, 'Ръчен старт от създателя', 'Пълната маса чака бутон „СТАРТ“')
  const formHtml = `<form ${config.formAttribute} data-table-create-form="1" class="mcf-form"${config.pending ? ' aria-busy="true"' : ''}>
      ${renderMobileEntryPickerField(picker)}
      ${renderMobileCreateSelect('Брой играчи', MOBILE_CREATE_ICONS.players, `name="${config.fieldNames.playerCount}"`, config.playerCounts.map((count) => option(count, `${count} играчи`, count === d.playerCount)).join(''))}
      ${config.infoHtml ?? ''}
      ${TABLE_CREATE_LOCKED_OPTION_ENABLED ? renderMobileCreateToggleRow(`name="locked" data-table-create-locked="1"${d.locked ? ' checked' : ''}`, MOBILE_CREATE_ICONS.lock, 'Заключена маса', 'Само с покана') : ''}
      ${manualStartRow}
      ${renderVoiceRow(config.voice, d.voiceEnabled)}
      ${renderMobileCreateSelect('Време за изчакване на играчи', MOBILE_CREATE_ICONS.clock, 'name="waitMinutes" data-table-create-wait="1"', TABLE_CREATE_WAIT_MINUTES.map((minutes) => option(minutes, `${minutes} минути`, minutes === d.waitMinutes)).join(''))}
      ${renderMobileCreateSelect('Време за реакция', MOBILE_CREATE_ICONS.bolt, 'name="turnSeconds" data-table-create-turn="1"', (config.turnSecondsOptions ?? TABLE_CREATE_TURN_SECONDS).map((seconds) => option(seconds, `${seconds} секунди`, seconds === d.turnSeconds)).join(''))}
      ${config.errorText ? `<p class="mcf-message" role="alert" data-table-create-error="1" style="color:${config.theme === 'dark' ? '#FCA5A5' : '#B42318'};font-weight:700;">${escapeText(config.errorText)}</p>` : ''}
      <div class="mcf-actions">${submit}</div>
    </form>`
  return { formHtml, pickerScreenHtml: renderMobileEntryPickerScreen(picker) }
}

export type TableCreateFormValues<T extends number = TableCreateTurnSeconds> = TableCreateDraft<T> & { entry: number }

/**
 * Чете формата. null — непълни или непознати стойности (не се изпраща нищо).
 * Само разрешените стойности; сървърът проверява всичко отново.
 */
export function readTableCreateForm<T extends number = TableCreateTurnSeconds>(form: HTMLFormElement, config: Pick<TableCreateFormConfig<T>, 'fieldNames' | 'playerCounts' | 'entries' | 'turnSecondsOptions'>): TableCreateFormValues<T> | null {
  const data = new FormData(form)
  const playerCount = Number(data.get(config.fieldNames.playerCount))
  const entry = Number(data.get(config.fieldNames.entry))
  const waitMinutes = Number(data.get('waitMinutes'))
  const turnSeconds = Number(data.get('turnSeconds'))
  const startMode = data.get('startMode')
  if (!config.playerCounts.includes(playerCount) || !config.entries.some((option) => option.value === entry)) return null
  if (!(TABLE_CREATE_WAIT_MINUTES as readonly number[]).includes(waitMinutes) || !((config.turnSecondsOptions ?? TABLE_CREATE_TURN_SECONDS) as readonly number[]).includes(turnSeconds)) return null
  // Превключвателят „Ръчен старт от създателя“: отметнат → "manual", неотметнат → липсва = "auto".
  if (startMode !== null && startMode !== 'manual') return null
  return {
    playerCount,
    entry,
    manualStart: startMode === 'manual',
    locked: TABLE_CREATE_LOCKED_OPTION_ENABLED && data.get('locked') !== null,
    waitMinutes: waitMinutes as TableCreateWaitMinutes,
    turnSeconds: turnSeconds as T,
    // Етап 6: само ако формата има истинското поле (ред 'available').
    voiceEnabled: data.get('voiceEnabled') !== null,
  }
}

/** Черновата при промяна (без проверка на входа — изборът може да е временно невалиден). */
export function readTableCreateDraft<T extends number = TableCreateTurnSeconds>(form: HTMLFormElement, fieldNames: TableCreateFormConfig<T>['fieldNames'], previous: TableCreateDraft<T>, turnSecondsOptions?: readonly T[]): TableCreateDraft<T> {
  const data = new FormData(form)
  const entry = Number(data.get(fieldNames.entry))
  const playerCount = Number(data.get(fieldNames.playerCount))
  const waitMinutes = Number(data.get('waitMinutes'))
  const turnSeconds = Number(data.get('turnSeconds'))
  return {
    playerCount: Number.isSafeInteger(playerCount) && playerCount > 0 ? playerCount : previous.playerCount,
    entry: Number.isSafeInteger(entry) && entry > 0 ? entry : previous.entry,
    manualStart: data.get('startMode') === 'manual',
    locked: TABLE_CREATE_LOCKED_OPTION_ENABLED && data.get('locked') !== null,
    waitMinutes: (TABLE_CREATE_WAIT_MINUTES as readonly number[]).includes(waitMinutes) ? waitMinutes as TableCreateWaitMinutes : previous.waitMinutes,
    turnSeconds: ((turnSecondsOptions ?? TABLE_CREATE_TURN_SECONDS) as readonly number[]).includes(turnSeconds) ? turnSeconds as T : previous.turnSeconds,
    voiceEnabled: data.get('voiceEnabled') !== null,
  }
}

/**
 * Срокът за изчакване на чакащата маса за показване: „Чака до 14:32“ —
 * абсолютният сървърен момент в местно време (без брояч, който остарява
 * между прерисуванията). Закриването решава сървърът.
 */
export function formatTableWaitUntil(expiresAt: number): string {
  const time = new Date(expiresAt).toLocaleTimeString('bg-BG', { hour: '2-digit', minute: '2-digit' })
  return `Чака до ${time}`
}

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
