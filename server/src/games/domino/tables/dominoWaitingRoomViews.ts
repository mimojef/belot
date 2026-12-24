// Домино — изгледи на чакалните (Етап 5Б). Чисти функции върху снимките на хранилището: без състояние, без връзки, без запис.
//
//   - `toDominoRoomListView` — публичният изглед за списъка с маси (достъпен и за седнал участник, който е излязъл от изгледа на чакалнята и разглежда останалите маси).
//     НЕ съдържа връзки, права за сядане, премахнати профили, идентификатор на гласова маса, претенция или matchId — само онова, което всеки зрител на списъка може да вижда.
//   - `toDominoTableInviteView` — формата, която общата услуга за покани очаква от адаптера на играта (заключени маси и покани; интеграцията е Етап 5В).
//   - `findDominoWaitingCommitment` — местоположението на ангажимента на профила (седнал в чакалня) за общия списък на ангажиментите между игрите; регистрацията е Етап 5Е.

import type { TableWaitMinutes } from '../../../tables/tableWaitTimeout.js'
import { DOMINO_GAME_ID, type DominoStartMode, type DominoTableCapacity, type DominoTurnSeconds } from './dominoTableConfig.js'
import type { DominoWaitingRoom } from './dominoWaitingRoomsStore.js'

export type DominoRoomListPlayerView = Readonly<{
  profileId: string
  displayName: string
  avatarUrl: string | null
  isCreator: boolean
}>

export type DominoRoomListViewerFlags = Readonly<{
  /** Зрителят седи на ТАЗИ маса („ТВОЯТА МАСА“ / „ВЛЕЗ“). */
  seated: boolean
  isCreator: boolean
  /** Създателят го е премахнал от тази маса. */
  removed: boolean
  /** Зрителят има право да седне на заключената маса (създател или приета покана). */
  authorized: boolean
  /** Създателят може да стартира сега (ръчен режим, пълна маса, без жив старт). */
  canStart: boolean
  /** Създателят може да премахва седнали играчи сега (ръчен режим, без жив старт). */
  canRemovePlayers: boolean
}>

export type DominoRoomListView = Readonly<{
  id: string
  capacity: DominoTableCapacity
  entryFee: number
  startMode: DominoStartMode
  turnSeconds: DominoTurnSeconds
  waitMinutes: TableWaitMinutes | null
  expiresAt: number | null
  createdAt: number
  locked: boolean
  voice: boolean
  freeSeats: number
  /** 'waiting' — приема играчи; 'starting' — стартът е в ход (масата е пълна и вече не се променя). */
  state: 'waiting' | 'starting'
  players: readonly DominoRoomListPlayerView[]
  viewer: DominoRoomListViewerFlags
}>

export function toDominoRoomListView(room: DominoWaitingRoom, viewerProfileId: string | null): DominoRoomListView {
  const seated = viewerProfileId !== null && room.members.some((member) => member.profileId === viewerProfileId)
  const isCreator = viewerProfileId !== null && viewerProfileId === room.creatorProfileId
  const idle = room.startState === 'idle'
  const full = room.members.length === room.capacity
  return Object.freeze({
    id: room.id,
    capacity: room.capacity,
    entryFee: room.entryFee,
    startMode: room.startMode,
    turnSeconds: room.turnSeconds,
    waitMinutes: room.waitMinutes,
    expiresAt: room.expiresAt,
    createdAt: room.createdAt,
    locked: room.locked,
    voice: room.voiceEnabled,
    freeSeats: room.capacity - room.members.length,
    state: idle ? 'waiting' : 'starting',
    players: Object.freeze(room.members.map((member) => Object.freeze({
      profileId: member.profileId,
      displayName: member.displayName,
      avatarUrl: member.avatarUrl,
      isCreator: member.profileId === room.creatorProfileId,
    }))),
    viewer: Object.freeze({
      seated,
      isCreator: seated && isCreator,
      removed: viewerProfileId !== null && room.removedProfileIds.includes(viewerProfileId),
      authorized: viewerProfileId !== null && room.authorizedProfileIds.includes(viewerProfileId),
      canStart: seated && isCreator && idle && full && room.startMode === 'manual',
      canRemovePlayers: seated && isCreator && idle && room.startMode === 'manual',
    }),
  })
}

/** Списъкът за зрител (null — непознат/неудостоверен). Всички маси, в реда на създаване; зрителят си остава седнал, докато разглежда списъка. */
export function toDominoRoomListViews(rooms: readonly DominoWaitingRoom[], viewerProfileId: string | null): readonly DominoRoomListView[] {
  return Object.freeze(rooms.map((room) => toDominoRoomListView(room, viewerProfileId)))
}

/** Структурно съвпада с `TableInviteTableView` на общата услуга за покани (доказва се в check:domino-tables-stage5b с реалния `createTableInviteService`). */
export type DominoTableInviteView = Readonly<{
  tableId: string
  locked: boolean
  waiting: boolean
  seatedProfileIds: readonly string[]
  authorizedProfileIds: readonly string[]
  freeSeats: number
  removedProfileIds?: readonly string[]
}>

export function toDominoTableInviteView(room: DominoWaitingRoom): DominoTableInviteView {
  return Object.freeze({
    tableId: room.id,
    locked: room.locked,
    waiting: room.startState === 'idle',
    seatedProfileIds: Object.freeze(room.members.map((member) => member.profileId)),
    authorizedProfileIds: room.authorizedProfileIds,
    freeSeats: room.capacity - room.members.length,
    ...(room.removedProfileIds.length > 0 ? { removedProfileIds: room.removedProfileIds } : {}),
  })
}

export type DominoWaitingCommitmentLocation = Readonly<{ gameType: typeof DOMINO_GAME_ID; kind: 'waiting_room'; roomId: string }>

/** Търсач за общия списък на ангажиментите между игрите: седнал в чакаща маса на Домино → местоположението; иначе null. Само четене по профил (O(1) в хранилището). */
export function findDominoWaitingCommitment(
  store: { getRoomByProfileId: (profileId: string) => DominoWaitingRoom | null },
  profileId: string,
): DominoWaitingCommitmentLocation | null {
  const room = store.getRoomByProfileId(profileId)
  return room === null ? null : Object.freeze({ gameType: DOMINO_GAME_ID, kind: 'waiting_room' as const, roomId: room.id })
}
