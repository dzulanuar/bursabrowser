# BursaBrowser — Development Roadmap

## Overview
Development proceeds sequentially across 7 controlled phases. Each phase concludes with automated verification tests before advancing to the next phase.

---

## Phase 1: Architecture, Project Setup, Database & Auth Foundation
- **Deliverables:**
  - Monorepo structure (`backend/`, `frontend/`, `shared/`), TypeScript configs, linting, Vitest setup.
  - PostgreSQL migration framework + initial migrations (`001_init_schemas_and_roles.sql`, `002_core_app_tables.sql`, `003_audit_tables_and_immutability.sql`, `004_seed_roles_settings.sql`).
  - `AuthService` (Argon2id, opaque sessions, CSRF, lockout, forced password change).
  - `AuthorizationService` (RBAC for `super_admin`, `admin`, `client`, default-deny middleware).
  - `LoggingService` (initial auth logging).
  - `/api/v1/health` endpoint.
- **Verification:** Auth unit & integration tests, session rotation/revocation tests, RBAC denial tests.

## Phase 2: Client & Administrator Management
- **Deliverables:**
  - `ClientManagementService` (create, edit, activate, suspend, disable, lock, soft-delete preserving audit history, password reset, force password change, revoke sessions).
  - Super Admin endpoints for creating/managing `admin` accounts and capabilities.
  - Admin Portal React shell: Login, Dashboard skeleton, Client Management UI, Administrator Management UI.
- **Verification:** **Acceptance Test A** (Client Registration & Login), **Test N** (Disable Client -> immediate session revocation), soft-delete audit preservation test.

## Phase 3: Filesystem Discovery, Folder Assignment & Centralized Permission Engine
- **Deliverables:**
  - `FilesystemService` (read-only scanner, Windows canonicalization, symlink/junction/reparse-point blocker, `FileMaker.exe`/`PriceDownloader.exe` write-quiescence detector).
  - `FolderManagementService` (`folder_registry` incremental sync, virtual mount mapping).
  - `PermissionEvaluationService` (centralized ancestor-first restriction walk + grant walk + `simulate()` preview engine + cache invalidation).
  - Admin UI: Hierarchical Folder Tree with expand/collapse, Root Assignment, Subfolder Assignment, Hide/Unhide, Enable/Disable, Inherited/Explicit badges, and **Permission Preview modal**.
- **Verification:** **Acceptance Tests B, C, D, E, F, G, H, I, J** (unit + integration tests covering root assignment, individual subfolders, multiple roots, hidden subfolder, disabled parent, restoration, dynamic folder discovery, cross-client isolation, path traversal & junction blocking).

## Phase 4: Client File Browser & Secure Streaming Download Service
- **Deliverables:**
  - `FileBrowserService` (virtualized tree, folder listing, pagination, sorting by name/date/size, permission-bounded recursive search, file metadata).
  - `DownloadService` (short-lived download session initiation, streaming `fs.createReadStream`, HTTP `Range` 206 resumable downloads, per-range re-authorization, concurrent download support, mid-transfer change detection, complete lifecycle tracking).
  - Client Portal React UI: Company dashboard, virtual folder tree, breadcrumb bar, searchable/sortable/paginated file table, file details drawer, download progress & client download history.
- **Verification:** **Acceptance Tests K, L, O** (simultaneous/large/range downloads, legacy writer compatibility simulation with temp/locked files, complete download lifecycle states).

## Phase 5: Comprehensive Logging, Audit Trail & Hash-Chain Protection
- **Deliverables:**
  - Full `AuditService` with `bursa_audit_writer` connection & SHA-256 hash chaining (`admin_audit_logs`).
  - Complete `LoggingService` coverage across authentication, file activities, download lifecycle, and security events.
  - Admin Portal modules: Authentication Logs, Download Activity, File Activity Logs, Security Events, Audit Trail + Chain Verification UI, System Settings UI, and RFC 4180 CSV Export (UTC + `Asia/Kuala_Lumpur`).
- **Verification:** **Acceptance Tests M, P** (complete admin audit diff capture, DB-level rejection of `UPDATE`/`DELETE` via `bursa_app`, hash-chain verification & tamper detection test).

## Phase 6: Security Hardening & Full Acceptance Suite
- **Deliverables:**
  - Automated end-to-end security test suite verifying all 16 Acceptance Criteria (**Tests A–P**).
  - Load/concurrency testing for parallel clients and large-file Range streaming.
  - Security headers, rate limiting, CSRF, and error-message audit.
- **Verification:** 100% pass across Acceptance Suite A–P without skipped assertions.

## Phase 7: Windows Server Deployment & Operations Documentation
- **Deliverables:**
  - Production build scripts, `.env.example`, Windows Service setup scripts (NSSM/WinSW + `svc_bursabrowser` PowerShell provisioning).
  - NTFS read-only ACL script for `C:\Ftp Services\`.
  - Reverse proxy HTTPS configuration (IIS ARR / Caddy), firewall rules, PostgreSQL backup/restore scripts, upgrade runbook, and `README.md`.
- **Verification:** Clean production build, migration dry-run, health-check verification, and deployment runbook review.
