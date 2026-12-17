# BursaBrowser — Windows Server Production Deployment Guide (No Docker)

BursaBrowser runs **natively on Windows Server** (Node.js + Windows Service via NSSM + native PostgreSQL 16/17 + Caddy or IIS ARR). Docker is used **only** for local developer workstations and is **not** required or used on Windows Server.

---

## 1. Prerequisites & Software Installation

### 1.1 Node.js 22 LTS & Git
1. Download and install **Node.js 22 LTS (x64)** from nodejs.org (`C:\Program Files\nodejs\`).
2. Install **Git for Windows** (if deploying directly via `git clone` / `git pull`).
3. Verify in an elevated PowerShell prompt:
   ```powershell
   node -v   # v22.x.x LTS (>= v20.11.0 required)
   npm -v
   ```

### 1.2 Native PostgreSQL 16/17 (Windows Server)
1. Install **PostgreSQL 16** (or **17**) for Windows Server via the official EDB Windows installer.
2. Ensure PostgreSQL listens strictly on loopback in `postgresql.conf`:
   ```ini
   listen_addresses = '127.0.0.1'
   port = 5432
   ```
   Restart the `postgresql-x64-16` (or `17`) Windows Service if you modified `postgresql.conf`.

---

## 2. Deploy Application Files & Configure `.env`

1. **Option A — Via Git:**
   ```powershell
   git clone <REPO_URL> C:\BursaBrowser
   cd C:\BursaBrowser
   ```
   **Option B — Via Release Bundle ZIP (no Git required on server):**
   Generate a clean deployment archive on your build workstation:
   ```powershell
   .\deploy\windows\build-release-bundle.ps1
   # Pass -IncludeNodeModules if the Windows Server has no internet/npm access
   ```
   Copy the generated `dist\BursaBrowser-windows-deploy-*.zip` to the Windows Server and extract it to `C:\BursaBrowser\`:
   ```powershell
   Expand-Archive -Path .\BursaBrowser-windows-deploy-*.zip -DestinationPath C:\BursaBrowser -Force
   cd C:\BursaBrowser
   ```
2. Create `C:\BursaBrowser\.env` from `.env.production.example` and replace every `<CHANGE_ME_...>` placeholder with strong, unique secrets:
   ```powershell
   Copy-Item .env.production.example .env
   notepad .env
   ```
   Key production settings in `.env`:
   - `NODE_ENV=production`
   - `HOST=127.0.0.1`, `PORT=3000`
   - `TRUST_PROXY=true` (when behind Caddy or IIS ARR on localhost)
   - `COOKIE_SECURE=true` (requires HTTPS via Caddy/IIS; set `false` **only** during temporary plain-HTTP LAN testing before TLS is enabled)
   - `REPO_ROOT=C:\Ftp Services` (or configure dynamically in Admin Portal -> System Settings)

---

## 3. Initialize Native PostgreSQL Database

Run the automated PostgreSQL initialization script as Administrator (auto-detects PostgreSQL 16/17 `psql.exe`, reads `PG_MIGRATOR_PASSWORD` and `PG_DATABASE` from `.env`, creates/updates `bursa_migrator` with `CREATEROLE`, and creates the `bursabrowser` database):

```powershell
cd C:\BursaBrowser
.\deploy\windows\00-init-postgres.ps1
```

*(Migration `001_init_schemas_and_roles.sql` will automatically provision `bursa_app`, `bursa_audit_writer`, and `bursa_audit_reader` using the passwords in `.env`.)*

---

## 4. Build, Migrate & Seed (No `tsx` / No Docker)

Run the deployment script to install dependencies, compile `shared`, `backend`, and `frontend/dist`, run compiled migrations (`npm run migrate:prod`), and seed the bootstrap `super_admin` (`npm run seed:prod`):

```powershell
.\deploy\windows\04-deploy-or-update.ps1
```

*(Optional: pass `-PruneDev` to remove `devDependencies` after compilation; runtime execution via `node backend/dist/server.js`, `migrate:prod`, and `seed:prod` requires only production dependencies.)*

> **Important:** After initial login as `superadmin`, rotate the bootstrap password immediately and clear `BOOTSTRAP_SUPERADMIN_PASSWORD` from `.env`.

---

## 5. Dedicated Service Account & Read-Only NTFS ACLs

Never run BursaBrowser as `LocalSystem` or `Administrator`. Run the provisioning script as Administrator:

```powershell
$pw = Read-Host "Enter service account password" -AsSecureString
.\deploy\windows\01-provision-service-account-and-ntfs.ps1 -ServicePassword $pw
```

This script:
- Creates local user `svc_bursabrowser` and grants `SeServiceLogonRight`.
- Grants strictly **Read & Execute (`RX`)** and explicit **Deny (`W,D,DC`)** on `C:\Ftp Services\`.
- Grants `RX` on `C:\BursaBrowser\`, `Modify` on `C:\BursaBrowser\logs\`, and locks down `C:\BursaBrowser\.env` to `Administrators`, `SYSTEM`, and `svc_bursabrowser` (Read-only).

Verify NTFS permissions on the repository:
```powershell
icacls "C:\Ftp Services"
```
`FileMaker.exe` and `PriceDownloader.exe` continue running under their existing accounts without any change or interference.

---

## 6. Windows Service Auto-Start Setup

Install **NSSM** (Non-Sucking Service Manager, e.g. `C:\Tools\nssm\nssm.exe`) and register the `BursaBrowser` Windows Service:

```powershell
.\deploy\windows\02-install-windows-service.ps1 `
  -NssmPath "C:\Tools\nssm\nssm.exe" `
  -ServicePassword $pw
```
*(If `-ServicePassword` / `$pw` is omitted — for example in a new PowerShell session — the script prompts securely for the `svc_bursabrowser` password.)*

This configures:
- **Startup type:** `SERVICE_AUTO_START` (automatic start on Windows Server reboot)
- **Dependency:** Automatically waits for the local `postgresql-x64-*` Windows Service on boot
- **Log rotation:** `C:\BursaBrowser\logs\bursabrowser-stdout.log` & `stderr.log` rotated online every 10 MB
- **Crash recovery:** Automatic restart after 5 seconds

---

## 7. HTTPS Reverse Proxy & Firewall

1. **Option A — Caddy 2 (Recommended):**
   - Copy `deploy\windows\Caddyfile` to `C:\Caddy\Caddyfile`, replace `files.example.com` (and uncomment `tls` with your internal PKI cert/key paths if offline/intranet).
   - Register Caddy as an auto-start Windows Service via NSSM (`nssm install Caddy "C:\Caddy\caddy.exe" run --config "C:\Caddy\Caddyfile"`).
2. **Option B — IIS + ARR:**
   - Install **IIS (Web Server)**, **URL Rewrite 2.1**, and **Application Request Routing (ARR) 3.0**.
   - Run the automated IIS + ARR configuration script as Administrator (enables ARR proxy, sets `responseBufferLimit = 0` for streaming & HTTP Range downloads, adds `HTTP_X_FORWARDED_PROTO` to `allowedServerVariables` to prevent HTTP `500.50`, and copies `deploy\windows\iis-web.config` to `C:\inetpub\bursabrowser\web.config`):
     ```powershell
     .\deploy\windows\05-configure-iis-arr.ps1 -CreateOrUpdateSite -HostName "files.example.com" -CertThumbprint "<YOUR_TLS_CERT_THUMBPRINT>"
     ```
     *(Omit `-CertThumbprint` to bind your certificate manually in IIS Manager on port `443`, or omit `-CreateOrUpdateSite` to only configure ARR/allowedServerVariables and write `web.config`.)*
3. **Firewall Hardening:**
   ```powershell
   .\deploy\windows\03-configure-firewall.ps1
   # Pass -AllowHttpRedirect if port 80 should accept HTTP->HTTPS redirects
   ```
   Allows inbound TCP `443` and explicitly blocks external access to TCP `3000` (Node.js) and TCP `5432` (PostgreSQL).

---

## 8. Health Check & Operational Monitoring

- **Health Endpoint:** `GET https://<host>/api/v1/health` (or locally `http://127.0.0.1:3000/api/v1/health`)
  - Returns `200 OK` (`{"status":"healthy","checks":{"database":"up","repository":"readable"}}`) when PostgreSQL and `C:\Ftp Services` are healthy.
  - Returns `200 OK` (`status: "degraded"`) if `C:\Ftp Services` becomes unreadable, or `503 Service Unavailable` if PostgreSQL is unreachable.
- **Operational Logs:**
  - Service stdout/stderr logs: `C:\BursaBrowser\logs\` (Fastify structured JSON logs with automatic redaction of cookies, passwords, and CSRF tokens).
  - Security, auth, download, file activity, and hash-chained admin audit logs: stored in PostgreSQL `audit.*` schema, viewable and exportable via Admin Portal -> **Logs & Audit Trail**.

---

## 9. Application Update Procedure (via `git pull`)

1. Run a pre-upgrade backup (`.\deploy\windows\backup-bursabrowser.ps1`).
2. Pull the latest release in `C:\BursaBrowser\`:
   ```powershell
   cd C:\BursaBrowser
   git pull origin main
   ```
3. Run the automated update script (stops `BursaBrowser`, runs `npm ci`, `npm run build`, `npm run migrate:prod`, restarts `BursaBrowser`, and verifies `/api/v1/health`):
   ```powershell
   .\deploy\windows\04-deploy-or-update.ps1 -SkipSeed
   ```
