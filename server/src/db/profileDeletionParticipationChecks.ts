// Самоизтриване на профили — проверки за активно участие, които четат САМО
// споделената SQLite база (видими от всички Node процеси). Ползват се от:
//   * profileDeletionRequestStore.createRequest — ВЪТРЕ в BEGIN IMMEDIATE
//     транзакцията на подаването (Етап 4: затваря race-а между процесите за
//     турнири и персистираните игри);
//   * profileDeletionExecutor — ВЪТРЕ в транзакцията на окончателното
//     изтриване (последна защита преди DELETE FROM profiles).
//
// In-memory състоянието на конкретен процес (чакащи маси, matchmaking) НЕ е
// тук — то се проверява от index.ts (hasProfileActiveGameCommitment) преди
// подаване, при realtime reconcile на всеки процес и от worker-а.
//
// Всички JSON проверки са fail-closed: нечетим snapshot = "има активна игра".

import { assessDominoProfileParticipation, createDominoParticipationBatch } from '../games/domino/integration/dominoProfileDeletion.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

/** Mirror на ACTIVE_TOURNAMENT_STATUSES / ACTIVE_ENTRY_STATUSES в profileHardDeleteService.ts. */
const ACTIVE_TOURNAMENT_STATUS_SQL = `'open', 'starting', 'semifinal_in_progress', 'final_in_progress'`
const ACTIVE_ENTRY_STATUS_SQL = `'confirmed', 'finalist'`

/**
 * Етап 4K2 — тристепенна оценка на персистирана игра: 'unknown' = данните не
 * могат да бъдат прочетени/разпознати. Отказите (подаване, worker) я третират
 * като "има игра" (fail-closed); автоматичната отмяна действа само при 'present'.
 */
export type PersistedActiveGameEvidence = 'present' | 'absent' | 'unknown'

export type ProfileDeletionParticipationChecks = {
  /** Белот (active_room_snapshots), Не се сърди човече (active_ludo_match_snapshots), Свара (svara_match_snapshots), Домино (domino_match_players/snapshots/outbox; Етап 5Ж, R4). */
  hasPersistedActiveGame: (profileId: string) => boolean
  assessPersistedActiveGame: (profileId: string) => PersistedActiveGameEvidence
  /** Създател на незавършен турнир или активно участие в такъв. */
  hasActiveTournamentDependency: (profileId: string) => boolean
  /** Етап 4K1 — основанието: участник (потвърден/финалист) има предимство пред организатор. */
  findActiveTournamentDependency: (profileId: string) => 'participant' | 'organizer' | null
  /** Чакаща покана за турнирен партньор от/към профила (независимо от изтичането — системата я затваря). */
  hasPendingTournamentInvite: (profileId: string) => boolean
  /**
   * Етап 6Б3 — assessPersistedActiveGame за много профили в ЕДНО синхронно
   * изпълнение (reconcile): всяка таблица се чете най-много веднъж, всеки ред
   * се парсва най-много веднъж. Само за текущото изпълнение (без кеш).
   */
  createPersistedActiveGameBatch: () => PersistedActiveGameBatch
}

export type PersistedActiveGameBatch = { assess: (profileId: string) => PersistedActiveGameEvidence }

/**
 * instr(snapshot_json, ?) > 0 ≡ snapshot_json.includes(id) за непразен, добре
 * формиран (без самотни сурогати) идентификатор без U+FFFD: UTF-8 и UTF-16 са
 * самосинхронизиращи се, а заменените при четене невалидни байтове не могат да
 * участват в съвпадение. Всеки друг идентификатор минава по досегашния SQL път.
 */
function isBatchComparableId(profileId: string): boolean {
  return typeof profileId === 'string' && profileId.length > 0 && !profileId.includes('�') &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(profileId)
}

type BelotSnapshotRoom = {
  status?: string
  seats?: Record<string, {
    participant?: {
      kind?: string
      identity?: { profileId?: string | null }
      publicProfile?: { profileId?: string | null } | null
      permanentlyLeftAt?: number | null
    } | null
  }>
}

export function createProfileDeletionParticipationChecks(database: SqliteDatabase): ProfileDeletionParticipationChecks {
  // instr() е само груб предварителен филтър; истинската проверка е JSON
  // парсване по-долу (mirror на isProfileInActiveGame / ludo players).
  const selectBelotCandidatesStatement = database.prepare(`
    SELECT snapshot_json FROM active_room_snapshots
    WHERE is_active = 1 AND room_status = 'playing' AND instr(snapshot_json, ?) > 0;
  `)

  const selectLudoCandidatesStatement = database.prepare(`
    SELECT snapshot_json FROM active_ludo_match_snapshots
    WHERE is_active = 1 AND match_status = 'in_progress' AND instr(snapshot_json, ?) > 0;
  `)

  // Свара пази всеки мач (lobby и in-progress) — mirror на
  // svaraMatchSnapshotStore.findActiveMatchId (active/absent място = ангажимент).
  // Подготвя се отложено: svara_match_snapshots е схема на feature-а Свара и
  // липсата ѝ НЕ трябва да спира стартирането на платформата (виж
  // check:svara-restart-2b36c). Неуспешна подготовка не се кешира (таблицата
  // може да се появи по-късно) и проверката е fail-closed — виж hasSvaraGame.
  const SELECT_SVARA_CANDIDATES_SQL = `
    SELECT match_status, snapshot_json FROM svara_match_snapshots
    WHERE match_status IN ('lobby', 'in-progress') AND instr(snapshot_json, ?) > 0;
  `
  let selectSvaraCandidatesStatement: ReturnType<SqliteDatabase['prepare']> | null = null

  function getSvaraCandidatesStatement(): ReturnType<SqliteDatabase['prepare']> | null {
    if (selectSvaraCandidatesStatement === null) {
      try {
        selectSvaraCandidatesStatement = database.prepare(SELECT_SVARA_CANDIDATES_SQL)
      } catch {
        return null
      }
    }
    return selectSvaraCandidatesStatement
  }

  const selectActiveCreatorStatement = database.prepare(`
    SELECT 1 FROM tournaments
    WHERE creator_profile_id = ? AND status IN (${ACTIVE_TOURNAMENT_STATUS_SQL})
    LIMIT 1;
  `)

  const selectActiveEntryStatement = database.prepare(`
    SELECT 1
    FROM tournament_entries te
    JOIN tournaments t ON t.tournament_id = te.tournament_id
    WHERE te.profile_id = ?
      AND te.status IN (${ACTIVE_ENTRY_STATUS_SQL})
      AND t.status IN (${ACTIVE_TOURNAMENT_STATUS_SQL})
    LIMIT 1;
  `)

  const selectPendingInviteStatement = database.prepare(`
    SELECT 1 FROM tournament_partner_invites
    WHERE status = 'pending' AND (inviter_profile_id = ? OR invitee_profile_id = ?)
    LIMIT 1;
  `)

  function assessBelotGame(profileId: string): PersistedActiveGameEvidence {
    let evidence: PersistedActiveGameEvidence = 'absent'
    for (const { snapshot_json } of selectBelotCandidatesStatement.all(profileId) as Array<{ snapshot_json: string }>) {
      try {
        const room = JSON.parse(snapshot_json) as BelotSnapshotRoom
        if (room.status !== 'playing' || room.seats === undefined) continue
        for (const seat of Object.values(room.seats)) {
          const participant = seat?.participant
          const participantProfileId = participant?.identity?.profileId ?? participant?.publicProfile?.profileId ?? null
          if (participant?.kind === 'human' && participantProfileId === profileId && participant.permanentlyLeftAt == null) {
            return 'present'
          }
        }
      } catch {
        evidence = 'unknown'
      }
    }
    return evidence
  }

  function assessLudoGame(profileId: string): PersistedActiveGameEvidence {
    let evidence: PersistedActiveGameEvidence = 'absent'
    for (const { snapshot_json } of selectLudoCandidatesStatement.all(profileId) as Array<{ snapshot_json: string }>) {
      try {
        const match = JSON.parse(snapshot_json) as { players?: Array<{ profileId?: string }> }
        if (!Array.isArray(match.players)) evidence = 'unknown'
        else if (match.players.some((player) => player?.profileId === profileId)) return 'present'
      } catch {
        evidence = 'unknown'
      }
    }
    return evidence
  }

  function assessSvaraGame(profileId: string): PersistedActiveGameEvidence {
    // Без проверима схема на Свара не може да се докаже липса на активна
    // игра — 'unknown' (за подаването и worker-а: fail-closed, "има активна
    // игра"; подаването се отказва, а worker-ът блокира и опитва отново).
    const statement = getSvaraCandidatesStatement()
    if (statement === null) return 'unknown'
    let rows: Array<{ match_status: string; snapshot_json: string }>
    try {
      rows = statement.all(profileId) as Array<{ match_status: string; snapshot_json: string }>
    } catch {
      return 'unknown'
    }
    let evidence: PersistedActiveGameEvidence = 'absent'
    for (const { snapshot_json } of rows) {
      try {
        const snapshot = JSON.parse(snapshot_json) as { state?: { seats?: unknown; status?: Record<string, unknown> } }
        const seats = snapshot.state?.seats
        const status = snapshot.state?.status
        if (!Array.isArray(seats) || status === undefined || status === null || typeof status !== 'object') { evidence = 'unknown'; continue }
        if (seats.includes(profileId) && (status[profileId] === 'active' || status[profileId] === 'absent')) return 'present'
      } catch {
        evidence = 'unknown'
      }
    }
    return evidence
  }

  function assessPersistedActiveGame(profileId: string): PersistedActiveGameEvidence {
    // Етап 5Ж (R4): Домино чете САМО споделената база; липсваща схема = 'absent', нечетима/частична = 'unknown', активно участие = 'present' (виж dominoProfileDeletion.ts).
    const all = [assessBelotGame(profileId), assessLudoGame(profileId), assessSvaraGame(profileId), assessDominoProfileParticipation(database, profileId)]
    if (all.includes('present')) return 'present'
    return all.includes('unknown') ? 'unknown' : 'absent'
  }

  // ── Етап 6Б3: пакетна оценка ───────────────────────────────────────────────
  // Същите редове като горните заявки без instr() филтъра; кандидатите за
  // профила са редовете, съдържащи идентификатора (≡ instr > 0). Оценката на
  // ред е дословно копие на assessBelotGame/assessLudoGame/assessSvaraGame.
  const selectBelotRowsStatement = database.prepare(`
    SELECT snapshot_json FROM active_room_snapshots
    WHERE is_active = 1 AND room_status = 'playing';
  `)
  const selectLudoRowsStatement = database.prepare(`
    SELECT snapshot_json FROM active_ludo_match_snapshots
    WHERE is_active = 1 AND match_status = 'in_progress';
  `)
  const SELECT_SVARA_ROWS_SQL = `
    SELECT match_status, snapshot_json FROM svara_match_snapshots
    WHERE match_status IN ('lobby', 'in-progress');
  `
  let selectSvaraRowsStatement: ReturnType<SqliteDatabase['prepare']> | null = null

  type ParsedRow = { raw: string; parsed?: { ok: true; value: unknown } | { ok: false } }
  const parseRow = (row: ParsedRow) => {
    if (row.parsed === undefined) {
      try { row.parsed = { ok: true, value: JSON.parse(row.raw) } } catch { row.parsed = { ok: false } }
    }
    return row.parsed
  }

  function belotRowEvidence(row: ParsedRow, profileId: string): PersistedActiveGameEvidence {
    const parsed = parseRow(row)
    if (!parsed.ok) return 'unknown'
    try {
      const room = parsed.value as BelotSnapshotRoom
      if (room.status !== 'playing' || room.seats === undefined) return 'absent'
      for (const seat of Object.values(room.seats)) {
        const participant = seat?.participant
        const participantProfileId = participant?.identity?.profileId ?? participant?.publicProfile?.profileId ?? null
        if (participant?.kind === 'human' && participantProfileId === profileId && participant.permanentlyLeftAt == null) {
          return 'present'
        }
      }
      return 'absent'
    } catch {
      return 'unknown'
    }
  }

  function ludoRowEvidence(row: ParsedRow, profileId: string): PersistedActiveGameEvidence {
    const parsed = parseRow(row)
    if (!parsed.ok) return 'unknown'
    try {
      const match = parsed.value as { players?: Array<{ profileId?: string }> }
      if (!Array.isArray(match.players)) return 'unknown'
      return match.players.some((player) => player?.profileId === profileId) ? 'present' : 'absent'
    } catch {
      return 'unknown'
    }
  }

  function svaraRowEvidence(row: ParsedRow, profileId: string): PersistedActiveGameEvidence {
    const parsed = parseRow(row)
    if (!parsed.ok) return 'unknown'
    try {
      const snapshot = parsed.value as { state?: { seats?: unknown; status?: Record<string, unknown> } }
      const seats = snapshot.state?.seats
      const status = snapshot.state?.status
      if (!Array.isArray(seats) || status === undefined || status === null || typeof status !== 'object') return 'unknown'
      return seats.includes(profileId) && (status[profileId] === 'active' || status[profileId] === 'absent') ? 'present' : 'absent'
    } catch {
      return 'unknown'
    }
  }

  /** present при първия present ред; иначе unknown при поне един unknown; иначе absent (като циклите горе). */
  function combineRows(rows: ParsedRow[], profileId: string, evaluate: (row: ParsedRow, profileId: string) => PersistedActiveGameEvidence): PersistedActiveGameEvidence {
    let evidence: PersistedActiveGameEvidence = 'absent'
    for (const row of rows) {
      if (!row.raw.includes(profileId)) continue
      const result = evaluate(row, profileId)
      if (result === 'present') return 'present'
      if (result === 'unknown') evidence = 'unknown'
    }
    return evidence
  }

  function createPersistedActiveGameBatch(): PersistedActiveGameBatch {
    type Read = { ok: true; rows: ParsedRow[] } | { ok: false }
    let belot: Read | null = null
    let ludo: Read | null = null
    let svara: Read | null = null
    const domino = createDominoParticipationBatch(database)
    const readRows = (statement: ReturnType<SqliteDatabase['prepare']>): Read => {
      try {
        return { ok: true, rows: (statement.all() as Array<{ snapshot_json: string }>).map((r) => ({ raw: r.snapshot_json })) }
      } catch {
        return { ok: false }
      }
    }
    const readSvaraRows = (): Read => {
      if (selectSvaraRowsStatement === null) {
        try { selectSvaraRowsStatement = database.prepare(SELECT_SVARA_ROWS_SQL) } catch { return { ok: false } }
      }
      return readRows(selectSvaraRowsStatement)
    }
    return {
      assess(profileId) {
        if (!isBatchComparableId(profileId)) return assessPersistedActiveGame(profileId)
        belot ??= readRows(selectBelotRowsStatement)
        ludo ??= readRows(selectLudoRowsStatement)
        // Грешка при четене на Белот/Човече: досегашният път (със същото изключение).
        if (!belot.ok || !ludo.ok) return assessPersistedActiveGame(profileId)
        svara ??= readSvaraRows()
        const all = [
          combineRows(belot.rows, profileId, belotRowEvidence),
          combineRows(ludo.rows, profileId, ludoRowEvidence),
          // Недостъпна схема/четене на Свара → 'unknown' (както assessSvaraGame).
          svara.ok ? combineRows(svara.rows, profileId, svaraRowEvidence) : 'unknown' as const,
          domino.assess(profileId),
        ]
        if (all.includes('present')) return 'present'
        return all.includes('unknown') ? 'unknown' : 'absent'
      },
    }
  }

  return {
    hasPersistedActiveGame: (profileId) => assessPersistedActiveGame(profileId) !== 'absent',
    assessPersistedActiveGame,
    hasActiveTournamentDependency: (profileId) =>
      selectActiveCreatorStatement.get(profileId) !== undefined || selectActiveEntryStatement.get(profileId) !== undefined,
    findActiveTournamentDependency: (profileId) => {
      if (selectActiveEntryStatement.get(profileId) !== undefined) return 'participant'
      if (selectActiveCreatorStatement.get(profileId) !== undefined) return 'organizer'
      return null
    },
    hasPendingTournamentInvite: (profileId) => selectPendingInviteStatement.get(profileId, profileId) !== undefined,
    createPersistedActiveGameBatch,
  }
}
