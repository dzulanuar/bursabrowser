<#
.SYNOPSIS
  Creates protected PostgreSQL backups for BursaBrowser (full DB + standalone immutable audit archive)
  with SHA-256 checksum manifests and configurable retention pruning.

.DESCRIPTION
  Schedule daily via Windows Task Scheduler. Uses PGPASSWORD or .pgpass for non-interactive runs.
  Note: Does NOT back up C:\Ftp Services\ (owned by FileMaker.exe / PriceDownloader.exe).
#>
[CmdletBinding()]
param(
  [string]$PgBinDir = "",
  [string]$PgHost = "127.0.0.1",
  [int]$PgPort = 5432,
  [string]$PgDatabase = "bursabrowser",
  [string]$PgUser = "bursa_migrator",
  [string]$AuditReaderUser = "bursa_audit_reader",
  [string]$BackupRoot = "D:\Backups\BursaBrowser",
  [int]$RetentionDays = 30
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "_common.ps1")

$resolvedPgBin = Resolve-PgBinDir -PgBinDir $PgBinDir -RequiredTool "pg_dump.exe"
$pgDump = Join-Path $resolvedPgBin "pg_dump.exe"

$stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMdd-HHmmssZ")
$targetDir = Join-Path $BackupRoot $stamp
New-Item -ItemType Directory -Force -Path $targetDir | Out-Null

$fullDump = Join-Path $targetDir "bursabrowser-full-$stamp.dump"
$auditDump = Join-Path $targetDir "bursabrowser-audit-$stamp.dump"
$manifestPath = Join-Path $targetDir "SHA256SUMS.txt"

Write-Host "[1/3] Dumping full database '$PgDatabase' -> $fullDump"
& $pgDump -h $PgHost -p $PgPort -U $PgUser -F c -Z 6 -f $fullDump $PgDatabase
if ($LASTEXITCODE -ne 0) { throw "Full pg_dump failed with exit code $LASTEXITCODE" }

Write-Host "[2/3] Dumping independent immutable 'audit' schema -> $auditDump"
& $pgDump -h $PgHost -p $PgPort -U $AuditReaderUser -n audit -F c -Z 6 -f $auditDump $PgDatabase
if ($LASTEXITCODE -ne 0) { throw "Audit schema pg_dump failed with exit code $LASTEXITCODE" }

Write-Host "[3/3] Generating SHA-256 integrity manifest..."
$hashes = @(
  (Get-FileHash -Algorithm SHA256 $fullDump),
  (Get-FileHash -Algorithm SHA256 $auditDump)
) | ForEach-Object { "$($_.Hash)  $(Split-Path -Leaf $_.Path)" }
Set-Content -Path $manifestPath -Value $hashes -Encoding UTF8

# Restrict backup folder ACLs to Administrators & SYSTEM only
icacls $targetDir /inheritance:r /grant:r "Administrators:(OI)(CI)(F)" "SYSTEM:(OI)(CI)(F)" | Out-Null

if ($RetentionDays -gt 0) {
  $cutoff = (Get-Date).AddDays(-$RetentionDays)
  Get-ChildItem -Path $BackupRoot -Directory | Where-Object { $_.CreationTime -lt $cutoff } | ForEach-Object {
    Write-Host "Pruning expired backup folder: $($_.FullName)"
    Remove-Item -Recurse -Force $_.FullName
  }
}

Write-Host "Backup completed successfully at $targetDir"
