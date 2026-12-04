# BursaBrowser — Backup, Audit Protection & Disaster Recovery Guide

## 1. Backup Scope & Responsibility Split

- **PostgreSQL (`bursabrowser` database):** Contains all users, clients, folder permissions, active sessions, settings, and **immutable `audit.*` logs**. Backed up daily (and before every upgrade) by BursaBrowser backup automation.
- **Physical Repository (`C:\Ftp Services\`):** Owned and written by `FileMaker.exe` and `PriceDownloader.exe`. BursaBrowser reads this directory read-only and never duplicates source files; follow your existing storage/SAN backup policy for `C:\Ftp Services\`.
- **Configuration Secrets (`.env` & TLS certificates):** Store encrypted copies in your enterprise vault/offline key safe.

---

## 2. Automated Backup Procedure

Use `deploy\windows\backup-bursabrowser.ps1` via Windows Task Scheduler (recommended: daily at `02:00 MYT` under a privileged backup account with `.pgpass` / `PGPASSWORD` configured securely):

```powershell
.\deploy\windows\backup-bursabrowser.ps1 `
  -PgBinDir "C:\Program Files\PostgreSQL\16\bin" `
  -BackupRoot "D:\Backups\BursaBrowser" `
  -RetentionDays 30
```

Each run produces a UTC-timestamped folder containing:
1. `bursabrowser-full-<UTC>.dump` — Full compressed custom-format PostgreSQL backup (`app` + `audit` + `public.schema_migrations`).
2. `bursabrowser-audit-<UTC>.dump` — Independent archive of the `audit` schema dumped via the read-only `bursa_audit_reader` role (ideal for shipping to immutable WORM/offsite SIEM storage).
3. `SHA256SUMS.txt` — Cryptographic checksums for integrity verification.
4. Locked-down NTFS ACLs (`Administrators` & `SYSTEM` only).

---

## 3. Recovery Procedure

1. Ensure the target backup folder contains `SHA256SUMS.txt` and both `.dump` files.
2. Run the verified restore script as Administrator:
   ```powershell
   .\deploy\windows\restore-bursabrowser.ps1 `
     -BackupDir "D:\Backups\BursaBrowser\20261203-180000Z"
   ```
   The script:
   - Verifies SHA-256 hashes before touching the live database (aborts immediately on corruption/tampering).
   - Stops the `BursaBrowser` Windows Service cleanly.
   - Recreates the `bursabrowser` database and restores schema, triggers, roles, data, and audit history.
   - Restarts the `BursaBrowser` service.
3. **Post-Restore Verification:**
   - Check `GET https://<host>/api/v1/health` returns `healthy`.
   - Log in as **Super Administrator**, open **Logs & Audit Trail -> Audit Trail**, and click **Verify Hash Chain** (`GET /api/v1/admin/logs/audit-trail/verify`) to confirm `valid: true` across all restored audit records.

---

## 4. Long-Term Audit Retention

- `audit.*` rows are immutable at the database layer (`bursa_app` and `bursa_audit_writer` cannot `UPDATE` or `DELETE`).
- Configure `audit_retention_days` (default `2555` days / 7 years) in **System Settings** as your compliance horizon.
- For cold archival beyond active PostgreSQL storage:
  1. Export filtered/annual CSV or `bursabrowser-audit-*.dump` archives to WORM/offsite storage.
  2. Verify SHA-256 hash chain prior to cold archival.
  3. Only a designated database superuser (`bursa_migrator` / `postgres`) under an approved maintenance window can archive/prune partitions if ever required.
