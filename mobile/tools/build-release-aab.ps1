<#
.SYNOPSIS
  Изгражда ПОДПИСАН release AAB за Google Play — само с ВЪНШЕН keystore. (Етап 1: release hardening)

.DESCRIPTION
  Какво прави, по ред:
    1. Preflight (mobile/tools/verify-release-artifact.mjs --preflight): канал/origin, version.properties,
       външен keystore.properties (извън репото), чисто работно дърво.
    2. Статични проверки: scripts/checkAndroidRelease.ts и scripts/checkNativePlatform.ts.
    3. Билд: npm run prepare:android (tsc + vite build --mode native + cap sync), после gradlew bundleRelease.
    4. Проверка на готовия AAB: applicationId, версия, разрешения, origin, секрети, подпис (не е debug).

  Какво НЕ прави: не създава keystore, не копира и не чете паролите, не печата тайни, не комитва/качва/deploy-ва,
  не пипа сървъра, плащанията или логин логиката. Keystore-ът и keystore.properties са ИЗВЪН репото;
  пътят се подава с -KeystoreProperties или PIKA_KEYSTORE_PROPERTIES.

  Каналите:
    production  origin = https://www.pika.bg или https://pika.bg; изисква -ConfirmProduction. Единствено тук се
                задава PIKA_NATIVE_ALLOW_PRODUCTION=1 (guard-ът във vite.config.ts иначе отказва production).
    staging     origin = https://<име>.pika.bg (не www/apex/app). PIKA_NATIVE_ALLOW_PRODUCTION не се задава.

.EXAMPLE
  .\mobile\tools\build-release-aab.ps1 -Channel production -ServerOrigin https://www.pika.bg -ConfirmProduction `
      -KeystoreProperties C:\secure\pika\keystore.properties -LastUploadedVersionCode 0 `
      -EnvScript D:\Android\scripts\env-android.ps1
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidateSet('production', 'staging')][string]$Channel,
  [Parameter(Mandatory = $true)][string]$ServerOrigin,
  [string]$KeystoreProperties = $env:PIKA_KEYSTORE_PROPERTIES,
  [switch]$ConfirmProduction,
  [int]$LastUploadedVersionCode = -1,
  [switch]$AllowDirty,
  [string]$EnvScript,
  # САМО за тест на самия pipeline: позволява debug keystore/сертификат. Артефактът остава неприемлив за Google Play.
  [switch]$TestOnlyAllowDebugSigning
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repo     = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$mobile   = Join-Path $repo 'mobile'
$android  = Join-Path $mobile 'android'
$verifier = Join-Path $PSScriptRoot 'verify-release-artifact.mjs'
$tsx      = Join-Path $repo 'server\node_modules\tsx\dist\cli.mjs'
$aabDir   = Join-Path $android 'app\build\outputs\bundle\release'
$aab      = Join-Path $aabDir 'app-release.aab'

function Invoke-Native {
  param([string]$Label, [scriptblock]$Command)
  Write-Host "`n── $Label ──" -ForegroundColor Cyan
  & $Command
  if ($LASTEXITCODE -ne 0) { throw "${Label}: неуспех (изходен код $LASTEXITCODE). Нищо не е качвано или публикувано." }
}

if ($EnvScript) { . $EnvScript }
foreach ($v in 'JAVA_HOME', 'ANDROID_HOME') {
  if (-not (Get-Item "env:$v" -ErrorAction SilentlyContinue)) { throw "Липсва $v. Подай -EnvScript (напр. D:\Android\scripts\env-android.ps1) или го задай в текущата сесия." }
}
if ($Channel -eq 'production' -and -not $ConfirmProduction) {
  throw 'Каналът production изисква изричен -ConfirmProduction (release срещу production сървъра).'
}
if ($TestOnlyAllowDebugSigning) {
  Write-Host '!!! -TestOnlyAllowDebugSigning: САМО тест на pipeline-а. Резултатът е подписан с debug сертификат и Google Play ще го отхвърли.' -ForegroundColor Yellow
}
if (-not (Test-Path $tsx)) { throw "Липсва $tsx — изпълни npm ci в server/." }

$debugFlags = @(); if ($TestOnlyAllowDebugSigning) { $debugFlags = @('--allow-debug-cert') }
$dirtyFlags = @(); if ($AllowDirty) { $dirtyFlags = @('--allow-dirty') }
$lastFlags  = @(); if ($LastUploadedVersionCode -ge 0) { $lastFlags = @('--last-uploaded-version-code', "$LastUploadedVersionCode") }

# 1) Preflight — origin, версия, външен keystore (стойностите на паролите не се четат от скрипта и не се печатат)
Invoke-Native 'Preflight' {
  node $verifier --preflight --channel $Channel --origin $ServerOrigin --keystore-properties "$KeystoreProperties" @lastFlags @debugFlags @dirtyFlags
}

# 2) Статични проверки
Push-Location $repo
try {
  Invoke-Native 'Проверка check:android-release' { node $tsx scripts\checkAndroidRelease.ts }
  Invoke-Native 'Проверка check:native-platform' { node $tsx scripts\checkNativePlatform.ts }
} finally { Pop-Location }

# 3) Билд — env променливите са само за този процес и се връщат накрая
$saved = @{}
foreach ($n in 'PIKA_NATIVE_SERVER_ORIGIN', 'PIKA_NATIVE_ALLOW_PRODUCTION', 'PIKA_KEYSTORE_PROPERTIES') { $saved[$n] = [Environment]::GetEnvironmentVariable($n, 'Process') }
try {
  $env:PIKA_NATIVE_SERVER_ORIGIN = $ServerOrigin
  if ($Channel -eq 'production') { $env:PIKA_NATIVE_ALLOW_PRODUCTION = '1' } else { Remove-Item Env:PIKA_NATIVE_ALLOW_PRODUCTION -ErrorAction SilentlyContinue }
  $env:PIKA_KEYSTORE_PROPERTIES = $KeystoreProperties

  if (Test-Path $aabDir) { Get-ChildItem $aabDir -Filter '*.aab' | Remove-Item -Force }
  $started = Get-Date

  Push-Location $mobile
  try { Invoke-Native 'Уеб билд + cap sync (npm run prepare:android)' { npm run prepare:android } } finally { Pop-Location }
  Push-Location $android
  try { Invoke-Native 'Gradle bundleRelease' { .\gradlew.bat bundleRelease } } finally { Pop-Location }

  if (-not (Test-Path $aab)) { throw "AAB не е намерен: $aab" }
  if ((Get-Item $aab).LastWriteTime -lt $started) { throw 'AAB е по-стар от началото на билда — отказвам.' }

  # 4) Проверка на артефакта
  $report = Join-Path $aabDir 'release-report.json'
  Invoke-Native 'Проверка на AAB' {
    node $verifier --artifact $aab --channel $Channel --origin $ServerOrigin --java-home $env:JAVA_HOME --json $report @debugFlags
  }
  $item = Get-Item $aab
  Write-Host "`nГОТОВО: $($item.FullName)" -ForegroundColor Green
  Write-Host ("размер: {0:N0} байта; sha256: {1}" -f $item.Length, (Get-FileHash $aab -Algorithm SHA256).Hash)
  Write-Host "отчет: $report (без тайни)"
  Write-Host 'Следва РЪЧНО: качване в Play Console (internal/closed testing). Този скрипт нищо не качва.'
} finally {
  foreach ($n in $saved.Keys) { [Environment]::SetEnvironmentVariable($n, $saved[$n], 'Process') }
}
