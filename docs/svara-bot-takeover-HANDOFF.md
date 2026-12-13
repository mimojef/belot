# Свара, заместващи ботове — продължаване на друг компютър или в нова сесия

Състояние към **13.12.2026**. Локалната памет на Claude не се прехвърля между компютрите, затова всичко нужно е тук и в [svara-bot-takeover-architecture.md](svara-bot-takeover-architecture.md).

## Първо съобщение в новата сесия

Отворете папката на работното дърво (`Belot-V2-svara-bot-takeover` на домашния компютър, `Belot-V2-svara-bots` на работния) и напишете:

> Прочети docs/svara-bot-takeover-HANDOFF.md и docs/svara-bot-takeover-architecture.md (раздели 0, 15.3, 17.6 и 18). Не започвай следващия подетап на Етап 3, докато не ти кажа.

## Докъде сме

| Етап | Състояние |
|---|---|
| 0 — трите дефекта при изход | `749d3127` + браузърни тестове `8098bf92` в `v2-clean-architecture`; **внедрен в production (backend и frontend на `8098bf92`)** |
| 1 — поемане, ход на бота, връщане | `f07b246b` в `feature/svara-bot-takeover`; одобрен |
| 2 — напускане, чипове, пауза, победител | Двигателят и планирането на сроковете са реализирани и тествани (раздел 17); **одобрен 11.12.2026, commit-нат в `feature/svara-bot-takeover`; не е deploy-нат**; задължителните задачи за Етапи 3–6 са в раздел 17.6 |
| **3А** — запис, сериализация, валидация | Реализиран и тестван; преглед 12.12.2026 → корекции (семе на мача `botSeed`, затворен тестов флаг, забранени ключове, вписана златна проба), ****окончателно одобрен 12.12.2026, commit-нат**; условията за 3Б — раздел 18.8 |
| **3Б** — lifecycle, таймери, атомарност | **Приет и commit-нат в `feature/svara-bot-takeover` (раздели 19–19.9); договор за стратегиите на 3В — 18.9; остава: прагът 30 ms (3Г), процедура за траен отказ на бота (преди публично активиране)**; условия за приемане (изпълнени и покрити с тестове): стабилен id на системните команди и тестове С1–С9, защита срещу чакащ callback на отменен таймер (А1–А5), разделено пространство на id (Б1–Б4) (18.8) |
| **3В** — стратегии и действия на ботовете | **Реализиран (раздел 20), чака преглед, не е commit-нат**; тест `check:svara-bot-strategies-stage3v` 40/40 |
| **3Г** — интеграция, рестарти, производителност | **Приет и commit-нат (раздел 21)**: кеширащата сериализация (байт-идентична), бюджет на таймерите, измервания на възстановяване; **прагът 30 ms остава НЕИЗПЪЛНЕН критерий преди production активиране** (SQLite fsync; измерване на VPS); П1 (добавящ формат), П2 (орязване на команди), П3 (Round Robin), П4 (отделна нишка) — отложени/неодобрени; `synchronous = FULL` непроменен |
| **4** — финанси, прогрес, кампании, протокол, диагностика | **Одобрен 13.12.2026 и commit-нат (раздел 22)**; одобрени: 0.5 (бот-победител = +1 игра без победа), `you.commandContext`, резюме на ботовете без `botStats`, временните текстове на грешките; миграция `20261213_001` (`winner_controlled_by_bot`), победа на бот: пълна награда, без победа и кампании (трите пътя еднакво); протокол само за `rulesVersion 2` (`botControlled`, `pause`, `leftPlayerId`, `context`, кодове `player_bot_controlled`/`match_paused`); редове `[svara-exit]`/`[svara-bots]`; тестове `check:svara-bot-winner-stage4` 38/0, `check:svara-protocol-stage4` 56/0 |
| **5** — админ настройка на стратегията | **Одобрен 13.12.2026 и commit-нат (раздел 23)**: избор Предпазлива/Нормална/Агресивна (по подразбиране), фиксира се при старта на мача, важи само за нови мачове; тест `check:svara-bot-strategy-setting-stage5` 31/0 |
| **6** — клиент | **Приет 13.12.2026 и commit-нат (раздел 24)**; петте червени реда на `checkSvaraClientLobby` са еднакви на базата `975ad04d` (не са регресия): „БОТ“, „Върни се в играта“, предупреждение при изход (R25), съобщения R26/R27, чипове (R30), замразено представяне по време на паузата, `context` на командите; Chromium проверка `check:svara-bot-takeover-browser` (184, 4 размера) |
| **7** — активиране (само тестова среда) | **Одобрен 13.12.2026 и commit-нат (раздел 25); не е deploy-нат**: твърда врата по среда + админ изключвател (по подразбиране изключен) + без тестови ботове; версията се фиксира при старта; проверка с жив локален сървър `check:svara-bot-rules-live-stage7` (7 сценария) и `check:svara-bot-rules-activation-stage7` (37); production остава изключен |
| **7Б** — диагностика при траен отказ на бот | **Одобрена 13.12.2026 и commit-ната (раздел 26)**: ред `[svara-stuck]` със защита от спам, админ изглед само за четене (`GET /api/admin/svara/stuck-matches`), без карти; ограничения при rollback — раздел 26.2 (активен мач по новите правила, дори свеж, блокира rollback); тест `check:svara-stuck-diagnostics-stage7b` (28). Няма прекратяване на мач, автофолд или нови правила |
| **8А** — активиране в production през админ изключвателя | **Раздел 27**: твърдата врата по среда е премахната, остава админ настройката `svara_bot_rules_enabled` (по подразбиране изключена, чете се живо при всеки старт на мач); тест `check:svara-bot-rules-activation-stage7` (38) |
| 8 | Раздел 11; задължителните ограничения са в 15.3 (Р1–Р11) и 17.6 |

- Production към 11.12.2026: `8098bf92` (с Етап 0). Етапи 1–3 не са deploy-нати.
- Диагностичен колектор: клон `diagnostics/pikabg-collector`, `50706572`. **Не се променя.**
- Новите правила са неактивни: сървърът не подава `rulesVersion 2`.
- Отворени въпроси за по-късни етапи: раздел 0А (0.5, 0.10, О1–О6). Не са одобрени.
- Дефект на телефон (известие покрива бутона за изход): `docs/mobile-table-notice-covers-exit.md`; решено е засега да не се поправя.

## Правила на работа, зададени от собственика

- Отговорите са на български.
- Работи се етап по етап; следващ етап не се започва без изрично нареждане.
- Продуктови промени не се commit-ват преди преглед. Push, merge и deploy — само при изрично искане.
- `v2-clean-architecture` не се променя от тази разработка; кодът ѝ е в `feature/svara-bot-takeover`.
- Предложение без изрично одобрение не се приема за правило.
- Етап 3 е разделен на подетапи 3А–3Г (18.1); следващият подетап не се започва без изрично нареждане. Решенията 1–11 и условието за повторен опит след неясен COMMIT са в 18.2–18.3.
- Вече преминали тестове не се повтарят без причина.

## Къде е кодът

| Тема | Място |
|---|---|
| Двигател | `server/src/games/svara/engine/svaraMatch.ts`: `applySvaraMatchCommand`, `requireSvaraRulesAllow`, `syncSvaraBotControl`, `botAct`, `startMatch`, `exitMatch`, `removeFromMatch`, `dropLockedRights`, `decidedWinnerInDisplay`, `finishRound`; Етап 2: `exitUnderBotRules`, `distributeLeaverChips`, `forfeitToOpponent`, `openExitPause`, `svaraInGamePlayers`, `svaraDecidedWinner`, `svaraExitForfeitsReward`, `settleSvaraDecidedWinner` |
| Залагане | `engine/svaraBetting.ts` |
| Срокове | `runtime/svaraDeadlines.ts` (`planSvaraDeadlines`, срок `exit-pause`); таймерите: `runtime/createSvaraLifecycle.ts` |
| Проверка на записите | `runtime/svaraStoredMatchValidation.ts` (бели списъци за команди, дневник, `finishReason`, видове срокове) |
| Тестове | `server/scripts/checkSvaraBotLeaveStage2.ts`, `checkSvaraBotControlStage1.ts`, `checkSvaraExitDefectsStage0.ts`, `scripts/checkSvaraStage0ExitReal.ts` |

## Настройка на друг компютър

Нужни са Git и Node.js 24. Спрете работещите dev сървъри. Копирайте целия блок в PowerShell; сменете `$Root`, ако проектите са другаде. Командите са изпробвани на 11.12.2026 на чиста временна папка и могат да се пускат повторно.

```powershell
& {
  # Сменете при нужда: папката, в която са проектите на този компютър.
  $Root = 'D:\PROJECT'
  $Url  = 'https://github.com/mimojef/belot.git'

  $Main = "$Root\Belot-V2"
  $Bots = "$Root\Belot-V2-svara-bots"
  $Diag = "$Root\Belot-V2-diagnostics"

  function Assert-LastExit([string]$What) { if ($LASTEXITCODE -ne 0) { throw "Неуспешно: $What" } }
  function Invoke-Git { git @args; Assert-LastExit "git $args" }

  if ((node -v) -notmatch '^v24\.') { throw 'Нужен е Node.js 24 (на работния компютър е v24.13.1).' }

  # 1. Основен проект
  if (-not (Test-Path "$Main\.git")) { Invoke-Git clone $Url $Main }
  if (git -C $Main status --porcelain --untracked-files=no) { throw "Има незаписани промени в $Main — приберете ги, после пуснете пак." }
  Invoke-Git -C $Main fetch origin
  Invoke-Git -C $Main switch v2-clean-architecture
  Invoke-Git -C $Main pull --ff-only origin v2-clean-architecture

  # 2. Отделните работни дървета
  foreach ($Tree in @(@($Bots, 'feature/svara-bot-takeover'), @($Diag, 'diagnostics/pikabg-collector'))) {
    $Path, $Branch = $Tree
    if (-not (Test-Path $Path)) {
      git -C $Main show-ref --verify --quiet "refs/heads/$Branch"
      if ($LASTEXITCODE -eq 0) { Invoke-Git -C $Main worktree add $Path $Branch }
      else { Invoke-Git -C $Main worktree add --track -b $Branch $Path "origin/$Branch" }
    }
    if ((git -C $Path branch --show-current) -ne $Branch) { throw "$Path не е на клон $Branch." }
    Invoke-Git -C $Path pull --ff-only origin $Branch
  }

  # 3. Зависимости (диагностичният колектор няма). Спрете dev сървърите преди това.
  foreach ($Dir in @($Main, $Bots)) {
    foreach ($Modules in @("$Dir\node_modules", "$Dir\server\node_modules")) {
      if ((Test-Path $Modules) -and ((Get-Item $Modules -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "$Modules е връзка към друга папка — махнете я с: cmd /c rmdir `"$Modules`""
      }
    }
    Push-Location $Dir -ErrorAction Stop
    try {
      npm.cmd ci --no-audit --no-fund; Assert-LastExit "npm ci в $Dir"
      # Скриптовете в корена ползват sharp и ws, които не са в коренния package.json.
      npm.cmd install --no-save --no-audit --no-fund sharp@0.35.3 ws@8.21.0; Assert-LastExit "sharp/ws в $Dir"
      Set-Location server -ErrorAction Stop
      npm.cmd ci --no-audit --no-fund; Assert-LastExit "npm ci в $Dir\server"
      npm.cmd run build; Assert-LastExit "build на сървъра в $Dir"
    }
    finally { Pop-Location }
  }

  # 4. Браузърът за автоматичните браузърни тестове
  Push-Location $Bots -ErrorAction Stop
  try { node node_modules\playwright\cli.js install chromium; Assert-LastExit 'playwright install' }
  finally { Pop-Location }

  # 5. Проверка
  foreach ($Path in @($Main, $Bots, $Diag)) {
    "`n$Path"
    git -C $Path status --short --branch
    git -C $Path log -1 --format='%H %s'
  }
}
```

Не се пренасят с Git: `.env` и `server/.env` (пазят се локално; образци са `.env.example` и `server/.env.example`), локалната база в `server/database/data/` и качените файлове. Тестовете за „Свара“ не ги изискват — ползват временни бази.

На работния компютър `node_modules` в `Belot-V2-svara-bots` са връзки към тези на основния проект. Не трийте папката рекурсивно; махнете първо връзките с `cmd /c rmdir`.

## Проверки

```powershell
cd D:\PROJECT\Belot-V2-svara-bots\server
npm.cmd run check:svara-bot-control-stage1      # Етап 1
npm.cmd run check:svara-bot-leave-stage2        # Етап 2 (SVARA_STAGE2_FUZZ=<брой мачове>, по подразбиране 600)
npm.cmd run check:svara-exit-defects-stage0     # Етап 0
cd ..
npm.cmd run check:svara-stage0-exit-real        # браузър, 2–3 играчи (строи клиента)
```

### Регресия на всички тестове за „Свара“

Запишете скрипта извън репото и го пуснете два пъти: `node run.mjs <корен на проекта> <изход.json>` — веднъж за базата (`f07b246b`) и веднъж за променения код. Базата трябва да е git worktree, не архив: четири теста ползват `git show`. Отнема около 10–15 минути на пускане.

```js
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
const server = join(resolve(process.argv[2]), 'server'), out = resolve(process.argv[3])
const scripts = Object.values(JSON.parse(readFileSync(join(server, 'package.json'), 'utf8')).scripts)
const run = (args) => spawnSync(process.execPath, args, { cwd: server, encoding: 'utf8', timeout: 900_000, maxBuffer: 64 * 1024 * 1024 })
const results = { tsc: { code: run(['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json']).status } }
for (const file of readdirSync(join(server, 'scripts')).filter((f) => /^check(Svara|CampaignStage2Svara|CampaignSvara).*\.ts$/.test(f)).sort()) {
  const command = scripts.find((s) => s.includes(`scripts/${file}`))
  const extra = command ? command.split(`scripts/${file}`)[1].split('&&')[0].trim().split(/\s+/).filter(Boolean) : []
  const r = run(['node_modules/tsx/dist/cli.mjs', `scripts/${file}`, ...extra])
  const lines = `${r.stdout}\n${r.stderr}`.split('\n').map((l) => l.trimEnd()).filter(Boolean)
  results[file] = { code: r.status, fails: lines.filter((l) => /(^|\s)(FAIL|✗|✘)(\s|:)|AssertionError/.test(l)).slice(0, 30) }
  writeFileSync(out, JSON.stringify(results, null, 1))
  console.log(r.status === 0 ? 'ok  ' : 'FAIL', file)
}
```

На `f07b246b` падат **и без новите промени** тези 11 (в скоби — редовете с грешка): `CampaignStage2SvaraRulesCredit` (1), `SvaraEngine2B1` (2), `SvaraGameplay2B34` (12), `SvaraLifecycle2B35` (1), `SvaraMatch2B2B` (1), `SvaraMatchOptimization` (30+), `SvaraPersistence2B36A` (1), `SvaraRecovery2B36B` (2), `SvaraRuntime2B31` (1), `SvaraSnapshot2B32` (1), `SvaraStage1Access` (2). `SvaraTestBots` пада понякога.

### Диференциална проверка на старите правила

`SvaraMatchOptimization` вече пада и не доказва нищо. Вместо него: временен скрипт зарежда двигателя и `planSvaraDeadlines` от базата и от променения клон, подава им еднакви случайни команди по старите правила (еднакъв seed и `now`) и след **всяка** команда сравнява състоянието, кода на грешката, `describeSvaraLifecycle` и сроковете. На Етап 1: 600 мача, 23 591 команди, без разлика.

## Особености на средата

- Windows с `core.autocrlf=true`: файловете са с CRLF; замени със скрипт трябва да го запазват.
- `sharp` и `ws` в коренния `node_modules` не са в `package.json`. Всяко `npm install` в корена ги маха; възстановяват се с `npm.cmd install --no-save sharp@0.35.3 ws@8.21.0`.
- Backticks и `${}` в `node -e` през Git Bash се изпълняват от shell-а; многоредовите замени се пишат във файл.

## Останало само на работния компютър

Не е нужно за тази разработка, но не е в GitHub:

- 5 stash записа в основното хранилище;
- 1 commit в `wip/stage10-tournament-optimization` (`1634cc01`, 10.12) и 1 в `backup-new-emojis-before-rebase`.
