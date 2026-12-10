// Прави диагностично копие на checkLocalTournamentBotFlow.ts. Само настройка на
// теста (регистрация) и избор на секции — assertions и турнирни правила не се
// пипат. Употреба: node makeBotFlowDiag.mjs <оригинал> <копие>
// Секции в копието: env DIAG_SECTIONS, напр. "CDE" (C one-human, D walkover, E reset).
import { readFileSync, writeFileSync } from 'node:fs'

const [source, target] = process.argv.slice(2)
let text = readFileSync(source, 'utf8').replace(/\r\n/g, '\n')

function replaceOnce(from, to) {
  const parts = text.split(from)
  if (parts.length !== 2) throw new Error(`anchor not unique/missing (${parts.length - 1}): ${from.slice(0, 60)}`)
  text = parts.join(to)
}
function between(start, end, wrap) {
  const a = text.indexOf(start)
  const b = text.indexOf(end)
  if (a < 0 || b < 0 || b <= a) throw new Error(`section markers missing: ${start} .. ${end}`)
  text = text.slice(0, a) + wrap(text.slice(a, b)) + text.slice(b)
}

replaceOnce("import { join, resolve } from 'node:path'", "import { join, resolve } from 'node:path'\nimport { randomUUID } from 'node:crypto'")

// Регистрация: visitorId, отделен IP на профил, direct режим → login за cookie.
const regStart = text.indexOf('async function registerAndGetProfile(')
const regEnd = text.indexOf('async function loginAndGetCookie(')
text = text.slice(0, regStart) + `let diagIp = 0
async function registerAndGetProfile(port: number, runId: string, suffix: string): Promise<{ cookie: string; profileId: string }> {
  const email = smokeEmail(runId, suffix)
  const res = await fetch(\`http://127.0.0.1:\${port}/api/auth/register\`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': \`10.20.0.\${++diagIp}\` },
    body: JSON.stringify({ email, password: 'LocalBotFlow1!', displayName: \`LBF \${suffix}\`, gender: 'male', visitorId: randomUUID() }),
  })
  const body = await res.json() as any
  if (res.status !== 200 || !body.ok) throw new Error(\`register \${suffix}: status=\${res.status} \${body.message ?? ''}\`)
  const login = await fetch(\`http://127.0.0.1:\${port}/api/auth/login\`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': \`10.20.0.\${diagIp}\` },
    body: JSON.stringify({ email, password: 'LocalBotFlow1!' }),
  })
  const payload = await login.json() as any
  const raw = (login.headers as any).getSetCookie?.()[0] ?? login.headers.get('set-cookie')
  const profileId = payload.session?.profile?.profileId ?? body.session?.profile?.profileId
  if (!payload.ok || !raw || !profileId) throw new Error(\`login \${suffix}: \${JSON.stringify(payload).slice(0, 200)}\`)
  return { cookie: raw.split(';')[0]!, profileId }
}

` + text.slice(regEnd)

replaceOnce("const skipFullBot = process.argv.includes('--skip-full-bot')", "const skipFullBot = process.argv.includes('--skip-full-bot')\nconst diagSections = process.env.DIAG_SECTIONS ?? 'CDE'")

// [1]-[3] вече са минали — пропускат се (остава само отварянето на базата).
between('  await check(\'[1] ', '  mainDb = openDb(testDatabaseFile)', () => '')

// C: one-human
between("  console.log('\\n[one-human]", '  // ── D. WALKOVER', (body) =>
  `  let oneHuman: any = null\n  if (diagSections.includes('C')) {\n${body.replace('  const oneHuman = await devCreate', '  oneHuman = await devCreate')}  }\n\n`)

// [14]: чакането за първото действие идва от env (по подразбиране оригиналните
// 15 s) + диагностика: след колко време е действието и заместен ли е човекът.
replaceOnce("    await waitFor('human submits at least one real action', () => humanActionsSubmitted > 0, 15_000)\n", `    const diagStartedAt = Date.now()
    await waitFor('human submits at least one real action', () => humanActionsSubmitted > 0, Number(process.env.DIAG_FIRST_ACTION_MS ?? 15_000))
    const diagMatch = getRow(mainDb, 'SELECT status, attendance_resolution_kind FROM tournament_matches WHERE match_id = ?;', humanAssignment.matchId)
    const diagReplaced = countRows(mainDb, 'SELECT COUNT(*) AS count FROM tournament_match_no_show_replacements WHERE match_id = ? AND assigned_seat = ?;', humanAssignment.matchId, humanAssignment.seat)
    console.log(\`  [diag] първо действие на човека след \${((Date.now() - diagStartedAt) / 1000).toFixed(1)} s; match=\${JSON.stringify(diagMatch)} humanSeatReplacedByBot=\${diagReplaced}\`)
`)

// D: walkover — в собствен try, за да не прекъсва E; direct режим на регистрацията.
between('  // ── D. WALKOVER', '  // ── E. RESET', (body) => {
  const inner = body
    .replace('  const delta = await createTournamentHttp', '  delta = await createTournamentHttp')
    .replace("  console.log('\\n[delta]", "  const modeUpdate = mainDb.prepare(\"UPDATE admin_settings SET setting_value='direct' WHERE setting_key='registration_verification_mode'\").run()\n  assert(Number(modeUpdate.changes) === 1, 'registration mode not switched')\n  console.log('\\n[delta]")
  return `  let delta: any = null\n  if (diagSections.includes('D')) try {\n${inner}  } catch (error) {\n    console.error('\\n[delta] секцията прекъсна:', error instanceof Error ? error.message : error)\n    failed++\n  }\n\n`
})

// E: reset — само ако са минали C и D; диагностичен ред за контролния турнир.
between('  // ── E. RESET', '} catch (error) {\n  console.error(\'\\n[main]', (body) => {
  const inner = body.replace(
    '  await check(`[21] ',
    "  const diagRow = () => JSON.stringify(getRow(mainDb, 'SELECT status, settlement_state FROM tournaments WHERE tournament_id = ?;', delta.tournamentId) ?? null)\n  console.log(`  [diag] control (DELTA) преди reset: ${diagRow()}`)\n\n  await check(`[21] ")
  return `  if (diagSections.includes('E')) {\n${inner}  console.log(\`  [diag] control (DELTA) след reset: \${diagRow()}\`)\n  }\n\n`
})

// F вече е минала — отрязва се.
const fStart = text.indexOf('// ─── F. PRODUCTION SAFETY')
const tail = text.indexOf("console.log('\\n' + '═'.repeat(64))")
text = text.slice(0, fStart) + text.slice(tail)

replaceOnce('  if (humanWsClient) closeWs(humanWsClient)\n', "  console.log(`  [diag] приети изпращания от човека: ${humanActionsSubmitted}`)\n  if (humanWsClient) closeWs(humanWsClient)\n")

writeFileSync(target, text)
console.log('diag copy written')
