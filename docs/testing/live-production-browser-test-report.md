# CU-NFA Live Production Browser Test Report

**Target URL:** `https://nfa-system.onrender.com`  
**Live Commit Verified on Render:** `be29a7c` (`main`)  
**Verification Timestamp (UTC):** `2026-12-02T12:18:04.577Z`  
**Status:** **PASSED (Local 16/16 + Live Render 22/22 Viewport Checks, 0 Errors)**

---

## 1. Live Render Post-Deploy Health & Security Headers (`be29a7c`)

- **`GET /api/health`:** `HTTP 200` — `ok: true`, `data_source_value: "postgres"`, `db_connected: true`, `supabase_auth_ok: true`, `live_auth_configured: true`, `has_websocket: true`, `email_provider: "mock"`, `node_version: "v20.20.2"`.
- **Security Headers Verified Live:** `Strict-Transport-Security`, `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`.
- **Live Latencies:**
  - Cold spin-up (`GET /`): `28,380ms`
  - Warm `GET /`: `375ms` / `316ms`
  - Warm `GET /nfa-create.html`: `312ms` / `282ms`
  - Warm `GET /api/health`: `1,320ms` / `1,110ms` / `997ms`

---

## 2. Live Headless Chromium 11-Viewport Audit (`https://nfa-system.onrender.com`)

Tested `/` and `/nfa-create.html` across all **11 viewports** (`320×568`, `360×800`, `375×812`, `390×844`, `430×932`, `768×1024`, `820×1180`, `1024×768`, `1366×768`, `1920×1080`, `2560×1440`):

- **Uncaught Page Errors:** `0`
- **Console Errors:** `0`
- **HTTP 5xx Responses:** `0`
- **Horizontal Overflows (`scrollWidth > innerWidth + 1`):** `0` (22/22 checks passed)

---

## 3. Authenticated 8-Tab Local Chromium E2E (`scripts/verify_browser_e2e_and_responsive.ts`)

- **Result:** `16/16 PASSED | 0 FAILED` across all 8 tabs (`dashboard`, `nfas`, `inbox`, `budgets`, `invoices`, `excel`, `audit`, `admin`), Event Completion, Reports & Analytics → Event Activity Report, and `/nfa-create.html` (17 complete UN SDG names + 10 Event particulars + multi-speaker form).
- **Note on Live Production Authenticated Mutations:** Not executed against live production to avoid creating synthetic financial records or mutating institutional data.
