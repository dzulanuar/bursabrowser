<#
.SYNOPSIS
  Shared helper functions for BursaBrowser Windows Server deployment and operations scripts.
  Compatible with Windows PowerShell 5.1 and PowerShell 7+.
#>

function Read-DotEnvFile {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path
  )

  $values = @{}
  if (-not (Test-Path -LiteralPath $Path)) {
    return $values
  }

  foreach ($rawLine in Get-Content -LiteralPath $Path -Encoding UTF8) {
    $line = $rawLine.Trim()
    if (-not $line -or $line.StartsWith('#')) {
      continue
    }
    $eqIdx = $line.IndexOf('=')
    if ($eqIdx -lt 1) {
      continue
    }
    $key = $line.Substring(0, $eqIdx).Trim()
    $val = $line.Substring($eqIdx + 1).Trim()
    if (
      ($val.StartsWith('"') -and $val.EndsWith('"') -and $val.Length -ge 2) -or
      ($val.StartsWith("'") -and $val.EndsWith("'") -and $val.Length -ge 2)
    ) {
      $val = $val.Substring(1, $val.Length - 2)
    }
    $values[$key] = $val
  }

  return $values
}

function Resolve-PgBinDir {
  param(
    [string]$PgBinDir = "",
    [string]$RequiredTool = "psql.exe"
  )

  if ($PgBinDir) {
    $candidate = Join-Path $PgBinDir $RequiredTool
    if (Test-Path -LiteralPath $candidate) {
      return $PgBinDir
    }
  }

  $pgRoot = "C:\Program Files\PostgreSQL"
  if (Test-Path -LiteralPath $pgRoot) {
    $versionDirs = Get-ChildItem -LiteralPath $pgRoot -Directory | Sort-Object {
      $num = 0
      if ([int]::TryParse($_.Name, [ref]$num)) { $num } else { 0 }
    } -Descending
    foreach ($dir in $versionDirs) {
      $binDir = Join-Path $dir.FullName "bin"
      if (Test-Path -LiteralPath (Join-Path $binDir $RequiredTool)) {
        return $binDir
      }
    }
  }

  $cmd = Get-Command $RequiredTool -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) {
    return (Split-Path -Parent $cmd.Source)
  }

  throw "Could not locate '$RequiredTool'. Install PostgreSQL 16/17 for Windows or pass -PgBinDir."
}

function Find-PostgresServiceName {
  $services = @(Get-Service -Name "postgresql*" -ErrorAction SilentlyContinue)
  if ($services.Count -eq 0) {
    return $null
  }
  $running = $services | Where-Object { $_.Status -eq 'Running' } | Select-Object -First 1
  if ($running) {
    return $running.Name
  }
  return ($services | Select-Object -First 1).Name
}

function Resolve-ExecutablePath {
  param(
    [string]$PreferredPath = "",
    [Parameter(Mandatory = $true)]
    [string]$CommandName,
    [string[]]$FallbackPaths = @()
  )

  if ($PreferredPath -and (Test-Path -LiteralPath $PreferredPath)) {
    return $PreferredPath
  }

  $cmd = Get-Command $CommandName -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) {
    return $cmd.Source
  }

  foreach ($path in $FallbackPaths) {
    if ($path -and (Test-Path -LiteralPath $path)) {
      return $path
    }
  }

  throw "Could not locate '$CommandName'. Ensure it is installed and on PATH or pass its explicit path."
}

function ConvertFrom-SecureStringToPlainText {
  param(
    [Parameter(Mandatory = $true)]
    [SecureString]$Secure
  )

  $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
  try {
    return [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  } finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

function Invoke-WithPgPassword {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Password,
    [Parameter(Mandatory = $true)]
    [scriptblock]$ScriptBlock
  )

  $hadPgPassword = Test-Path Env:PGPASSWORD
  $prevPgPassword = $env:PGPASSWORD
  try {
    $env:PGPASSWORD = $Password
    & $ScriptBlock
  } finally {
    if ($hadPgPassword) {
      $env:PGPASSWORD = $prevPgPassword
    } else {
      Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    }
  }
}
