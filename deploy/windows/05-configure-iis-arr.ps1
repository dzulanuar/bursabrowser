<#
.SYNOPSIS
  Configures IIS + Application Request Routing (ARR) as the HTTPS reverse proxy for BursaBrowser.

.DESCRIPTION
  Run as Administrator on Windows Server after installing IIS, URL Rewrite 2.1, and ARR 3.0.
  - Verifies W3SVC, URL Rewrite, and ARR modules are installed.
  - Enables ARR Server Proxy and sets responseBufferLimit = 0 (required for streaming & HTTP Range downloads).
  - Enables preserveHostHeader = true and disables reverseRewriteHostInResponseHeaders.
  - Registers HTTP_X_FORWARDED_PROTO in IIS allowedServerVariables (prevents HTTP 500.50 with iis-web.config).
  - Copies deploy\windows\iis-web.config to the IIS site physical path as web.config.
  - Optionally creates/updates the IIS site (-SiteName, -HostName, -HttpsPort, -HttpPort) and binds a TLS cert (-CertThumbprint).
#>
[CmdletBinding()]
param(
  [string]$AppRoot = "C:\BursaBrowser",
  [string]$SiteName = "BursaBrowser",
  [string]$SiteRoot = "C:\inetpub\bursabrowser",
  [string]$HostName = "",
  [int]$HttpsPort = 443,
  [int]$HttpPort = 80,
  [int]$BackendPort = 3000,
  [string]$CertThumbprint = "",
  [switch]$CreateOrUpdateSite,
  [switch]$SkipWebConfigCopy
)

$ErrorActionPreference = "Stop"

$appcmd = Join-Path $env:SystemRoot "System32\inetsrv\appcmd.exe"
if (-not (Test-Path -LiteralPath $appcmd)) {
  throw "IIS appcmd.exe not found at '$appcmd'. Install the IIS Web Server role first."
}

$w3svc = Get-Service -Name "W3SVC" -ErrorAction SilentlyContinue
if (-not $w3svc) {
  throw "W3SVC (IIS) service is not installed."
}
if ($w3svc.Status -ne "Running") {
  Write-Host "Starting W3SVC..."
  Start-Service -Name "W3SVC"
}

Write-Host "[1/5] Checking IIS URL Rewrite and ARR proxy configuration..."
$rewriteSection = & $appcmd list config -section:system.webServer/rewrite/allowedServerVariables 2>&1
if ($LASTEXITCODE -ne 0) {
  throw "IIS URL Rewrite module does not appear to be installed (failed querying rewrite/allowedServerVariables): $rewriteSection"
}

$proxySection = & $appcmd list config -section:system.webServer/proxy 2>&1
if ($LASTEXITCODE -ne 0) {
  throw "IIS Application Request Routing (ARR) does not appear to be installed (failed querying system.webServer/proxy): $proxySection"
}

Write-Host "[2/5] Enabling ARR proxy with streaming (responseBufferLimit=0)..."
& $appcmd set config -section:system.webServer/proxy `
  /enabled:"True" `
  /preserveHostHeader:"True" `
  /reverseRewriteHostInResponseHeaders:"False" `
  /includePortInXForwardedFor:"False" `
  /responseBufferLimit:"0" `
  /commit:apphost | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw "Failed to configure system.webServer/proxy via appcmd (exit code $LASTEXITCODE)."
}

Write-Host "[3/5] Ensuring HTTP_X_FORWARDED_PROTO is in allowedServerVariables..."
$existingVars = (& $appcmd list config -section:system.webServer/rewrite/allowedServerVariables | Out-String)
if ($existingVars -notmatch 'name="HTTP_X_FORWARDED_PROTO"') {
  & $appcmd set config -section:system.webServer/rewrite/allowedServerVariables `
    /+"[name='HTTP_X_FORWARDED_PROTO']" `
    /commit:apphost | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to add HTTP_X_FORWARDED_PROTO to allowedServerVariables (exit code $LASTEXITCODE)."
  }
  Write-Host "  Added HTTP_X_FORWARDED_PROTO to allowedServerVariables."
} else {
  Write-Host "  HTTP_X_FORWARDED_PROTO is already allowed."
}

Write-Host "[4/5] Preparing IIS site directory '$SiteRoot' and web.config..."
New-Item -ItemType Directory -Force -Path $SiteRoot | Out-Null
if (-not $SkipWebConfigCopy) {
  $templateConfig = Join-Path $PSScriptRoot "iis-web.config"
  if (-not (Test-Path -LiteralPath $templateConfig)) {
    throw "Template '$templateConfig' not found."
  }
  $targetConfig = Join-Path $SiteRoot "web.config"
  $configContent = Get-Content -LiteralPath $templateConfig -Raw -Encoding UTF8
  if ($BackendPort -ne 3000) {
    $configContent = $configContent.Replace("http://127.0.0.1:3000/", "http://127.0.0.1:${BackendPort}/")
  }
  Set-Content -LiteralPath $targetConfig -Value $configContent -Encoding UTF8
  Write-Host "  Wrote '$targetConfig' (proxying to http://127.0.0.1:${BackendPort}/)."
}

Write-Host "[5/5] Checking IIS Website '$SiteName'..."
if ($CreateOrUpdateSite) {
  Import-Module WebAdministration -ErrorAction Stop
  $sitePath = "IIS:\Sites\$SiteName"
  if (-not (Test-Path -LiteralPath $sitePath)) {
    if ($HostName) {
      New-Website -Name $SiteName -PhysicalPath $SiteRoot -Port $HttpPort -HostHeader $HostName | Out-Null
    } else {
      New-Website -Name $SiteName -PhysicalPath $SiteRoot -Port $HttpPort | Out-Null
    }
    Write-Host "  Created IIS site '$SiteName' on HTTP port $HttpPort."
  } else {
    Set-ItemProperty -Path $sitePath -Name physicalPath -Value $SiteRoot
    Write-Host "  Updated physicalPath of existing IIS site '$SiteName' to '$SiteRoot'."
  }

  $httpsBinding = Get-WebBinding -Name $SiteName -Protocol "https" -ErrorAction SilentlyContinue
  if (-not $httpsBinding) {
    if ($HostName) {
      New-WebBinding -Name $SiteName -Protocol "https" -Port $HttpsPort -HostHeader $HostName -SslFlags 1 | Out-Null
    } else {
      New-WebBinding -Name $SiteName -Protocol "https" -Port $HttpsPort | Out-Null
    }
    Write-Host "  Added HTTPS binding on port $HttpsPort."
  }

  if ($CertThumbprint) {
    $cleanThumb = ($CertThumbprint -replace '\s+', '').ToUpperInvariant()
    $cert = Get-ChildItem -Path "Cert:\LocalMachine\My\$cleanThumb" -ErrorAction SilentlyContinue
    if (-not $cert) {
      throw "Certificate with thumbprint '$cleanThumb' not found in Cert:\LocalMachine\My."
    }
    $binding = Get-WebBinding -Name $SiteName -Protocol "https" | Select-Object -First 1
    $binding.AddSslCertificate($cleanThumb, "My")
    Write-Host "  Bound TLS certificate '$cleanThumb' to '$SiteName'."
  } else {
    Write-Warning "No -CertThumbprint supplied. Bind your TLS certificate to '$SiteName' on port $HttpsPort in IIS Manager before enabling external traffic."
  }
} else {
  Write-Host "  Skipped IIS site creation (pass -CreateOrUpdateSite to create/update '$SiteName' automatically)."
}

Write-Host "IIS + ARR configuration complete."
