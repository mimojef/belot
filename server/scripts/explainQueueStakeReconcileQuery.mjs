#!/usr/bin/env node
// Read-only проверка на заявката на reconcileOrphanedQueueStakes през production
// SQLite драйвера (node:sqlite — същият като в сървъра).
//
// - Базата се отваря readOnly; изпълнява се САМО `EXPLAIN QUERY PLAN`
//   (заявката НЕ се изпълнява, няма тежка работа, няма записи).
// - Показва плана на СТАРАТА и на НОВАТА заявка, версията на SQLite, дали има
//   sqlite_stat1 и дали нужните индекси съществуват.
// - Очакван резултат: в НОВАТА заявка подзаявката към completion ползва
//   idx_belot_match_completion_ledger_room (room_id=?), а не ..._profile_id.
//
// Пускане (на VPS, със същия node като сървъра):
//   node server/scripts/explainQueueStakeReconcileQuery.mjs /път/до/базата.sqlite
//
// ВНИМАНИЕ: SQL текстовете по-долу се сверяват с експортираната константа
// QUEUE_STAKE_RECONCILE_SELECT_SQL от scripts/checkQueueStakeReconcileQueryPlan.ts.

import { DatabaseSync } from 'node:sqlite'

const OLD_SQL = `
      SELECT
        debit.room_id AS queue_scope,
        debit.profile_id AS profile_id,
        debit.amount AS amount,
        debit.created_at AS created_at,
        binding.room_id AS bound_room_id,
        EXISTS (
          SELECT 1 FROM belot_match_completion_ledger AS completion
          WHERE completion.room_id = binding.room_id
            AND completion.profile_id = debit.profile_id
        ) AS has_completion
      FROM match_economy_ledger AS debit
      LEFT JOIN matchmaking_stake_bindings AS binding
        ON binding.queue_scope = debit.room_id
       AND binding.profile_id = debit.profile_id
      WHERE debit.room_id >= 'queue:' AND debit.room_id < 'queue;'
        AND debit.entry_type = 'stake_debit'
        AND NOT EXISTS (
          SELECT 1 FROM match_economy_ledger AS settled
          WHERE settled.room_id = debit.room_id
            AND settled.profile_id IS debit.profile_id
            AND settled.entry_type IN ('stake_refund', 'winner_payout')
        )
      ORDER BY debit.created_at ASC, debit.room_id ASC;
`

const NEW_SQL = `
      SELECT
        debit.room_id AS queue_scope,
        debit.profile_id AS profile_id,
        debit.amount AS amount,
        debit.created_at AS created_at,
        binding.room_id AS bound_room_id,
        CASE
          WHEN binding.room_id IS NULL THEN 0
          ELSE EXISTS (
            SELECT 1 FROM belot_match_completion_ledger AS completion
              INDEXED BY idx_belot_match_completion_ledger_room
            WHERE completion.room_id = binding.room_id
              AND completion.profile_id = debit.profile_id
          )
        END AS has_completion
      FROM match_economy_ledger AS debit
      LEFT JOIN matchmaking_stake_bindings AS binding
        ON binding.queue_scope = debit.room_id
       AND binding.profile_id = debit.profile_id
      WHERE debit.room_id >= 'queue:' AND debit.room_id < 'queue;'
        AND debit.entry_type = 'stake_debit'
        AND NOT EXISTS (
          SELECT 1 FROM match_economy_ledger AS settled
          WHERE settled.room_id = debit.room_id
            AND settled.profile_id IS debit.profile_id
            AND settled.entry_type IN ('stake_refund', 'winner_payout')
        )
      ORDER BY debit.created_at ASC, debit.room_id ASC;
`

const dbPath = process.argv[2]
if (dbPath === undefined) {
  console.error('Употреба: node explainQueueStakeReconcileQuery.mjs <път-до-базата.sqlite>')
  process.exit(2)
}

const db = new DatabaseSync(dbPath, { readOnly: true })
try {
  console.log(`SQLite: ${db.prepare('SELECT sqlite_version() AS v').get().v} (node ${process.version})`)
  console.log(`sqlite_stat1: ${db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE name = 'sqlite_stat1'`).get().n > 0 ? 'ИМА' : 'няма'}`)
  const indexNames = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'belot_match_completion_ledger' ORDER BY name`).all().map((row) => row.name)
  console.log(`индекси на belot_match_completion_ledger: ${indexNames.join(', ')}`)
  console.log(`idx_belot_match_completion_ledger_room: ${indexNames.includes('idx_belot_match_completion_ledger_room') ? 'ИМА' : 'ЛИПСВА (INDEXED BY ще даде грешка!)'}`)
  for (const [label, sql] of [['СТАРА заявка', OLD_SQL], ['НОВА заявка', NEW_SQL]]) {
    console.log(`\n=== EXPLAIN QUERY PLAN — ${label} (не се изпълнява) ===`)
    try {
      for (const row of db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()) console.log(`  ${row.id}|${row.parent}|${row.detail}`)
    } catch (error) {
      console.log(`  ГРЕШКА при подготовка: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
} finally {
  db.close()
}
