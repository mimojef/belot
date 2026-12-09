/**
 * Етап 9Д.4В — клиентът показва отказаните повторни мачове в съществуващия
 * информационен прозорец (по модела на replay_blocked_held_payout, 3Б.2):
 *  [N1] replay_insufficient_balance → прозорецът, отделен код;
 *  [N2] room_action_unavailable → прозорецът само за повторния мач
 *       (requestType request_replay или известие без команда на крайния екран),
 *       не за изход от масата;
 *  [N3] сървърът изпраща двата отделни кода при отказан повторен мач;
 *  [N4] кодовете са в типовете на клиента и сървъра; дизайнът е непроменен
 *       (същата функция showCoPlayRestrictedNotice, без нови стилове/елементи).
 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (path: string) => readFile(join(root, path), 'utf8').then((text) => text.split('\r\n').join('\n'))
let passed = 0
let failed = 0
function check(label: string, ok: boolean) {
  if (ok) { passed += 1; console.log(`  PASS ${label}`) } else { failed += 1; console.error(`  FAIL ${label}`) }
}
console.log('\nBelot replay refusal notice (Етап 9Д.4В)\n')

const controller = await read('src/app/activeRoom/createActiveRoomFlowController.ts')
const client = await read('src/app/network/createGameServerClient.ts')
const server = await read('server/src/index.ts')
const protocol = await read('server/src/protocol/messageTypes.ts')

const errorBranch = controller.slice(controller.indexOf("if (message.code === 'replay_blocked_held_payout')"), controller.indexOf('// Етап 1: грешка от друга игра'))
check('[N1] replay_insufficient_balance → existing notice window (own code)',
  /if \(message\.code === 'replay_insufficient_balance'\) \{\s*showCoPlayRestrictedNotice\(message\.message, 'replay', '[^']+'\)\s*return true/.test(errorBranch))
check('[N2] room_action_unavailable → notice only for the replay (request_replay or no-command notice on the end screen)',
  errorBranch.includes("message.code === 'room_action_unavailable'")
  && errorBranch.includes("message.requestType === 'request_replay'")
  && errorBranch.includes('message.requestType == null && isMatchEndedState()')
  && /room_action_unavailable'[\s\S]*?showCoPlayRestrictedNotice\(message\.message, 'replay', '[^']+'\)\s*return true/.test(errorBranch))
check('[N3] server sends both separate codes on a refused replay',
  server.includes("refuseReplay(start.message, 'replay_insufficient_balance')")
  && server.includes('refuseReplay(ROOM_ACTION_UNAVAILABLE_MESSAGE, ROOM_ACTION_UNAVAILABLE_CODE)')
  && server.includes("const ROOM_ACTION_UNAVAILABLE_CODE = 'room_action_unavailable'"))
check('[N4] codes declared in client and server types; same notice function (no new UI)',
  client.includes("| 'replay_insufficient_balance'") && client.includes("| 'room_action_unavailable'")
  && protocol.includes("| 'replay_insufficient_balance'") && protocol.includes("| 'room_action_unavailable'")
  && (errorBranch.match(/showCoPlayRestrictedNotice\(/g) ?? []).length === 3)

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
