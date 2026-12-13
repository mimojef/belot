// Свара — часовникът за представяне по време на двусекундната пауза след напускане (Етап 6, R30, R47).
//
// Сървърът спира играта за паузата и измества всички останали срокове с нейната дължина (planSvaraDeadlines), за да
// остане точно оставащото време. Ако клиентът смята „изминало/оставащо“ от изместените срокове с реалния сървърен
// часовник, пръстенът на хода, показът и изплащането биха „отскочили назад“ за 2 s и после биха продължили. Затова по
// време на паузата представянето се замразява: часовникът за представяне е краят на паузата (в който изместеният срок
// дава точно изминалото до паузата време), а след нея продължава с реалния сървърен часовник — без прекъсване.
//
// Само представяне; кога изтича нещо решава сървърът.

import type { SvaraMatchSnapshotMessage, SvaraMatchTimingMessage } from '../../../network/createGameServerClient'

export function svaraVisualNow(serverNow: number, snapshot: SvaraMatchSnapshotMessage | null, timing: SvaraMatchTimingMessage | null): number {
  if (!snapshot?.pause || !timing || timing.matchId !== snapshot.matchId) return serverNow
  const pause = timing.deadlines.find((deadline) => deadline.kind === 'exit-pause')
  if (!pause || !Number.isFinite(pause.deadlineAt)) return serverNow
  return serverNow < pause.deadlineAt ? pause.deadlineAt : serverNow
}
