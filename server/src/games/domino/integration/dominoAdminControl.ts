// Домино — администраторските настройки на живо (Етап 9А, раздел 53.1 на docs/domino-architecture.md): кешът в паметта, който бариерите проверяват при ВСЯКО действие (създаване, сядане, старт), и действията при промяна.
//
// Принципи:
//   • Източникът на истина е таблицата `admin_settings` (запис — само през `adminSettingsStore.updateSettings`); тук е само бързото четене и прилагането на ефектите. Нищо не се чете от базата при проверка на бариера.
//   • Кешът се обновява ПРЕДИ действията: щом `apply()` започне, бариерите вече четат новата стойност (затворените маси не могат да се запълнят наново, докато се затварят).
//   • „Нови мачове“ СПРЕНИ → чакащите маси се затварят безопасно (нищо не е удържано — входът се удържа едва при реалния старт); започналите мачове не се пипат. Повторно разрешаване → отложеното затваряне се отменя.
//   • Целта в точки се чете САМО при реалния старт (оркестраторът) и се фиксира в мача; промяната не засяга започналите.
//   • Грешка в действие (напр. затварянето на масите) се докладва и никога не се връща към извикващия — записът на настройката вече е станал и кешът е верен.
// Модулът е чист: без база, без мрежа, без таймери; всичко външно е инжектирано.

export type DominoAdminSettingValues = Readonly<{
  dominoNewMatchesEnabled: boolean
  dominoPublicAccessEnabled: boolean
  /** Етап 10: преградата за платени мачове (админ настройка; по подразбиране изключена). */
  dominoPaidMatchesEnabled: boolean
  dominoTargetScore2Players: number
  dominoTargetScore4Players: number
}>

export type DominoAdminControlDeps = {
  /** Началните стойности (от записаните настройки при старт на сървъра). */
  initial: DominoAdminSettingValues
  /** Затваря всички чакащи маси безопасно (причина „disabled“); връща колко са затворени и колко са отложени (жива претенция за старт). */
  closeWaitingTables: () => { closed: number; deferred: number }
  /** Нови мачове са разрешени отново: отменя отложеното затваряне. */
  reopenWaitingTables: () => void
  /** Административният дневник (кой и какво промени). */
  log: (line: string) => void
  onError?: (cause: unknown) => void
}

export function createDominoAdminControl(deps: DominoAdminControlDeps) {
  let newMatches = deps.initial.dominoNewMatchesEnabled
  let publicAccess = deps.initial.dominoPublicAccessEnabled
  let paidMatches = deps.initial.dominoPaidMatchesEnabled === true
  let target2 = deps.initial.dominoTargetScore2Players
  let target4 = deps.initial.dominoTargetScore4Players

  function report(cause: unknown): void {
    try { deps.onError?.(cause) } catch { /* грешката на самия отчет не се разпространява */ }
  }

  return {
    /** Бариерата за нови маси, сядане и старт (в допълнение към флага `DOMINO_TEST_ENABLED`). */
    isNewMatchesEnabled: (): boolean => newMatches,
    /** Режимът „Достъпно за всички“ (подава се на `setDominoPublicAccessProvider`). */
    isPublicAccessEnabled: (): boolean => publicAccess,
    /** Етап 10: платените мачове са разрешени от администратора (подава се на `setDominoPaidMatchesProvider`); не заобикаля флага, ролите и „Нови мачове“. */
    isPaidMatchesEnabled: (): boolean => paidMatches,
    /** Целта в точки за мач с `capacity` играчи — чете се при реалния старт. */
    targetScoreFor: (capacity: 2 | 4): number => (capacity === 2 ? target2 : target4),
    snapshot: (): DominoAdminSettingValues => ({ dominoNewMatchesEnabled: newMatches, dominoPublicAccessEnabled: publicAccess, dominoPaidMatchesEnabled: paidMatches, dominoTargetScore2Players: target2, dominoTargetScore4Players: target4 }),
    /**
     * Прилага НОВИТЕ (вече записани) стойности: обновява кеша, записва в дневника промените и изпълнява ефектите. Идемпотентно — непроменена стойност не прави нищо (повторен PATCH с целия набор от настройки
     * не затваря маси и не пише в дневника).
     */
    apply(next: DominoAdminSettingValues, adminProfileId: string): void {
      const who = `[domino-admin] admin profile=${adminProfileId}`
      if (next.dominoPublicAccessEnabled !== publicAccess) {
        publicAccess = next.dominoPublicAccessEnabled
        deps.log(`${who} set public access ${publicAccess ? 'ON' : 'OFF'}`)
      }
      if ((next.dominoPaidMatchesEnabled === true) !== paidMatches) {
        paidMatches = next.dominoPaidMatchesEnabled === true
        deps.log(`${who} set paid matches ${paidMatches ? 'ON' : 'OFF'} (new paid tables, seats and starts are ${paidMatches ? 'allowed for profiles with access' : 'refused'}; started matches are not interrupted)`)
      }
      // Затвореното тестване = платени мачове за служебните роли при ИЗКЛЮЧЕН публичен достъп; комбинацията „и двете включени“ е публично платено Домино — вдига се предупреждение в дневника.
      if (paidMatches && publicAccess) deps.log(`${who} WARNING paid matches and public access are both ON (public paid Domino — not the closed-testing configuration)`)
      if (next.dominoTargetScore2Players !== target2 || next.dominoTargetScore4Players !== target4) {
        deps.log(`${who} set target score 2p ${target2} -> ${next.dominoTargetScore2Players}, 4p ${target4} -> ${next.dominoTargetScore4Players} (only matches started from now on)`)
        target2 = next.dominoTargetScore2Players
        target4 = next.dominoTargetScore4Players
      }
      if (next.dominoNewMatchesEnabled !== newMatches) {
        newMatches = next.dominoNewMatchesEnabled
        if (!newMatches) {
          // Забрана: бариерите вече са затворени (кешът е обновен); чакащите маси се затварят безопасно — нищо не е удържано.
          let closed: { closed: number; deferred: number } = { closed: 0, deferred: 0 }
          try { closed = deps.closeWaitingTables() } catch (cause) { report(cause) }
          deps.log(`${who} set new matches OFF — waiting tables closed=${closed.closed} deferred=${closed.deferred}`)
        } else {
          try { deps.reopenWaitingTables() } catch (cause) { report(cause) }
          deps.log(`${who} set new matches ON`)
        }
      }
    },
  }
}

export type DominoAdminControl = ReturnType<typeof createDominoAdminControl>
