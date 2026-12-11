<#
.SYNOPSIS
  Initializes native Windows Server PostgreSQL 16/17 for BursaBrowser (without Docker).

.DESCRIPTION
  Run as Administrator on Windows Server after installing PostgreSQL and creating C:\BursaBrowser\.env.
  - Verifies the local PostgreSQL Windows Service is running.
  - Creates or updates the 'bursa_migrator' role with CREATEROLE privilege.
  - Creates the 'bursabrowser' database owned by 'bursa_migrator' (if missing).
  - Checks postgresql.conf listen_addresses and verifies connectivity as bursa_migrator.
#>
[CmdletBinding()]
param(
  [string]$AppRoot = "C:\BursaBrowser",
  [string]$EnvFile = "",
  [string]$PgBinDir = "",
  [string]$PgHost = "",
  [int]$PgPort = 0,
  [string]$PgDatabase = "",
  [string]$PgSuperUser = "postgres",
  [SecureString]$PgSuperPassword,
  [string]$MigratorUser = "",
  [SecureString]$MigratorPassword,
  [switch]$AllowDevPassword
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "_common.ps1")

if (-not $EnvFile) {
  $candidateEnv = Join-Path $AppRoot ".env"
  if (Test-Path -LiteralPath $candidateEnv) {
    $EnvFile = $candidateEnv
  }
}
$envMap = if ($EnvFile) { Read-DotEnvFile -Path $EnvFile } else { @{} }

if (-not $PgHost) { $PgHost = if ($envMap.ContainsKey("PG_HOST") -and $envMap["PG_HOST"]) { $envMap["PG_HOST"] } else { "127.0.0.1" } }
if ($PgPort -le 0) {
  $parsedPort = 0
  if ($envMap.ContainsKey("PG_PORT") -and [int]::TryParse($envMap["PG_PORT"], [ref]$parsedPort)) {
    $PgPort = $parsedPort
  } else {
    $PgPort = 5432
  }
}
if (-not $PgDatabase) { $PgDatabase = if ($envMap.ContainsKey("PG_DATABASE") -and $envMap["PG_DATABASE"]) { $envMap["PG_DATABASE"] } else { "bursabrowser" } }
if (-not $MigratorUser) { $MigratorUser = if ($envMap.ContainsKey("PG_MIGRATOR_USER") -and $envMap["PG_MIGRATOR_USER"]) { $envMap["PG_MIGRATOR_USER"] } else { "bursa_migrator" } }

$migratorPlain = ""
if ($MigratorPassword) {
  $migratorPlain = ConvertFrom-SecureStringToPlainText -Secure $MigratorPassword
} elseif ($envMap.ContainsKey("PG_MIGRATOR_PASSWORD") -and $envMap["PG_MIGRATOR_PASSWORD"]) {
  $migratorPlain = $envMap["PG_MIGRATOR_PASSWORD"]
} else {
  $sec = Read-Host "Enter password for PostgreSQL role '$MigratorUser'" -AsSecureString
  $migratorPlain = ConvertFrom-SecureStringToPlainText -Secure $sec
}

if (-not $migratorPlain) {
  throw "Migrator password cannot be empty."
}
if (-not $AllowDevPassword -and ($migratorPlain -like "*CHANGE_ME*" -or $migratorPlain -eq "bursa_migrator_dev_pw_change_me")) {
  throw "Refusing to initialize PostgreSQL with a placeholder or default dev password. Set a strong PG_MIGRATOR_PASSWORD in .env or pass -AllowDevPassword for staging."
}

$superPlain = ""
if ($PgSuperPassword) {
  $superPlain = ConvertFrom-SecureStringToPlainText -Secure $PgSuperPassword
} elseif ($env:PGPASSWORD) {
  $superPlain = $env:PGPASSWORD
} else {
  $secSuper = Read-Host "Enter PostgreSQL superuser password for '$PgSuperUser'" -AsSecureString
  $superPlain = ConvertFrom-SecureStringToPlainText -Secure $secSuper
}

$resolvedPgBin = Resolve-PgBinDir -PgBinDir $PgBinDir -RequiredTool "psql.exe"
$psql = Join-Path $resolvedPgBin "psql.exe"

Write-Host "[1/4] Checking local PostgreSQL Windows service..."
$pgService = Find-PostgresServiceName
if ($pgService) {
  $svcObj = Get-Service -Name $pgService
  if ($svcObj.Status -ne "Running") {
    Write-Host "  Starting service '$pgService'..."
    Start-Service -Name $pgService
  }
  Write-Host "  Service '$pgService' is running."
} else {
  Write-Warning "No 'postgresql*' Windows service detected. Proceeding to connect to ${PgHost}:${PgPort}."
}

function Escape-PgIdent([string]$name) {
  return '"' + $name.Replace('"', '""') + '"'
}
function Escape-PgLiteral([string]$val) {
  return "'" + $val.Replace("'", "''") + "'"
}

$roleIdent = Escape-PgIdent $MigratorUser
$roleLit = Escape-PgLiteral $MigratorUser
$pwLit = Escape-PgLiteral $migratorPlain
$dbIdent = Escape-PgIdent $PgDatabase
$dbLit = Escape-PgLiteral $PgDatabase

Write-Host "[2/4] Provisioning PostgreSQL role '$MigratorUser'..."
Invoke-WithPgPassword -Password $superPlain -ScriptBlock {
  $roleExists = (& $psql -h $PgHost -p $PgPort -U $PgSuperUser -d postgres -t -A -c "SELECT 1 FROM pg_roles WHERE rolname = $roleLit;" | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to query pg_roles (exit code $LASTEXITCODE)."
  }
  if ($roleExists -ne "1") {
    "CREATE ROLE $roleIdent WITH LOGIN PASSWORD $pwLit CREATEROLE;" | & $psql -h $PgHost -p $PgPort -U $PgSuperUser -d postgres -v ON_ERROR_STOP=1 -f - | Out-Null
  } else {
    "ALTER ROLE $roleIdent WITH LOGIN PASSWORD $pwLit CREATEROLE;" | & $psql -h $PgHost -p $PgPort -U $PgSuperUser -d postgres -v ON_ERROR_STOP=1 -f - | Out-Null
  }
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to create or update PostgreSQL role '$MigratorUser' (exit code $LASTEXITCODE)."
  }

  Write-Host "[3/4] Ensuring database '$PgDatabase' exists with owner '$MigratorUser'..."
  $exists = (& $psql -h $PgHost -p $PgPort -U $PgSuperUser -d postgres -t -A -c "SELECT 1 FROM pg_database WHERE datname = $dbLit;" | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to query pg_database (exit code $LASTEXITCODE)."
  }
  if ($exists -ne "1") {
    & $psql -h $PgHost -p $PgPort -U $PgSuperUser -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE $dbIdent OWNER $roleIdent;" | Out-Null
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to create database '$PgDatabase' (exit code $LASTEXITCODE)."
    }
    Write-Host "  Created database '$PgDatabase'."
  } else {
    & $psql -h $PgHost -p $PgPort -U $PgSuperUser -d postgres -v ON_ERROR_STOP=1 -c "ALTER DATABASE $dbIdent OWNER TO $roleIdent;" | Out-Null
    Write-Host "  Database '$PgDatabase' already exists (verified owner '$MigratorUser')."
  }

  $listen = (& $psql -h $PgHost -p $PgPort -U $PgSuperUser -d postgres -t -A -c "SHOW listen_addresses;" | Out-String).Trim()
  if ($listen -and $listen -ne "127.0.0.1" -and $listen -ne "localhost") {
    Write-Warning "PostgreSQL listen_addresses is currently '$listen'. For single-server Windows deployment, set listen_addresses = '127.0.0.1' in postgresql.conf and restart PostgreSQL."
  }
}

Write-Host "[4/4] Verifying connection as '$MigratorUser' to '$PgDatabase'..."
Invoke-WithPgPassword -Password $migratorPlain -ScriptBlock {
  $check = (& $psql -h $PgHost -p $PgPort -U $MigratorUser -d $PgDatabase -t -A -c "SELECT current_user || '@' || current_database();" | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) {
    throw "Verification connection as '$MigratorUser' failed (exit code $LASTEXITCODE)."
  }
  Write-Host "  Verified connection: $check"
}

Write-Host "PostgreSQL initialization complete. Next: run '.\deploy\windows\04-deploy-or-update.ps1'."
