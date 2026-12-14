<#
.SYNOPSIS
  Creates a dedicated least-privilege Windows service account (svc_bursabrowser)
  and configures strictly READ-ONLY NTFS permissions on C:\Ftp Services\.

.DESCRIPTION
  Run as Administrator on Windows Server.
  - Creates local user svc_bursabrowser (cannot interactively log in, password never expires).
  - Grants SeServiceLogonRight so Windows Service Control Manager can run BursaBrowser under it.
  - Grants ReadAndExecute (RX) ONLY on C:\Ftp Services\ (never Write, Modify, or Delete).
  - Grants ReadAndExecute on C:\BursaBrowser\ and Modify on C:\BursaBrowser\logs\.
#>
[CmdletBinding()]
param(
  [string]$ServiceAccount = "svc_bursabrowser",
  [Parameter(Mandatory = $true)]
  [SecureString]$ServicePassword,
  [string]$RepoRoot = "C:\Ftp Services",
  [string]$AppRoot = "C:\BursaBrowser"
)

$ErrorActionPreference = "Stop"

Write-Host "[1/4] Provisioning local service account '$ServiceAccount'..."
$existing = Get-LocalUser -Name $ServiceAccount -ErrorAction SilentlyContinue
if (-not $existing) {
  New-LocalUser -Name $ServiceAccount `
    -Password $ServicePassword `
    -FullName "BursaBrowser Service Account" `
    -Description "BursaBrowser read-only service account" `
    -PasswordNeverExpires `
    -UserMayNotChangePassword | Out-Null
  Write-Host "  Created user $ServiceAccount."
} else {
  Set-LocalUser -Name $ServiceAccount -Password $ServicePassword -PasswordNeverExpires $true
  Write-Host "  Updated password for existing user $ServiceAccount."
}

Write-Host "[2/4] Granting SeServiceLogonRight (Log on as a service)..."
$tempInf = Join-Path $env:TEMP "bursa_secpol.inf"
$tempDb = Join-Path $env:TEMP "bursa_secpol.sdb"
secedit /export /cfg $tempInf /quiet
$sid = (New-Object System.Security.Principal.NTAccount($ServiceAccount)).Translate([System.Security.Principal.SecurityIdentifier]).Value
$infContent = Get-Content $tempInf
$updated = $false
$newContent = foreach ($line in $infContent) {
  if ($line -match "^SeServiceLogonRight\s*=\s*(.*)$") {
    $updated = $true
    $existingVal = $matches[1].Trim()
    if (-not $existingVal) {
      "SeServiceLogonRight = *$sid"
    } elseif ($existingVal -notmatch [regex]::Escape($sid)) {
      "$line,*$sid"
    } else {
      $line
    }
  } else {
    $line
  }
}
if (-not $updated) {
  $newContent += "SeServiceLogonRight = *$sid"
}
Set-Content -Path $tempInf -Value $newContent -Encoding Unicode
secedit /configure /db $tempDb /cfg $tempInf /areas USER_RIGHTS /quiet
Remove-Item -Force $tempInf, $tempDb -ErrorAction SilentlyContinue

Write-Host "[3/4] Configuring strictly READ-ONLY NTFS ACL on '$RepoRoot'..."
if (-not (Test-Path $RepoRoot)) {
  throw "Repository root '$RepoRoot' does not exist."
}
# Grant Read & Execute only (inherited to subfolders & files) — NO Write/Modify/Delete
icacls $RepoRoot /grant "${ServiceAccount}:(OI)(CI)(RX)" /T | Out-Null
# Explicitly deny Write/Delete/AppendData to guarantee FileMaker.exe / PriceDownloader.exe files are untouchable
icacls $RepoRoot /deny "${ServiceAccount}:(OI)(CI)(W,D,DC)" | Out-Null

Write-Host "[4/4] Configuring application & operational log directory ACLs on '$AppRoot'..."
if (-not (Test-Path -LiteralPath $AppRoot)) {
  throw "Application root '$AppRoot' does not exist."
}
$logDir = Join-Path $AppRoot "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
icacls $AppRoot /grant "${ServiceAccount}:(OI)(CI)(RX)" | Out-Null
icacls $logDir /grant "${ServiceAccount}:(OI)(CI)(M)" | Out-Null

$envFile = Join-Path $AppRoot ".env"
if (Test-Path -LiteralPath $envFile) {
  Write-Host "  Restricting '$envFile' ACLs to Administrators, SYSTEM, and '$ServiceAccount' (Read-only)..."
  icacls $envFile /inheritance:r /grant:r "Administrators:(F)" "SYSTEM:(F)" "${ServiceAccount}:(R)" | Out-Null
}

Write-Host "Provisioning complete. Verify effective permissions with: icacls `"$RepoRoot`""
