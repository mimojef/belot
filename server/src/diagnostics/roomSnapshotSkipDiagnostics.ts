// Етап 11.1 — диагностика на непратените room_snapshot-и. Вместо един ред на
// ВСЕКИ пропуск (≈500 версии на игра → стотици еднакви редове за едно
// отсъстващо място), ред се пише само когато състоянието на мястото се
// СМЕНИ. Всеки пропуск продължава да се брои (изнася се в [perf-minute]).
//
// Състоянието е само в паметта: чисти се при освобождаване на стаята и има
// твърд таван на стаите (broadcast след премахване не може да го разрасне).

export type RoomSnapshotSkipReason =
  // Доброволно напуснал играч — очаквано; само се брои.
  | 'left'
  // Нормално несвързан (isConnected=false и няма connectionId) — не е грешка.
  | 'offline'
  // Връзката уж е жива, но сокетът не може да приеме — неочаквано.
  | 'socket'
  // isConnected и connectionId си противоречат — неочаквано.
  | 'mismatch'

export type RoomSnapshotSkipCounts = {
  left: number
  offline: number
  socket: number
  mismatch: number
  // Изключение при build/stringify/send (редът в лога остава всеки път).
  sendFailed: number
}

export type RoomSnapshotSkipDiagnostics = {
  // Брои пропуска и връща true само ако трябва да се напише ред в лога
  // (ново или сменено състояние на мястото). 'left' никога не пише ред.
  observeSkip(roomId: string, seat: string, reason: RoomSnapshotSkipReason, signature: string): boolean
  // Успешно изпращане — следващият пропуск на мястото е ново състояние.
  observeSent(roomId: string, seat: string): void
  observeSendFailed(): void
  forgetRoom(roomId: string): void
  drainCounts(): RoomSnapshotSkipCounts
  trackedRoomCount(): number
}

export const ROOM_SNAPSHOT_SKIP_MAX_ROOMS = 1_000

function emptyCounts(): RoomSnapshotSkipCounts {
  return { left: 0, offline: 0, socket: 0, mismatch: 0, sendFailed: 0 }
}

export function createRoomSnapshotSkipDiagnostics(
  maxRooms: number = ROOM_SNAPSHOT_SKIP_MAX_ROOMS,
): RoomSnapshotSkipDiagnostics {
  const rooms = new Map<string, Map<string, string>>()
  let counts = emptyCounts()

  return {
    observeSkip(roomId, seat, reason, signature) {
      counts[reason] += 1
      if (reason === 'left') return false

      let seats = rooms.get(roomId)
      if (seats === undefined) {
        if (rooms.size >= maxRooms) {
          const oldest = rooms.keys().next().value
          if (oldest !== undefined) rooms.delete(oldest)
        }
        seats = new Map()
        rooms.set(roomId, seats)
      }

      const state = `${reason}:${signature}`
      if (seats.get(seat) === state) return false
      seats.set(seat, state)
      return true
    },
    observeSent(roomId, seat) {
      const seats = rooms.get(roomId)
      if (seats === undefined) return
      seats.delete(seat)
      if (seats.size === 0) rooms.delete(roomId)
    },
    observeSendFailed() {
      counts.sendFailed += 1
    },
    forgetRoom(roomId) {
      rooms.delete(roomId)
    },
    drainCounts() {
      const drained = counts
      counts = emptyCounts()
      return drained
    },
    trackedRoomCount() {
      return rooms.size
    },
  }
}
