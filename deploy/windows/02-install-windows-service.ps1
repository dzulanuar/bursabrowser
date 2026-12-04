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
  [Parameter(Mandatory = $true)]
  [string]$ServicePasswordPlain
)

$ErrorActionPreference = "Stop"

$entryScript = Join-Path $AppRoot "backend\dist\server.js"
$logDir = Join-Path $AppRoot "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

if (-not (Test-Path $NodeExePath)) {
  throw "Node.js executable not found at '$NodeExePath'."
}
if (-not (Test-Path $entryScript)) {
  throw "Built backend entrypoint not found at '$entryScript'. Run 'npm run build' first."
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
Get-Service -Name $ServiceName
