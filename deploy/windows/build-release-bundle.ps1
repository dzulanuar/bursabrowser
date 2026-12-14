<#
.SYNOPSIS
  Creates a clean, Docker-free Windows Server deployment ZIP bundle (and SHA-256 checksum).

.DESCRIPTION
  Packages compiled artifacts (shared/dist, backend/dist, frontend/dist), migrations,
  PowerShell deployment scripts, IIS/Caddy configs, and documentation into
  dist\BursaBrowser-windows-deploy-<timestamp>.zip.
  Excludes local secrets (.env), .git, Docker files, logs, test artifacts, and node_modules
  (unless -IncludeNodeModules is passed for air-gapped servers without npm registry access).
#>
[CmdletBinding()]
param(
  [string]$RepoRoot = "",
  [string]$OutputDir = "",
  [switch]$SkipBuild,
  [switch]$IncludeNodeModules
)

$ErrorActionPreference = "Stop"

if (-not $RepoRoot) {
  $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
}
if (-not $OutputDir) {
  $OutputDir = Join-Path $RepoRoot "dist"
}

if (-not $SkipBuild) {
  Write-Host "[1/4] Building shared, backend, and frontend..."
  Push-Location -LiteralPath $RepoRoot
  try {
    & npm run build
    if ($LASTEXITCODE -ne 0) {
      throw "npm run build failed with exit code $LASTEXITCODE"
    }
  } finally {
    Pop-Location
  }
} else {
  Write-Host "[1/4] Skipping build (-SkipBuild)."
}

$requiredArtifacts = @(
  (Join-Path $RepoRoot "shared\dist\index.js"),
  (Join-Path $RepoRoot "backend\dist\server.js"),
  (Join-Path $RepoRoot "backend\dist\db\migrate.js"),
  (Join-Path $RepoRoot "backend\dist\db\seed.js"),
  (Join-Path $RepoRoot "frontend\dist\index.html"),
  (Join-Path $RepoRoot ".env.production.example")
)
foreach ($artifact in $requiredArtifacts) {
  if (-not (Test-Path -LiteralPath $artifact)) {
    throw "Required deployment artifact missing: '$artifact'. Run without -SkipBuild first."
  }
}

New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
$stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMdd-HHmmssZ")
$stageDir = Join-Path $env:TEMP "BursaBrowser-stage-$stamp"
$zipName = "BursaBrowser-windows-deploy-$stamp.zip"
$zipPath = Join-Path $OutputDir $zipName
$shaPath = "$zipPath.sha256"

if (Test-Path -LiteralPath $stageDir) {
  Remove-Item -Recurse -Force $stageDir
}
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null

try {
  Write-Host "[2/4] Staging clean Windows Server deployment tree..."
  $excludeDirs = @(".git", "docker", "logs", "tmp", ".test-repo", "coverage", ".vite", ".vscode", ".idea", "dist")
  $excludeFiles = @(".env", ".env.local", ".env.example", "docker-compose.yml", ".DS_Store", "Thumbs.db", "*.log")

  if (-not $IncludeNodeModules) {
    $excludeDirs += "node_modules"
  }

  # Copy top-level files first
  $topFiles = @("package.json", "package-lock.json", "tsconfig.base.json", ".env.production.example", "README.md", "PROGRESS.md")
  foreach ($f in $topFiles) {
    $srcFile = Join-Path $RepoRoot $f
    if (Test-Path -LiteralPath $srcFile) {
      Copy-Item -LiteralPath $srcFile -Destination (Join-Path $stageDir $f) -Force
    }
  }

  # Copy required directories cleanly via robocopy (keeping dist/ inside shared, backend, frontend)
  $copyDirs = @("shared", "backend", "frontend", "deploy", "docs")
  if ($IncludeNodeModules) {
    $copyDirs += "node_modules"
  }

  foreach ($dir in $copyDirs) {
    $srcDir = Join-Path $RepoRoot $dir
    if (-not (Test-Path -LiteralPath $srcDir)) { continue }
    $dstDir = Join-Path $stageDir $dir

    $dirExclusions = @(".git", "logs", "tmp", ".test-repo", "coverage", ".vite")
    if (-not $IncludeNodeModules) {
      $dirExclusions += "node_modules"
    }

    $roboArgs = @(
      $srcDir, $dstDir, "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/NC", "/NS"
    )
    $roboArgs += "/XD"
    $roboArgs += $dirExclusions
    $roboArgs += "/XF"
    $roboArgs += $excludeFiles

    & robocopy @roboArgs | Out-Null
    # Robocopy exit codes 0-7 indicate success; >= 8 indicates failure
    if ($LASTEXITCODE -ge 8) {
      throw "robocopy failed for '$dir' with exit code $LASTEXITCODE"
    }
  }

  # Ensure no test files or .env accidentally slipped in
  Get-ChildItem -Path $stageDir -Filter ".env" -Recurse -Force -ErrorAction SilentlyContinue | Remove-Item -Force

  Write-Host "[3/4] Creating deployment archive '$zipPath'..."
  if (Test-Path -LiteralPath $zipPath) {
    Remove-Item -Force $zipPath
  }
  Compress-Archive -Path (Join-Path $stageDir "*") -DestinationPath $zipPath -CompressionLevel Optimal

  Write-Host "[4/4] Writing SHA-256 checksum..."
  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $zipPath).Hash
  Set-Content -LiteralPath $shaPath -Value "$hash  $zipName" -Encoding UTF8

  $sizeMb = [math]::Round((Get-Item -LiteralPath $zipPath).Length / 1MB, 2)
  Write-Host "Bundle created successfully:"
  Write-Host "  Archive : $zipPath ($sizeMb MB)"
  Write-Host "  Checksum: $shaPath ($hash)"
} finally {
  if (Test-Path -LiteralPath $stageDir) {
    Remove-Item -Recurse -Force $stageDir -ErrorAction SilentlyContinue
  }
}
