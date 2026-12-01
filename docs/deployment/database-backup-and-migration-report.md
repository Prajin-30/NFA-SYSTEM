# CU-NFA Production Database Backup & Migration Report

**Database Engine:** Supabase PostgreSQL `17.12` (Session Pooler TLS Verified, Port `5432`)  
**Backup Timestamp (UTC):** `2026-12-01T13:59:52.459Z`  
**Rollback Git Checkpoint:** `1f84eba`

---

## 1. Verified Production Backup Artifacts

| Artifact | Path (Gitignored Local Vault) | Size | SHA-256 Checksum | Verification |
|---|---|---|---|---|
| Full Logical JSON Snapshot (Data + Schema Catalog + RLS) | `data/backups/cu_nfa_prod_pre_013_2026-12-01T13-59-52-459Z.json` | `1,423,601` bytes | `88128e689416aac3d1dafc6d62f35f40aa247ea49d8b25efc145238490a13dad` | Re-read & JSON-parsed; all 30 table counts match 100% |
| Restorable Dependency-Ordered SQL Dump | `data/backups/cu_nfa_prod_pre_013_2026-12-01T13-59-52-459Z.sql` | `1,104,049` bytes | `6741fce47dd702bf99b6260b1501d0536f44b333eaba4a96a58af6b42e470d71` | `1,804` `INSERT` statements verified against `1,804` total rows |

---

## 2. Production Table Row Counts & RLS Posture

- **Public Base Tables:** `30 / 30` have Row Level Security (`relrowsecurity = true`) enabled with `57` active RLS policies.
- **Protected Institutional Records (1,804 total rows):**
  - `user_profiles`: `147` | `departments`: `14` | `schools`: `4` | `financial_years`: `4`
  - `budget_types`: `3` | `budget_categories`: `18` | `budget_subcategories`: `675` | `department_budgets`: `76`
  - `projects`: `1` | `nfas`: `74` | `nfa_items`: `78` | `approvals`: `144` | `budget_transactions`: `50`
  - `resource_person_bank_details`: `1` | `event_revenues`: `1` | `purchase_invoices`: `0`
  - `audit_logs`: `418` | `security_audit_logs`: `30` | `revoked_tokens`: `52` | `emergency_mode_state`: `1` | `schema_migrations`: `13`
  - New Lifecycle Tables: `media_it_notifications`: `0` | `event_activity_reports`: `0` | `activity_report_annexures`: `0` (zero synthetic test pollution)

---

## 3. Live Financial Invariant Reconciliation

Formula verified via `availableAmount(b) = allocated_amount - approved_amount - pending_amount`:

- **`department_budgets` (76 rows):**
  - Allocated: `₹49,88,20,800.00` (`498820800.00`)
  - Approved: `₹29,24,775.00` (`2924775.00`)
  - Pending: `₹2,24,400.00` (`224400.00`)
  - Available: `₹49,56,71,625.00` (`495671625.00`) — **Exact Match (`true`), Negative Balances: `0`**
- **`budget_subcategories` (675 rows):**
  - Allocated: `₹51,35,40,800.00` (`513540800.00`)
  - Approved: `₹8,04,775.00` (`804775.00`)
  - Pending: `₹0.00`
  - Available: `₹51,27,36,025.00` (`512736025.00`) — **Exact Match (`true`), Negative Balances: `0`**

---

## 4. Applied Migrations & Non-Destructive Rolled-Back Dry-Run

- `schema_migrations` contains `001_initial_schema` through `013_event_lifecycle_and_activity_reports` (applied idempotently at `2026-12-01T13:38:22.906Z` with 100% additive `IF NOT EXISTS` DDL).
- Re-tested inside an explicit rolled-back transaction (`BEGIN; SET LOCAL lock_timeout = '5s'; <013 UP>; <loadAllFromPostgres() check>; SAVEPOINT before_down_test; <013 DOWN>; ROLLBACK TO SAVEPOINT; ROLLBACK;`):
  - UP idempotency: **PASS** (0 errors)
  - `loadAllFromPostgres()` hydration: **PASS** (`147` users, `76` budgets, `74` NFAs, `144` approvals, `1` bank record, `1` revenue record preserved identically)
  - DOWN rollback test in savepoint: **PASS**
  - Post-rollback production state: **100% unchanged**
