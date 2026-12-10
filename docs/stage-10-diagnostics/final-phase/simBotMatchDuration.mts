// Измерва продължителността на мач само с ботове с РЕАЛНИЯ runtime
// (advanceRoomAuthoritativeGame на 250 ms тик) и виртуален часовник.
// Таймерите не се променят. Употреба: tsx sim.mts <server dir> <мачове> <local|prod>
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const serverDir = process.argv[2]!
const matches = Number(process.argv[3] ?? 200)
const mode = process.argv[4] ?? 'local'
if (mode === 'local') {
  process.env.BELOT_LOCAL_TOURNAMENT_TEST_MODE = '1'
  process.env.BELOT_LOCAL_BOT_ACTION_MIN_MS = '20'
  process.env.BELOT_LOCAL_BOT_ACTION_MAX_MS = '60'
}
delete process.env.NODE_ENV

let virtualNow = 1_800_000_000_000
Date.now = () => virtualNow

const load = (p: string) => import(pathToFileURL(join(serverDir, 'src', p)).href)
const { createServerRoom } = await load('core/createServerRoom.ts')
const { seatParticipantInRoom } = await load('core/seatParticipantInRoom.ts')
const { createBotParticipant } = await load('core/createBotParticipant.ts')
const { initializeRoomAuthoritativeGameState } = await load('game/initializeRoomAuthoritativeGameState.ts')
const { advanceRoomAuthoritativeGame } = await load('game/advanceRoomAuthoritativeGame.ts')
const { SERVER_ANTI_BAD_LUCK_DEFAULT_CONFIG } = await load('game/antiBadLuck/serverAntiBadLuckTypes.ts')

const minutes: number[] = []
const hands: number[] = []
let unfinished = 0
for (let m = 0; m < matches; m++) {
  let room = createServerRoom({ roomId: `sim-${m}`, config: { allowBots: false, isPrivate: true, joinCode: null, stakeAmount: 0, targetScore: 151 } })
  for (const seat of ['bottom', 'right', 'top', 'left']) {
    room = seatParticipantInRoom(room, seat, createBotParticipant({ botCode: `Sim-${seat}`, difficulty: 'normal', behaviorPreset: 'balanced', logicSource: 'existing-core-v1' }))
  }
  const startedAt = virtualNow
  room = initializeRoomAuthoritativeGameState(room)
  let handCount = 0
  let previousPhase = ''
  while (room.game.authoritativeState.matchEnded === null) {
    virtualNow += 250
    room = advanceRoomAuthoritativeGame(room, virtualNow, SERVER_ANTI_BAD_LUCK_DEFAULT_CONFIG)
    const phase = room.game.authoritativeState.phase
    if (phase === 'deal-first-3' && previousPhase !== phase) handCount++
    previousPhase = phase
    if (virtualNow - startedAt > 3 * 3_600_000) { unfinished++; break }
  }
  minutes.push((virtualNow - startedAt) / 60_000)
  hands.push(handCount)
}
const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))]!
const f = (n: number) => n.toFixed(1)
console.log(`mode=${mode} matches=${matches} unfinished(>3h)=${unfinished}`)
console.log(`match minutes: min=${f(q(minutes, 0))} p10=${f(q(minutes, 0.1))} median=${f(q(minutes, 0.5))} p90=${f(q(minutes, 0.9))} p99=${f(q(minutes, 0.99))} max=${f(q(minutes, 1))}`)
console.log(`hands: min=${q(hands, 0)} median=${q(hands, 0.5)} p90=${q(hands, 0.9)} max=${q(hands, 1)}`)
// Турнир с 4 отбора: два паралелни полуфинала (по-бавният определя) + финал.
const totals: number[] = []
for (let i = 0; i + 2 < minutes.length; i += 3) totals.push(Math.max(minutes[i]!, minutes[i + 1]!) + minutes[i + 2]!)
console.log(`full bracket (max(SF1,SF2)+F) minutes: p10=${f(q(totals, 0.1))} median=${f(q(totals, 0.5))} p90=${f(q(totals, 0.9))} max=${f(q(totals, 1))}`)
console.log(`share of brackets over 29 min: ${f(100 * totals.filter((t) => t > 29).length / totals.length)}%`)
