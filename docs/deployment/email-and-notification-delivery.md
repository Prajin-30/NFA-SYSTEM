# CU-NFA Email & Media/IT Notification Delivery Report

**Service Module:** `src/services/mediaItNotificationService.ts`, `src/services/resendService.ts`  
**Audit Status:** Pre-Deployment Local Verification **PASSED** | Live Production Verification **PENDING DEPLOYMENT APPROVAL**

---

## 1. Provider Configuration & Honest Delivery State

- **Live Render Health Check (`GET https://nfa-system.onrender.com/api/health` on `1f84eba`):**
  - `email_provider`: `"mock"` (`RESEND_API_KEY` not configured as a live SMTP/Resend sender in current environment, or set to mock mode).
- **Honest Delivery Status Classification (`media_it_notifications.delivery_status`):**
  - `queued`: Notification persisted prior to dispatch attempt.
  - `sent` / `delivered`: Confirmed accepted by live Resend API (`provider = 'resend'`, `provider_message_id` recorded).
  - `mock_delivered`: Recorded in mock provider mode (`provider = 'mock'`) — **never falsely labeled as external SMTP/Resend inbox delivery**.
  - `failed`: Provider returned error; `failure_reason` and `retry_count` persisted, allowing authorized retry via `POST /api/nfas/:id/poster/retry-notification` without re-uploading the poster.

---

## 2. Verified Pre-Deployment Guarantees (`scripts/verify_connected_nfa_lifecycle.ts`)

| Requirement | Verification Result |
|---|---|
| Triggered ONLY after final Event NFA approval + faculty poster upload | **PASS** (Draft/Rejected/Unapproved NFAs blocked with HTTP 400) |
| Duplicate prevention on `(nfa_id, poster_hash)` | **PASS** (`deduplicated: true` returned on repeat submission of identical poster) |
| Re-dispatch allowed when faculty uploads a revised poster (new SHA-256) | **PASS** |
| Email content includes NFA Ref, Title, School, Dept, Dates, Time, Venue, Speakers, Coordinator, Poster metadata | **PASS** |
| Confidentiality guard (ZERO bank account numbers, IFSC codes, or internal budget balances in Media & IT email) | **PASS** (Regex & substring assertions verified zero leakage) |
| Live Post-Deploy Notification Check | **PENDING USER APPROVAL TO DEPLOY TO RENDER** |
