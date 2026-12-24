import type { TopicMessageSnapshot, TopicReplySnapshot, TopicAttachmentSnapshot, TopicReportStatus } from '../network/createGameServerClient'
import type { LobbyScreenState } from './renderLobbyScreen'
import {
  formatPersonalChatUnreadBadgeCount,
  formatNotificationBadgeCount,
  getPersonalChatUnreadTotal,
  renderTopicsPersonalChatPanel,
  resolveAttachmentUrl,
  renderLinkifiedChatMessageBody,
  renderComposerEmojiPicker,
  COMPOSER_EMOJI_KEY_ROOT,
  COMPOSER_EMOJI_KEY_REPLY,
} from './renderLobbyScreen'
import { renderVipRequiredPopup } from '../../ui/overlays/renderVipRequiredPopup'
import { isPhoneLayoutViewport } from '../../ui/layout/viewportStage'
import { VIOLET_3D_BUTTON_CLASS } from '../../ui/layout/violet3dButton'
import { getRoleNicknameColor } from './roleNicknameColor'
import { renderDecoratedNickname, resolveMessageColor, resolveNicknameColor, type ProfileCustomizationDisplay } from '../profileCustomization/customizationDisplay'
import { isTopicsPersonalEnabled } from '../../../server/src/shared/topicsPersonalFeatureFlag'

// Read-only Етап 1 — root history + navigation. Етап 2 добави real composer
// (root send, VIP gate, launch gift). Етап 3 добавя реални likes (root +
// replies) и едно-ниво replies (expand/collapse, inline VIP composer) — виж
// CLAUDE.md / project memory за пълния roadmap на следващите етапи (Етап 4+
// все още не са започнати: create-topic, moderation, unread badges).

// Indentation на replies спрямо златната вертикала — намалено от 46px до
// 14px (UI polish: "не залепвай съдържанието до линията, но значително
// по-малко от сегашното"), особено ценно на mobile ширина.
const REPLY_INDENT_PX = 14
const TOPIC_MESSAGE_EDIT_WINDOW_MS = 15 * 60 * 1000
/** "Лафче" system topic fixed id — seed-нат от migration 20260817_002, mirror на server LAFCHE_TOPIC_ID (index.ts). */
export const LAFCHE_TOPIC_ID = 'topic-lafche'
/**
 * Единствен client-side source of truth за Lafche root-post history cap —
 * EMERGENCY hotfix стойност (200), нарочно НЕЗАВИСИМА от server
 * LAFCHE_MESSAGE_HISTORY_LIMIT (index.ts, все още 300 — server-side
 * retention/hard-delete е отделен, все още unfinished etap, виж git history).
 * Client-ът трябва да свали до newest 200 НЕЗАВИСИМО от това какво връща
 * initial REST load-ът в момента (все още може временно да е до 300) — виж
 * capLafcheMessagesIfNeeded (createLobbyFlowController.ts), което cap-ва
 * ВСЕКИ merge/replace резултат до тази стойност, независимо от source
 * batch размера. Лафче по design НЯМА "load older"/pagination (виж
 * scroll-listener guard-а в renderLobbyScreen.ts) — state/DOM никога не
 * трябва да пазят повече от последните 200 (newest) root posts, независимо
 * от merge източника (initial load, topic_message, catchup, reconnect
 * refresh). Emergency production hotfix за unbounded-growth bug (930+/1170+
 * nodes от спонтанно re-triggered "load older" заявки, viewport lag/freeze
 * на mobile) — viж git commit message-а.
 */
export const LAFCHE_MESSAGE_HISTORY_LIMIT = 200
type TopicActionIconKind = 'like' | 'reply' | 'edit' | 'delete' | 'moderate' | 'muted'

function renderTopicActionIcon(kind: TopicActionIconKind, options: { filled?: boolean } = {}): string {
  const commonSvgAttrs = 'width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false"'
  const commonStrokeAttrs = 'stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"'
  const fill = options.filled ? 'currentColor' : 'none'
  const heartPath = '<path d="M19.5 12.6 12 20l-7.5-7.4a5 5 0 0 1 7.1-7.1l.4.4.4-.4a5 5 0 0 1 7.1 7.1z"/>'
  const paths: Record<TopicActionIconKind, string> = {
    like: heartPath,
    reply: '<path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/>',
    delete: '<path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    moderate: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2a2 2 0 1 1-4 0V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.6-1H3a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.3 7a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3 1.7 1.7 0 0 0 1-1.6V3a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1A2 2 0 1 1 20 7.2l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.8.8z"/>',
    // Section-wide Topics mute indicator — reuse на СЪЩИЯ "прекъснат кръг"
    // path, ползван от navbar "Блокирани" иконата (mobileMenuSvgItemContent
    // 'blocked' в renderLobbyScreen.ts) — established визуален pattern за
    // "временно ограничен/блокиран", не нов стил.
    muted: '<circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/>',
  }

  return `<span class="topic-message-action-icon" aria-hidden="true"><svg ${commonSvgAttrs} fill="${fill}" ${commonStrokeAttrs}>${paths[kind]}</svg></span>`
}

// Section-wide Topics mute indicator до името на автора — reuse-ва
// renderTopicActionIcon('muted') (СЪЩИЯТ SVG path като navbar "Блокирани").
// За normal viewer: чисто информационен <span> — НЕ button, без reason/
// mutedUntil/moderator identity (само boolean-driven от isMuted), не
// clickable. За moderator (canModerate вече е computed от caller-а — Lafche:
// state.isLafcheModerator; normal Topics: state.isTopicModerator, СЪЩИЯТ
// gate, който вече показва зъбното колело): кликаема, reuse-ва ТОЧНО СЪЩИЯ
// data-topic-mute-toggle wiring/mechanism като съществуващото зъбно колело
// (querySelectorAll('[data-topic-mute-toggle]') в renderLobbyScreen.ts) —
// нула нов JS wiring, нула втори unmute mechanism (openTopicMuteMenuForAuthor
// вече отваря unmute confirm popup-а, ако targetProfileId е реално muted).
function renderTopicAuthorMuteIndicator(params: {
  isMuted: boolean
  canModerate: boolean
  targetProfileId: string
  targetDisplayName: string
  sourceMessageId: string | null
  sourceKind: 'lafche_post' | 'topic_root' | 'topic_reply' | 'unspecified'
}): string {
  if (!params.isMuted) return ''
  const icon = renderTopicActionIcon('muted')

  if (params.canModerate) {
    return `
      <button
        type="button"
        data-topic-mute-toggle="${escapeHtml(params.targetProfileId)}"
        data-topic-mute-toggle-name="${escapeHtml(params.targetDisplayName)}"
        ${params.sourceMessageId !== null ? `data-topic-mute-toggle-message-id="${escapeHtml(params.sourceMessageId)}"` : ''}
        data-topic-mute-toggle-source-kind="${params.sourceKind}"
        class="topic-mute-indicator"
        title="Временно заглушен — управлявай"
        aria-label="${escapeHtml(params.targetDisplayName)} е временно заглушен — управлявай заглушаването"
        style="border:0;background:transparent;padding:0;margin:0;color:#ef4444;cursor:pointer;display:inline-flex;align-items:center;flex:0 0 auto;"
      >${icon}</button>
    `
  }

  return `
    <span
      class="topic-mute-indicator"
      role="img"
      aria-label="Временно заглушен"
      title="Временно заглушен"
      style="color:#ef4444;display:inline-flex;align-items:center;flex:0 0 auto;"
    >${icon}</span>
  `
}

// Предварително планирани duration опции (Топикс moderation брифа т.2) —
// точно ТЕЗИ 4 стойности, валидирани и server-side (виж
// TOPIC_MODERATION_ALLOWED_DURATIONS_MS в index.ts). Споделени между lock и
// mute popup-а (не отделен модел за всеки).
const TOPIC_MODERATION_DURATION_OPTIONS: Array<{ ms: number; label: string }> = [
  { ms: 30 * 60 * 1000, label: '30 минути' },
  { ms: 60 * 60 * 1000, label: '1 час' },
  { ms: 3 * 60 * 60 * 1000, label: '3 часа' },
  { ms: 24 * 60 * 60 * 1000, label: '24 часа' },
]

// Кратка, опционална reason category taxonomy (mute-evidence брифа §10) —
// НЕ заменя free-text reason полето, само допълва го за по-лесно
// filtriране в internal audit изгледа. '' value = null category.
const TOPIC_MODERATION_REASON_CATEGORY_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: '— без категория —' },
  { value: 'insults', label: 'Обиди / лични нападки' },
  { value: 'provocation', label: 'Провокации / конфликт' },
  { value: 'spam', label: 'Спам / flood' },
  { value: 'inappropriate_content', label: 'Неподходящо съдържание' },
  { value: 'other', label: 'Друго' },
]

// Пастелно зелено за имената на авторите в Теми/Общи и Лафче — единен цвят
// за ВСИЧКИ роли (player/admin/subadmin/pika_team/top_chat_admin/chat_admin),
// без role-based разграничение.
const TOPIC_AUTHOR_NAME_COLOR = '#C9A84C'

// Телефон (светъл дизайн): текст на публикациите и имена на авторите.
const TOPIC_LIGHT_BODY_COLOR = '#111827'
const TOPIC_LIGHT_AUTHOR_COLOR = '#17233C'

// Светъл вариант — класовете се слагат само на телефон (topic-light-scope
// на карта/отговор/пост в "Лафче"). Вмъква се в края на <style> блока на
// потока и на нишката, за да надделее над тъмните правила там.
const TOPICS_LIGHT_CSS = `
      .topic-root-card.topic-root-card-light {
        border:1px solid #E4E7EC;
        border-radius:12px;
        background:#FFFFFF;
        box-shadow:0 4px 14px rgba(34,30,80,0.06);
      }
      .topic-root-card-light.topic-root-card-clickable:focus-visible { outline-color:#7950E8; }
      .topic-light-scope .topic-message-action-btn { color:#667085; }
      .topic-light-scope .topic-message-action-btn:hover { background:#F4F0FF; color:#7950E8; }
      .topic-light-scope .topic-message-action-btn:active { background:#EEE9FF; }
      .topic-light-scope .topic-message-action-btn-liked,
      .topic-light-scope .topic-message-action-btn-liked:hover { color:#7950E8; }
      .topic-light-scope .topic-message-action-btn::after { background:#17233C; border-color:#17233C; color:#FFFFFF; }
      .topic-light-scope .topic-root-activity-time { color:#667085; font-weight:600; }
      .topic-light-scope .topic-message-personal-btn { border-color:#D9CCFF; background:#F4F0FF; color:#6941C6; }
      .lafche-post.lafche-post-light + .lafche-post.lafche-post-light { border-top-color:#D0D5DD; }
      [data-topic-replies-section] .topic-reply-light + .topic-reply-light::before { background:#D0D5DD; }
`

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function formatTopicMessageTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat('bg-BG', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

export function formatTopicActivityTime(value: string, nowMs = Date.now()): string {
  const activityMs = Date.parse(value)
  if (!Number.isFinite(activityMs)) return ''
  const diffMs = Math.max(0, nowMs - activityMs)
  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 1) return 'Сега'
  if (minutes < 60) return `Преди ${minutes} м.`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `Преди ${hours} ч.`
  const days = Math.floor(hours / 24)
  if (days < 7) return `Преди ${days} д.`
  const activityDate = new Date(activityMs)
  const nowDate = new Date(nowMs)
  const day = String(activityDate.getDate()).padStart(2, '0')
  const month = String(activityDate.getMonth() + 1).padStart(2, '0')
  if (activityDate.getFullYear() === nowDate.getFullYear()) {
    return `${day}.${month}.`
  }
  return `${day}.${month}.${String(activityDate.getFullYear()).slice(-2)}`
}

function isTopicMessageEditWindowExpired(createdAt: string): boolean {
  const createdAtMs = Date.parse(createdAt)
  if (!Number.isFinite(createdAtMs)) return false
  return Date.now() - createdAtMs >= TOPIC_MESSAGE_EDIT_WINDOW_MS
}

export function formatTopicUnreadBadgeCount(count: number): string | null {
  return formatNotificationBadgeCount(count)
}

// Реален avatar от canonical profile data (senderAvatarUrl е derived
// server-side, виж коментара в TopicMessageSnapshot) — letter fallback само
// когато профилът действително няма avatar. URL винаги минава през
// escapeHtml преди инжектиране в src атрибута (без raw/unsafe rendering).
function renderMessageAvatar(senderDisplayName: string, senderAvatarUrl: string | null, light = false): string {
  const trimmedUrl = senderAvatarUrl?.trim() ?? ''
  const inner = trimmedUrl
    ? `<img src="${escapeHtml(trimmedUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;">`
    : escapeHtml(senderDisplayName.trim().charAt(0).toUpperCase() || '?')

  return `
    <div data-topic-message-avatar="1" style="width:36px;height:36px;border-radius:50%;flex:0 0 auto;${light ? 'background:#F4F0FF;border:1px solid #E4E7EC;color:#7950E8;font-weight:800;' : 'background:linear-gradient(180deg,#2a2a2a 0%,#141414 100%);border:1px solid rgba(212,165,32,0.34);color:#d4a520;font-weight:900;'}display:flex;align-items:center;justify-content:center;font-size:14px;overflow:hidden;">${inner}</div>
  `
}

// Like бутон — icon-only (♡/♥), с малък числов counter до иконата (Етап 3
// брифа: "До иконата трябва да може да се показва малък числов counter",
// "Не искам постоянния текст «Харесай»" — само tooltip, не visible label).
// Reuse-ва СЪЩИЯ likeCount/viewerHasLiked overrides map за root И reply
// (виж т.13 — state.topicMessageLikeCountById/topicMessageViewerHasLikedById
// е authoritative, НЕ директно полето от snapshot-а, за realtime updates).
export function renderTopicLikeButton(state: LobbyScreenState, messageId: string, snapshotLikeCount: number, snapshotViewerHasLiked: boolean): string {
  const likeCount = state.topicMessageLikeCountById[messageId] ?? snapshotLikeCount
  const viewerHasLiked = state.topicMessageViewerHasLikedById[messageId] ?? snapshotViewerHasLiked
  const isPending = Boolean(state.topicMessageLikePendingRequestIdById[messageId])

  return `
    <button
      type="button"
      data-topic-message-like="${escapeHtml(messageId)}"
      class="topic-message-action-btn${viewerHasLiked ? ' topic-message-action-btn-liked' : ''}"
      aria-label="Харесай"
      aria-pressed="${viewerHasLiked ? 'true' : 'false'}"
      data-tooltip="Харесай"
      ${isPending ? 'disabled' : ''}
    >${renderTopicActionIcon('like', { filled: viewerHasLiked })}${likeCount > 0 ? `<span class="topic-message-action-count">${likeCount}</span>` : ''}</button>
  `
}

export function renderTopicReplyButton(rootMessageId: string, replyCount: number): string {
  return `
    <button
      type="button"
      data-topic-message-reply="${escapeHtml(rootMessageId)}"
      class="topic-message-action-btn"
      aria-label="Отговори"
      data-tooltip="Отговори"
    >${renderTopicActionIcon('reply')}${replyCount > 0 ? `<span class="topic-message-action-count">${replyCount}</span>` : ''}</button>
  `
}

// Individual message/reply delete — icon-only, до Like/Reply action
// бутоните (root) или до Like бутона (reply). Visibility: moderator (5
// роли) ИЛИ author на самото съобщение (own-delete-own-content брифа §21).
// Author+moderator overlap показва САМО ЕДИН бутон (следва moderator
// capability — §23), не два.
//
// Semantics при клик зависят от viewer capability, не от isRoot сам по
// себе си:
//  - Moderator: винаги enabled за live target, root delete триe thread-а
//    (established, непроменено).
//  - Ordinary author (НЕ moderator): reply винаги enabled; root enabled
//    САМО ако replyCount===0, ИНАЧЕ disabled (видим, НЕ скрит — §21/§22).
//    Server е authoritative за реалната проверка (race-safe вътре в
//    транзакцията, виж deleteOwnMessage()) — клиентският replyCount е само
//    UX hint за disabled state, не security boundary.
function renderTopicPersonalMessageButton(state: LobbyScreenState, senderProfileId: string, senderDisplayName: string): string {
  // "Теми → Лични" временно изключени (TOPICS_PERSONAL_ENABLED) — без бутон.
  if (!isTopicsPersonalEnabled()) return ''
  const ownProfileId = state.profile.profileId
  if (ownProfileId === null || senderProfileId === ownProfileId) return ''
  const isPending = state.topicsPersonalMessagePendingProfileId === senderProfileId

  return `
    <button
      type="button"
      data-topic-message-personal="${escapeHtml(senderProfileId)}"
      data-topic-message-personal-name="${escapeHtml(senderDisplayName)}"
      class="topic-message-personal-btn"
      aria-label="Лично съобщение до ${escapeHtml(senderDisplayName)}"
      ${isPending ? 'disabled' : ''}
    >Лично</button>
  `
}

function renderTopicMessageDeleteButton(
  state: LobbyScreenState,
  messageId: string,
  isRoot: boolean,
  senderProfileId: string,
  replyCount: number,
): string {
  const isModerator = state.isTopicMessageModerator
  const isOwner = state.profile.profileId !== null && senderProfileId === state.profile.profileId
  if (!isModerator && !isOwner) return ''

  // Moderator capability има предимство при overlap — root с replies остава
  // enabled, thread-wide delete (§7/§23), независимо че viewer е и author.
  // role='marketing' (canCascadeDeleteOwnTopicRoot) може да изтрие собствен
  // root ЗАЕДНО с отговорите (server: isTopicOwnRootCascadeDeleteSession).
  const isOwnRootCascadeDelete = !isModerator && isOwner && isRoot && replyCount > 0 && state.canCascadeDeleteOwnTopicRoot
  const isBlockedOwnRootWithReplies = !isModerator && isOwner && isRoot && replyCount > 0 && !state.canCascadeDeleteOwnTopicRoot

  // isModeratorAction определя confirmation текста (root: "и всички
  // отговори" САМО ако действа moderator capability-то; ordinary own-root
  // delete по дефиниция е 0-replies, значи текстът не бива да ги споменава
  // — §24). Пренасяме го през data-attribute, тъй като render-ът тук вече
  // знае authoritative viewer capability (isModerator/isOwner), докато click
  // handler-ът долу (renderLobbyScreen.ts) само чете DOM.
  // isOwnRootCascadeDelete е също thread-wide (root + replies) — същият
  // confirmation текст като moderator root delete; server-side пътят остава
  // owner path (deleteOwnMessage), не moderator.
  const isModeratorAction = isModerator || isOwnRootCascadeDelete

  return `
    <button
      type="button"
      data-topic-message-delete="${escapeHtml(messageId)}"
      data-topic-message-delete-is-root="${isRoot ? '1' : '0'}"
      data-topic-message-delete-is-moderator-action="${isModeratorAction ? '1' : '0'}"
      class="topic-message-action-btn"
      aria-label="Изтрий"
      data-tooltip="${isBlockedOwnRootWithReplies ? 'Не можете да изтриете собствена тема, в която вече има отговори.' : 'Изтрий'}"
      ${isBlockedOwnRootWithReplies ? 'aria-disabled="true" data-topic-message-delete-blocked="1" data-topic-message-delete-denied-reason="Не можете да изтриете собствена тема, в която вече има отговори."' : ''}
      style="${isBlockedOwnRootWithReplies ? 'opacity:0.4;cursor:not-allowed;' : ''}"
    >${renderTopicActionIcon('delete')}</button>
  `
}

function renderTopicMessageEditButton(
  state: LobbyScreenState,
  messageId: string,
  isRoot: boolean,
  senderProfileId: string,
  createdAt: string,
  replyCount: number,
): string {
  const isOwner = state.profile.profileId !== null && senderProfileId === state.profile.profileId
  if (!isOwner) return ''

  const isLocked = Boolean(state.activeTopicLock?.isLocked)
  const isExpired = isTopicMessageEditWindowExpired(createdAt)
  const hasLiveReplies = isRoot && replyCount > 0
  const blockedReason = isLocked
    ? 'Темата е заключена.'
    : hasLiveReplies
      ? 'Не можете да редактирате тема, в която вече има отговори.'
      : isExpired
        ? 'Времето за редакция изтече.'
        : null

  return `
    <button
      type="button"
      data-topic-message-edit="${escapeHtml(messageId)}"
      class="topic-message-action-btn"
      aria-label="Редактирай"
      data-tooltip="${escapeHtml(blockedReason ?? 'Редактирай')}"
      ${blockedReason ? `aria-disabled="true" data-topic-message-edit-blocked="1" data-topic-message-edit-denied-reason="${escapeHtml(blockedReason)}"` : ''}
      style="${blockedReason ? 'opacity:0.4;cursor:not-allowed;' : ''}"
    >${renderTopicActionIcon('edit')}</button>
  `
}

function renderTopicMessageEditForm(state: LobbyScreenState, messageId: string, light = false): string {
  const edit = state.topicMessageEdit
  if (edit === null || edit.messageId !== messageId) return ''

  const busy = state.topicMessageEditBusy
  const errorText = state.topicMessageEditErrorText
  return `
    <form data-topic-message-edit-form="${escapeHtml(messageId)}" style="display:grid;gap:8px;margin-top:2px;">
      <textarea
        data-topic-message-edit-text="${escapeHtml(messageId)}"
        rows="3"
        maxlength="2000"
        ${busy ? 'disabled' : ''}
        style="box-sizing:border-box;width:100%;min-height:76px;max-height:180px;border-radius:8px;${light ? 'border:1px solid #D0D5DD;background:#FFFFFF;color:#17233C;' : 'border:1px solid rgba(212,165,32,0.34);background:#050505;color:#f8fafc;'}padding:9px 10px;font-size:14px;font-weight:600;outline:none;resize:vertical;font-family:inherit;line-height:1.45;"
      >${escapeHtml(edit.draft)}</textarea>
      <div style="display:flex;align-items:center;gap:8px;justify-content:flex-end;">
        <button
          type="button"
          data-topic-message-edit-cancel="${escapeHtml(messageId)}"
          ${busy ? 'disabled' : ''}
          style="height:${light ? '38px' : '34px'};padding:0 ${light ? '14px' : '10px'};border-radius:8px;${light ? 'border:1px solid #D0D5DD;background:#FFFFFF;color:#344054;font-family:inherit;font-size:13px;' : 'border:1px solid rgba(255,255,255,0.14);background:transparent;color:rgba(248,250,252,0.72);font-size:12px;'}font-weight:800;cursor:${busy ? 'default' : 'pointer'};"
        >Откажи</button>
        <button
          type="submit"
          data-topic-message-edit-save="${escapeHtml(messageId)}"
          ${busy ? 'disabled' : ''}
          ${light ? `class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" ` : ''}style="height:${light ? '38px' : '34px'};padding:0 ${light ? '16px' : '12px'};border:0;border-radius:8px;${light ? 'color:#FFFFFF;font-family:inherit;font-size:13px;font-weight:800;' : 'background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;font-size:12px;font-weight:900;'}cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.6' : '1'};"
        >Запази</button>
      </div>
      ${errorText ? `<div style="font-size:${light ? '12px' : '11px'};color:${light ? '#B42318' : '#f87171'};">${escapeHtml(errorText)}</div>` : ''}
    </form>
  `
}

function renderTopicAuthorBlock(
  state: LobbyScreenState,
  senderProfileId: string,
  senderDisplayName: string,
  senderAvatarUrl: string | null,
  createdAt: string,
  editedAt: string | null,
  messageContext: { messageId: string; isRoot: boolean } | null = null,
  isTopicsSectionMuted = false,
  light = false,
  senderNameHighlightRole: string | null = null,
  senderCustomization: ProfileCustomizationDisplay | undefined = undefined,
): string {
  // Ролевият цвят на ника (pika_team/marketing) има приоритет пред
  // стандартното оцветяване — само цветът, размер/тегло остават.
  // Персонализация (Етап 3): при включена функция — активен закупен цвят
  // (за всички роли) → роля → стандартен бял/черен; при изключена —
  // роля → досегашният златист/тъмен.
  const roleNameColor = getRoleNicknameColor(senderNameHighlightRole)
  const authorNameColor = resolveNicknameColor(senderCustomization, roleNameColor, light, light ? TOPIC_LIGHT_AUTHOR_COLOR : TOPIC_AUTHOR_NAME_COLOR)
  // MUTE/UNMUTE compact icon бутон — само за модератор, само за активната
  // тема (mute е topic-specific, брифа т.4), скрит за собствения профил на
  // viewer-a (модератор не мутира себе си). Не претрупва обикновения
  // потребителски изглед — виждан само от isTopicModerator.
  const ownProfileId = state.profile.profileId
  const canModerateThisAuthor = state.isTopicModerator && state.activeTopicId !== null && senderProfileId !== ownProfileId
  const isMuteStatusLoading = state.topicMuteStatusLoadingProfileId === senderProfileId
  // messageContext — постът, до чиито автор мутиращият бутон стои
  // (mute-evidence брифа §1/§3), за server-side snapshot при submit.
  const sourceKind = messageContext === null ? 'unspecified' : (messageContext.isRoot ? 'topic_root' : 'topic_reply')
  // Червен "прекъснат кръг" индикатор до името, ако авторът В МОМЕНТА има
  // активно section-wide Topics заглушаване (мутиращ брифа §1/§10) — чисто
  // информативен за обикновен viewer, кликаем (reuse на muteControl
  // wiring-а чрез data-topic-mute-toggle) за модератор.
  const muteIndicator = renderTopicAuthorMuteIndicator({
    isMuted: isTopicsSectionMuted,
    canModerate: canModerateThisAuthor,
    targetProfileId: senderProfileId,
    targetDisplayName: senderDisplayName,
    sourceMessageId: messageContext !== null ? messageContext.messageId : null,
    sourceKind,
  })
  // "Лично" живее единствено в долния meta row (renderTopicMetaRow) — за
  // ВСИЧКИ контексти (general root, thread root header, replies), не само
  // за root картите. Header-ът показва само avatar + име + timestamp.
  const muteControl = canModerateThisAuthor
    ? `
      <button
        type="button"
        data-topic-mute-toggle="${escapeHtml(senderProfileId)}"
        data-topic-mute-toggle-name="${escapeHtml(senderDisplayName)}"
        ${messageContext !== null ? `data-topic-mute-toggle-message-id="${escapeHtml(messageContext.messageId)}"` : ''}
        data-topic-mute-toggle-source-kind="${sourceKind}"
        title="Модерация"
        aria-label="Модерация на ${escapeHtml(senderDisplayName)}"
        ${isMuteStatusLoading ? 'disabled' : ''}
        style="border:0;background:transparent;padding:${light ? '6px' : '2px 4px'};cursor:${isMuteStatusLoading ? 'default' : 'pointer'};color:${light ? '#98A2B3' : 'rgba(248,250,252,0.38)'};font-size:14px;line-height:1;flex:0 0 auto;opacity:${isMuteStatusLoading ? '0.5' : '1'};"
      >${renderTopicActionIcon('moderate')}</button>
    `
    : ''

  return `
    <button
      type="button"
      data-topic-message-author="${escapeHtml(senderProfileId)}"
      data-topic-message-author-name="${escapeHtml(senderDisplayName)}"
      style="border:0;background:transparent;padding:0;cursor:pointer;flex:0 0 auto;"
      aria-label="Профил на ${escapeHtml(senderDisplayName)}"
    >${renderMessageAvatar(senderDisplayName, senderAvatarUrl, light)}</button>
    <div style="flex:1;min-width:0;">
      <div class="topic-message-author-row">
        <div class="topic-message-author-meta">
          <button
            type="button"
            data-topic-message-author="${escapeHtml(senderProfileId)}"
            data-topic-message-author-name="${escapeHtml(senderDisplayName)}"
            style="border:0;background:transparent;padding:0;cursor:pointer;${light ? `font-family:inherit;font-size:15px;font-weight:800;color:${authorNameColor};` : `font-size:16px;font-weight:900;color:${authorNameColor};`}min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"
          >${renderDecoratedNickname(senderDisplayName, senderCustomization)}</button>
          ${muteIndicator}
          <span style="font-size:12px;color:${light ? '#667085' : 'rgba(248,250,252,0.42)'};white-space:nowrap;">${formatTopicMessageTime(createdAt)}${editedAt !== null ? ' · редактирано' : ''}</span>
          ${muteControl}
        </div>
      </div>
    </div>
  `
}

// Долен meta row — reused за general root карти, thread root header и
// replies (виж брифа "root/thread layout"): relative time вляво, edit
// pencil (ако е allowed) + "Лично" (ако е allowed) вдясно. За root
// съобщения relativeTimeIso = lastActivityAt (activity semantics
// непроменени); за replies = createdAt (нямат lastActivityAt поле).
function renderTopicMetaRow(
  state: LobbyScreenState,
  messageId: string,
  isRoot: boolean,
  senderProfileId: string,
  senderDisplayName: string,
  createdAt: string,
  replyCount: number,
  relativeTimeIso: string,
): string {
  return `
    <div class="topic-root-meta-row">
      <span data-topic-message-last-activity="${escapeHtml(messageId)}" class="topic-root-activity-time">
        ${escapeHtml(formatTopicActivityTime(relativeTimeIso))}
      </span>
      <div class="topic-root-meta-actions">
        ${renderTopicMessageEditButton(state, messageId, isRoot, senderProfileId, createdAt, replyCount)}
        ${renderTopicPersonalMessageButton(state, senderProfileId, senderDisplayName)}
      </div>
    </div>
  `
}

/** Inline reply composer — reuse на renderTopicsComposer VIP-gated textarea pattern-а, но БЕЗ readonly escape hatch: composer-ът се render-ва САМО за VIP (non-VIP click отваря VIP popup-а вместо да отвори composer-а, виж onTopicReplyClick в controller-а), затова тук винаги е editable. */
// Desktop пази текстовите бутони ("Откажи"/"Изпрати") — mobile (touch/coarse
// pointer) ги свива до icon-only, за да не изяждат хоризонталното място на
// reply composer-а (виж CSS по-долу, огледално на established
// @media (hover:none) and (pointer:coarse) конвенцията, ползвана вече за
// .topics-arrow-control/.topic-message-action-btn в този файл). Едно DOM
// рендиране за двата layout-а — label текст + icon glyph са и двата
// маркирани с CSS класове, видимостта им се превключва по media query, не
// JS device detection.
// Компактен icon-only image picker, споделен между root и reply composer-а
// (Attachment feature брифа т.2/3) — reuse на layout-а от
// renderChatImagePickerControls (renderLobbyScreen.ts), но с VIP gate:
// non-VIP клик отваря СЪЩИЯ VIP popup като текстовото поле, БЕЗ да отваря
// file picker (data-topics-image-pick-vip-locked маркира интерцепцията,
// wiring-ът е в renderLobbyScreen.ts, огледално на data-topics-composer-vip-locked).
function renderTopicsImagePickerControls(options: {
  kind: 'root' | 'reply'
  key: string
  pending: { previewUrl: string } | null
  isSending: boolean
  isVip: boolean
  light?: boolean
}): string {
  const { kind, key, pending, isSending, isVip } = options
  const light = options.light === true
  const disabled = isSending
  const inputAttr = kind === 'root' ? `data-topics-image-input="${escapeHtml(key)}"` : `data-topics-reply-image-input="${escapeHtml(key)}"`
  const pickAttr = kind === 'root' ? `data-topics-image-pick="${escapeHtml(key)}"` : `data-topics-reply-image-pick="${escapeHtml(key)}"`
  const removeAttr = kind === 'root' ? `data-topics-image-remove="${escapeHtml(key)}"` : `data-topics-reply-image-remove="${escapeHtml(key)}"`
  const previewAttr = kind === 'root' ? `data-topics-image-preview="${escapeHtml(key)}"` : `data-topics-reply-image-preview="${escapeHtml(key)}"`
  const vipLockedAttr = isVip ? '' : 'data-topics-image-vip-locked="1"'
  const size = kind === 'root' ? 40 : 36

  return `
    <input
      type="file"
      accept="image/jpeg,image/png,image/webp"
      ${inputAttr}
      style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;"
      ${disabled ? 'disabled' : ''}
    >
    <button
      type="button"
      ${pickAttr}
      ${vipLockedAttr}
      title="Добави снимка"
      aria-label="Добави снимка"
      ${disabled ? 'disabled' : ''}
      style="height:${size}px;width:${size}px;flex:0 0 auto;${light ? 'border:0;background:#F2F4F7;color:#475467;' : 'border:1px solid rgba(212,165,32,0.34);background:#050505;color:#d4a520;'}border-radius:8px;display:flex;align-items:center;justify-content:center;cursor:${disabled ? 'default' : 'pointer'};opacity:${disabled ? '0.5' : '1'};"
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="M21 15l-5-5L5 21"/></svg>
    </button>
    ${pending ? `
      <div ${previewAttr} style="position:relative;flex:0 0 auto;">
        <img src="${escapeHtml(pending.previewUrl)}" alt="" style="width:${size}px;height:${size}px;object-fit:cover;border-radius:8px;border:1px solid ${light ? '#E4E7EC' : 'rgba(212,165,32,0.48)'};display:block;">
        <button
          type="button"
          ${removeAttr}
          title="Премахни снимката"
          aria-label="Премахни снимката"
          ${disabled ? 'disabled' : ''}
          style="position:absolute;top:-6px;right:-6px;width:18px;height:18px;border-radius:50%;border:0;background:#ef4444;color:#fff;font-size:11px;font-weight:900;line-height:1;display:flex;align-items:center;justify-content:center;cursor:${disabled ? 'default' : 'pointer'};padding:0;"
        >✕</button>
      </div>
    ` : ''}
  `
}

const TOPICS_LIGHT_SEND_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/></svg>'

function renderInlineReplyComposer(state: LobbyScreenState, rootMessageId: string, options: { variant?: 'inline' | 'thread' } = {}): string {
  const draft = state.topicReplyComposerDraftByRootId[rootMessageId] ?? ''
  const isSending = Boolean(state.topicReplyComposerPendingRequestIdByRootId[rootMessageId])
  const errorText = state.topicReplyComposerErrorTextByRootId[rootMessageId] ?? null
  const pendingImage = state.topicReplyComposerPendingImageByRootId[rootMessageId] ?? null
  const isVip = (state.topicsVipGate?.isActive ?? false) || state.vipCommunicationOpen
  const isThread = options.variant === 'thread'
  // Телефон, отворена нишка: светло писало (същото като в "Общи"/"Лафче").
  const light = isThread && isPhoneLayoutViewport()

  return `
    <style>
      .topics-reply-composer-btn { display:inline-flex; align-items:center; justify-content:center; }
      .topics-reply-composer-btn-icon { display:none; font-size:16px; line-height:1; }
      @media (hover: none) and (pointer: coarse) {
        .topics-reply-composer-btn { width:${light ? '40px' : '36px'}; padding:0 !important; }
        .topics-reply-composer-btn-label { display:none; }
        .topics-reply-composer-btn-icon { display:inline-flex; }
      }
    </style>
    <div style="${light ? 'flex:0 0 auto;padding:8px 12px;border-top:1px solid #EAECF0;background:#FFFFFF;' : isThread ? 'flex:0 0 auto;padding:10px 12px;border:1px solid rgba(255,255,255,0.10);border-top:1px solid rgba(255,255,255,0.14);border-radius:0 0 12px 12px;background:#0a0a0a;' : `margin:6px 0 10px;padding-left:${REPLY_INDENT_PX}px;`}">
      <form
        data-topics-reply-composer-form="1"
        data-topics-reply-composer-root-id="${escapeHtml(rootMessageId)}"
        ${isVip ? '' : 'data-topics-reply-composer-vip-locked="1"'}
        style="display:flex;align-items:flex-end;gap:8px;"
      >
        ${renderTopicsImagePickerControls({
          kind: 'reply',
          key: rootMessageId,
          pending: pendingImage,
          isSending,
          isVip,
          light,
        })}
        ${renderComposerEmojiPicker(state, COMPOSER_EMOJI_KEY_REPLY, 36)}
        <textarea
          data-topics-reply-composer-text="1"
          name="body"
          rows="1"
          ${isVip ? '' : 'readonly'}
          maxlength="2000"
          placeholder="Напиши отговор..."
          style="
            flex:1;min-width:0;max-height:${isThread ? '120px' : '100px'};min-height:${isThread ? '40px' : '36px'};box-sizing:border-box;
            border-radius:8px;${light ? 'border:1px solid #E4E7EC;background:#F5F7FC;color:#17233C;' : 'border:1px solid rgba(212,165,32,0.24);background:#050505;color:#f8fafc;'}
            padding:${isThread ? '10px 12px' : '8px 10px'};font-size:${isThread ? '14px' : '13px'};font-weight:600;outline:none;
            resize:none;font-family:inherit;line-height:1.4;overflow-y:auto;
          "
        >${escapeHtml(draft)}</textarea>
        <button
          type="button"
          data-topics-reply-composer-cancel="${escapeHtml(rootMessageId)}"
          class="topics-reply-composer-btn"
          aria-label="Откажи отговора"
          style="flex:0 0 auto;height:${light ? '40px' : '36px'};padding:0 10px;border-radius:8px;${light ? 'border:0;background:#F2F4F7;color:#475467;' : 'border:1px solid rgba(255,255,255,0.14);background:transparent;color:rgba(248,250,252,0.62);'}font-size:12px;font-weight:800;cursor:pointer;"
        ><span class="topics-reply-composer-btn-label">Откажи</span><span class="topics-reply-composer-btn-icon" aria-hidden="true">${light ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>' : '&#10005;'}</span></button>
        <button
          data-topics-reply-composer-send="1"
          type="submit"
          class="topics-reply-composer-btn"
          aria-label="Изпрати отговора"
          ${isSending ? 'disabled' : ''}
          style="
            flex:0 0 auto;height:${light ? '40px' : '36px'};padding:0 12px;border:0;border-radius:8px;
            ${light ? 'background:#7950E8;color:#FFFFFF;' : 'background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;'}
            font-size:12px;font-weight:900;cursor:${isSending ? 'default' : 'pointer'};opacity:${isSending ? '0.6' : '1'};
          "
        ><span class="topics-reply-composer-btn-label">Изпрати</span><span class="topics-reply-composer-btn-icon" aria-hidden="true">${light ? TOPICS_LIGHT_SEND_ICON : '&#10148;'}</span></button>
      </form>
      ${errorText ? `<div data-topics-reply-composer-error="${escapeHtml(rootMessageId)}" style="padding:4px 0 0;font-size:${light ? '12px' : '11px'};color:${light ? '#B42318' : '#f87171'};">${escapeHtml(errorText)}</div>` : ''}
    </div>
  `
}

export function renderTopicReplyRow(state: LobbyScreenState, reply: TopicReplySnapshot): string {
  const isEditing = state.topicMessageEdit?.messageId === reply.messageId
  // Телефон: светъл текст/имена (пълен render и WS append минават оттук).
  const light = isPhoneLayoutViewport()
  return `
    <div data-topic-reply="${escapeHtml(reply.messageId)}" data-topic-thread-seq="${reply.seq}"${light ? ' class="topic-reply-light topic-light-scope"' : ''}>
      <div style="display:flex;align-items:flex-start;gap:10px;padding:8px 4px 8px 12px;">
        ${renderTopicAuthorBlock(state, reply.senderProfileId, reply.senderDisplayName, reply.senderAvatarUrl, reply.createdAt, reply.editedAt, { messageId: reply.messageId, isRoot: false }, reply.isTopicsSectionMuted, light, reply.senderNameHighlightRole, reply.senderCustomization)}
      </div>
      <div style="margin:-6px 0 6px 58px;">
        ${isEditing
          ? renderTopicMessageEditForm(state, reply.messageId, light)
          : (reply.body.length > 0 ? `<div style="font-size:16px;line-height:1.4;color:${resolveMessageColor(reply.senderCustomization, light ? TOPIC_LIGHT_BODY_COLOR : '#e2e8f0')};word-break:break-word;overflow-wrap:anywhere;">${renderLinkifiedChatMessageBody(reply.body, { emphasizeEmoji: true })}</div>` : '')
        }
        ${reply.attachment ? renderTopicAttachment(reply.attachment, state.apiBaseUrl, light) : ''}
        <div style="margin-top:2px;margin-left:-8px;display:flex;align-items:center;gap:10px;">
          ${renderTopicLikeButton(state, reply.messageId, reply.likeCount, reply.viewerHasLiked)}
          ${renderTopicMessageDeleteButton(state, reply.messageId, false, reply.senderProfileId, 0)}
        </div>
        ${renderTopicMetaRow(state, reply.messageId, false, reply.senderProfileId, reply.senderDisplayName, reply.createdAt, 0, reply.createdAt)}
      </div>
    </div>
  `
}

/**
 * Пред кой отговор от прозореца стои „Нови отговори“ (-1 = в прозореца го
 * няма). Ако прозорецът започва след първия непрочетен (по-старите са
 * освободени), разделителят не се показва — той е по-горе.
 */
export function findTopicThreadDividerIndex(replies: readonly { seq: number }[], dividerSeq: number | null, hasMoreBefore: boolean): number {
  if (dividerSeq === null) return -1
  const index = replies.findIndex((reply) => reply.seq >= dividerSeq)
  if (index < 0) return -1
  if (index === 0 && hasMoreBefore && replies[0]!.seq !== dividerSeq) return -1
  return index
}

// Разделител „Нови отговори“ — дискретен, със златист акцент (Pika.bg).
export function renderTopicThreadUnreadDivider(): string {
  return `
    <div data-topic-thread-unread-divider="1" role="separator" aria-label="Нови отговори" style="display:flex;align-items:center;gap:10px;margin:8px 10px 6px 12px;">
      <span aria-hidden="true" style="flex:1 1 auto;height:1px;background:linear-gradient(90deg,rgba(212,165,32,0) 0%,rgba(212,165,32,0.6) 100%);"></span>
      <span style="flex:0 0 auto;font-size:11px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;color:#d4a520;">Нови отговори</span>
      <span aria-hidden="true" style="flex:1 1 auto;height:1px;background:linear-gradient(90deg,rgba(212,165,32,0.6) 0%,rgba(212,165,32,0) 100%);"></span>
    </div>
  `
}

// Автоматично зареждане (без „Покажи още“) — маркер в горния/долния край на
// прозореца, видим само докато има още отговори в тази посока.
export function renderTopicThreadEdgeSentinel(edge: 'older' | 'newer', isVisible: boolean): string {
  const label = edge === 'older' ? 'Зареждане на по-стари отговори…' : 'Зареждане на по-нови отговори…'
  return `<div data-topic-thread-${edge}-sentinel="1" aria-hidden="${isVisible ? 'false' : 'true'}" style="display:${isVisible ? 'flex' : 'none'};align-items:center;height:32px;padding:0 0 0 ${REPLY_INDENT_PX}px;box-sizing:border-box;color:${isPhoneLayoutViewport() ? '#667085' : 'rgba(248,250,252,0.42)'};font-size:12px;">${label}</div>`
}

// Собствен отговор, публикуван под позицията на четене — sticky в долния
// край на скрола, с нулева височина (не мести съдържанието); натискането е
// единственият път, по който екранът отива до него.
export function renderTopicThreadOwnReplyNotice(): string {
  return `
    <div data-topic-thread-own-reply-notice="1" style="position:sticky;bottom:12px;height:0;display:flex;justify-content:center;z-index:2;pointer-events:none;">
      <button
        type="button"
        data-topic-thread-own-reply-reveal="1"
        style="pointer-events:auto;transform:translateY(-100%);display:inline-flex;align-items:center;gap:6px;min-height:34px;padding:0 14px;border-radius:17px;border:1px solid rgba(212,165,32,0.55);background:#111;color:#f4c95b;font-size:12px;font-weight:900;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,0.45);"
      >Отговорът ти е публикуван <span aria-hidden="true">&#8595;</span></button>
    </div>
  `
}

function renderRepliesSection(state: LobbyScreenState, rootMessageId: string): string {
  const light = isPhoneLayoutViewport()
  const replies = state.topicRepliesByRootId[rootMessageId]
  const isLoading = Boolean(state.topicRepliesLoadingByRootId[rootMessageId])
  const threadView = state.topicThreadView?.rootMessageId === rootMessageId ? state.topicThreadView : null

  let listHtml: string
  if (threadView !== null && threadView.status === 'error' && (replies === null || replies === undefined || replies.length === 0)) {
    listHtml = `<div data-topic-replies-error="1" style="padding:8px 0 8px ${REPLY_INDENT_PX}px;color:${light ? '#B42318' : '#f87171'};font-size:12px;">Отговорите не можаха да се заредят.</div>`
  } else if (replies === null || replies === undefined || (threadView !== null && threadView.status === 'loading')) {
    listHtml = isLoading || threadView !== null ? `<div style="padding:8px 0 8px ${REPLY_INDENT_PX}px;color:${light ? '#667085' : 'rgba(248,250,252,0.42)'};font-size:12px;">Зареждане на отговори...</div>` : ''
  } else if (replies.length === 0) {
    listHtml = `<div data-topic-replies-empty="1" style="padding:4px 0 8px ${REPLY_INDENT_PX}px;color:${light ? '#667085' : 'rgba(248,250,252,0.36)'};font-size:12px;">Все още няма отговори.</div>`
  } else {
    const dividerIndex = threadView === null ? -1 : findTopicThreadDividerIndex(replies, threadView.dividerSeq, threadView.hasMoreBefore)
    listHtml = replies.map((r, index) => `${index === dividerIndex ? renderTopicThreadUnreadDivider() : ''}${renderTopicReplyRow(state, r)}`).join('')
  }

  const isWindowReady = threadView !== null && threadView.status === 'ready'
  const olderSentinel = threadView !== null ? renderTopicThreadEdgeSentinel('older', isWindowReady && threadView.hasMoreBefore) : ''
  const newerSentinel = threadView !== null ? renderTopicThreadEdgeSentinel('newer', isWindowReady && threadView.hasMoreAfter) : ''

  // Златната вертикала — по-ярка и по-ясно видима (т.1 от брифа: "около 2px",
  // "малко по-ярка", "без прекален glow") — alpha вдигнат от 0.16 на 0.55,
  // без box-shadow/glow ефект, за да остане елегантен, не крещящ.
  return `
    <div data-topic-replies-section="${escapeHtml(rootMessageId)}" style="border-left:1px solid rgba(212,165,32,0.55);margin:0 12px 12px 16px;padding:2px 0 0 0;box-sizing:border-box;">
      ${olderSentinel}${listHtml}${newerSentinel}
    </div>
  `
}

// Публикувана снимка — компактно, responsive, запазено aspect ratio,
// rounded corners в Pika.bg стил (Attachment брифа т.9: desktop max
// ~320-400px, mobile max-width:100%). Click отваря reusable in-app viewer
// (data-image-viewer-open, wiring в renderLobbyScreen.ts) — НЕ target="_blank".
export function renderTopicAttachment(attachment: TopicAttachmentSnapshot, apiBaseUrl: string, light = false): string {
  // Reuse на established API origin resolver-а (main.ts getApiBaseUrl, виж
  // resolveAttachmentUrl в renderLobbyScreen.ts) — в local dev frontend-ът
  // тича на отделен Vite origin (:5173), докато сървърът (и protected
  // attachment route-а) е на :3001. viewUrl/downloadUrl от сървъра са
  // relative (/api/topics/.../attachments/...) — без resolve, browser-ът ги
  // зарежда спрямо :5173 и удря SPA fallback-а (text/html вместо image/webp).
  const viewUrl = resolveAttachmentUrl(apiBaseUrl, attachment.viewUrl)
  const downloadUrl = resolveAttachmentUrl(apiBaseUrl, attachment.downloadUrl)
  return `
    <div style="margin-top:8px;display:grid;gap:6px;max-width:min(360px, calc(100% - 12px));width:100%;">
      <button
        type="button"
        data-image-viewer-open="1"
        data-image-viewer-view-url="${escapeHtml(viewUrl)}"
        data-image-viewer-download-url="${escapeHtml(downloadUrl)}"
        style="display:block;border-radius:10px;overflow:hidden;line-height:0;border:0;padding:0;background:transparent;cursor:pointer;text-align:left;width:100%;"
      >
        <img
          src="${escapeHtml(viewUrl)}"
          width="${attachment.width}"
          height="${attachment.height}"
          loading="lazy"
          alt=""
          style="display:block;max-width:100%;width:100%;height:auto;border-radius:10px;background:${light ? '#F2F4F7' : 'rgba(255,255,255,0.06)'};pointer-events:none;"
        >
      </button>
      <a href="${escapeHtml(downloadUrl)}" download style="display:inline-flex;align-items:center;gap:6px;font-size:${light ? '12px' : '11px'};font-weight:${light ? '700' : '900'};color:${light ? '#667085' : 'rgba(248,250,252,0.72)'};text-decoration:none;">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/></svg>
        Изтегли
      </a>
    </div>
  `
}

export function renderTopicMessageRow(state: LobbyScreenState, message: TopicMessageSnapshot, options: { variant?: 'general' | 'thread' } = {}): string {
  const isEditing = state.topicMessageEdit?.messageId === message.messageId
  const isThread = options.variant === 'thread'
  const threadUnreadBadge = !isThread ? formatTopicUnreadBadgeCount(message.unreadCount) : null
  // Телефон: светла карта ("Общи" и основната публикация в нишка) — пълен
  // render и WS append/replace минават оттук.
  const light = isPhoneLayoutViewport()
  const cardOpenAttrs = isThread
    ? ''
    : `data-topic-card-open="${escapeHtml(message.messageId)}" role="button" tabindex="0" aria-label="Отвори разговора"`
  return `
    <div data-topic-message="${escapeHtml(message.messageId)}" ${cardOpenAttrs}${isThread ? ` data-topic-thread-seq="${message.seq}"` : ''} class="topic-root-card${isThread ? ' topic-root-card-thread' : ' topic-root-card-clickable'}${light ? ' topic-root-card-light topic-light-scope' : ''}${threadUnreadBadge !== null ? ' topic-root-card-has-unread' : ''}">
      ${threadUnreadBadge !== null ? `<span data-topic-thread-unread-badge="${escapeHtml(message.messageId)}" aria-label="${escapeHtml(`${message.unreadCount} непрочетени в разговора`)}" style="position:absolute;top:10px;right:10px;min-width:20px;height:20px;border-radius:10px;background:#ef4444;color:#fff;font-size:11px;font-weight:900;display:inline-flex;align-items:center;justify-content:center;padding:0 6px;line-height:1;box-shadow:0 0 0 2px ${light ? '#FFFFFF' : 'rgba(0,0,0,0.72)'};z-index:1;">${escapeHtml(threadUnreadBadge)}</span>` : ''}
      <div style="display:flex;align-items:flex-start;gap:10px;padding:12px 12px 0;">
        ${renderTopicAuthorBlock(state, message.senderProfileId, message.senderDisplayName, message.senderAvatarUrl, message.createdAt, message.editedAt, { messageId: message.messageId, isRoot: true }, message.isTopicsSectionMuted, light, message.senderNameHighlightRole, message.senderCustomization)}
      </div>
      <div style="padding:0 12px ${light ? '8px' : '12px'} 58px;">
        ${isEditing
          ? renderTopicMessageEditForm(state, message.messageId, light)
          : (message.body.length > 0 ? `<div style="margin-top:4px;font-size:${light ? '16' : '17'}px;color:${resolveMessageColor(message.senderCustomization, light ? TOPIC_LIGHT_BODY_COLOR : '#e2e8f0')};line-height:1.45;word-break:break-word;overflow-wrap:anywhere;">${renderLinkifiedChatMessageBody(message.body, { emphasizeEmoji: true })}</div>` : '')
        }
        ${message.attachment ? renderTopicAttachment(message.attachment, state.apiBaseUrl, light) : ''}
        <div style="margin-top:6px;margin-left:-8px;display:flex;align-items:center;gap:${light ? '4px' : '10px'};">
          ${renderTopicLikeButton(state, message.messageId, message.likeCount, message.viewerHasLiked)}
          ${renderTopicReplyButton(message.messageId, message.replyCount)}
          ${renderTopicMessageDeleteButton(state, message.messageId, true, message.senderProfileId, message.replyCount)}
        </div>
        ${renderTopicMetaRow(state, message.messageId, true, message.senderProfileId, message.senderDisplayName, message.createdAt, message.replyCount, message.lastActivityAt)}
      </div>
    </div>
  `
}

// "Лафче" mute бутон — icon-only, огледален на muteControl блока в
// renderTopicAuthorBlock, но gated по state.isLafcheModerator (3 роли:
// admin/pika_team/top_chat_admin), НЕ state.isTopicModerator (4 роли, вкл.
// subadmin) — "Лафче" брифа §6. data-topic-mute-toggle маркерът е СЪЩИЯТ
// като normal Topics — wiring кодът в renderLobbyScreen.ts вече чете
// state.activeTopicId динамично (виж onTopicMuteClick), значи reuse-ва се
// 1:1 без промяна там; server-side branch-ва authorization по topicId
// (isLafcheModeratorSession само за topic-lafche, виж index.ts).
function renderLafcheMuteButton(state: LobbyScreenState, senderProfileId: string, senderDisplayName: string, messageId: string): string {
  const ownProfileId = state.profile.profileId
  if (!state.isLafcheModerator || senderProfileId === ownProfileId) return ''
  const isMuteStatusLoading = state.topicMuteStatusLoadingProfileId === senderProfileId
  return `
    <button
      type="button"
      data-topic-mute-toggle="${escapeHtml(senderProfileId)}"
      data-topic-mute-toggle-name="${escapeHtml(senderDisplayName)}"
      data-topic-mute-toggle-message-id="${escapeHtml(messageId)}"
      data-topic-mute-toggle-source-kind="lafche_post"
      class="topic-message-action-btn lafche-post-action-btn"
      title="Модерация"
      aria-label="Модерация на ${escapeHtml(senderDisplayName)}"
      ${isMuteStatusLoading ? 'disabled' : ''}
    >${renderTopicActionIcon('moderate')}</button>
  `
}

// "Лафче" delete бутон — isLafcheMessageDeleteModerator (4 роли:
// admin/pika_team/top_chat_admin/chat_admin, БЕЗ subadmin) — delete parity
// с normal Topics individual-message moderation. Умишлено ОТДЕЛНО от
// state.isLafcheModerator (mute+report gate, 3 роли, БЕЗ chat_admin) — виж
// renderLafcheMuteButton по-горе, който остава непроменен. За разлика от
// normal Topics own-delete, авторството НЕ дава delete право тук —
// обикновен потребител никога не вижда кошче върху собствен Lafche пост
// (server-side guard-нато огледално в handleTopicMessageDeleteRequest/index.ts).
// Изключение: role='marketing' (canDeleteOwnLafchePosts) вижда кошче САМО
// върху собствените си постове (server: isLafcheOwnPostDeleteSession + ownership).
function renderLafcheDeleteButton(state: LobbyScreenState, messageId: string, senderProfileId: string): string {
  const isModerator = state.isLafcheMessageDeleteModerator
  const isOwnMarketingPost = state.canDeleteOwnLafchePosts
    && state.profile.profileId !== null
    && senderProfileId === state.profile.profileId
  if (!isModerator && !isOwnMarketingPost) return ''
  return `
    <button
      type="button"
      data-topic-message-delete="${escapeHtml(messageId)}"
      data-topic-message-delete-is-root="1"
      data-topic-message-delete-is-moderator-action="${isModerator ? '1' : '0'}"
      class="topic-message-action-btn lafche-post-action-btn"
      aria-label="Изтрий"
      data-tooltip="Изтрий"
    >${renderTopicActionIcon('delete')}</button>
  `
}

// "Лафче" пост timestamp — same-day: точен час ("13:59ч."); предишен
// календарен ден: relative ден-брой ("преди 1д.", "преди 2д." ...).
// Календарен ден = local/client time (Date.get{Full}Year/Month/Date), НЕ
// 24-часов diff — пост от вчера 23:59 винаги е "преди 1д.", дори ако е
// минал по-малко от час назад спрямо днес 00:xx.
function formatLafchePostTime(value: string, nowMs = Date.now()): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date(nowMs)
  const isSameCalendarDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  if (isSameCalendarDay) {
    const hours = String(date.getHours()).padStart(2, '0')
    const minutes = String(date.getMinutes()).padStart(2, '0')
    return `${hours}:${minutes}ч.`
  }
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfPostDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const dayDiff = Math.max(1, Math.round((startOfToday - startOfPostDay) / 86_400_000))
  return `преди ${dayDiff}д.`
}

// "Лафче" пост — плосък елемент в общ поток (Лафче брифа §4): avatar+име+
// timestamp+moderation controls на ЕДИН author/meta ред (mirror на
// .topic-message-author-meta pattern-а от renderTopicAuthorBlock, за normal
// Topics), после съдържание+attachment. БЕЗ "Преди ..." activity row/бутон
// "Лично"/reply button/reply counter/replies/thread. Разделителна линия
// между постовете е CSS sibling selector (виж .lafche-post + .lafche-post::before
// по-долу, mirror на established [data-topic-reply] + [data-topic-reply]
// pattern-а), не border на самия елемент — избягва двойна линия при
// hover/last-child.
export function renderLafcheMessageRow(state: LobbyScreenState, message: TopicMessageSnapshot): string {
  const isEditing = state.topicMessageEdit?.messageId === message.messageId
  // Телефон: светъл текст/имена (пълен render и WS append минават оттук).
  const light = isPhoneLayoutViewport()
  return `
    <div data-topic-message="${escapeHtml(message.messageId)}" class="lafche-post${light ? ' lafche-post-light topic-light-scope' : ''}">
      <div style="display:flex;align-items:flex-start;gap:10px;padding:10px 4px;">
        <button
          type="button"
          data-topic-message-author="${escapeHtml(message.senderProfileId)}"
          data-topic-message-author-name="${escapeHtml(message.senderDisplayName)}"
          style="border:0;background:transparent;padding:0;cursor:pointer;flex:0 0 auto;"
          aria-label="Профил на ${escapeHtml(message.senderDisplayName)}"
        >${renderMessageAvatar(message.senderDisplayName, message.senderAvatarUrl, light)}</button>
        <div style="flex:1;min-width:0;">
          <div class="topic-message-author-meta">
            <button
              type="button"
              data-topic-message-author="${escapeHtml(message.senderProfileId)}"
              data-topic-message-author-name="${escapeHtml(message.senderDisplayName)}"
              style="border:0;background:transparent;padding:0;cursor:pointer;font-size:16px;font-weight:${light ? '800' : '900'};color:${resolveNicknameColor(message.senderCustomization, getRoleNicknameColor(message.senderNameHighlightRole), light, light ? TOPIC_LIGHT_AUTHOR_COLOR : TOPIC_AUTHOR_NAME_COLOR)};min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"
            >${renderDecoratedNickname(message.senderDisplayName, message.senderCustomization)}</button>
            ${renderTopicAuthorMuteIndicator({
              isMuted: message.isTopicsSectionMuted,
              canModerate: state.isLafcheModerator && message.senderProfileId !== state.profile.profileId,
              targetProfileId: message.senderProfileId,
              targetDisplayName: message.senderDisplayName,
              sourceMessageId: message.messageId,
              sourceKind: 'lafche_post',
            })}
            <span style="font-size:12px;font-weight:400;color:${light ? '#667085' : 'rgba(248,250,252,0.42)'};white-space:nowrap;">${escapeHtml(formatLafchePostTime(message.createdAt))}</span>
            ${renderLafcheMuteButton(state, message.senderProfileId, message.senderDisplayName, message.messageId)}
            ${renderLafcheDeleteButton(state, message.messageId, message.senderProfileId)}
          </div>
          ${isEditing
            ? renderTopicMessageEditForm(state, message.messageId, light)
            : (message.body.length > 0 ? `<div style="margin-top:2px;font-size:17px;line-height:1.45;color:${resolveMessageColor(message.senderCustomization, light ? TOPIC_LIGHT_BODY_COLOR : '#e2e8f0')};word-break:break-word;overflow-wrap:anywhere;">${renderLinkifiedChatMessageBody(message.body, { emphasizeEmoji: true })}</div>` : '')
          }
          ${message.attachment ? renderTopicAttachment(message.attachment, state.apiBaseUrl, light) : ''}
        </div>
      </div>
    </div>
  `
}

function renderTopicMessageStream(state: LobbyScreenState): string {
  // Телефон: светла зона и състояния ("Общи" и "Лафче"); светлите карти са
  // само в "Общи" (isLightList) — постовете в "Лафче" са за отделен етап.
  const isLightStream = isPhoneLayoutViewport()
  const isLightList = isLightStream && state.activeTopicId !== LAFCHE_TOPIC_ID
  if (state.topicMessagesLoading && (state.topicMessages === null || state.topicMessages.length === 0)) {
    return `
      <div style="flex:1;min-height:0;display:flex;align-items:center;justify-content:center;color:${isLightStream ? '#667085' : 'rgba(248,250,252,0.5)'};font-size:14px;">
        Зареждане...
      </div>
    `
  }

  if (state.topicMessagesErrorText) {
    return `
      <div style="flex:1;min-height:0;display:flex;align-items:center;justify-content:center;color:${isLightStream ? '#B42318' : '#f87171'};font-size:14px;text-align:center;padding:0 16px;">
        ${escapeHtml(state.topicMessagesErrorText)}
      </div>
    `
  }

  const rawMessages = state.topicMessages ?? []
  const isLafche = state.activeTopicId === LAFCHE_TOPIC_ID
  // Full-render defense-in-depth (EMERGENCY production hotfix, root cause
  // audit-а) — дори ако state.topicMessages по някаква причина е
  // >LAFCHE_MESSAGE_HISTORY_LIMIT за Lafche (state cap-ът в
  // createLobbyFlowController.ts вече го предотвратява при всеки writer, но
  // пълният render не трябва да разчита само на upstream дисциплина). state
  // е newest-first (sortTopicMessagesByActivity) — slice(0, LIMIT) пази
  // canonical newest N, реже само по-старата опашка.
  // Normal Topics (isLafche === false) остават НЕПИПНАТИ.
  const messages = isLafche && rawMessages.length > LAFCHE_MESSAGE_HISTORY_LIMIT
    ? rawMessages.slice(0, LAFCHE_MESSAGE_HISTORY_LIMIT)
    : rawMessages

  if (messages.length === 0 && isLightList) {
    return `
      <div data-topic-messages-empty="1" style="flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:16px 12px;">
        <div style="width:100%;max-width:340px;box-sizing:border-box;border:1px solid #E4E7EC;border-radius:12px;background:#FFFFFF;box-shadow:0 4px 14px rgba(34,30,80,0.06);padding:22px 18px;display:grid;justify-items:center;gap:6px;text-align:center;">
          <img src="/assets/lobby-mobile/icon-topics.webp" alt="" width="56" height="56" decoding="async" style="width:56px;height:56px;display:block;object-fit:contain;margin-bottom:4px;">
          <div style="color:#17233C;font-size:16px;font-weight:800;">Все още няма теми.</div>
          <div style="color:#667085;font-size:13px;font-weight:600;line-height:1.45;">Започни първия разговор от полето за писане отдолу.</div>
        </div>
      </div>
    `
  }

  if (messages.length === 0 && isLightStream) {
    return `
      <div data-topic-messages-empty="1" style="flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:16px 12px;">
        <div style="width:100%;max-width:340px;box-sizing:border-box;border:1px solid #E4E7EC;border-radius:12px;background:#FFFFFF;box-shadow:0 4px 14px rgba(34,30,80,0.06);padding:22px 18px;display:grid;justify-items:center;gap:8px;text-align:center;">
          <img src="/assets/lobby-mobile/icon-topics.webp" alt="" width="56" height="56" decoding="async" style="width:56px;height:56px;display:block;object-fit:contain;">
          <div style="color:#667085;font-size:15px;font-weight:700;line-height:1.45;">Все още няма съобщения.</div>
        </div>
      </div>
    `
  }

  if (messages.length === 0) {
    return `
      <div data-topic-messages-empty="1" style="flex:1;min-height:0;display:flex;align-items:center;justify-content:center;color:rgba(248,250,252,0.42);font-size:14px;">
        Все още няма съобщения.
      </div>
    `
  }

  // "Лафче" никога не показва load-older UI (Лафче брифа §3: "НЕ показвай
  // load older", "НЕ прави pagination UI") — независимо от
  // topicOlderMessagesLoading state-а (той просто никога не се задейства
  // за тази тема, защото клиентът никога не извиква load-older action-а,
  // но explicit isLafche guard тук е defense-in-depth за яснота).
  const loadOlderIndicator = !isLafche && state.topicOlderMessagesLoading
    ? `<div style="text-align:center;padding:8px 0;color:${isLightList ? '#667085' : 'rgba(248,250,252,0.42)'};font-size:12px;">Зареждане на по-стари...</div>`
    : ''

  // flex:1;min-height:0 е ключовото за "само това да scroll-ва вертикално" —
  // min-height:0 override-ва default flex item min-height:auto (иначе flex
  // item-ът би отказал да се свие под content-a си и overflow-y:auto никога
  // не би се активирал в родителски-ограничена височина).
  return `
    <style>
      /* Like/Reply — само икона (без постоянен текст), второстепенни спрямо
         съобщението (приглушен цвят), но с реална tap/click зона по-голяма
         от самата глифа (padding) — desktop ~38px effective размер, mobile
         ~44px (media query), съобразено с touch target конвенцията.
         position:relative тук е anchor-ът за
         ::after tooltip-а по-долу (същия pattern като
         .lobby-nav-btn-icon-only в renderNav — виж коментара там). */
      .topic-message-action-btn {
        position:relative;
        display:inline-flex;align-items:center;justify-content:center;
        gap:4px;
        border:0;background:transparent;border-radius:8px;
        padding:9px;
        color:rgba(248,250,252,0.46);
        cursor:pointer;
      }
      .topic-message-action-icon {
        width:20px;
        height:20px;
        display:inline-flex;
        align-items:center;
        justify-content:center;
        flex:0 0 20px;
        line-height:0;
      }
      .topic-message-action-icon svg {
        width:100%;
        height:100%;
        display:block;
      }
      .topic-message-action-count {
        font-size:12px;
        font-weight:800;
        color:inherit;
      }
      .topic-message-action-btn:hover { background:rgba(255,255,255,0.06); color:rgba(248,250,252,0.8); }
      .topic-message-action-btn:active { background:rgba(255,255,255,0.10); }
      .topic-root-card {
        position:relative;
        box-sizing:border-box;
        width:100%;
        border:1px solid rgba(255,255,255,0.16);
        border-radius:10px;
        background:linear-gradient(180deg,#151515 0%,#101010 100%);
        box-shadow:inset 0 1px 0 rgba(255,255,255,0.055);
        overflow:hidden;
      }
      .topic-root-card-clickable {
        cursor:pointer;
      }
      .topic-root-card-clickable:focus-visible {
        outline:2px solid rgba(212,165,32,0.72);
        outline-offset:2px;
      }
      .topic-root-card-has-unread .topic-message-author-row {
        padding-right:48px;
      }
      .topic-message-author-row {
        display:flex;
        align-items:center;
        justify-content:space-between;
        gap:8px;
        min-width:0;
      }
      .topic-message-author-meta {
        display:flex;
        align-items:baseline;
        gap:8px;
        min-width:0;
        flex:1 1 auto;
        overflow:hidden;
      }
      .topic-message-personal-btn {
        flex:0 0 auto;
        min-height:28px;
        padding:0 9px;
        border:1px solid rgba(212,165,32,0.34);
        border-radius:8px;
        background:rgba(212,165,32,0.08);
        color:#f4c95b;
        font-size:12px;
        font-weight:900;
        line-height:1;
        cursor:pointer;
        white-space:nowrap;
      }
      .topic-message-personal-btn:hover {
        background:rgba(212,165,32,0.15);
        border-color:rgba(212,165,32,0.52);
        color:#fde68a;
      }
      .topic-message-personal-btn:active { background:rgba(212,165,32,0.22); }
      .topic-message-personal-btn:disabled {
        opacity:0.55;
        cursor:default;
        color:#d8b85a;
        background:rgba(212,165,32,0.05);
      }
      .topic-root-meta-row {
        margin-top:4px;
        display:flex;
        align-items:center;
        justify-content:space-between;
        gap:8px;
        min-width:0;
      }
      .topic-root-activity-time {
        flex:1 1 auto;
        min-width:0;
        overflow:hidden;
        text-overflow:ellipsis;
        white-space:nowrap;
        font-size:11px;
        font-weight:700;
        color:rgba(248,250,252,0.38);
        line-height:1.2;
      }
      .topic-root-meta-actions {
        flex:0 1 auto;
        min-width:0;
        display:flex;
        align-items:center;
        justify-content:flex-end;
        gap:6px;
        flex-wrap:wrap;
      }
      /* Active liked state — ясно различимо (Pika.bg gold accent + filled
         heart glyph), но остава в icon-only стилистиката (Етап 3 брифа: "Не
         искам постоянния текст «Харесай»"). */
      .topic-message-action-btn-liked { color:#d4a520; }
      .topic-message-action-btn-liked:hover { color:#f4c95b; }
      .topic-message-action-btn:disabled { opacity:0.6; cursor:default; }
      @media (hover: none) and (pointer: coarse) {
        .topic-message-action-btn { padding:11px; }
        .topic-message-author-row { align-items:flex-start; }
        .topic-message-author-meta { flex-wrap:wrap; row-gap:2px; }
        .topic-message-personal-btn { min-height:30px; padding:0 10px; }
        .topic-root-meta-row { align-items:center; }
        .topic-root-meta-actions { gap:4px; }
      }
      /* Desktop hover/keyboard-focus tooltip — reuse на established
         Pika.bg icon-only tooltip pattern (виж .lobby-nav-btn-icon-only в
         renderNav, renderLobbyScreen.ts), не browser-native title атрибут.
         position:absolute маха tooltip-а от normal flow — не мести layout-а. */
      .topic-message-action-btn::after {
        content: attr(data-tooltip);
        position: absolute;
        top: 100%;
        left: 50%;
        transform: translateX(-50%) translateY(6px);
        background: #0a0a0a;
        border: 1px solid rgba(212,165,32,0.35);
        color: #d4a520;
        font-size: 11px; font-weight: 700;
        padding: 5px 10px;
        border-radius: 6px;
        white-space: nowrap;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.15s ease;
        z-index: 1000;
      }
      /* Blocked own-root-with-replies tooltip е пълно изречение, не 1 дума
         (own-delete-own-content брифа §22) — nowrap би overflow-нал извън
         viewport-а, затова explicit wrap + width bound само за този case. */
      .topic-message-action-btn[data-topic-message-delete-blocked="1"]::after {
        white-space: normal;
        width: 200px;
        text-align: center;
        line-height: 1.4;
      }
      .topic-message-action-btn[data-topic-message-edit-blocked="1"]::after {
        white-space: normal;
        width: 220px;
        text-align: center;
        line-height: 1.4;
      }
      .topic-message-action-btn:hover::after,
      .topic-message-action-btn:focus-visible::after,
      .topic-message-action-btn:focus::after,
      .topic-message-action-btn[data-tooltip-open="1"]::after {
        opacity: 1;
      }
      /* Само hover устройства виждат tooltip-а изобщо — на touch (mobile)
         :hover може да "залепне" след tap и да остави tooltip видим. */
      @media (hover: none) and (pointer: coarse) {
        .topic-message-action-btn:hover::after { opacity: 0; }
        .topic-message-action-btn:focus-visible::after,
        .topic-message-action-btn:focus::after,
        .topic-message-action-btn[data-tooltip-open="1"]::after { opacity: 1; }
      }
      /* "Лафче" разделителна линия между постовете (Лафче брифа §4) —
         sibling selector, mirror на [data-topic-reply] + [data-topic-reply]
         pattern-а (renderTopicThreadView) — без border на самия елемент,
         за да няма линия преди първия/след последния пост. */
      .lafche-post + .lafche-post {
        border-top: 1px solid rgba(255,255,255,0.12);
      }
      /* "Лафче" author/meta ред moderation икони (кошче/зъбно колелце) —
         визуално по-компактни от normal Topics действия (.topic-message-action-btn
         базата остава непроменена, споделена с normal Topics), защото тук
         седят на СЪЩИЯ ред с името и часа, не в собствен ред отдолу.
         Wrapper padding и icon размер намалени заедно, clickable area остава
         достатъчна за клик. */
      .lafche-post-action-btn {
        padding: 6px;
      }
      .lafche-post-action-btn .topic-message-action-icon {
        width: 16px;
        height: 16px;
      }
      .lafche-post-action-btn .topic-message-action-icon svg {
        width: 16px;
        height: 16px;
      }
      /* Section-wide Topics mute indicator (червена "прекъснат кръг" икона до
         името на muted автор) — малка/компактна навсякъде (Lafche И normal
         root/reply author row), не увеличава височината на реда. Reuse-ва
         renderTopicActionIcon('muted') маркировката, само size override тук. */
      .topic-mute-indicator {
        width: 13px;
        height: 13px;
      }
      .topic-mute-indicator .topic-message-action-icon,
      .topic-mute-indicator .topic-message-action-icon svg {
        width: 13px;
        height: 13px;
      }
      ${TOPICS_LIGHT_CSS}
    </style>
    <div data-topic-messages-scroll="1" style="flex:1;min-height:0;display:flex;flex-direction:column;overflow-y:auto;overscroll-behavior-y:contain;-webkit-overflow-scrolling:touch;">
      ${loadOlderIndicator}
      <div data-topic-messages-list="1" style="display:flex;flex-direction:column;${isLafche ? '' : 'gap:8px;'}padding:${isLightStream ? '8px 8px 10px' : '6px 6px 10px'};box-sizing:border-box;">
        ${isLafche
          // state.topicMessages е поддържан newest-first (sortTopicMessagesByActivity,
          // виж createLobbyFlowController.ts) — General card feed reuse-ва
          // това directno (top=newest), но "Лафче" иска chat-style
          // oldest-top/newest-bottom (Лафче брифа §3), затова reverse само
          // тук, само за render — НЕ пипаме споделения state array (той е
          // общ за General/Лафче, докато activeTopicId се превключва).
          ? [...messages].reverse().map((m) => renderLafcheMessageRow(state, m)).join('')
          : messages.map((m) => renderTopicMessageRow(state, m)).join('')
        }
      </div>
    </div>
  `
}

function renderTopicThreadView(state: LobbyScreenState): string {
  const rootMessageId = state.topicThreadRootMessageId
  const rootMessage = rootMessageId === null
    ? null
    : (state.topicMessages ?? []).find((m) => m.messageId === rootMessageId) ?? null

  if (rootMessageId === null || rootMessage === null) {
    return `
      <div data-topic-thread-scroll="1" style="flex:1;min-height:0;display:flex;align-items:center;justify-content:center;overflow-y:auto;overscroll-behavior-y:contain;-webkit-overflow-scrolling:touch;color:${isPhoneLayoutViewport() ? '#667085' : 'rgba(248,250,252,0.5)'};font-size:14px;text-align:center;padding:16px;">
        Разговорът вече не е наличен.
      </div>
    `
  }

  return `
    <style>
      .topic-message-action-btn {
        position:relative;
        display:inline-flex;align-items:center;justify-content:center;
        gap:4px;
        border:0;background:transparent;border-radius:8px;
        padding:9px;
        color:rgba(248,250,252,0.46);
        cursor:pointer;
      }
      .topic-message-action-icon { width:20px;height:20px;display:inline-flex;align-items:center;justify-content:center;flex:0 0 20px;line-height:0; }
      .topic-message-action-icon svg { width:100%;height:100%;display:block; }
      .topic-message-action-count { font-size:12px;font-weight:800;color:inherit; }
      .topic-message-action-btn:hover { background:rgba(255,255,255,0.06); color:rgba(248,250,252,0.8); }
      .topic-message-action-btn-liked { color:#d4a520; }
      .topic-root-card { box-sizing:border-box;width:100%;border:1px solid rgba(255,255,255,0.16);border-radius:10px;background:linear-gradient(180deg,#151515 0%,#101010 100%);box-shadow:inset 0 1px 0 rgba(255,255,255,0.055);overflow:hidden; }
      .topic-message-author-row { display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0; }
      .topic-message-author-meta { display:flex;align-items:baseline;gap:8px;min-width:0;flex:1 1 auto;overflow:hidden; }
      .topic-message-personal-btn { flex:0 0 auto;min-height:28px;padding:0 9px;border:1px solid rgba(212,165,32,0.34);border-radius:8px;background:rgba(212,165,32,0.08);color:#f4c95b;font-size:12px;font-weight:900;line-height:1;cursor:pointer;white-space:nowrap; }
      [data-topic-replies-section] [data-topic-reply] + [data-topic-reply]::before {
        content:"";
        display:block;
        height:1px;
        margin:2px 10px 4px 12px;
        background:rgba(255,255,255,0.12);
      }
      @media (hover: none) and (pointer: coarse) {
        .topic-message-action-btn { padding:11px; }
        .topic-message-author-row { align-items:flex-start; }
        .topic-message-author-meta { flex-wrap:wrap; row-gap:2px; }
        .topic-message-personal-btn { min-height:30px; padding:0 10px; }
      }
      ${TOPICS_LIGHT_CSS}
    </style>
    <div data-topic-thread-scroll="1" style="flex:1;min-height:0;display:flex;flex-direction:column;overflow-y:auto;overflow-anchor:none;overscroll-behavior-y:contain;-webkit-overflow-scrolling:touch;">
      <div data-topic-thread-list="1" style="display:flex;flex-direction:column;gap:8px;padding:6px 6px 10px;box-sizing:border-box;">
        ${renderTopicMessageRow(state, rootMessage, { variant: 'thread' })}
        ${renderRepliesSection(state, rootMessageId)}
      </div>
      ${state.topicThreadView?.rootMessageId === rootMessageId && state.topicThreadView.ownReplyNotice ? renderTopicThreadOwnReplyNotice() : ''}
    </div>
  `
}

// Реален composer (Етап 2) — textarea (Enter=send, Shift+Enter=newline,
// bounded auto-grow, wiring в renderLobbyScreen.ts), VIP-gated за Non-VIP:
//
// - VIP (isActive=true): нормално editable поле.
// - Non-VIP (isActive=false, вкл. все още незареден gate статус): textarea
//   е `readonly` (НЕ `disabled`) — визуално изглежда като нормално поле,
//   без сив/disabled стил. `data-topics-composer-vip-locked="1"` маркира
//   състоянието за renderLobbyScreen.ts да прикачи pointerdown interception
//   (preventDefault ПРЕДИ focus/mobile keyboard) вместо нормален focus.
function renderTopicsComposer(state: LobbyScreenState, topicId: string): string {
  const isVip = (state.topicsVipGate?.isActive ?? false) || state.vipCommunicationOpen
  // Active section-wide "Теми" mute — mirror на isLocallyKnownTopicsSectionMuted
  // (createLobbyFlowController.ts), тук чисто за render decision (readonly +
  // click-intercept маркер), не за authority. Приоритет пред VIP-lock-а: ако
  // потребителят е и non-VIP, И muted, показваме mute popup-а (по-специфично
  // ограничение), не VIP popup-а.
  const isMuted = state.activeTopicViewerMute?.isMuted === true
    && state.activeTopicViewerMute.mutedUntil !== null
    && new Date(state.activeTopicViewerMute.mutedUntil).getTime() > Date.now()
  const draft = state.topicComposerDraftByTopicId[topicId] ?? ''
  const isSending = Boolean(state.topicComposerPendingRequestIdByTopicId[topicId])
  const errorText = state.topicComposerErrorTextByTopicId[topicId] ?? null
  const pendingImage = state.topicComposerPendingImageByTopicId[topicId] ?? null
  // Телефон: светло писало ("Общи" и "Лафче"; същото в отворена нишка).
  const light = isPhoneLayoutViewport()

  // Mobile Send бутон става icon-only (СЪЩИЯТ CSS class/media query pattern
  // като inline reply composer-a, виж renderInlineReplyComposer) — desktop
  // пази текстовия label непроменен. Класовете са споделени/идентични с
  // .topics-reply-composer-btn*, затова CSS правилата не влизат в конфликт,
  // ако двата composer-а са в DOM-а едновременно (root + expanded reply).
  return `
    <style>
      .topics-reply-composer-btn { display:inline-flex; align-items:center; justify-content:center; }
      .topics-reply-composer-btn-icon { display:none; font-size:16px; line-height:1; }
      @media (hover: none) and (pointer: coarse) {
        .topics-reply-composer-btn { width:40px; padding:0 !important; }
        .topics-reply-composer-btn-label { display:none; }
        .topics-reply-composer-btn-icon { display:inline-flex; }
      }
    </style>
    <form
      data-topics-composer-form="1"
      data-topics-composer-topic-id="${escapeHtml(topicId)}"
      ${isMuted ? 'data-topics-composer-mute-locked="1"' : (isVip ? '' : 'data-topics-composer-vip-locked="1"')}
      style="
        flex:0 0 auto;
        display:flex;
        align-items:flex-end;
        gap:8px;
        ${light ? `
        padding:8px 12px;
        border-top:1px solid #EAECF0;
        background:#FFFFFF;
        ` : `
        padding:10px 12px;
        border:1px solid rgba(255,255,255,0.10);
        border-top:1px solid rgba(255,255,255,0.14);
        border-radius:0 0 12px 12px;
        background:#0a0a0a;
        `}
      "
    >
      ${renderTopicsImagePickerControls({
        kind: 'root',
        key: topicId,
        pending: pendingImage,
        isSending,
        isVip,
        light,
      })}
      ${renderComposerEmojiPicker(state, COMPOSER_EMOJI_KEY_ROOT, 40)}
      <textarea
        data-topics-composer-text="1"
        name="body"
        rows="1"
        maxlength="2000"
        placeholder="Напиши съобщение..."
        ${(isVip && !isMuted) ? '' : 'readonly'}
        style="
          flex:1;
          min-width:0;
          max-height:120px;
          min-height:40px;
          box-sizing:border-box;
          border-radius:8px;
          ${light ? 'border:1px solid #E4E7EC;background:#F5F7FC;color:#17233C;' : 'border:1px solid rgba(212,165,32,0.24);background:#050505;color:#f8fafc;'}
          padding:10px 12px;
          font-size:14px;
          font-weight:600;
          outline:none;
          resize:none;
          font-family:inherit;
          line-height:1.4;
          overflow-y:auto;
        "
      >${escapeHtml(draft)}</textarea>
      <button
        data-topics-composer-send="1"
        type="submit"
        class="topics-reply-composer-btn"
        aria-label="Изпрати съобщението"
        ${isSending ? 'disabled' : ''}
        style="
          flex:0 0 auto;
          height:40px;
          padding:0 16px;
          border:0;
          border-radius:8px;
          ${light ? 'background:#7950E8;color:#FFFFFF;' : 'background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;'}
          font-size:13px;
          font-weight:900;
          cursor:${isSending ? 'default' : 'pointer'};
          opacity:${isSending ? '0.6' : '1'};
        "
      ><span class="topics-reply-composer-btn-label">Изпрати</span><span class="topics-reply-composer-btn-icon" aria-hidden="true">${light ? TOPICS_LIGHT_SEND_ICON : '&#10148;'}</span></button>
    </form>
    ${errorText ? `<div data-topics-composer-error="1" style="flex:0 0 auto;padding:4px 12px ${light ? '6px' : '0'};${light ? 'background:#FFFFFF;' : ''}font-size:12px;color:${light ? '#B42318' : '#f87171'};">${escapeHtml(errorText)}</div>` : ''}
  `
}

// Кратък "ще бъде налично скоро" toast за create-topic/like/reply (все още
// неимплементирани, UI polish pass) — огледално на renderSubadminActionToast
// в renderLobbyScreen.ts (същия layout/анимация), но локален за Topics
// екрана, вместо да пипаме глобалните mobile/desktop mount точки.
function renderTopicsInfoToast(state: LobbyScreenState): string {
  const toast = state.topicsInfoToast
  if (!toast) return ''

  return `
    <div style="
      position:fixed;inset:0;z-index:9700;
      display:flex;align-items:flex-end;justify-content:center;
      padding-bottom:64px;
      pointer-events:none;
    ">
      <div style="
        pointer-events:auto;
        background:#1a1a2e;
        border:1px solid rgba(212,165,32,0.55);
        border-radius:12px;
        padding:14px 22px;
        text-align:center;
        box-shadow:0 8px 40px rgba(0,0,0,0.7);
        max-width:calc(100vw - 48px);
        animation:topicsInfoToastIn 0.18s ease both;
      ">
        <style>
          @keyframes topicsInfoToastIn {
            from { opacity:0; transform:scale(0.92); }
            to   { opacity:1; transform:scale(1); }
          }
        </style>
        <div style="font-size:14px;font-weight:800;color:#fde68a;">${escapeHtml(toast.text)}</div>
      </div>
    </div>
  `
}

// Lock/Mute action popup — единна форма (kind='lock'|'mute'), огледална на
// renderSubadminActionConfirmPopup стила (fullscreen dark backdrop,
// centered card), но с duration избор + кратко reason поле (брифа т.5:
// "1. избор на duration; 2. поле за причина; 3. потвърждение" — потвърждение
// е самия Submit бутон тук, single-step е достатъчно за lock/mute, за
// разлика от delete, който изисква двустъпков confirm).
/**
 * Reuse-вана и от два render tree-та (виж export):
 *  - Вътре в renderTopicsScreen (Topics view) — за lock/mute/unmute action-и,
 *    инициирани от Topics UI (mute бутон до автор, lock бутон и т.н.).
 *  - Top-level (renderLobbyScreen.ts, view-независимо, mirror на
 *    renderSubadminActionConfirmPopup placement-а) — за unmute confirm,
 *    иницииран от profile popup mute overlay иконата (openProfileMuteOverlayPopup
 *    в createLobbyFlowController.ts), която маркира pending.topicId===null,
 *    защото profile popup-ът може да се отвори от произволен view (Лафче,
 *    друга тема, приятели, класация, турнир, личен чат, списък с профили),
 *    НЕ само докато state.view==='topics'. Caller-ите филтрират кой branch
 *    да рендне чрез `scope` параметъра, за да няма двойно рендиран popup
 *    когато state.view==='topics' И pending е profile-popup-origin unmute.
 */
export function renderTopicModerationActionPopup(
  state: LobbyScreenState,
  scope: 'topics-view' | 'global' = 'topics-view',
): string {
  const pending = state.topicModerationActionPopup
  if (!pending) return ''
  // 'global' rendра САМО profile-popup-origin unmute (topicId===null);
  // 'topics-view' рендра всичко ОСВЕН него (lock/mute + topic-context unmute) —
  // взаимно изключващи се, за да няма дублиране при state.view==='topics'.
  // Profile-popup origin = unmute ИЛИ mute (бутон "Мют" в профила) с
  // topicId===null — рендира се в 'global' scope НАД самия profile popup.
  const isProfilePopupOriginUnmute =
    (pending.kind === 'unmute' || pending.kind === 'mute') && pending.topicId === null
  if (scope === 'global' && !isProfilePopupOriginUnmute) return ''
  if (scope === 'topics-view' && isProfilePopupOriginUnmute) return ''

  if (pending.kind === 'unmute') {
    const busy = state.topicModerationActionBusy
    // scope==='global' (profile-popup-origin) трябва да е НАД самия profile
    // popup (renderPlayerProfilePopup.ts, z-index:12000/12100) — иначе е
    // технически в DOM-a, но визуално скрит зад него. topics-view случаят
    // остава на established 9600 (никога coexist-ва с profile popup-a).
    const overlayZIndex = scope === 'global' ? 12200 : 9600
    return `
      <div style="position:fixed;inset:0;z-index:${overlayZIndex};display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.7);padding:16px;">
        <div style="background:#1a1a2e;border:1px solid rgba(212,165,32,0.35);border-radius:16px;padding:24px;max-width:400px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,0.6);">
          <div style="font-size:17px;font-weight:900;color:#fff;margin-bottom:12px;">Заглушен потребител</div>
          <div style="font-size:14px;color:rgba(255,255,255,0.82);line-height:1.5;margin-bottom:${pending.reason ? '10' : '12'}px;">
            ${escapeHtml(pending.targetDisplayName)} е временно заглушен в Лафче, Теми и чатовете на частните маси${pending.mutedUntil ? ` до ${escapeHtml(formatModerationExpiry(pending.mutedUntil))}` : ''}.
          </div>
          ${pending.reason ? `
          <div style="font-size:13px;color:rgba(255,255,255,0.68);line-height:1.4;margin-bottom:12px;">
            <span style="font-weight:800;color:rgba(255,255,255,0.85);">Причина:</span> ${escapeHtml(pending.reason)}
          </div>` : ''}
          <button type="button" data-topic-mute-history-open-for-profile="${escapeHtml(pending.targetProfileId)}" style="border:0;background:transparent;color:#d4a520;text-decoration:underline;font-size:12px;font-weight:800;cursor:pointer;padding:0;margin-bottom:16px;display:block;">История на ограниченията на този профил</button>
          ${state.topicModerationActionErrorText ? `<div style="font-size:12px;color:#f87171;margin-bottom:8px;">${escapeHtml(state.topicModerationActionErrorText)}</div>` : ''}
          <div style="display:flex;gap:12px;">
            <button type="button" data-topic-moderation-cancel="1" ${busy ? 'disabled' : ''} style="
              flex:1;padding:11px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.07);
              border-radius:10px;color:rgba(255,255,255,0.7);font-size:14px;font-weight:700;
              cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.6' : '1'};
            ">Затвори</button>
            <button type="button" data-topic-moderation-submit="1" ${busy ? 'disabled' : ''} style="
              flex:1;padding:11px;border:1px solid rgba(74,222,128,0.5);background:rgba(74,222,128,0.16);
              border-radius:10px;color:#4ade80;font-size:14px;font-weight:900;
              cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.7' : '1'};
            ">${busy ? 'Изчакай…' : 'Премахни заглушаването'}</button>
          </div>
        </div>
      </div>
    `
  }

  const isLock = pending.kind === 'lock'
  const title = isLock ? 'Заключи темата' : 'Заглуши потребител'
  const subtitle = isLock
    ? escapeHtml(pending.topicTitle)
    : `${escapeHtml(pending.targetDisplayName)} — Лафче, Теми и чатовете на частните маси`
  const busy = state.topicModerationActionBusy
  const selectedDurationMs = state.topicModerationActionDurationMs
  // 'global' (profile-popup origin) трябва да е НАД profile popup-а (12000/12100).
  const overlayZIndex = scope === 'global' ? 12200 : 9600

  return `
    <div style="position:fixed;inset:0;z-index:${overlayZIndex};display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.7);padding:16px;">
      <div style="background:#1a1a2e;border:1px solid rgba(212,165,32,0.35);border-radius:16px;padding:24px;max-width:400px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,0.6);">
        <div style="font-size:17px;font-weight:900;color:#fff;margin-bottom:4px;">${escapeHtml(title)}</div>
        <div style="font-size:13px;color:rgba(255,255,255,0.55);margin-bottom:${isLock ? '16' : '4'}px;">${subtitle}</div>
        ${!isLock ? `<button type="button" data-topic-mute-history-open-for-profile="${escapeHtml(pending.targetProfileId)}" style="border:0;background:transparent;color:#d4a520;text-decoration:underline;font-size:12px;font-weight:800;cursor:pointer;padding:0;margin-bottom:16px;display:block;">История на ограниченията на този профил</button>` : ''}

        <div style="font-size:12px;font-weight:800;color:rgba(255,255,255,0.7);margin-bottom:8px;">Продължителност</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:16px;">
          ${TOPIC_MODERATION_DURATION_OPTIONS.map((opt) => {
            const isSelected = selectedDurationMs === opt.ms
            return `
              <button type="button" data-topic-moderation-duration="${opt.ms}" ${busy ? 'disabled' : ''} style="
                padding:9px;border-radius:8px;font-size:13px;font-weight:800;cursor:${busy ? 'default' : 'pointer'};
                border:1px solid ${isSelected ? 'rgba(212,165,32,0.7)' : 'rgba(255,255,255,0.16)'};
                background:${isSelected ? 'rgba(212,165,32,0.18)' : 'rgba(255,255,255,0.05)'};
                color:${isSelected ? '#fde68a' : 'rgba(255,255,255,0.75)'};
              ">${opt.label}</button>
            `
          }).join('')}
        </div>

        ${!isLock ? `
        <div style="font-size:12px;font-weight:800;color:rgba(255,255,255,0.7);margin-bottom:8px;">Категория (по избор)</div>
        <select
          data-topic-moderation-reason-category="1"
          ${busy ? 'disabled' : ''}
          style="width:100%;box-sizing:border-box;border-radius:8px;border:1px solid rgba(212,165,32,0.24);background:#050505;color:#f8fafc;padding:9px 10px;font-size:13px;font-weight:600;outline:none;margin-bottom:12px;"
        >
          ${TOPIC_MODERATION_REASON_CATEGORY_OPTIONS.map((opt) => `
            <option value="${opt.value}" ${state.topicModerationActionReasonCategory === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>
          `).join('')}
        </select>
        ` : ''}

        <div style="font-size:12px;font-weight:800;color:rgba(255,255,255,0.7);margin-bottom:8px;">Причина</div>
        <textarea
          data-topic-moderation-reason="1"
          rows="2"
          maxlength="200"
          placeholder="Кратка причина..."
          ${busy ? 'disabled' : ''}
          style="width:100%;box-sizing:border-box;border-radius:8px;border:1px solid rgba(212,165,32,0.24);background:#050505;color:#f8fafc;padding:9px 10px;font-size:13px;font-weight:600;outline:none;resize:none;font-family:inherit;margin-bottom:8px;"
        >${escapeHtml(state.topicModerationActionReason)}</textarea>

        ${state.topicModerationActionErrorText ? `<div style="font-size:12px;color:#f87171;margin-bottom:8px;">${escapeHtml(state.topicModerationActionErrorText)}</div>` : ''}

        <div style="display:flex;gap:12px;margin-top:8px;">
          <button type="button" data-topic-moderation-cancel="1" ${busy ? 'disabled' : ''} style="
            flex:1;padding:11px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.07);
            border-radius:10px;color:rgba(255,255,255,0.7);font-size:14px;font-weight:700;
            cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.6' : '1'};
          ">Отказ</button>
          <button type="button" data-topic-moderation-submit="1" ${busy ? 'disabled' : ''} style="
            flex:1;padding:11px;border:1px solid rgba(212,165,32,0.62);
            background:linear-gradient(180deg, rgba(244,201,91,0.98) 0%, rgba(201,143,19,0.98) 100%);
            border-radius:10px;color:#080808;font-size:14px;font-weight:900;
            cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.7' : '1'};
          ">${busy ? 'Изчакай…' : (isLock ? 'Заключи' : 'Заглуши')}</button>
        </div>
      </div>
    </div>
  `
}

const TOPIC_MUTE_EVIDENCE_REASON_CATEGORY_LABELS: Record<string, string> = {
  insults: 'Обиди / лични нападки',
  provocation: 'Провокации / конфликт',
  spam: 'Спам / flood',
  inappropriate_content: 'Неподходящо съдържание',
  other: 'Друго',
}

const TOPIC_MUTE_EVIDENCE_STATUS_LABELS: Record<string, { text: string; color: string }> = {
  active: { text: 'Активно', color: '#fde68a' },
  expired: { text: 'Изтекло', color: 'rgba(255,255,255,0.5)' },
  manually_unmuted: { text: 'Отменено предсрочно', color: '#86efac' },
}

/**
 * "Моята история" — user-facing mute-evidence изглед (mute-evidence брифа
 * §6). ИЗРИЧНО НЕ показва moderator identity — само "Наложено от
 * модерацията на Pika.bg" (§6: "На потребителя НЕ показвай кой конкретен
 * moderator го е наложил"), server response-ът (handleTopicMuteEvidenceForSelfRequest)
 * вече не носи mutedByAccountId изобщо, значи UI-то структурно не може да
 * го изложи тук дори по грешка.
 */
function renderTopicMuteHistoryPopup(state: LobbyScreenState): string {
  if (!state.topicMuteHistoryPopupOpen) return ''

  const entries = state.topicMuteHistoryEntries
  const loading = state.topicMuteHistoryLoading
  const errorText = state.topicMuteHistoryErrorText

  const bodyHtml = loading
    ? `<div style="padding:24px 0;text-align:center;color:rgba(255,255,255,0.5);font-size:13px;">Зареждане...</div>`
    : errorText
      ? `<div style="padding:16px 0;text-align:center;color:#f87171;font-size:13px;">${escapeHtml(errorText)}</div>`
      : entries === null || entries.length === 0
        ? `<div style="padding:24px 0;text-align:center;color:rgba(255,255,255,0.42);font-size:13px;">Нямаш наложени ограничения.</div>`
        : entries.map((entry) => {
            const statusInfo = TOPIC_MUTE_EVIDENCE_STATUS_LABELS[entry.status] ?? { text: entry.status, color: 'rgba(255,255,255,0.6)' }
            const categoryLabel = entry.reasonCategory ? TOPIC_MUTE_EVIDENCE_REASON_CATEGORY_LABELS[entry.reasonCategory] : null
            return `
              <div style="border:1px solid rgba(255,255,255,0.14);border-radius:10px;padding:12px;margin-bottom:10px;">
                <div style="font-size:14px;font-weight:900;color:#fff;margin-bottom:4px;">Ограничение за публикуване</div>
                <div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:2px;">Наложено: ${escapeHtml(formatModerationExpiry(entry.createdAt))}</div>
                <div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:2px;">До: ${escapeHtml(formatModerationExpiry(entry.mutedUntil))}</div>
                <div style="font-size:12px;font-weight:800;margin-bottom:2px;color:${statusInfo.color};">Статус: ${escapeHtml(statusInfo.text)}</div>
                ${entry.unmutedAt ? `<div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:2px;">Предсрочно отменено: ${escapeHtml(formatModerationExpiry(entry.unmutedAt))}</div>` : ''}
                ${categoryLabel ? `<div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:2px;">Категория: ${escapeHtml(categoryLabel)}</div>` : ''}
                ${entry.reasonText ? `<div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:8px;">Причина: ${escapeHtml(entry.reasonText)}</div>` : '<div style="margin-bottom:8px;"></div>'}
                <div style="font-size:11px;font-weight:800;color:rgba(255,255,255,0.42);text-transform:uppercase;letter-spacing:0.04em;margin-bottom:4px;">Публикация, заради която е наложено ограничението:</div>
                <div style="background:#050505;border-radius:8px;padding:10px;border:1px solid rgba(255,255,255,0.08);">
                  ${entry.sourceBodySnapshot.length > 0
                    ? `<div style="font-size:13px;line-height:1.4;color:#e2e8f0;word-break:break-word;overflow-wrap:anywhere;white-space:pre-wrap;">${escapeHtml(entry.sourceBodySnapshot)}</div>`
                    : `<div style="font-size:12px;color:rgba(255,255,255,0.4);font-style:italic;">${entry.sourceKind === 'unspecified' ? 'Няма прикачена публикация към това ограничение.' : 'Публикацията не съдържа текст.'}</div>`
                  }
                  ${entry.sourceAttachment ? `<img src="${escapeHtml(entry.sourceAttachment.viewUrl)}" alt="" style="display:block;max-width:100%;width:auto;max-height:220px;border-radius:6px;margin-top:8px;">` : ''}
                  ${entry.originalMessagePostDeleted ? `<div style="font-size:11px;color:rgba(255,255,255,0.38);margin-top:6px;">Публикацията вече е изтрита от потока.</div>` : ''}
                </div>
                <div style="font-size:11px;color:rgba(255,255,255,0.38);margin-top:8px;">Наложено от модерацията на Pika.bg</div>
              </div>
            `
          }).join('')

  return `
    <div style="position:fixed;inset:0;z-index:9600;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.7);padding:16px;">
      <div style="background:#1a1a2e;border:1px solid rgba(212,165,32,0.35);border-radius:16px;padding:20px;max-width:460px;width:100%;max-height:82vh;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,0.6);">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;flex:0 0 auto;">
          <div style="font-size:17px;font-weight:900;color:#fff;">Моята история в „Теми“</div>
          <button type="button" data-topic-mute-history-close="1" aria-label="Затвори" style="border:0;background:transparent;color:rgba(255,255,255,0.5);font-size:20px;line-height:1;cursor:pointer;padding:4px;">×</button>
        </div>
        <div style="overflow-y:auto;flex:1;min-height:0;">
          ${bodyHtml}
        </div>
      </div>
    </div>
  `
}

// Popup за активен section-wide "Теми" mute — заменя стария постоянен inline
// композер текст под composer-а. Показва се controller-driven (виж
// evaluateTopicsSectionMutePopup в createLobbyFlowController.ts), НЕ на
// всеки render — тук само рендерираме текущия state.activeTopicViewerMute,
// не решаваме кога да се отвори. Reuse-ва СЪЩОТО user-facing "История на
// ограниченията" действие (onTopicsSectionMutePopupHistoryOpen делегира
// директно към openTopicMuteHistoryPopup), но с отделен data-attribute
// (data-topics-section-mute-popup-history), за да не колидира с бутона
// "Виж историята" в горния banner (renderTopicModerationBanners), който
// остава непроменен и може да е в DOM-а едновременно.
function renderTopicsSectionMutePopup(state: LobbyScreenState): string {
  if (!state.topicsSectionMutePopupOpen) return ''
  const snapshot = state.activeTopicViewerMute
  if (!snapshot?.isMuted || !snapshot.mutedUntil) return ''

  return `
    <div style="position:fixed;inset:0;z-index:9600;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.7);padding:16px;">
      <div style="background:#1a1a2e;border:1px solid rgba(212,165,32,0.35);border-radius:16px;padding:24px;max-width:400px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,0.6);">
        <div style="font-size:17px;font-weight:900;color:#fff;margin-bottom:12px;">Временно ограничение</div>
        <div style="font-size:14px;color:rgba(255,255,255,0.82);line-height:1.5;margin-bottom:8px;">
          ${MUTE_IMPOSED_TEXT}
        </div>
        <div style="font-size:13px;color:rgba(255,255,255,0.72);line-height:1.4;margin-bottom:${snapshot.reason ? '10' : '18'}px;">
          <span style="font-weight:800;color:rgba(255,255,255,0.85);">Срок:</span> до ${escapeHtml(formatModerationExpiry(snapshot.mutedUntil))}
        </div>
        ${snapshot.reason ? `
        <div style="font-size:13px;color:rgba(255,255,255,0.68);line-height:1.4;margin-bottom:18px;">
          <span style="font-weight:800;color:rgba(255,255,255,0.85);">Причина:</span> ${escapeHtml(snapshot.reason)}
        </div>` : ''}
        <div style="display:flex;gap:10px;">
          <button type="button" data-topics-section-mute-popup-history="1" style="flex:1;padding:11px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.07);border-radius:10px;color:rgba(255,255,255,0.75);font-size:13px;font-weight:800;cursor:pointer;">История на ограниченията</button>
          <button type="button" data-topics-section-mute-popup-ack="1" style="flex:1;padding:11px;border:0;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);border-radius:10px;color:#101010;font-size:13px;font-weight:900;cursor:pointer;">Разбрах</button>
        </div>
      </div>
    </div>
  `
}

/**
 * Internal/moderator "история на профила" popup (mute-evidence брифа §7) —
 * отваря се от "История на ограниченията на този профил" линка в mute/
 * unmute action popup-а (repeat-offender visibility). За разлика от
 * renderTopicMuteHistoryPopup (user-facing, §6), тук ПОКАЗВАМЕ moderator
 * identity (mutedByAccountId) — виж §7: "кой moderator го е наложил".
 * Достъпен само за isTopicModerator (server-authoritative gate вече
 * приложен в handleTopicMuteEvidenceForModeratorRequest).
 */
function renderTopicMuteHistoryModeratorPopup(state: LobbyScreenState): string {
  const targetProfileId = state.topicMuteHistoryModeratorTargetProfileId
  if (targetProfileId === null) return ''

  const entries = state.topicMuteHistoryModeratorEntries
  const loading = state.topicMuteHistoryModeratorLoading
  const errorText = state.topicMuteHistoryModeratorErrorText

  const bodyHtml = loading
    ? `<div style="padding:24px 0;text-align:center;color:rgba(255,255,255,0.5);font-size:13px;">Зареждане...</div>`
    : errorText
      ? `<div style="padding:16px 0;text-align:center;color:#f87171;font-size:13px;">${escapeHtml(errorText)}</div>`
      : entries === null || entries.length === 0
        ? `<div style="padding:24px 0;text-align:center;color:rgba(255,255,255,0.42);font-size:13px;">Няма наложени ограничения за този профил.</div>`
        : entries.map((entry) => {
            const statusInfo = TOPIC_MUTE_EVIDENCE_STATUS_LABELS[entry.status] ?? { text: entry.status, color: 'rgba(255,255,255,0.6)' }
            const categoryLabel = entry.reasonCategory ? TOPIC_MUTE_EVIDENCE_REASON_CATEGORY_LABELS[entry.reasonCategory] : null
            return `
              <div style="border:1px solid rgba(255,255,255,0.14);border-radius:10px;padding:12px;margin-bottom:10px;">
                <div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:2px;">Наложено: ${escapeHtml(formatModerationExpiry(entry.createdAt))}</div>
                <div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:2px;">До: ${escapeHtml(formatModerationExpiry(entry.mutedUntil))}</div>
                <div style="font-size:12px;font-weight:800;margin-bottom:2px;color:${statusInfo.color};">Статус: ${escapeHtml(statusInfo.text)}</div>
                ${entry.unmutedAt ? `<div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:2px;">Предсрочно отменено: ${escapeHtml(formatModerationExpiry(entry.unmutedAt))}${entry.unmutedByAccountId ? ` (account ${escapeHtml(entry.unmutedByAccountId)})` : ''}</div>` : ''}
                <div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:2px;">Наложил: ${entry.mutedByAccountId ? escapeHtml(entry.mutedByAccountId) : '—'} (${escapeHtml(entry.mutedByRole)})</div>
                ${categoryLabel ? `<div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:2px;">Категория: ${escapeHtml(categoryLabel)}</div>` : ''}
                ${entry.reasonText ? `<div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:8px;">Причина: ${escapeHtml(entry.reasonText)}</div>` : '<div style="margin-bottom:8px;"></div>'}
                <div style="font-size:11px;font-weight:800;color:rgba(255,255,255,0.42);text-transform:uppercase;letter-spacing:0.04em;margin-bottom:4px;">Публикация:</div>
                <div style="background:#050505;border-radius:8px;padding:10px;border:1px solid rgba(255,255,255,0.08);">
                  ${entry.sourceBodySnapshot.length > 0
                    ? `<div style="font-size:13px;line-height:1.4;color:#e2e8f0;word-break:break-word;overflow-wrap:anywhere;white-space:pre-wrap;">${escapeHtml(entry.sourceBodySnapshot)}</div>`
                    : `<div style="font-size:12px;color:rgba(255,255,255,0.4);font-style:italic;">${entry.sourceKind === 'unspecified' ? 'Няма прикачена публикация към това ограничение.' : 'Публикацията не съдържа текст.'}</div>`
                  }
                  ${entry.sourceAttachment ? `<img src="${escapeHtml(entry.sourceAttachment.viewUrl)}" alt="" style="display:block;max-width:100%;width:auto;max-height:220px;border-radius:6px;margin-top:8px;">` : ''}
                  ${entry.originalMessageDeletedAt ? `<div style="font-size:11px;color:rgba(255,255,255,0.38);margin-top:6px;">Публикацията е изтрита: ${escapeHtml(formatModerationExpiry(entry.originalMessageDeletedAt))}</div>` : ''}
                </div>
              </div>
            `
          }).join('')

  return `
    <div style="position:fixed;inset:0;z-index:9700;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.75);padding:16px;">
      <div style="background:#1a1a2e;border:1px solid rgba(212,165,32,0.35);border-radius:16px;padding:20px;max-width:460px;width:100%;max-height:82vh;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,0.6);">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;flex:0 0 auto;">
          <div style="font-size:17px;font-weight:900;color:#fff;">История на ограниченията</div>
          <button type="button" data-topic-mute-history-close-for-profile="1" aria-label="Затвори" style="border:0;background:transparent;color:rgba(255,255,255,0.5);font-size:20px;line-height:1;cursor:pointer;padding:4px;">×</button>
        </div>
        <div style="overflow-y:auto;flex:1;min-height:0;">
          ${bodyHtml}
        </div>
      </div>
    </div>
  `
}

// Двустъпков confirm (защита от accidental single-click deletion, брифа
// т.5) — 'reason' стъпка пази кратка причина, 'confirm' стъпка е финалният
// "сигурен ли си" екран, който реално изпраща DELETE-а.
function renderTopicDeleteConfirmPopup(state: LobbyScreenState): string {
  const pending = state.topicDeleteConfirm
  if (!pending) return ''

  const busy = state.topicDeleteBusy

  if (pending.step === 'reason') {
    return `
      <div style="position:fixed;inset:0;z-index:9600;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.7);padding:16px;">
        <div style="background:#1a1a2e;border:1px solid rgba(239,68,68,0.4);border-radius:16px;padding:24px;max-width:400px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,0.6);">
          <div style="font-size:17px;font-weight:900;color:#fff;margin-bottom:4px;">Изтрий темата?</div>
          <div style="font-size:13px;color:rgba(255,255,255,0.55);margin-bottom:16px;">${escapeHtml(pending.topicTitle)}</div>

          <div style="font-size:12px;font-weight:800;color:rgba(255,255,255,0.7);margin-bottom:8px;">Причина</div>
          <textarea
            data-topic-delete-reason="1"
            rows="2"
            maxlength="200"
            placeholder="Кратка причина..."
            ${busy ? 'disabled' : ''}
            style="width:100%;box-sizing:border-box;border-radius:8px;border:1px solid rgba(239,68,68,0.24);background:#050505;color:#f8fafc;padding:9px 10px;font-size:13px;font-weight:600;outline:none;resize:none;font-family:inherit;margin-bottom:8px;"
          >${escapeHtml(state.topicDeleteReason)}</textarea>

          ${state.topicDeleteErrorText ? `<div style="font-size:12px;color:#f87171;margin-bottom:8px;">${escapeHtml(state.topicDeleteErrorText)}</div>` : ''}

          <div style="display:flex;gap:12px;margin-top:8px;">
            <button type="button" data-topic-delete-cancel="1" ${busy ? 'disabled' : ''} style="
              flex:1;padding:11px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.07);
              border-radius:10px;color:rgba(255,255,255,0.7);font-size:14px;font-weight:700;cursor:pointer;
            ">Отказ</button>
            <button type="button" data-topic-delete-advance="1" ${busy ? 'disabled' : ''} style="
              flex:1;padding:11px;border:1px solid rgba(239,68,68,0.62);background:rgba(239,68,68,0.85);
              border-radius:10px;color:#fff;font-size:14px;font-weight:900;cursor:pointer;
            ">Продължи</button>
          </div>
        </div>
      </div>
    `
  }

  // step === 'confirm' — финален "сигурен ли си" екран, отделна ясна
  // потвърждение стъпка срещу случайно единично кликване.
  return `
    <div style="position:fixed;inset:0;z-index:9600;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.7);padding:16px;">
      <div style="background:#1a1a2e;border:1px solid rgba(239,68,68,0.5);border-radius:16px;padding:24px;max-width:400px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,0.6);">
        <div style="font-size:17px;font-weight:900;color:#fff;margin-bottom:8px;">Сигурен ли си?</div>
        <div style="font-size:14px;color:rgba(255,255,255,0.7);line-height:1.5;margin-bottom:20px;">
          Темата „${escapeHtml(pending.topicTitle)}“ и всички съобщения в нея ще бъдат премахнати. Това действие не може да бъде отменено от потребителите.
        </div>
        <div style="display:flex;gap:12px;">
          <button type="button" data-topic-delete-cancel="1" ${busy ? 'disabled' : ''} style="
            flex:1;padding:11px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.07);
            border-radius:10px;color:rgba(255,255,255,0.7);font-size:14px;font-weight:700;
            cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.6' : '1'};
          ">Отказ</button>
          <button type="button" data-topic-delete-confirm="1" ${busy ? 'disabled' : ''} style="
            flex:1;padding:11px;border:1px solid rgba(239,68,68,0.7);background:rgba(239,68,68,0.9);
            border-radius:10px;color:#fff;font-size:14px;font-weight:900;
            cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.7' : '1'};
          ">${busy ? 'Изчакай…' : 'Изтрий темата'}</button>
        </div>
      </div>
    </div>
  `
}

// Individual root съобщение/reply moderation delete confirm — single-step
// (без reason поле, за разлика от renderTopicDeleteConfirmPopup по-горе,
// individual-message-moderation брифа §19). isRoot определя предупредителния
// текст (root: "и всички отговори" — explicit thread-wide consequence,
// reply: само отговора).
function renderTopicMessageDeleteConfirmPopup(state: LobbyScreenState): string {
  const pending = state.topicMessageDeleteConfirm
  if (!pending) return ''

  const busy = state.topicMessageDeleteBusy
  const title = pending.isRoot ? 'Изтриване на съобщение' : 'Изтриване на отговор'
  // Moderator root delete е thread-wide (established, replies винаги
  // премахнати заедно) — предупреждението остава непроменено. Own-root
  // delete е позволен САМО при 0 live replies (own-delete-own-content брифа
  // §1/§14/§24), значи текстът за него никога не бива да споменава replies —
  // те по дефиниция не съществуват в този сценарий.
  const bodyText = pending.isRoot
    ? (pending.isModeratorAction
      ? 'Съобщението и всички отговори към него ще бъдат премахнати.'
      : 'Съобщението ще бъде премахнато.')
    : 'Отговорът ще бъде премахнат.'

  return `
    <div data-topic-message-delete-confirm-backdrop="1" style="position:fixed;inset:0;z-index:9600;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.7);padding:16px;">
      <div style="background:#1a1a2e;border:1px solid rgba(239,68,68,0.5);border-radius:16px;padding:24px;max-width:400px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,0.6);">
        <div style="font-size:17px;font-weight:900;color:#fff;margin-bottom:8px;">${escapeHtml(title)}</div>
        ${state.topicMessageDeleteErrorText ? `<div style="font-size:12px;color:#f87171;margin-bottom:12px;">${escapeHtml(state.topicMessageDeleteErrorText)}</div>` : ''}
        <div style="font-size:14px;color:rgba(255,255,255,0.7);line-height:1.5;margin-bottom:20px;">
          ${escapeHtml(bodyText)}
        </div>
        <div style="display:flex;gap:12px;">
          <button type="button" data-topic-message-delete-cancel="1" ${busy ? 'disabled' : ''} style="
            flex:1;padding:11px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.07);
            border-radius:10px;color:rgba(255,255,255,0.7);font-size:14px;font-weight:700;
            cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.6' : '1'};
          ">Отказ</button>
          <button type="button" data-topic-message-delete-confirm="1" ${busy ? 'disabled' : ''} style="
            flex:1;padding:11px;border:1px solid rgba(239,68,68,0.7);background:rgba(239,68,68,0.9);
            border-radius:10px;color:#fff;font-size:14px;font-weight:900;
            cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.7' : '1'};
          ">${busy ? 'Изчакай…' : 'Изтрий'}</button>
        </div>
      </div>
    </div>
  `
}

// Report popup — достъпен за обикновен потребител (не-модератор), кратко
// reason поле, без duration избор.
function renderTopicReportPopup(state: LobbyScreenState): string {
  if (!state.topicReportPopupOpen) return ''

  const busy = state.topicReportBusy

  return `
    <div style="position:fixed;inset:0;z-index:9600;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.7);padding:16px;">
      <div style="background:#1a1a2e;border:1px solid rgba(212,165,32,0.35);border-radius:16px;padding:24px;max-width:400px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,0.6);">
        <div style="font-size:17px;font-weight:900;color:#fff;margin-bottom:16px;">Докладвай темата</div>

        <div style="font-size:12px;font-weight:800;color:rgba(255,255,255,0.7);margin-bottom:8px;">Причина</div>
        <textarea
          data-topic-report-reason="1"
          rows="3"
          maxlength="300"
          placeholder="Опиши накратко проблема..."
          ${busy ? 'disabled' : ''}
          style="width:100%;box-sizing:border-box;border-radius:8px;border:1px solid rgba(212,165,32,0.24);background:#050505;color:#f8fafc;padding:9px 10px;font-size:13px;font-weight:600;outline:none;resize:none;font-family:inherit;margin-bottom:8px;"
        >${escapeHtml(state.topicReportReason)}</textarea>

        ${state.topicReportErrorText ? `<div style="font-size:12px;color:#f87171;margin-bottom:8px;">${escapeHtml(state.topicReportErrorText)}</div>` : ''}

        <div style="display:flex;gap:12px;margin-top:8px;">
          <button type="button" data-topic-report-cancel="1" ${busy ? 'disabled' : ''} style="
            flex:1;padding:11px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.07);
            border-radius:10px;color:rgba(255,255,255,0.7);font-size:14px;font-weight:700;
            cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.6' : '1'};
          ">Отказ</button>
          <button type="button" data-topic-report-submit="1" ${busy ? 'disabled' : ''} style="
            flex:1;padding:11px;border:1px solid rgba(212,165,32,0.62);
            background:linear-gradient(180deg, rgba(244,201,91,0.98) 0%, rgba(201,143,19,0.98) 100%);
            border-radius:10px;color:#080808;font-size:14px;font-weight:900;
            cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.7' : '1'};
          ">${busy ? 'Изчакай…' : 'Докладвай'}</button>
        </div>
      </div>
    </div>
  `
}

function renderTopicReportSuccessToast(state: LobbyScreenState): string {
  if (!state.topicReportSuccessToast) return ''

  return `
    <div style="position:fixed;inset:0;z-index:9700;display:flex;align-items:flex-end;justify-content:center;padding-bottom:64px;pointer-events:none;">
      <div style="pointer-events:auto;background:#1a1a2e;border:1px solid rgba(212,165,32,0.55);border-radius:12px;padding:14px 22px;text-align:center;box-shadow:0 8px 40px rgba(0,0,0,0.7);max-width:calc(100vw - 48px);">
        <div style="font-size:14px;font-weight:800;color:#fde68a;">Докладът беше изпратен. Благодарим ти!</div>
      </div>
    </div>
  `
}

// Компактни icon-only moderation action бутони — Заключи/Отключи/Изтрий
// САМО за whole-topic модератор (isWholeTopicModerator: admin/subadmin/
// top_chat_admin — corrective pass §A1), Докладвай за обикновен
// потребител. Topic-moderator-но-не-whole-topic (pika_team/chat_admin,
// isTopicModerator=true но isWholeTopicModerator=false) вижда НИТО едното —
// те имат mute права (отделен per-message control, виж
// renderTopicAuthorBlock), но не и destructive whole-topic контроли, и не
// са "обикновени потребители" за да им се предложи Report. Не претрупва
// нормалния Topics UI (брифа т.5) — само 44px icon бутони в header реда,
// popup-ите за duration/reason/confirm се отварят при click.
function renderTopicHeaderModerationControls(state: LobbyScreenState, activeTopic: NonNullable<LobbyScreenState['topics']>[number]): string {
  if (activeTopic.isGeneral) return ''
  // "Лафче" е fixed system тема (виж LAFCHE_TOPIC_ID) — не може да се
  // заключва/отключва/изтрива, огледално на isGeneral по-горе. UI
  // контролите просто не се рендират за нея.
  if (activeTopic.topicId === LAFCHE_TOPIC_ID) return ''

  const isLocked = state.activeTopicLock?.isLocked ?? (activeTopic.status === 'locked')
  const buttons: string[] = []

  if (state.isWholeTopicModerator) {
    if (isLocked) {
      buttons.push(`
        <button type="button" data-topic-unlock="${escapeHtml(activeTopic.topicId)}" title="Отключи темата" aria-label="Отключи темата"
          style="height:36px;width:36px;border:1px solid rgba(212,165,32,0.34);border-radius:8px;background:#050505;color:#4ade80;display:flex;align-items:center;justify-content:center;cursor:pointer;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>
        </button>
      `)
    } else {
      buttons.push(`
        <button type="button" data-topic-lock="${escapeHtml(activeTopic.topicId)}" data-topic-lock-title="${escapeHtml(activeTopic.title)}" title="Заключи темата" aria-label="Заключи темата"
          style="height:36px;width:36px;border:1px solid rgba(212,165,32,0.34);border-radius:8px;background:#050505;color:#d4a520;display:flex;align-items:center;justify-content:center;cursor:pointer;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
        </button>
      `)
    }
    buttons.push(`
      <button type="button" data-topic-delete="${escapeHtml(activeTopic.topicId)}" data-topic-delete-title="${escapeHtml(activeTopic.title)}" title="Изтрий темата" aria-label="Изтрий темата"
        style="height:36px;width:36px;border:1px solid rgba(239,68,68,0.34);border-radius:8px;background:#050505;color:#f87171;display:flex;align-items:center;justify-content:center;cursor:pointer;">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
      </button>
    `)
  } else if (!state.isTopicModerator) {
    // Report бутонът е за обикновени потребители — topic-moderator-но-не-
    // whole-topic (pika_team/chat_admin) остава без бутон тук изобщо, точно
    // както преди corrective pass-а (isTopicModerator branch-ът винаги ги е
    // изключвал от Report бутона).
    buttons.push(`
      <button type="button" data-topic-report="1" title="Докладвай темата" aria-label="Докладвай темата"
        style="height:36px;width:36px;border:1px solid rgba(255,255,255,0.14);border-radius:8px;background:#050505;color:rgba(248,250,252,0.62);display:flex;align-items:center;justify-content:center;cursor:pointer;">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/></svg>
      </button>
    `)
  }

  return `<div style="margin-left:auto;display:flex;align-items:center;gap:6px;">${buttons.join('')}</div>`
}

// Ясен, но ненатрапчив banner при заключена/muted тема (брифа т.3/т.4:
// "Темата е заключена до 14.08.2026, 14:30 ч." / "Заглушен сте в секция
// „Теми“ до ..."). server-authoritative timestamp формат-нат локално
// (Bulgarian дата+час). Годината И "ч." суфиксът се форматират ТУК, вътре
// в единствения formatter — извикващият код НИКОГА не append-ва свой
// собствен " ч." след резултата (FINAL PRE-COMMIT CHECK §2: предотвратява
// двойно "ч. ч." на всяко бъдещо call site, не само днешните).
export function formatModerationExpiry(iso: string): string {
  try {
    // Ръчно построен формат (НЕ toLocaleString за годината) — bg-BG
    // Intl.DateTimeFormat добавя "г." суфикс след годината
    // (напр. "14.08.2026 г."), което не е желаният изход тук. Часът е в
    // локалния timezone на клиента (established convention), 24-часов
    // формат (padStart, без AM/PM).
    const date = new Date(iso)
    const day = String(date.getDate()).padStart(2, '0')
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const year = date.getFullYear()
    const hours = String(date.getHours()).padStart(2, '0')
    const minutes = String(date.getMinutes()).padStart(2, '0')
    return `${day}.${month}.${year}, ${hours}:${minutes} ч.`
  } catch {
    return iso
  }
}

// GLOBAL TOPICS MUTE брифа §10/§9 — единен formatter за пълния Bulgarian
// error текст при отказан write заради Topics-section mute (create topic,
// root post, reply, vip_dm). Единствен source на тази формулировка,
// reuse-ван от createLobbyFlowController.ts И main.ts (FINAL PRE-COMMIT
// CHECK §1: премахва предишното дублиране на идентична логика на две
// места, което позволяваше двете копия да се разминат).
//
// `reason` fallback: legacy mutes, promoted от 20260814_001 migration-а,
// могат да имат reason=NULL (старата topic_mutes.reason колона е
// nullable) или reason='' (defensive, макар API-то за нов moderator mute
// да изисква непразна причина — виж parseTopicModerationReason в
// index.ts). И двата случая се третират еднакво: потребителят НИКОГА не
// вижда "Причина:" с празна стойност или null/undefined — вместо това
// винаги вижда explicit "Причина: Не е посочена причина."
// Единен мют (Лафче + Теми + чатовете на частните маси) — общи текстове.
// MUTE_SEND_BLOCKED_TEXT е огледало на сървърния MUTED_SEND_MESSAGE (index.ts).
export const MUTE_IMPOSED_TEXT = 'Временно сте заглушени. Не можете да пишете в Лафче, Теми и чатовете на частните маси до изтичане на наказанието.'
export const MUTE_SEND_BLOCKED_TEXT = 'Временно сте заглушени. Не можете да изпращате съобщения до изтичане на наказанието.'

export function formatTopicsSectionMuteErrorText(mutedUntil: string | null | undefined, reason: string | null | undefined): string {
  const lines = [MUTE_SEND_BLOCKED_TEXT]
  if (mutedUntil) {
    lines.push(`Можете да публикувате отново след ${formatModerationExpiry(mutedUntil)}`)
  }
  const trimmedReason = reason?.trim()
  lines.push(`Причина: ${trimmedReason ? trimmedReason : 'Не е посочена причина.'}`)
  return lines.join('\n')
}

function renderTopicModerationBanners(state: LobbyScreenState): string {
  const banners: string[] = []

  if (state.activeTopicLock?.isLocked && state.activeTopicLock.lockedUntil) {
    banners.push(`
      <div style="padding:8px 12px;background:rgba(239,68,68,0.12);border-bottom:1px solid rgba(239,68,68,0.28);color:#fca5a5;font-size:12px;font-weight:800;text-align:center;">
        🔒 Темата е заключена до ${escapeHtml(formatModerationExpiry(state.activeTopicLock.lockedUntil))}${state.activeTopicLock.lockedReason ? ` — ${escapeHtml(state.activeTopicLock.lockedReason)}` : ''}
      </div>
    `)
  }

  // Active section-wide mute вече НЕ рендира отделен banner тук — заменено
  // изцяло от renderTopicsSectionMutePopup + composer click-intercept
  // (виж renderTopicsComposer/wiring-a в renderLobbyScreen.ts). Информацията
  // (muted_until/reason/История) живее само в popup-а.

  return banners.join('')
}

function renderTopicsHeader(state: LobbyScreenState): string {
  const activeTopic = (state.topics ?? []).find((t) => t.topicId === state.activeTopicId) ?? null
  const generalTopic = (state.topics ?? []).find((t) => t.isGeneral || t.topicId === 'topic-general' || t.slug === 'general') ?? null
  const isGeneralActive = activeTopic?.isGeneral ?? false
  const generalUnreadTotal = generalTopic?.unreadCount ?? 0
  const generalUnreadBadge = formatTopicUnreadBadgeCount(generalUnreadTotal)
  const generalButtonStyle = isGeneralActive
    ? 'border-color:#d4a520;background:rgba(212,165,32,0.16);color:#d4a520;'
    : 'border-color:rgba(212,165,32,0.34);background:#050505;color:#f8fafc;'
  const personalUnreadTotal = getPersonalChatUnreadTotal(state)
  const personalUnreadBadge = formatPersonalChatUnreadBadgeCount(personalUnreadTotal)
  // "Лафче" — червена точка (0/1), НЕ числов badge (Лафче брифа §8: "1 или
  // 100 нови поста = пак една червена точка") — за разлика от generalUnreadBadge/
  // personalUnreadBadge по-горе (реален брой).
  const lafcheTopic = (state.topics ?? []).find((t) => t.topicId === LAFCHE_TOPIC_ID) ?? null
  const isLafcheActive = state.activeTopicId === LAFCHE_TOPIC_ID
  const lafcheHasUnread = (lafcheTopic?.unreadCount ?? 0) > 0
  const lafcheButtonStyle = isLafcheActive
    ? 'border-color:#d4a520;background:rgba(212,165,32,0.16);color:#d4a520;'
    : 'border-color:rgba(212,165,32,0.34);background:#050505;color:#f8fafc;'
  // "Теми → Лични" временно изключени (TOPICS_PERSONAL_ENABLED) — бутонът
  // "Лични" не се рендира (flex row-ът се свива, без празно място).
  const isPersonalEnabled = isTopicsPersonalEnabled()

  // Телефон: светъл вариант на същия ред — сегментиран превключвател
  // (Лафче/Общи) и бутон "← Общи" в нишка. Същите data-* атрибути и
  // display типове на значките (refreshTopicsUnreadDom ги patch-ва на място).
  if (isPhoneLayoutViewport() && state.topicsMode !== 'personal') {
    const segmentStyle = (active: boolean) => `
      position:relative;display:inline-flex;align-items:center;justify-content:center;gap:7px;min-width:0;
      height:40px;padding:0 10px;border:0;border-radius:8px;font-family:inherit;font-size:14px;font-weight:800;cursor:pointer;
      ${active ? 'background:#7950E8;color:#FFFFFF;box-shadow:0 4px 10px rgba(121,80,232,0.28);' : 'background:transparent;color:#667085;'}
    `
    const srOnly = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;'
    const personalButton = isPersonalEnabled ? `
      <button
        type="button"
        data-topics-personal-open="1"
        aria-label="${personalUnreadTotal > 0 ? `Лични разговори, ${personalUnreadTotal} непрочетени съобщения` : 'Лични разговори'}"
        style="${segmentStyle(false)}"
      >
        <span>Лични</span>
        ${personalUnreadBadge !== null ? `<span data-topics-personal-badge="1" aria-hidden="true" style="min-width:18px;height:18px;border-radius:9px;background:#ef4444;color:#fff;font-size:10px;font-weight:900;display:inline-flex;align-items:center;justify-content:center;padding:0 5px;line-height:1;">${escapeHtml(personalUnreadBadge)}</span>` : ''}
      </button>
    ` : ''

    if (state.topicsMode === 'thread') {
      return `
        <div data-topics-header-row="1" data-topic-thread-header="1" style="display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;">
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            <button
              type="button"
              data-topic-thread-back="1"
              aria-label="Назад към Общ"
              style="display:inline-flex;align-items:center;justify-content:center;gap:6px;height:40px;padding:0 14px 0 10px;border:1px solid #E4E7EC;border-radius:8px;background:#FFFFFF;color:#7950E8;font-family:inherit;font-size:14px;font-weight:800;cursor:pointer;flex:0 0 auto;box-shadow:0 2px 6px rgba(23,35,60,0.06);"
            ><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg><span>Общи</span></button>
            <h1 style="margin:0;font-size:18px;font-weight:800;color:#17233C;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Теми</h1>
          </div>
          ${personalButton}
        </div>
      `
    }

    return `
      <div data-topics-header-row="1" style="display:flex;align-items:center;gap:8px;min-width:0;">
        ${activeTopic !== null ? renderTopicHeaderModerationControls(state, activeTopic) : ''}
        <div data-topics-header-actions="1" role="group" aria-label="Раздели" style="flex:1;min-width:0;display:grid;grid-template-columns:repeat(${isPersonalEnabled ? 3 : 2},minmax(0,1fr));gap:4px;padding:4px;border:1px solid #E4E7EC;border-radius:12px;background:#FFFFFF;box-shadow:0 2px 8px rgba(23,35,60,0.05);">
          <button
            type="button"
            data-topics-lafche-open="1"
            aria-label="${lafcheHasUnread ? 'Лафче, има непрочетени публикации' : 'Лафче'}"
            aria-pressed="${isLafcheActive ? 'true' : 'false'}"
            style="${segmentStyle(isLafcheActive)}"
          >
            <span>Лафче</span>
            <span data-topics-lafche-badge="1" aria-hidden="true" style="width:9px;height:9px;border-radius:50%;background:#ef4444;box-shadow:0 0 0 2px ${isLafcheActive ? '#7950E8' : '#FFFFFF'};display:${lafcheHasUnread ? 'inline-block' : 'none'};"></span>
            <span style="${srOnly}">${lafcheHasUnread ? 'Има непрочетени публикации' : ''}</span>
          </button>
          <button
            type="button"
            data-topics-back-to-general="1"
            aria-label="Общ чат"
            aria-pressed="${isGeneralActive ? 'true' : 'false'}"
            style="${segmentStyle(isGeneralActive)}"
          >
            <span>Общи</span>
            <span data-topics-general-badge="1" aria-hidden="true" style="min-width:18px;height:18px;border-radius:9px;background:#ef4444;color:#fff;font-size:10px;font-weight:900;display:${generalUnreadBadge !== null ? 'inline-flex' : 'none'};align-items:center;justify-content:center;padding:0 5px;line-height:1;${isGeneralActive ? 'box-shadow:0 0 0 2px #7950E8;' : ''}">${generalUnreadBadge !== null ? escapeHtml(generalUnreadBadge) : ''}</span>
            <span style="${srOnly}">${generalUnreadBadge !== null ? escapeHtml(`${generalUnreadTotal} непрочетени в Общ чат`) : ''}</span>
          </button>
          ${personalButton}
        </div>
      </div>
    `
  }

  if (state.topicsMode === 'thread') {
    return `
      <div data-topics-header-row="1" data-topic-thread-header="1" style="display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;">
          <button
            type="button"
            data-topic-thread-back="1"
            aria-label="Назад към Общ"
            style="display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:36px;padding:0 12px;border:1px solid rgba(212,165,32,0.34);border-radius:8px;background:#050505;color:#d4a520;font-size:13px;font-weight:900;cursor:pointer;flex:0 0 auto;"
          >&larr; <span>Общи</span></button>
          <h1 style="margin:0;font-size:20px;font-weight:900;color:#f8fafc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Теми</h1>
        </div>
        ${isPersonalEnabled ? `
        <button
          type="button"
          data-topics-personal-open="1"
          aria-label="${personalUnreadTotal > 0 ? `Лични разговори, ${personalUnreadTotal} непрочетени съобщения` : 'Лични разговори'}"
          style="position:relative;display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:36px;padding:0 12px;border-radius:8px;border:1px solid rgba(212,165,32,0.34);background:#050505;color:#f8fafc;font-size:13px;font-weight:900;cursor:pointer;flex:0 0 auto;"
        >
          <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#d4a520" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex:0 0 auto;"><path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/></svg>
          <span>Лични</span>
          ${personalUnreadBadge !== null ? `<span data-topics-personal-badge="1" aria-hidden="true" style="min-width:18px;height:18px;border-radius:9px;background:#ef4444;color:#fff;font-size:10px;font-weight:900;display:inline-flex;align-items:center;justify-content:center;padding:0 5px;line-height:1;">${escapeHtml(personalUnreadBadge)}</span>` : ''}
        </button>
        ` : ''}
      </div>
    `
  }

  if (state.topicsMode === 'personal' && isPersonalEnabled) {
    return `
      <div data-topics-header-row="1" data-topics-personal-header="1" style="display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0;">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;">
          <button
            type="button"
            data-topics-personal-back="1"
            aria-label="Назад към Теми"
            style="display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border:1px solid rgba(212,165,32,0.34);border-radius:8px;background:#050505;color:#d4a520;font-size:18px;font-weight:900;cursor:pointer;flex:0 0 auto;"
          >&larr;</button>
          <h1 style="margin:0;font-size:20px;font-weight:900;color:#f8fafc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Лични</h1>
        </div>
      </div>
    `
  }

  return `
    <style>
      @media (max-width: 640px) {
        [data-topics-list-title="1"] { display:none; }
      }
    </style>
    <div data-topics-header-row="1" style="display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;">
      <div style="display:flex;align-items:center;gap:10px;min-width:0;">
        <h1 data-topics-list-title="1" style="margin:0;font-size:20px;font-weight:900;color:#f8fafc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Теми</h1>
        ${activeTopic !== null ? renderTopicHeaderModerationControls(state, activeTopic) : ''}
      </div>
      <div data-topics-header-actions="1" style="display:flex;align-items:center;justify-content:flex-end;gap:8px;flex:0 0 auto;min-width:0;">
        <button
          type="button"
          data-topics-lafche-open="1"
          aria-label="${lafcheHasUnread ? 'Лафче, има непрочетени публикации' : 'Лафче'}"
          aria-pressed="${isLafcheActive ? 'true' : 'false'}"
          style="
            position:relative;display:inline-flex;align-items:center;justify-content:center;gap:7px;
            min-height:36px;padding:0 12px;border-radius:8px;border:1px solid;${lafcheButtonStyle}
            font-size:13px;font-weight:900;cursor:pointer;flex:0 0 auto;
          "
        >
          <span>Лафче</span>
          <span data-topics-lafche-badge="1" aria-hidden="true" style="width:9px;height:9px;border-radius:50%;background:#ef4444;box-shadow:0 0 0 2px #050505;display:${lafcheHasUnread ? 'inline-block' : 'none'};"></span>
          <span style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;">${lafcheHasUnread ? 'Има непрочетени публикации' : ''}</span>
        </button>
        <button
          type="button"
          data-topics-back-to-general="1"
          aria-label="Общ чат"
          aria-pressed="${isGeneralActive ? 'true' : 'false'}"
          style="
            position:relative;display:inline-flex;align-items:center;justify-content:center;gap:7px;
            min-height:36px;padding:0 12px;border-radius:8px;border:1px solid;${generalButtonStyle}
            font-size:13px;font-weight:900;cursor:pointer;flex:0 0 auto;
          "
        >
          <span>Общи</span>
          <span data-topics-general-badge="1" aria-hidden="true" style="min-width:18px;height:18px;border-radius:9px;background:#ef4444;color:#fff;font-size:10px;font-weight:900;display:${generalUnreadBadge !== null ? 'inline-flex' : 'none'};align-items:center;justify-content:center;padding:0 5px;line-height:1;">${generalUnreadBadge !== null ? escapeHtml(generalUnreadBadge) : ''}</span>
          <span style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;">${generalUnreadBadge !== null ? escapeHtml(`${generalUnreadTotal} непрочетени в Общ чат`) : ''}</span>
        </button>
        ${isPersonalEnabled ? `
        <button
          type="button"
          data-topics-personal-open="1"
          aria-label="${personalUnreadTotal > 0 ? `Лични разговори, ${personalUnreadTotal} непрочетени съобщения` : 'Лични разговори'}"
          style="
            position:relative;display:inline-flex;align-items:center;justify-content:center;gap:7px;
            min-height:36px;padding:0 12px;border-radius:8px;border:1px solid rgba(212,165,32,0.34);
            background:#050505;color:#f8fafc;font-size:13px;font-weight:900;cursor:pointer;flex:0 0 auto;
          "
        >
          <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#d4a520" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex:0 0 auto;"><path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/></svg>
          <span>Лични</span>
          ${personalUnreadBadge !== null ? `<span data-topics-personal-badge="1" aria-hidden="true" style="min-width:18px;height:18px;border-radius:9px;background:#ef4444;color:#fff;font-size:10px;font-weight:900;display:inline-flex;align-items:center;justify-content:center;padding:0 5px;line-height:1;">${escapeHtml(personalUnreadBadge)}</span><span style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;">${escapeHtml(`${personalUnreadTotal} непрочетени лични съобщения`)}</span>` : ''}
        </button>
        ` : ''}
      </div>
    </div>
  `
}

// Create Topic popup (Custom Topic Creation) — mirror на renderVipRequiredPopup.ts
// структурата (единствена card, position:fixed;inset:0 backdrop, X бутон),
// но с form+input вместо статичен текст. Минимален — само заглавие поле,
// НЕ description/category/privacy (spec т.4). Grешка при неуспешен submit
// остава inline, title draft-а НЕ се чисти (потребителят не губи текста).
function renderTopicCreatePopup(state: LobbyScreenState): string {
  if (!state.topicCreatePopupOpen) return ''

  const draft = state.topicCreateTitleDraft
  const trimmedLength = draft.trim().length
  const canSubmit = trimmedLength > 0 && !state.topicCreateBusy

  return `
    <div data-topic-create-backdrop="1" style="
      position:fixed;inset:0;z-index:1200;background:rgba(0,0,0,0.6);
      display:flex;align-items:center;justify-content:center;padding:16px;
    ">
      <div data-topic-create-card="1" style="
        width:100%;max-width:360px;box-sizing:border-box;
        background:#141414;border:1px solid rgba(212,165,32,0.24);border-radius:16px;
        padding:22px 20px;box-shadow:0 20px 60px rgba(0,0,0,0.5);
      ">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;">
          <span style="font-size:15px;font-weight:900;color:#f8fafc;">Създай тема</span>
          <button
            type="button"
            data-topic-create-close="1"
            aria-label="Затвори"
            style="border:0;background:transparent;color:rgba(248,250,252,0.6);font-size:20px;line-height:1;cursor:pointer;padding:4px;"
          >&times;</button>
        </div>
        <form data-topic-create-form="1">
          <input
            type="text"
            data-topic-create-title-input="1"
            name="title"
            maxlength="80"
            placeholder="Име на темата"
            autocomplete="off"
            value="${escapeHtml(draft)}"
            ${state.topicCreateBusy ? 'disabled' : ''}
            style="
              width:100%;box-sizing:border-box;padding:12px 14px;margin-bottom:14px;
              border:1px solid rgba(255,255,255,0.14);border-radius:10px;
              background:#0a0a0a;color:#f8fafc;font-size:15px;
            "
          >
          ${state.topicCreateErrorText ? `<p style="margin:0 0 14px;font-size:13px;color:#f87171;">${escapeHtml(state.topicCreateErrorText)}</p>` : ''}
          <div style="display:flex;gap:10px;">
            <button
              type="button"
              data-topic-create-cancel="1"
              ${state.topicCreateBusy ? 'disabled' : ''}
              style="
                flex:1;padding:12px 16px;border:1px solid rgba(255,255,255,0.14);border-radius:10px;
                background:transparent;color:rgba(248,250,252,0.72);font-size:14px;font-weight:700;cursor:pointer;
              "
            >Отказ</button>
            <button
              type="submit"
              data-topic-create-submit="1"
              ${canSubmit ? '' : 'disabled'}
              style="
                flex:1;padding:12px 16px;border:0;border-radius:10px;
                background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);
                color:#080808;font-size:14px;font-weight:900;cursor:pointer;
                opacity:${canSubmit ? '1' : '0.5'};
              "
            >${state.topicCreateBusy ? 'Изчакай...' : 'Създай'}</button>
          </div>
        </form>
      </div>
    </div>
  `
}

export function renderTopicsScreen(state: LobbyScreenState): string {
  if (state.topicsLoading && state.topics === null) {
    return `
      <section style="padding:0 4px;">
        <div style="min-height:420px;display:flex;align-items:center;justify-content:center;color:rgba(248,250,252,0.5);font-size:14px;">
          Зареждане на теми...
        </div>
      </section>
    `
  }

  if (state.topicsErrorText) {
    return `
      <section style="padding:0 4px;">
        <div style="min-height:420px;display:flex;align-items:center;justify-content:center;color:#f87171;font-size:14px;text-align:center;">
          ${escapeHtml(state.topicsErrorText)}
        </div>
      </section>
    `
  }

  // data-topics-screen е ЧИСТО flex:1;min-height:0 дете на родителска flex
  // column height chain (виж renderLobbyScreen.ts — mobile data-lobby-screen-root
  // и desktop data-lobby-scale-stage/съдържащ div стават display:flex;
  // flex-direction:column САМО за topics view, без zoom/overflow-y:auto).
  // Никаква JS-measured pixel height тук вече — родителската верига
  // гарантира точната налична височина автоматично, при resize/orientation
  // промяна render() се преизпълнява и flex преизчислява сам.
  //
  // Три flex:0 0 auto/flex:1 секции отгоре надолу:
  //   1) data-topics-fixed-top  — заглавие + top actions, никога не мърда
  //   2) data-topics-stream-container — flex:1;min-height:0, ЕДИНСТВЕНИЯТ
  //      vertical scroll container (виж renderTopicMessageStream)
  //   3) composer form (Етап 2) — flex:0 0 auto, фиксиран на дъното
  const activeTopicId = state.activeTopicId
  // Defense-in-depth: при изключен flag личният панел никога не се рендира,
  // дори ако state.topicsMode остане 'personal' (controller-ът пренасочва
  // към "Лафче", виж redirectTopicsPersonalToLafche).
  const isPersonalMode = state.topicsMode === 'personal' && isTopicsPersonalEnabled()
  const isThreadMode = state.topicsMode === 'thread'
  // Телефон: светла зона на потока за "Общи" и "Лафче" (същите размери и граници).
  // Зоната е на цялата ширина (без външните 4px отстрани) и започва малко
  // под табовете; вътрешните отстояния са в табовете (8px) и в списъка.
  // Височината не се пипа — родителската flex верига вече стига точно до
  // долната навигация (padding-bottom на root-а = височината на навигацията).
  const isLightStreamContainer = !isPersonalMode && !isThreadMode && isPhoneLayoutViewport()
  return `
    <section data-topics-screen="1" style="flex:1;min-height:0;display:flex;flex-direction:column;padding:${isLightStreamContainer ? '0' : '0 4px'};overflow:hidden;">
      <div data-topics-fixed-top="1" style="flex:0 0 auto;display:flex;flex-direction:column;padding:${isLightStreamContainer ? '6px 8px 6px' : '6px 0 10px'};">
        ${renderTopicsHeader(state)}
      </div>
      ${isPersonalMode ? renderTopicsPersonalChatPanel(state) : isThreadMode ? `
      <div data-topics-stream-container="1" style="flex:1;min-height:0;border:1px solid ${isPhoneLayoutViewport() ? '#E4E7EC' : 'rgba(255,255,255,0.10)'};border-radius:12px 12px 0 0;border-bottom:0;background:${isPhoneLayoutViewport() ? '#F5F7FC' : '#0a0a0a'};display:flex;flex-direction:column;overflow:hidden;">
        ${renderTopicModerationBanners(state)}
        ${renderTopicThreadView(state)}
      </div>
      ${state.topicThreadRootMessageId ? renderInlineReplyComposer(state, state.topicThreadRootMessageId, { variant: 'thread' }) : ''}
      ` : `
      <div data-topics-stream-container="1" style="flex:1;min-height:0;${isLightStreamContainer ? 'border:0;border-top:1px solid #7950E8;background:#F5F7FC;' : 'border:1px solid rgba(255,255,255,0.10);border-radius:12px 12px 0 0;border-bottom:0;background:#0a0a0a;'}display:flex;flex-direction:column;overflow:hidden;">
        ${renderTopicModerationBanners(state)}
        ${renderTopicMessageStream(state)}
      </div>
      ${activeTopicId ? renderTopicsComposer(state, activeTopicId) : ''}
      `}
    </section>
    ${renderVipRequiredPopup({
      open: state.topicsVipPopupOpen,
      namespace: 'topics',
      featureLabel: 'Писането в „Теми“',
      hasClaimedLaunchGift: state.topicsVipGate ? state.topicsVipGate.hasClaimedLaunchGift : null,
      launchGiftDays: state.topicsVipGate ? state.topicsVipGate.launchGiftDays : null,
      claimSubmitting: state.topicsVipClaimSubmitting,
      claimErrorText: state.topicsVipClaimErrorText,
      light: isPhoneLayoutViewport(),
    })}
    ${renderTopicCreatePopup(state)}
    ${renderTopicsInfoToast(state)}
    ${renderTopicModerationActionPopup(state, 'topics-view')}
    ${renderTopicMuteHistoryPopup(state)}
    ${renderTopicsSectionMutePopup(state)}
    ${renderTopicMuteHistoryModeratorPopup(state)}
    ${renderTopicDeleteConfirmPopup(state)}
    ${renderTopicMessageDeleteConfirmPopup(state)}
    ${renderTopicReportPopup(state)}
    ${renderTopicReportSuccessToast(state)}
  `
}

// Admin reports queue — компактен popup panel (брифа т.6: "Не създавай
// отделно огромно admin приложение само за Topics reports"), отворен от
// mail dropdown-a (renderLobbyScreen.ts data-lobby-nav-admin-topic-reports),
// НЕ отделен screen/route. Достъпен за всички Topics moderator roles
// (isTopicModerator), не само пълен admin — reuse на established
// fullscreen popup стил (subadminActionConfirm/lock-mute popup-ите).
export function renderAdminTopicReportsPanel(state: LobbyScreenState): string {
  if (!state.adminTopicReportsPopupOpen) return ''

  const filter = state.adminTopicReportsFilter
  const filterOptions: Array<{ value: TopicReportStatus | null; label: string }> = [
    { value: 'pending', label: 'Чакащи' },
    { value: 'reviewed', label: 'Прегледани' },
    { value: 'dismissed', label: 'Отхвърлени' },
    { value: null, label: 'Всички' },
  ]

  const reports = state.adminTopicReports ?? []

  return `
    <div style="position:fixed;inset:0;z-index:9600;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.7);padding:16px;">
      <div style="background:#1a1a2e;border:1px solid rgba(212,165,32,0.35);border-radius:16px;padding:20px;max-width:560px;width:100%;max-height:82vh;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,0.6);">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;flex:0 0 auto;">
          <div style="font-size:17px;font-weight:900;color:#fff;">Доклади за теми</div>
          <button type="button" data-admin-topic-reports-close="1" aria-label="Затвори" style="border:0;background:transparent;color:rgba(255,255,255,0.6);font-size:20px;line-height:1;cursor:pointer;padding:4px;">&#10005;</button>
        </div>

        <div style="display:flex;gap:6px;margin-bottom:14px;flex:0 0 auto;flex-wrap:wrap;">
          ${filterOptions.map((opt) => {
            const isSelected = filter === opt.value
            return `
              <button type="button" data-admin-topic-reports-filter="${opt.value ?? 'all'}" style="
                padding:7px 12px;border-radius:999px;font-size:12px;font-weight:800;cursor:pointer;
                border:1px solid ${isSelected ? 'rgba(212,165,32,0.7)' : 'rgba(255,255,255,0.16)'};
                background:${isSelected ? 'rgba(212,165,32,0.18)' : 'rgba(255,255,255,0.05)'};
                color:${isSelected ? '#fde68a' : 'rgba(255,255,255,0.75)'};
              ">${opt.label}</button>
            `
          }).join('')}
        </div>

        <div style="flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:8px;">
          ${state.adminTopicReportsLoading ? `<div style="text-align:center;color:rgba(255,255,255,0.5);font-size:13px;padding:20px 0;">Зареждане...</div>` : ''}
          ${state.adminTopicReportsErrorText ? `<div style="text-align:center;color:#f87171;font-size:13px;padding:20px 0;">${escapeHtml(state.adminTopicReportsErrorText)}</div>` : ''}
          ${!state.adminTopicReportsLoading && !state.adminTopicReportsErrorText && reports.length === 0 ? `<div style="text-align:center;color:rgba(255,255,255,0.42);font-size:13px;padding:20px 0;">Няма доклади.</div>` : ''}
          ${reports.map((report) => {
            const isBusy = state.adminTopicReportActionBusyId === report.reportId
            const statusColor = report.status === 'pending' ? '#fde68a' : report.status === 'reviewed' ? '#4ade80' : 'rgba(255,255,255,0.5)'
            const statusLabel = report.status === 'pending' ? 'Чака' : report.status === 'reviewed' ? 'Прегледан' : 'Отхвърлен'
            return `
              <div style="border:1px solid rgba(255,255,255,0.12);border-radius:10px;padding:10px 12px;">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;">
                  <span style="font-size:11px;font-weight:900;color:${statusColor};">${statusLabel}</span>
                  <span style="font-size:11px;color:rgba(255,255,255,0.4);">${escapeHtml(formatModerationExpiry(report.createdAt))}</span>
                </div>
                <div style="font-size:13px;color:#f8fafc;line-height:1.4;margin-bottom:8px;word-break:break-word;">${escapeHtml(report.reason)}</div>
                <div style="font-size:11px;color:rgba(255,255,255,0.38);margin-bottom:8px;">Тема: ${escapeHtml(report.topicId)}</div>
                ${report.status === 'pending' ? `
                  <div style="display:flex;gap:8px;">
                    <button type="button" data-admin-topic-report-review="${escapeHtml(report.reportId)}" data-admin-topic-report-review-status="reviewed" ${isBusy ? 'disabled' : ''} style="
                      flex:1;padding:7px;border-radius:8px;font-size:12px;font-weight:800;cursor:${isBusy ? 'default' : 'pointer'};
                      border:1px solid rgba(74,222,128,0.4);background:rgba(74,222,128,0.12);color:#4ade80;
                    ">Прегледан</button>
                    <button type="button" data-admin-topic-report-review="${escapeHtml(report.reportId)}" data-admin-topic-report-review-status="dismissed" ${isBusy ? 'disabled' : ''} style="
                      flex:1;padding:7px;border-radius:8px;font-size:12px;font-weight:800;cursor:${isBusy ? 'default' : 'pointer'};
                      border:1px solid rgba(255,255,255,0.16);background:rgba(255,255,255,0.05);color:rgba(255,255,255,0.7);
                    ">Отхвърли</button>
                  </div>
                ` : ''}
              </div>
            `
          }).join('')}
        </div>
      </div>
    </div>
  `
}
