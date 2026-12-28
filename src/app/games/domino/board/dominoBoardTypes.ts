// Домино — типове и строг четец на защитения изглед на мача за игровото поле (Етап 7Б).
//
// Сървърът е авторитетен (docs 11/раздел 17): клиентът само показва изгледа и праща команди. `readDominoBoardView` приема недоверен вход (JSON от сървъра), проверява формата и връща
// ТЕСЕН клиентски вид; при всяко несъответствие връща null (екранът не рисува непознато състояние, а иска ново). Нищо не се ползва от изгледа освен документираните полета на
// `DominoMatchView` (server/src/games/domino/engine/dominoMatchView.ts). Макетът е визуален ориентир, не източник на правила.

export type DominoBoardPlayerStatus = 'active' | 'leaving' | 'eliminated'
export type DominoBoardPlayer = {
  playerId: string
  status: DominoBoardPlayerStatus
  control: 'human' | 'bot'
  controlEpoch: number
  canResume: boolean
  resumePending: boolean
  score: number
}
export type DominoBoardChainSide = 'root' | 'left' | 'right'
export type DominoBoardChainTile = { tile: number; side: DominoBoardChainSide; flipped: boolean }
export type DominoBoardChain = { tiles: DominoBoardChainTile[]; ends: { left: number; right: number } | null }
export type DominoBoardMove = { tile: number; end: 'root' | 'left' | 'right' }

export type DominoBoardTiming =
  | { kind: 'deal'; roundNo: number; startedAt: number; endsAt: number }
  | { kind: 'pause'; roundNo: number; startedAt: number; endsAt: number }
  | { kind: 'human-turn'; roundNo: number; turnSeq: number; playerId: string; startedAt: number; deadlineAt: number }
  | { kind: 'bot-turn'; roundNo: number; turnSeq: number; playerId: string; startedAt: number; resumeBefore: number | null; resumePending: boolean }

export type DominoBoardRoundStatus = 'playing' | 'finished' | 'abandoned'
export type DominoBoardRound = {
  roundNo: number
  status: DominoBoardRoundStatus
  viewerPlayerId: string | null
  /** Играчите на рунда по реда на масата (редът на ходовете и на раздаването) с броя плочки. Визуално екранът ги подрежда обратно на часовниковата стрелка (dominoBoardModel.ts). */
  players: Array<{ playerId: string; handCount: number }>
  currentPlayerId: string | null
  turn: { roundNo: number; turnSeq: number; step: number } | null
  chain: DominoBoardChain
  boneyardCount: number
  end: { reason: 'domino'; winnerId: string } | { reason: 'blocked' } | null
  own: { hand: number[]; moves: DominoBoardMove[]; drawSlotIds: string[] | null } | null
}

export type DominoBoardLastRound = {
  roundNo: number
  endReason: 'domino' | 'blocked'
  players: Array<{ playerId: string; tiles: number[]; pips: number }>
  result: { kind: 'winner'; winnerId: string; awardedPoints: number } | { kind: 'tie'; tiedPlayerIds: string[] }
}

export type DominoBoardView = {
  matchId: string
  phase: 'round-active' | 'round-pause' | 'finished'
  roundNo: number
  targetScore: number
  turnSeconds: number
  initialPlayerCount: 2 | 4
  timing: DominoBoardTiming | null
  /** Всички първоначални участници по реда на масата (вкл. напусналите и елиминираните). */
  players: DominoBoardPlayer[]
  round: DominoBoardRound
  lastRound: DominoBoardLastRound | null
  lastRoundAward: { playerId: string | null; points: number; reason: 'winner' | 'tie' | 'departed-winner' } | null
  pause: { durationMs: number; nextStarterId: string } | null
  result: { winnerId: string; reason: 'target' | 'last-remaining'; winnerControlledByBot: boolean } | null
}

type Rec = Record<string, unknown>
const isRec = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value)
const isInt = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
const isStr = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 128
const isTile = (value: unknown): value is number => isInt(value, 0, 27)

function readPlayers(raw: unknown): DominoBoardPlayer[] | null {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 4) return null
  const players: DominoBoardPlayer[] = []
  for (const item of raw as unknown[]) {
    if (!isRec(item) || !isStr(item.playerId) || !isInt(item.score) || !isInt(item.controlEpoch)) return null
    if (item.status !== 'active' && item.status !== 'leaving' && item.status !== 'eliminated') return null
    if (item.control !== 'human' && item.control !== 'bot') return null
    players.push({ playerId: item.playerId, status: item.status, control: item.control, controlEpoch: item.controlEpoch, canResume: item.canResume === true, resumePending: item.resumePending === true, score: item.score })
  }
  return new Set(players.map((player) => player.playerId)).size === players.length ? players : null
}

function readChain(raw: unknown): DominoBoardChain | null {
  if (!isRec(raw) || !Array.isArray(raw.tiles) || raw.tiles.length > 28) return null
  const tiles: DominoBoardChainTile[] = []
  const seen = new Set<number>()
  for (const [index, item] of (raw.tiles as unknown[]).entries()) {
    if (!isRec(item) || !isTile(item.tile) || seen.has(item.tile) || typeof item.flipped !== 'boolean') return null
    if (index === 0 ? item.side !== 'root' : item.side !== 'left' && item.side !== 'right') return null
    seen.add(item.tile)
    tiles.push({ tile: item.tile, side: item.side as DominoBoardChainSide, flipped: item.flipped })
  }
  let ends: DominoBoardChain['ends'] = null
  if (raw.ends !== null) {
    if (!isRec(raw.ends) || !isInt(raw.ends.left, 0, 6) || !isInt(raw.ends.right, 0, 6)) return null
    ends = { left: raw.ends.left, right: raw.ends.right }
  }
  if ((tiles.length === 0) !== (ends === null)) return null
  return { tiles, ends }
}

function readTiming(raw: unknown): DominoBoardTiming | null | undefined {
  if (raw === null) return null
  if (!isRec(raw) || !isInt(raw.roundNo) || !isInt(raw.startedAt)) return undefined
  switch (raw.kind) {
    case 'deal':
    case 'pause':
      return isInt(raw.endsAt) ? { kind: raw.kind, roundNo: raw.roundNo, startedAt: raw.startedAt, endsAt: raw.endsAt } : undefined
    case 'human-turn':
      return isStr(raw.playerId) && isInt(raw.turnSeq) && isInt(raw.deadlineAt) ? { kind: 'human-turn', roundNo: raw.roundNo, turnSeq: raw.turnSeq, playerId: raw.playerId, startedAt: raw.startedAt, deadlineAt: raw.deadlineAt } : undefined
    case 'bot-turn':
      return isStr(raw.playerId) && isInt(raw.turnSeq) && (raw.resumeBefore === null || isInt(raw.resumeBefore))
        ? { kind: 'bot-turn', roundNo: raw.roundNo, turnSeq: raw.turnSeq, playerId: raw.playerId, startedAt: raw.startedAt, resumeBefore: raw.resumeBefore as number | null, resumePending: raw.resumePending === true }
        : undefined
    default:
      return undefined
  }
}

function readRound(raw: unknown): DominoBoardRound | null {
  if (!isRec(raw) || !isInt(raw.roundNo, 1) || !isRec(raw.viewer)) return null
  if (raw.status !== 'playing' && raw.status !== 'finished' && raw.status !== 'abandoned') return null
  if (!Array.isArray(raw.players) || raw.players.length < 2 || raw.players.length > 4) return null
  const players: DominoBoardRound['players'] = []
  for (const item of raw.players as unknown[]) {
    if (!isRec(item) || !isStr(item.playerId) || !isInt(item.handCount, 0, 28)) return null
    players.push({ playerId: item.playerId, handCount: item.handCount })
  }
  const chain = readChain(raw.chain)
  if (chain === null || !isInt(raw.boneyardCount, 0, 28)) return null
  if (raw.currentPlayerId !== null && !isStr(raw.currentPlayerId)) return null
  let turn: DominoBoardRound['turn'] = null
  if (raw.turn !== null) {
    if (!isRec(raw.turn) || !isInt(raw.turn.roundNo) || !isInt(raw.turn.turnSeq) || !isInt(raw.turn.step)) return null
    turn = { roundNo: raw.turn.roundNo, turnSeq: raw.turn.turnSeq, step: raw.turn.step }
  }
  let end: DominoBoardRound['end'] = null
  if (raw.end !== null) {
    if (!isRec(raw.end)) return null
    if (raw.end.reason === 'domino' && isStr(raw.end.winnerId)) end = { reason: 'domino', winnerId: raw.end.winnerId }
    else if (raw.end.reason === 'blocked') end = { reason: 'blocked' }
    else return null
  }
  let own: DominoBoardRound['own'] = null
  if (raw.own !== null) {
    if (!isRec(raw.own) || !Array.isArray(raw.own.hand) || !raw.own.hand.every(isTile) || !isRec(raw.own.actions) || !Array.isArray(raw.own.actions.moves)) return null
    const moves: DominoBoardMove[] = []
    for (const item of raw.own.actions.moves as unknown[]) {
      if (!isRec(item) || !isTile(item.tile) || (item.end !== 'root' && item.end !== 'left' && item.end !== 'right')) return null
      moves.push({ tile: item.tile, end: item.end })
    }
    let drawSlotIds: string[] | null = null
    if (raw.own.actions.draw !== null) {
      if (!isRec(raw.own.actions.draw) || !Array.isArray(raw.own.actions.draw.slotIds) || !raw.own.actions.draw.slotIds.every(isStr)) return null
      drawSlotIds = [...(raw.own.actions.draw.slotIds as string[])]
    }
    own = { hand: [...(raw.own.hand as number[])], moves, drawSlotIds }
  }
  return {
    roundNo: raw.roundNo,
    status: raw.status,
    viewerPlayerId: isStr(raw.viewer.playerId) ? raw.viewer.playerId : null,
    players,
    currentPlayerId: raw.currentPlayerId as string | null,
    turn,
    chain,
    boneyardCount: raw.boneyardCount,
    end,
    own,
  }
}

function readLastRound(raw: unknown): DominoBoardLastRound | null | undefined {
  if (raw === null) return null
  if (!isRec(raw) || !isInt(raw.roundNo, 1) || (raw.endReason !== 'domino' && raw.endReason !== 'blocked') || !Array.isArray(raw.players) || !isRec(raw.result)) return undefined
  const players: DominoBoardLastRound['players'] = []
  for (const item of raw.players as unknown[]) {
    if (!isRec(item) || !isStr(item.playerId) || !Array.isArray(item.tiles) || !item.tiles.every(isTile) || !isInt(item.pips)) return undefined
    players.push({ playerId: item.playerId, tiles: [...(item.tiles as number[])], pips: item.pips })
  }
  let result: DominoBoardLastRound['result']
  if (raw.result.kind === 'winner' && isStr(raw.result.winnerId) && isInt(raw.result.awardedPoints)) result = { kind: 'winner', winnerId: raw.result.winnerId, awardedPoints: raw.result.awardedPoints }
  else if (raw.result.kind === 'tie' && Array.isArray(raw.result.tiedPlayerIds) && raw.result.tiedPlayerIds.every(isStr)) result = { kind: 'tie', tiedPlayerIds: [...(raw.result.tiedPlayerIds as string[])] }
  else return undefined
  return { roundNo: raw.roundNo, endReason: raw.endReason, players, result }
}

/** Валидира недоверения изглед. null — непознат/повреден вид (екранът го игнорира и иска ново състояние). Не хвърля. */
export function readDominoBoardView(raw: unknown): DominoBoardView | null {
  try {
    if (!isRec(raw) || !isStr(raw.matchId) || !isInt(raw.roundNo, 1) || !isInt(raw.targetScore, 1) || !isInt(raw.turnSeconds, 1, 120)) return null
    if (raw.phase !== 'round-active' && raw.phase !== 'round-pause' && raw.phase !== 'finished') return null
    if (raw.initialPlayerCount !== 2 && raw.initialPlayerCount !== 4) return null
    const players = readPlayers(raw.players)
    const round = readRound(raw.round)
    const timing = readTiming(raw.timing)
    const lastRound = readLastRound(raw.lastRound)
    if (players === null || round === null || timing === undefined || lastRound === undefined) return null
    let lastRoundAward: DominoBoardView['lastRoundAward'] = null
    if (raw.lastRoundAward !== null && raw.lastRoundAward !== undefined) {
      const award = raw.lastRoundAward
      if (!isRec(award) || !isInt(award.points) || (award.reason !== 'winner' && award.reason !== 'tie' && award.reason !== 'departed-winner') || (award.playerId !== null && !isStr(award.playerId))) return null
      lastRoundAward = { playerId: award.playerId as string | null, points: award.points, reason: award.reason }
    }
    let pause: DominoBoardView['pause'] = null
    if (raw.pause !== null && raw.pause !== undefined) {
      if (!isRec(raw.pause) || !isInt(raw.pause.durationMs) || !isStr(raw.pause.nextStarterId)) return null
      pause = { durationMs: raw.pause.durationMs, nextStarterId: raw.pause.nextStarterId }
    }
    let result: DominoBoardView['result'] = null
    if (raw.result !== null && raw.result !== undefined) {
      if (!isRec(raw.result) || !isStr(raw.result.winnerId) || (raw.result.reason !== 'target' && raw.result.reason !== 'last-remaining')) return null
      result = { winnerId: raw.result.winnerId, reason: raw.result.reason, winnerControlledByBot: raw.result.winnerControlledByBot === true }
    }
    return {
      matchId: raw.matchId,
      phase: raw.phase,
      roundNo: raw.roundNo,
      targetScore: raw.targetScore,
      turnSeconds: raw.turnSeconds,
      initialPlayerCount: raw.initialPlayerCount,
      timing,
      players,
      round,
      lastRound,
      lastRoundAward,
      pause,
      result,
    }
  } catch {
    return null
  }
}
