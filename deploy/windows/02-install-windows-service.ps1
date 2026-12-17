<#
.SYNOPSIS
  Installs and starts BursaBrowser as an auto-starting Windows Service using NSSM.

.DESCRIPTION
  Prerequisites:
  - Node.js 22 LTS installed and on system PATH (or pass -NodeExePath).
  - NSSM (Non-Sucking Service Manager) installed (pass -NssmPath if not in PATH).
  - BursaBrowser built (`npm run build`) and `.env` configured in C:\BursaBrowser\.
#>
[CmdletBinding()]
param(
  [string]$ServiceName = "BursaBrowser",
  [string]$AppRoot = "C:\BursaBrowser",
  [string]$NodeExePath = "C:\Program Files\nodejs\node.exe",
  [string]$NssmPath = "nssm.exe",
  [string]$ServiceAccount = ".\svc_bursabrowser",
  [SecureString]$ServicePassword,
  [string]$ServicePasswordPlain = ""
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "_common.ps1")

if (-not $ServicePasswordPlain) {
  if ($ServicePassword -and $ServicePassword.Length -gt 0) {
    $ServicePasswordPlain = ConvertFrom-SecureStringToPlainText -Secure $ServicePassword
  } else {
    $promptedSecure = Read-Host "Enter password for Windows Service account '$ServiceAccount'" -AsSecureString
    if (-not $promptedSecure -or $promptedSecure.Length -eq 0) {
      throw "Service account password cannot be empty."
    }
    $ServicePasswordPlain = ConvertFrom-SecureStringToPlainText -Secure $promptedSecure
  }
}

if (-not $ServicePasswordPlain) {
  throw "Service account password cannot be empty."
}

$NodeExePath = Resolve-ExecutablePath -PreferredPath $NodeExePath -CommandName "node.exe" -FallbackPaths @(
  "C:\Program Files\nodejs\node.exe"
)
$NssmPath = Resolve-ExecutablePath -PreferredPath $NssmPath -CommandName "nssm.exe" -FallbackPaths @(
  "C:\Tools\nssm\nssm.exe",
  "C:\Program Files\nssm\win64\nssm.exe",
  "C:\Program Files\nssm\nssm.exe"
)

$entryScript = Join-Path $AppRoot "backend\dist\server.js"
$frontendIndex = Join-Path $AppRoot "frontend\dist\index.html"
$envFile = Join-Path $AppRoot ".env"
$logDir = Join-Path $AppRoot "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

if (-not (Test-Path -LiteralPath $entryScript)) {
  throw "Built backend entrypoint not found at '$entryScript'. Run 'npm run build' (or 04-deploy-or-update.ps1) first."
}
if (-not (Test-Path -LiteralPath $frontendIndex)) {
  throw "Built frontend assets not found at '$frontendIndex'. Run 'npm run build' first."
}
if (-not (Test-Path -LiteralPath $envFile)) {
  throw "Missing production configuration file '$envFile'."
}

$existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "Stopping and removing existing service '$ServiceName'..."
  & $NssmPath stop $ServiceName confirm 2>$null | Out-Null
  & $NssmPath remove $ServiceName confirm
}

Write-Host "Installing Windows Service '$ServiceName'..."
& $NssmPath install $ServiceName $NodeExePath $entryScript
& $NssmPath set $ServiceName AppDirectory $AppRoot
& $NssmPath set $ServiceName DisplayName "BursaBrowser File Distribution Service"
& $NssmPath set $ServiceName Description "Read-only enterprise financial file distribution and audit platform"
& $NssmPath set $ServiceName Start SERVICE_AUTO_START
& $NssmPath set $ServiceName ObjectName $ServiceAccount $ServicePasswordPlain

$pgService = Find-PostgresServiceName
if ($pgService) {
  Write-Host "  Linking service dependency on '$pgService'..."
  & $NssmPath set $ServiceName DependOnService $pgService
}

# Operational logging & rotation (10 MB per file, rotated online)
& $NssmPath set $ServiceName AppStdout (Join-Path $logDir "bursabrowser-stdout.log")
& $NssmPath set $ServiceName AppStderr (Join-Path $logDir "bursabrowser-stderr.log")
& $NssmPath set $ServiceName AppRotateFiles 1
& $NssmPath set $ServiceName AppRotateOnline 1
& $NssmPath set $ServiceName AppRotateBytes 10485760

# Automatic crash recovery
& $NssmPath set $ServiceName AppExit Default Restart
& $NssmPath set $ServiceName AppRestartDelay 5000

Write-Host "Starting '$ServiceName'..."
& $NssmPath start $ServiceName
$ServicePasswordPlain = $null
$svcObj = Get-Service -Name $ServiceName
$svcObj.WaitForStatus("Running", [TimeSpan]::FromSeconds(20))
Get-Service -Name $ServiceName
