<#
.SYNOPSIS
  Restores BursaBrowser PostgreSQL database from a verified backup directory
  and verifies the SHA-256 backup manifest before restore.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$BackupDir,
  [string]$PgBinDir = "",
  [string]$PgHost = "127.0.0.1",
  [int]$PgPort = 5432,
  [string]$PgDatabase = "bursabrowser",
  [string]$PgUser = "bursa_migrator"
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "_common.ps1")

$resolvedPgBin = Resolve-PgBinDir -PgBinDir $PgBinDir -RequiredTool "pg_restore.exe"
$pgRestore = Join-Path $resolvedPgBin "pg_restore.exe"
$psql = Join-Path $resolvedPgBin "psql.exe"
$manifestPath = Join-Path $BackupDir "SHA256SUMS.txt"

if (-not (Test-Path $manifestPath)) {
  throw "Manifest '$manifestPath' not found. Cannot verify backup integrity."
}

Write-Host "[1/4] Verifying SHA-256 checksums in $manifestPath..."
$fullDump = $null
foreach ($line in Get-Content $manifestPath) {
  if ($line -match "^([0-9A-Fa-f]{64})\s+(.+)$") {
    $expectedHash = $matches[1].ToUpperInvariant()
    $fileName = $matches[2].Trim()
    $filePath = Join-Path $BackupDir $fileName
    if (-not (Test-Path $filePath)) { throw "Missing backup file: $filePath" }
    $actualHash = (Get-FileHash -Algorithm SHA256 $filePath).Hash.ToUpperInvariant()
    if ($actualHash -ne $expectedHash) {
      throw "Checksum mismatch on '$fileName'! Expected $expectedHash, got $actualHash."
    }
    if ($fileName -like "*-full-*") { $fullDump = $filePath }
  }
}
if (-not $fullDump) { throw "Full backup archive not listed in manifest." }

Write-Host "[2/4] Stopping BursaBrowser Windows Service (if running)..."
$svc = Get-Service -Name "BursaBrowser" -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -eq "Running") {
  Stop-Service -Name "BursaBrowser" -Force
}

Write-Host "[3/4] Recreating database '$PgDatabase' and restoring from '$fullDump'..."
& $psql -h $PgHost -p $PgPort -U $PgUser -d postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$PgDatabase' AND pid <> pg_backend_pid();" | Out-Null
& $psql -h $PgHost -p $PgPort -U $PgUser -d postgres -c "DROP DATABASE IF EXISTS $PgDatabase;"
& $psql -h $PgHost -p $PgPort -U $PgUser -d postgres -c "CREATE DATABASE $PgDatabase OWNER $PgUser;"
& $pgRestore -h $PgHost -p $PgPort -U $PgUser -d $PgDatabase --no-owner --role=$PgUser $fullDump
if ($LASTEXITCODE -ne 0) { throw "pg_restore failed with exit code $LASTEXITCODE" }

Write-Host "[4/4] Starting BursaBrowser Windows Service..."
if ($svc) {
  Start-Service -Name "BursaBrowser"
}

Write-Host "Restore complete. Log in as Super Admin and run 'Verify Hash Chain' in Audit Trail."
