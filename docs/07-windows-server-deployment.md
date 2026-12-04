# BursaBrowser — Windows Server Production Deployment Guide

## 1. Prerequisites & Software Installation

### 1.1 Node.js 22 LTS
1. Download and install **Node.js 22 LTS (x64)** from nodejs.org (`C:\Program Files\nodejs\`).
2. Verify in an elevated PowerShell prompt:
   ```powershell
   node -v   # v22.x.x LTS
   npm -v
   ```

### 1.2 PostgreSQL 16/17 (Windows Server)
1. Install **PostgreSQL 16** (or 17) listening strictly on `127.0.0.1:5432` (configured in `postgresql.conf`: `listen_addresses = '127.0.0.1'`).
2. Create the migration owner role and target database (`psql -U postgres`):
   ```sql
   CREATE ROLE bursa_migrator WITH LOGIN PASSWORD 'STRONG_MIGRATOR_PASSWORD' CREATEROLE;
   CREATE DATABASE bursabrowser OWNER bursa_migrator;
   ```
   *(Note: `CREATEROLE` allows `001_init_schemas_and_roles.sql` to provision `bursa_app`, `bursa_audit_writer`, and `bursa_audit_reader` automatically.)*

---

## 2. Application Installation & Configuration

1. Deploy source/release to `C:\BursaBrowser\`.
2. Create `C:\BursaBrowser\.env` from `.env.example` with production secrets:
   ```ini
   NODE_ENV=production
   HOST=127.0.0.1
   PORT=3000
   TRUST_PROXY=true
   COOKIE_SECURE=true

   REPO_ROOT=C:\Ftp Services
   FILE_SETTLE_MS=2000
   IGNORED_FILE_PATTERNS=*.tmp,*.part,*.partial,~$*,*.crdownload,*.lock

   PG_HOST=127.0.0.1
   PG_PORT=5432
   PG_DATABASE=bursabrowser
   PG_SSL=false

   PG_MIGRATOR_USER=bursa_migrator
   PG_MIGRATOR_PASSWORD=<STRONG_MIGRATOR_PASSWORD>
   PG_APP_USER=bursa_app
   PG_APP_PASSWORD=<STRONG_APP_PASSWORD>
   PG_AUDIT_WRITER_USER=bursa_audit_writer
   PG_AUDIT_WRITER_PASSWORD=<STRONG_AUDIT_WRITER_PASSWORD>
   PG_AUDIT_READER_USER=bursa_audit_reader
   PG_AUDIT_READER_PASSWORD=<STRONG_AUDIT_READER_PASSWORD>

   BOOTSTRAP_SUPERADMIN_USERNAME=superadmin
   BOOTSTRAP_SUPERADMIN_EMAIL=superadmin@yourcompany.com
   BOOTSTRAP_SUPERADMIN_PASSWORD=<STRONG_INITIAL_PASSWORD>
   ```
   Restrict `.env` ACLs to `Administrators`, `SYSTEM`, and `svc_bursabrowser` (Read only).

3. Install dependencies, build, migrate, and seed:
   ```powershell
   cd C:\BursaBrowser
   npm ci --omit=dev
   npm run build
   npm run migrate
   npm run seed
   ```
   *(After initial login, rotate the bootstrap `superadmin` password immediately and clear `BOOTSTRAP_SUPERADMIN_PASSWORD` from `.env`.)*

---

## 3. Dedicated Service Account & Read-Only NTFS ACLs

Never run BursaBrowser as `LocalSystem` or `Administrator`. Run the provisioning script as Administrator:

```powershell
$pw = Read-Host "Enter service account password" -AsSecureString
.\deploy\windows\01-provision-service-account-and-ntfs.ps1 -ServicePassword $pw
```

Verify that `svc_bursabrowser` has **only** `RX` (Read & Execute) and explicit Deny on `W,D,DC` for `C:\Ftp Services\`:
```powershell
icacls "C:\Ftp Services"
```
`FileMaker.exe` and `PriceDownloader.exe` continue running under their existing accounts without any change or interference.

---

## 4. Windows Service Auto-Start Setup

Install **NSSM** (Non-Sucking Service Manager) and register the `BursaBrowser` Windows Service:

```powershell
.\deploy\windows\02-install-windows-service.ps1 `
  -NssmPath "C:\Tools\nssm\nssm.exe" `
  -ServicePasswordPlain "<SAME_SERVICE_PASSWORD>"
```

This configures:
- **Startup type:** `SERVICE_AUTO_START` (automatic start on Windows Server reboot)
- **Log rotation:** `C:\BursaBrowser\logs\bursabrowser-stdout.log` & `stderr.log` rotated online every 10 MB
- **Crash recovery:** Automatic restart after 5 seconds

---

## 5. HTTPS Reverse Proxy & Firewall

1. **Option A — Caddy 2 (Recommended):**
   - Copy `deploy\windows\Caddyfile` to `C:\Caddy\Caddyfile`, replace `files.example.com` (and internal PKI cert if offline), and run Caddy as a Windows Service.
2. **Option B — IIS + ARR:**
   - Install URL Rewrite + Application Request Routing (ARR), enable Proxy in ARR, set **Response Buffer Threshold = 0** (critical for streaming & HTTP Range downloads), and place `deploy\windows\iis-web.config` in the IIS site root.
3. **Firewall Hardening:**
   ```powershell
   .\deploy\windows\03-configure-firewall.ps1
   ```
   Allows inbound TCP `443` and blocks external access to TCP `3000` (Node.js) and TCP `5432` (PostgreSQL).

---

## 6. Health Check & Operational Monitoring

- **Health Endpoint:** `GET https://<host>/api/v1/health`
  - Returns `200 OK` (`{"status":"healthy","checks":{"database":"up","repository":"readable"}}`) when PostgreSQL and `C:\Ftp Services` are healthy.
  - Returns `200 OK` (`status: "degraded"`) if `C:\Ftp Services` becomes unreadable, or `503 Service Unavailable` if PostgreSQL is unreachable.
- **Operational Logs:**
  - Service stdout/stderr logs: `C:\BursaBrowser\logs\` (Fastify structured JSON logs with automatic redaction of cookies, passwords, and CSRF tokens).
  - Security, auth, download, file activity, and hash-chained admin audit logs: stored in PostgreSQL `audit.*` schema, viewable and exportable via Admin Portal -> **Logs & Audit Trail**.

---

## 7. Application Update Procedure

1. Run a pre-upgrade backup (`.\deploy\windows\backup-bursabrowser.ps1`).
2. Pull/stage new release artifacts into `C:\BursaBrowser\`.
3. Stop service: `Stop-Service BursaBrowser`
4. Install deps, rebuild, and apply forward-only migrations:
   ```powershell
   cd C:\BursaBrowser
   npm ci --omit=dev
   npm run build
   npm run migrate
   ```
5. Start service: `Start-Service BursaBrowser`
6. Verify `GET https://<host>/api/v1/health` returns `"status": "healthy"`.
