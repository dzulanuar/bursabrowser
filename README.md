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
- [Windows Server Deployment Guide](docs/07-windows-server-deployment.md)
- [Backup and Recovery Guide](docs/08-backup-and-recovery.md)
- [Development Progress Tracker](PROGRESS.md)

---

## Local Development Setup (Docker PostgreSQL)

### Prerequisites
- Node.js 20.11+ (Node.js 22 LTS recommended for Windows Server production)
- Docker Desktop (for local PostgreSQL 16)

### Quick Start

```powershell
# 1. Start PostgreSQL 16 container (creates bursabrowser + bursabrowser_test DBs)
docker compose up -d --wait

# 2. Configure environment variables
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
- `npm run start --workspace=backend` — Run compiled production server (`backend/dist/server.js`)
- `npm run migrate` / `npm run migrate:test` — Apply pending PostgreSQL migrations
- `npm test` — Run full Vitest automated integration & acceptance suite

---

## Windows Server Deployment Artifacts

- [01-provision-service-account-and-ntfs.ps1](deploy/windows/01-provision-service-account-and-ntfs.ps1) — Least-privilege `svc_bursabrowser` account & Read-Only NTFS ACLs on `C:\Ftp Services\`
- [02-install-windows-service.ps1](deploy/windows/02-install-windows-service.ps1) — Auto-start Windows Service setup via NSSM with online log rotation
- [03-configure-firewall.ps1](deploy/windows/03-configure-firewall.ps1) — Windows Defender Firewall rules (HTTPS `443` only)
- [Caddyfile](deploy/windows/Caddyfile) & [iis-web.config](deploy/windows/iis-web.config) — TLS reverse proxy configurations for streaming & HTTP Range downloads
- [backup-bursabrowser.ps1](deploy/windows/backup-bursabrowser.ps1) & [restore-bursabrowser.ps1](deploy/windows/restore-bursabrowser.ps1) — Checksum-verified DB & immutable audit archive backup/restore
