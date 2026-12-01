# CU-NFA Management System — Security & Data Protection Audit Report

**Institution:** CHRIST (Deemed to be University), Bengaluru – Kengeri Campus  
**Audit Scope:** Phases 2, 3, 4, 5, 9, 13 & 14 (RBAC, Supabase RLS, MFA, Encryption, File Validation, IDS, Audit Logs, Backups, Emergency Mode)  
**Audit Date:** 2026-12-01  

---

## 1. Security Controls Independent Verification Matrix

| Security Domain | Implementation Verified | Evidence / Test Execution | Result |
|---|---|---|---|
| **Authentication & Password Protection** | Bcrypt/Supabase Auth hashed passwords (zero plaintext storage); username resolution (`admin` → `admin@christ.edu`, `arul.v` → `arul.v@christ.edu`) with cross-domain ambiguity protection; strong password validation on `/api/auth/change-password`. | `src/routes/auth.ts`, `src/services/supabaseAuth.ts`; `resolveUsernameToEmail('admin')` verified. | **PASS** |
| **Multi-Factor Authentication (MFA)** | RFC 6238 TOTP (`speakeasy`) + QR enrollment (`qrcode`) + 8 single-use recovery codes persisted in `user_mfa_settings`. | `verify_cybersecurity_and_rbac.ts` [TEST 4]: Setup, valid TOTP verification, and one-time recovery code consumption verified. | **PASS** |
| **Session & Token Revocation** | Signed JWT access tokens, `/api/auth/refresh`, server-side SHA-256 token blacklist (`revoked_tokens`) on `/api/auth/logout`. | `test_security_and_bank_details.ts` [Test 2]: Revoked token rejected immediately. | **PASS** |
| **Role-Based Access Control (RBAC)** | Strict server-side role & scope checks across NFAs, bank details, poster uploads, Media & IT processing, Activity Reports, Annexures, and Reports & Analytics. Segregation of duties blocks self-approval and blocks Super Admin from approving financial proposals. | `verify_cybersecurity_and_rbac.ts` [TEST 2 & 3], `test_master_upgrade.ts` [Phase 6], `verify_connected_nfa_lifecycle.ts` (HOD blocked HTTP 403 on `/bank-details`). | **PASS** |
| **Supabase Row Level Security (RLS)** | Enabled on ALL 25 pre-existing tables (`012_enterprise_rls_hardening.sql`) + ALL 3 newly added tables (`media_it_notifications`, `event_activity_reports`, `activity_report_annexures` in `013_event_lifecycle_and_activity_reports.sql`). Dedicated `postgres`/`service_role` backend policies + scoped `authenticated` read policies (no public/anonymous leak of drafts, bank details, or Media/IT logs). | Audited `004_create_resource_person_bank_details.sql`, `012_enterprise_rls_hardening.sql`, and `013_event_lifecycle_and_activity_reports.sql`. | **PASS** |
| **Confidential Bank Details Protection** | AES-256-GCM authenticated encryption (`src/lib/encryption.ts`) with per-record IV & authTag; masked display (`XXXX...1234`) for creator; Finance/Super Admin on-demand decrypt (`/reveal`) writes immutable `audit_logs` entry WITHOUT logging plaintext account numbers; duplicate bank account guard across multiple speakers on the same NFA; strictly excluded from NFA PDF, Activity Report PDF, and Media & IT publicity emails. | `test_security_and_bank_details.ts` [Tests 1, 3, 4, 5, 6] + `verify_connected_nfa_lifecycle.ts` (confirmed zero bank numbers/IFSC in Media & IT email + non-finance 403). | **PASS** |
| **Approved NFA Poster Gate (Backend Enforcement)** | `GET /api/nfas/:id/pdf` enforces HTTP `403 POSTER_REQUIRED` server-side when `nfa_type === 'event' && status === 'approved' && poster_status === 'pending_upload'` — not merely hidden in frontend UI. | `verify_connected_nfa_lifecycle.ts`: Direct API call before poster upload returned HTTP 403; unlocked HTTP 200 after verified poster submission. | **PASS** |
| **SQL Injection Prevention** | 100% parameterized `$1..$N` queries across `src/db/sync.ts` and `src/db/pool.ts`; zero string interpolation in SQL values. | Code inspection of `src/db/sync.ts` (all 20 table sync blocks parameterized). | **PASS** |
| **HTTP Security Headers & Rate Limiting** | `helmet` (HSTS 1yr + preload, CSP, `nosniff`, frameguard) + `express-rate-limit` (`globalApiLimiter` 600/15m, `authLimiter` 25/15m, `exportLimiter` 60/1m) + 15s/45s request timeouts. | `verify_cybersecurity_and_rbac.ts` [TEST 1]: HSTS, nosniff, frameguard, CSP verified. | **PASS** |
| **File Upload Magic-Byte Validation & Formula Sanitization** | `validateDiskFile()` verifies actual binary magic bytes (`%PDF`, PNG, JPEG, ZIP/XLSX, OLE2/XLS) and deletes disguised payloads on disk; path traversal blocked via `path.basename()`; `sanitizeFormulaInjection()` neutralizes CSV/Excel DDE payloads; non-destructive EXIF reader never executes or strips image metadata. | `verify_cybersecurity_and_rbac.ts` [TEST 5] + `verify_connected_nfa_lifecycle.ts` (SHA-256 byte preservation verified). | **PASS** |
| **Authorized Attachment Access** | All attachments (`/api/signatures/:filename`, `/api/nfas/:id/attachments/supporting/:docId`, `/api/nfas/:id/poster`, `/api/activity-reports/nfa/:nfaId/annexures/:annexureId/file`) require `requireAuth` + creator/department/school/role scope verification. | Route audit across `src/server.ts`, `src/routes/nfas.ts`, and `src/routes/activityReports.ts`. | **PASS** |
| **Intrusion Detection, Audit Logs, Emergency Read-Only Mode & Backups** | Brute-force tracker triggers `HIGH` severity `security_alerts`; immutable `security_audit_logs`; emergency freeze mode blocks mutating requests with HTTP `503 EMERGENCY_PROTECTION_MODE` while allowing read-only GETs; automated backup service present (`src/services/backupService.ts`). | `verify_cybersecurity_and_rbac.ts` [TEST 6, 7, 8] all passed. | **PASS** |

---

## 2. Security Issues Found & Remediated During This Audit

1. **Issue SEC-01 — Resource Person Reveal Crash on Optional Bank Details:**
   - **Original Problem:** After supporting speakers without bank details (`has_bank_details: false`), calling `POST /api/nfas/:id/bank-details/:id/reveal` on a bankless speaker would attempt AES-GCM decryption on empty strings.
   - **File & Function Modified:** `src/routes/nfas.ts` (`POST /:id/bank-details/:bankDetailId/reveal`) and `GET /:id/bank-details` (`can_reveal`).
   - **Correction:** Guarded `/reveal` with explicit check (`if (detail.has_bank_details === false || !detail.encrypted_account_number) return 400`) and set `can_reveal: isFinanceOrAdmin && Boolean(d.encrypted_account_number)`.
2. **Issue SEC-02 — Non-Creator Approvers Missing Non-Sensitive Speaker Info Without Exposing Bank Data:**
   - **Original Problem:** `GET /api/nfas/:id` returned `resource_persons: []` to HOD/Dean/Director because bank details were gated behind `isCreator || isFinanceOrAdmin`.
   - **File & Function Modified:** `src/routes/nfas.ts` (`GET /:id`).
   - **Correction:** Separated `publicResourcePersons` (name, designation, organization, presentation title, biography — ZERO banking fields) from `bankDetailsDTO` (restricted strictly to creator masked + Finance/Super Admin reveal).
3. **Issue SEC-03 — Duplicate Bank Account Mapping Risk Across Multiple Speakers:**
   - **Original Problem:** Two speakers on the same Event NFA could accidentally be assigned the same bank account number.
   - **File & Function Modified:** `src/routes/nfas.ts` (`POST /`, `PUT /:id`) & `public/nfa-create.html` (`saveNfa`).
   - **Correction:** Enforced duplicate bank account rejection across speakers on the same NFA (verified HTTP 400 in test suite).
4. **Issue SEC-04 — Unapproved/Unverified Activity Reports Masquerading as Verified:**
   - **File & Function Modified:** `src/services/reportService.ts`, `src/routes/activityReports.ts`.
   - **Correction:** Enforced explicit `verification_status` (`not_submitted`, `pending`, `verified`, `returned`) distinct from `submission_status`, and added `verified_only=true` filtering verified to exclude pending/draft reports.

---

## 3. Remaining Limitations & Operational Recommendations
- **Live PostgreSQL RLS Verification Post-Migration:** Migration `013_event_lifecycle_and_activity_reports.sql` defines RLS policies for the 3 new tables; once deployed to Render, confirm via Supabase Dashboard or `SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname='public'` that all 3 new tables show `rowsecurity = true`.
- **Media & IT Live Email Transport:** Production currently runs `EMAIL_PROVIDER=mock` (`GET /api/health` confirmed `email_provider: "mock"`). When CHRIST University activates live Resend delivery, set `EMAIL_PROVIDER=resend`, verify `RESEND_API_KEY`, configure a verified institutional `RESEND_FROM_EMAIL`, and configure `MEDIA_IT_EMAIL_GROUP` in Render environment variables.
