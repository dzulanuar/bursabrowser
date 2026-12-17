# BursaBrowser

**Secure Client File Distribution, Folder Management & Audit Platform**

BursaBrowser is a self-hosted, enterprise **read-only** file distribution portal built for Windows Server environments where existing applications (`FileMaker.exe` and `PriceDownloader.exe`) write files into `C:\Ftp Services\`.

---

## Core Security & Architectural Principles

1. **Read-Only Repository Access:** BursaBrowser never modifies, deletes, renames, moves, or exclusively locks files under `C:\Ftp Services\`.
2. **Database-Mapped Permissions:** Physical directory names do not grant access; permissions are governed strictly by explicit database assignments and centralized evaluation (`PermissionEvaluationService`).
3. **Hidden Means Inaccessible:** Hidden or disabled folders are completely blocked server-side across directory listings, search, file metadata, downloads, and direct URLs (`404` anti-enumeration).
4. **Root Assignment + Explicit Exclusions (Default-Deny):** Assigning a root folder inherits downward to existing and newly created subfolders while explicit `deny`, `hidden`, `disabled`, and `revoked` rules override inheritance.
5. **Independent Tamper-Evident Audit:** Historical logs live in a separate PostgreSQL `audit` schema with `UPDATE`/`DELETE`/`TRUNCATE` revoked from runtime roles, enforced by immutability triggers and SHA-256 hash chaining.

---

## Documentation

- [System Architecture Document](docs/01-system-architecture.md)
- [Database Entity Relationship Design](docs/02-database-erd.md)
- [Permission Evaluation Design](docs/03-permission-evaluation-design.md)
- [API Endpoint Specification](docs/04-api-specification.md)
- [Security Design Document](docs/05-security-design.md)
- [Development Roadmap](docs/06-development-roadmap.md)
- [Windows Server Deployment Guide (No Docker)](docs/07-windows-server-deployment.md)
- [Backup and Recovery Guide](docs/08-backup-and-recovery.md)
- [Development Progress Tracker](PROGRESS.md)

---

## Local Development Setup (Docker PostgreSQL)

Docker is maintained for **local development and automated testing only**. Production on Windows Server runs natively without Docker.

### Prerequisites
- Node.js 20.11+ (Node.js 22 LTS recommended for Windows Server production)
- Docker Desktop (for local PostgreSQL 16)

### Quick Start

```powershell
# 1. Start PostgreSQL 16 container (creates bursabrowser + bursabrowser_test DBs)
docker compose up -d --wait

# 2. Configure development environment variables
Copy-Item .env.example .env

# 3. Install dependencies
npm install

# 4. Run database migrations (dev + test) and seed bootstrap super_admin
npm run migrate
npm run migrate:test
npm run seed

# 5. Typecheck, build, and run all automated tests (Phases 1-6)
npm run typecheck
npm run build
npm test
```

### Development & Production Commands
- `npm run dev:backend` — Start Fastify API (`http://127.0.0.1:3000`)
- `npm run dev:frontend` — Start React/Vite dev server (`http://127.0.0.1:5173`, proxying `/api`)
- `npm run build` — Build `shared`, `backend`, and `frontend/dist` (served directly by Fastify in production)
- `npm start` — Run compiled production server (`backend/dist/server.js`)
- `npm run migrate` / `npm run migrate:test` — Apply pending PostgreSQL migrations in dev/test (via `tsx`)
- `npm run migrate:prod` / `npm run seed:prod` — Run compiled migrations/seed via `node` (no `tsx` required)
- `npm test` — Run full Vitest automated integration & acceptance suite

---

## Windows Server Production Deployment (No Docker)

Production runs directly on Windows Server using **Node.js 22 LTS**, **native PostgreSQL 16/17**, **NSSM**, and **Caddy 2 / IIS ARR**:

```powershell
# 1. Configure production environment (.env) from .env.production.example
Copy-Item .env.production.example .env

# 2. Initialize native Windows PostgreSQL role & database
.\deploy\windows\00-init-postgres.ps1

# 3. Install deps, compile shared/backend/frontend, run compiled migrations & seed
.\deploy\windows\04-deploy-or-update.ps1

# 4. Create least-privilege svc_bursabrowser account & Read-Only NTFS ACLs
$pw = Read-Host "Enter service account password" -AsSecureString
.\deploy\windows\01-provision-service-account-and-ntfs.ps1 -ServicePassword $pw

# 5. Register & start BursaBrowser Windows Service via NSSM (prompts securely if -ServicePassword is omitted)
.\deploy\windows\02-install-windows-service.ps1 -ServicePassword $pw

# 6. Harden Windows Defender Firewall (HTTPS 443 only)
.\deploy\windows\03-configure-firewall.ps1
```

See [Windows Server Deployment Guide](docs/07-windows-server-deployment.md) for full reverse-proxy, TLS, and `git pull` upgrade instructions.

### Windows Server Deployment Artifacts
- [_common.ps1](deploy/windows/_common.ps1) — Shared PowerShell helpers (`.env` parsing, PostgreSQL version auto-detection)
- [00-init-postgres.ps1](deploy/windows/00-init-postgres.ps1) — Native Windows PostgreSQL `bursa_migrator` role & `bursabrowser` database setup
- [01-provision-service-account-and-ntfs.ps1](deploy/windows/01-provision-service-account-and-ntfs.ps1) — Least-privilege `svc_bursabrowser` account, Read-Only NTFS ACLs on `C:\Ftp Services\`, and `.env` ACL lockdown
- [02-install-windows-service.ps1](deploy/windows/02-install-windows-service.ps1) — Auto-start Windows Service setup via NSSM with PostgreSQL dependency and online log rotation
- [03-configure-firewall.ps1](deploy/windows/03-configure-firewall.ps1) — Windows Defender Firewall rules (HTTPS `443` only)
- [04-deploy-or-update.ps1](deploy/windows/04-deploy-or-update.ps1) — Zero-Docker build, compiled migration/seed, service restart, and `/api/v1/health` verification
- [05-configure-iis-arr.ps1](deploy/windows/05-configure-iis-arr.ps1) — Automated IIS + ARR proxy, `responseBufferLimit=0`, `HTTP_X_FORWARDED_PROTO` allowed server variable, and `web.config` setup
- [build-release-bundle.ps1](deploy/windows/build-release-bundle.ps1) — Packages a clean Docker-free Windows Server deployment ZIP bundle (`dist/`)
- [Caddyfile](deploy/windows/Caddyfile) & [iis-web.config](deploy/windows/iis-web.config) — TLS reverse proxy configurations for streaming & HTTP Range downloads
- [backup-bursabrowser.ps1](deploy/windows/backup-bursabrowser.ps1) & [restore-bursabrowser.ps1](deploy/windows/restore-bursabrowser.ps1) — Checksum-verified DB & immutable audit archive backup/restore
