# CU-NFA Rollback & Disaster Recovery Report

**Production Target:** `https://nfa-system.onrender.com`  
**Previous Stable Git Commit (Rollback Target):** `1f84eba` (`origin/main`)  
**Verified Pre-Deployment Backup:** `data/backups/cu_nfa_prod_pre_013_2026-12-01T13-59-52-459Z.json` (`.sql`)

---

## 1. Rollback Strategy Overview

Because Migration `013_event_lifecycle_and_activity_reports.sql` is **strictly additive** (only adding nullable/defaulted columns and 3 new tables without removing or renaming any existing columns or tables), **rolling back the application server to commit `1f84eba` requires ZERO destructive database schema changes**. Commit `1f84eba` queries `SELECT *` and ignores unknown columns safely.

---

## 2. Application Rollback Steps (Zero Data Loss)

1. **Immediate Render / Git Rollback:**
   - Option A (Render Dashboard): Open Render service `nfa-system` → **Events / Deploys** → click **Rollback to `1f84eba`**.
   - Option B (Git Revert Commit):
     ```bash
     git revert --no-edit HEAD
     git push origin main
     ```
2. **Post-Rollback Verification:**
   - Check `GET https://nfa-system.onrender.com/api/health` (`ok: true`, `db_connected: true`).
   - Confirm NFA list, login, and master budgets load normally.

---

## 3. Emergency Read-Only Freeze Mode (Instant Incident Containment)

If an anomaly is observed in live operations before rollback completes, Super Admin can immediately freeze all mutating operations (NFA approvals, disbursements, edits) without taking down read access:
- Endpoint: `POST /api/admin/emergency-mode` (`{ "active": true, "reason": "Deployment incident investigation" }`)

---

## 4. Database Disaster Recovery Steps (Strict Approval Required)

> **CRITICAL RULE:** Never overwrite production PostgreSQL with a backup without explicit institutional administrator approval.

1. Verify SHA-256 of backup prior to any recovery operation:
   - JSON SHA-256: `88128e689416aac3d1dafc6d62f35f40aa247ea49d8b25efc145238490a13dad`
   - SQL SHA-256: `6741fce47dd702bf99b6260b1501d0536f44b333eaba4a96a58af6b42e470d71`
2. Restore into an isolated staging/recovery database first using `cu_nfa_prod_pre_013_2026-12-01T13-59-52-459Z.sql` and validate row counts (`1,804` rows across `30` tables) and financial totals (`₹49,88,20,800.00` allocated) before switching traffic.
3. Non-production development down-migration (`src/db/migrations/013_event_lifecycle_and_activity_reports.down.sql`) is blocked in `NODE_ENV=production` by `rollbackLastMigration()` in `src/db/migrate.ts` to prevent accidental table drops.
