// Етап 9А — цена на serializeSvaraStoredMatch (replacer + validate) спрямо обикновен
// JSON.stringify, върху реалните (локални, dev) snapshot-и на Свара. Само четене.
import { DatabaseSync } from 'node:sqlite'
import { serializeSvaraStoredMatch } from '../../Project/belot-v2/server/src/db/svaraMatchSnapshotStore.js'
import { validateSvaraStoredMatch } from '../../Project/belot-v2/server/src/games/svara/runtime/svaraStoredMatchValidation.js'

const db = new DatabaseSync('D:/Project/belot-v2/server/database/data/belot-v2.sqlite', { readOnly: true })
const rows = db.prepare("SELECT revision, snapshot_json FROM svara_match_snapshots WHERE length(snapshot_json) > 50000 ORDER BY revision").all() as { revision: number; snapshot_json: string }[]
db.close()
const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]!
const r2 = (x: number) => Math.round(x * 100) / 100
for (const row of rows) {
  const snap = JSON.parse(row.snapshot_json)
  const plain: number[] = [], full: number[] = [], validate: number[] = [], parse: number[] = []
  for (let k = 0; k < 15; k += 1) {
    let t = performance.now(); JSON.stringify(snap); plain.push(performance.now() - t)
    t = performance.now(); serializeSvaraStoredMatch(snap); full.push(performance.now() - t)
    t = performance.now(); validateSvaraStoredMatch(snap, false); validate.push(performance.now() - t)
    t = performance.now(); JSON.parse(row.snapshot_json); parse.push(performance.now() - t)
  }
  console.log(JSON.stringify({ revision: row.revision, kb: Math.round(row.snapshot_json.length / 1024), plainStringifyMs: r2(med(plain)), serializeSvaraStoredMatchMs: r2(med(full)), ofWhichValidateMs: r2(med(validate)), parseMs: r2(med(parse)) }))
}
