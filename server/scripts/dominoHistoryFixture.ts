/**
 * dominoHistoryFixture — ТЕСТОВ помощник (извън server/src): създава РЕАЛНИ мачове на Домино (чрез runtime и store, с фалшиво време) върху ПОДАДЕН файл на изолирана база — приключили
 * (с краен резултат, участници, маса и събитие в outbox), активни и с отпаднал участник. Ползва се от проверките на изтриването на профил (Етап 5Ж); никога от продукционния код.
 */
import { DatabaseSync } from 'node:sqlite'
import { createDominoRuntimeWithDependencies } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import type { DominoRuntime } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { createDominoMatchStoreForDatabase } from '../src/games/domino/store/dominoMatchStore.js'
import type { DominoMatchStore } from '../src/games/domino/store/index.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'
import { seeded } from './dominoTestTable.js'

export type DominoHistoryFixture = {
  store: DominoMatchStore
  runtime: DominoRuntime
  /** Стартира мач (идентификатор на мача, профили по места); хвърля, ако стартът не е успял. */
  start: (matchId: string, players: readonly string[], options?: { creator?: string }) => void
  /** Напуска (оттегля) участник: на мач за двама приключва мача; на мач за четирима — елиминира участника. */
  leave: (matchId: string, playerId: string) => string
  /** Напредва фалшивото време (раздаването приключва). */
  advance: (ms: number) => void
  /** Затваря връзката на хранилището (файлът може да се изтрие). */
  close: () => void
}

export function createDominoHistoryFixture(databaseFile: string, seed = 5): DominoHistoryFixture {
  const connection = new DatabaseSync(databaseFile, { enableForeignKeyConstraints: true })
  let tick = 1_700_000_000_000
  const store = createDominoMatchStoreForDatabase(connection as never, { now: () => (tick += 1), failStop: (error) => { throw error } })
  const clock = new FakeClock(1_700_000_000_000)
  const scheduler = new FakeScheduler(clock)
  const runtime = createDominoRuntimeWithDependencies(
    { clock, scheduler, random: seeded(seed), seedSource: seeded(seed + 1), seatRandom: seeded(seed + 2) },
    {
      persistence: {
        createMatch: (input) => store.createMatch(input as never),
        saveTransition: (input) => store.saveTransition(input as never),
        resolveUnconfirmed: (matchId) => store.resolveUnconfirmed(matchId) as never,
      },
      admission: 'open',
    },
  )
  const advance = (ms: number): void => {
    clock.value += ms
    scheduler.advanceBy(ms)
  }
  return {
    store,
    runtime,
    advance,
    start(matchId, players, options = {}) {
      // Мекият бюджет на синхронната работа на един цикъл на event loop-а може да върне `overloaded` (проектно): изчаква се следващият цикъл (както реалният извикващ).
      let result: { status: string; reason?: string } = { status: 'rejected' }
      for (let attempt = 0; attempt < 50; attempt += 1) {
        result = runtime.startMatch({
          matchId,
          playerIds: [...players],
          table: { tableId: `t-${matchId}`, creatorProfileId: options.creator ?? players[0]!, entryFee: 0 },
          turnSeconds: 15,
        } as never) as { status: string; reason?: string }
        if (result.status === 'started' || !(result.status === 'rejected' && result.reason === 'overloaded')) break
        scheduler.runImmediates()
      }
      if (result.status !== 'started') throw new Error(`the fixture match ${matchId} did not start: ${JSON.stringify(result)}`)
      advance(1500) // краят на раздаването
    },
    leave(matchId, playerId) {
      let result: { status: string; reason?: string } = { status: 'rejected' }
      for (let attempt = 0; attempt < 50; attempt += 1) {
        result = runtime.submitClientCommand(matchId, playerId, { type: 'leave', matchId, playerId }) as { status: string; reason?: string }
        if (result.status === 'accepted' || !(result.status === 'rejected' && (result.reason === 'overloaded' || result.reason === 'server-unavailable'))) break
        scheduler.runImmediates()
      }
      if (result.status !== 'accepted') throw new Error(`the fixture leave ${matchId}/${playerId} was not accepted: ${JSON.stringify(result)}`)
      return result.status
    },
    close() {
      try { store.close() } catch { /* затворена */ }
      try { if (connection.isOpen) connection.close() } catch { /* затворена */ }
    },
  }
}
