<#
.SYNOPSIS
  Builds, migrates, seeds, and starts/restarts BursaBrowser directly on Windows Server (no Docker).

.DESCRIPTION
  Use for both initial Windows Server installation (after 00-init-postgres.ps1) and
  subsequent application upgrades (after pulling updated code to C:\BursaBrowser).
  - Validates Node.js version (>= 20.11.0, 22 LTS recommended) and .env production secrets.
  - Stops the BursaBrowser Windows Service (if installed) so native addons (argon2) are unlocked.
  - Installs dependencies, compiles shared/backend/frontend, runs compiled migrations & bootstrap seed.
  - Optionally prunes devDependencies (-PruneDev) after compilation.
  - Hardens .env NTFS ACLs if svc_bursabrowser exists, restarts the service, and verifies /api/v1/health.
#>
[CmdletBinding()]
param(
  [string]$AppRoot = "C:\BursaBrowser",
  [string]$ServiceName = "BursaBrowser",
  [string]$ServiceAccount = "svc_bursabrowser",
  [int]$HealthPort = 0,
  [switch]$SkipInstall,
  [switch]$SkipBuild,
  [switch]$SkipSeed,
  [switch]$PruneDev,
  [switch]$AllowDefaultPasswords,
  [switch]$AllowNonProduction
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "_common.ps1")

$envPath = Join-Path $AppRoot ".env"
if (-not (Test-Path -LiteralPath $envPath)) {
  throw "Missing '$envPath'. Copy '.env.production.example' to '.env' and configure production secrets first."
}

$envMap = Read-DotEnvFile -Path $envPath

$nodeVersionRaw = (& node -v 2>$null | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or -not $nodeVersionRaw) {
  throw "Node.js is not available on PATH. Install Node.js 22 LTS (x64)."
}
$verClean = $nodeVersionRaw.TrimStart('v')
$verObj = [Version]$verClean
if ($verObj -lt [Version]"20.11.0") {
  throw "Node.js $nodeVersionRaw is unsupported. Require >= v20.11.0 (Node.js 22 LTS recommended)."
}
Write-Host "[1/6] Verified Node.js $nodeVersionRaw in '$AppRoot'."

if (-not $AllowNonProduction -and $envMap["NODE_ENV"] -ne "production") {
  throw "Expected NODE_ENV=production in '$envPath' (found '$($envMap["NODE_ENV"])'). Pass -AllowNonProduction to override."
}

if (-not $AllowDefaultPasswords) {
  $badDefaults = @(
    "bursa_migrator_dev_pw_change_me",
    "bursa_app_dev_pw_change_me",
    "bursa_audit_dev_pw_change_me",
    "bursa_audit_reader_dev_pw_change_me",
    "ChangeMe!SuperAdmin#2026"
  )
  $secretKeys = @(
    "PG_MIGRATOR_PASSWORD",
    "PG_APP_PASSWORD",
    "PG_AUDIT_WRITER_PASSWORD",
    "PG_AUDIT_READER_PASSWORD",
    "BOOTSTRAP_SUPERADMIN_PASSWORD"
  )
  foreach ($k in $secretKeys) {
    $v = $envMap[$k]
    if (-not $v) {
      if ($k -ne "BOOTSTRAP_SUPERADMIN_PASSWORD") {
        throw "Missing required secret '$k' in '$envPath'."
      }
      continue
    }
    if ($v -like "*CHANGE_ME*" -or ($badDefaults -contains $v)) {
      if ($k -eq "BOOTSTRAP_SUPERADMIN_PASSWORD" -and $SkipSeed) {
        continue
      }
      throw "Secret '$k' in '$envPath' still uses a placeholder or default dev password. Update it before deploying."
    }
  }
}

$svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
$wasInstalled = $null -ne $svc
if ($wasInstalled -and $svc.Status -ne "Stopped") {
  Write-Host "[2/6] Stopping Windows Service '$ServiceName'..."
  Stop-Service -Name $ServiceName -Force
  $svc.WaitForStatus("Stopped", [TimeSpan]::FromSeconds(20))
} else {
  Write-Host "[2/6] Windows Service '$ServiceName' is not running."
}

Push-Location -LiteralPath $AppRoot
try {
  if (-not $SkipInstall) {
    Write-Host "[3/6] Installing npm dependencies (npm ci)..."
    & npm ci
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE" }
  } else {
    Write-Host "[3/6] Skipping npm ci (-SkipInstall)."
  }

  if (-not $SkipBuild) {
    Write-Host "[4/6] Building shared, backend, and frontend..."
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE" }
  } else {
    Write-Host "[4/6] Skipping build (-SkipBuild)."
  }

  Write-Host "[5/6] Running compiled PostgreSQL migrations and bootstrap seed..."
  & npm run migrate:prod
  if ($LASTEXITCODE -ne 0) { throw "npm run migrate:prod failed with exit code $LASTEXITCODE" }

  if (-not $SkipSeed) {
    & npm run seed:prod
    if ($LASTEXITCODE -ne 0) { throw "npm run seed:prod failed with exit code $LASTEXITCODE" }
  }

  if ($PruneDev) {
    Write-Host "  Pruning devDependencies (npm prune --omit=dev)..."
    & npm prune --omit=dev
    if ($LASTEXITCODE -ne 0) { throw "npm prune --omit=dev failed with exit code $LASTEXITCODE" }
  }
} finally {
  Pop-Location
}

$svcAccountObj = Get-LocalUser -Name $ServiceAccount -ErrorAction SilentlyContinue
if ($svcAccountObj) {
  icacls $envPath /inheritance:r /grant:r "Administrators:(F)" "SYSTEM:(F)" "${ServiceAccount}:(R)" | Out-Null
}

if (-not $wasInstalled) {
  Write-Host "[6/6] Build and migrations complete."
  Write-Host "  Windows Service '$ServiceName' is not registered yet."
  Write-Host "  Next: run '.\deploy\windows\01-provision-service-account-and-ntfs.ps1' and '.\deploy\windows\02-install-windows-service.ps1'."
  exit 0
}

Write-Host "[6/6] Starting Windows Service '$ServiceName' and verifying health..."
Start-Service -Name $ServiceName
$svc.WaitForStatus("Running", [TimeSpan]::FromSeconds(20))

if ($HealthPort -le 0) {
  $parsedPort = 0
  if ($envMap.ContainsKey("PORT") -and [int]::TryParse($envMap["PORT"], [ref]$parsedPort)) {
    $HealthPort = $parsedPort
  } else {
    $HealthPort = 3000
  }
}

$healthUrl = "http://127.0.0.1:${HealthPort}/api/v1/health"
$healthy = $false
for ($i = 0; $i -lt 15; $i++) {
  Start-Sleep -Seconds 1
  try {
    $resp = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 3
    Write-Host "  Health check ($healthUrl): status=$($resp.status), db=$($resp.checks.database), repo=$($resp.checks.repository)"
    $healthy = $true
    break
  } catch {
    # Service may still be binding or listening on a custom deploy_app_port from DB settings
  }
}

if (-not $healthy) {
  Write-Warning "Service is Running, but $healthUrl did not respond within 15s. If deploy_app_port was changed in Admin Settings, check logs in '$AppRoot\logs\' or pass -HealthPort."
}
