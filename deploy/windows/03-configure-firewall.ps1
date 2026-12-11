<#
.SYNOPSIS
  Configures Windows Defender Firewall rules for BursaBrowser.
  Allows inbound HTTPS (443) to the TLS reverse proxy and blocks external access
  to internal Node.js (3000) and PostgreSQL (5432) ports.
#>
[CmdletBinding()]
param(
  [int]$HttpsPort = 443,
  [int]$HttpPort = 80,
  [switch]$AllowHttpRedirect,
  [int]$InternalAppPort = 3000,
  [int]$PostgresPort = 5432
)

$ErrorActionPreference = "Stop"

Write-Host "Configuring Windows Defender Firewall rules..."

# Remove prior BursaBrowser rules if re-running
Get-NetFirewallRule -DisplayName "BursaBrowser*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule

# Allow inbound HTTPS (443)
New-NetFirewallRule `
  -DisplayName "BursaBrowser - Allow Inbound HTTPS ($HttpsPort)" `
  -Direction Inbound `
  -Action Allow `
  -Protocol TCP `
  -LocalPort $HttpsPort `
  -Profile Domain,Private,Public | Out-Null

if ($AllowHttpRedirect) {
  New-NetFirewallRule `
    -DisplayName "BursaBrowser - Allow Inbound HTTP Redirect ($HttpPort)" `
    -Direction Inbound `
    -Action Allow `
    -Protocol TCP `
    -LocalPort $HttpPort `
    -Profile Domain,Private,Public | Out-Null
}

# Block direct external inbound access to Node.js backend (loopback only)
New-NetFirewallRule `
  -DisplayName "BursaBrowser - Block External Node API ($InternalAppPort)" `
  -Direction Inbound `
  -Action Block `
  -Protocol TCP `
  -LocalPort $InternalAppPort `
  -RemoteAddress Any | Out-Null

# Block direct external inbound access to PostgreSQL (loopback only)
New-NetFirewallRule `
  -DisplayName "BursaBrowser - Block External PostgreSQL ($PostgresPort)" `
  -Direction Inbound `
  -Action Block `
  -Protocol TCP `
  -LocalPort $PostgresPort `
  -RemoteAddress Any | Out-Null

Write-Host "Firewall rules configured successfully."
Get-NetFirewallRule -DisplayName "BursaBrowser*" | Format-Table DisplayName, Direction, Action, Enabled
