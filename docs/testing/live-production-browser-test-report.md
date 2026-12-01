# CU-NFA Live Production Browser Test Report

**Target URL:** `https://nfa-system.onrender.com`  
**Current Live Commit on Render:** `1f84eba`  
**Status:** Local Chromium 11-Viewport Suite **PASSED (16/16)** | Post-Deploy Live Render Chromium Audit **PENDING USER APPROVAL TO DEPLOY**

---

## 1. Pre-Deployment Live Health Baseline (`1f84eba`)

Probed `GET https://nfa-system.onrender.com/api/health`:
- `ok`: `true`
- `data_source_value`: `"postgres"` (`db_connected: true`, `supabase_auth_ok: true`)
- `email_provider`: `"mock"`

---

## 2. Pre-Deployment Local Real Chromium Verification (`scripts/verify_browser_e2e_and_responsive.ts`)

Executed headless Google Chrome against the local Express application across all **8 navigation tabs** (`Overview`, `NFA Management`, `Create NFA`, `Event Completion`, `Department Budgets`, `Master Allocation`, `Reports & Analytics`, `Admin & Audit`) and `/nfa-create.html`:

- **11 Viewports Verified (22 layout checks total):**
  - `320×568`, `360×800`, `375×812`, `390×844`, `430×932`, `768×1024`, `820×1180`, `1024×768`, `1366×768`, `1920×1080`, `2560×1440`
- **Horizontal Overflow (`scrollWidth > innerWidth + 1`):** `0` across all 11 viewports
- **Uncaught `pageerror` / Console Errors:** `0`
- **5xx API Responses:** `0`

---

## 3. Pending Post-Deployment Live Verification (Executes Immediately After Gate Approval)

Once explicit approval is granted to push to `origin/main` and Render finishes deploying:
1. Verify Render build & health endpoint (`https://nfa-system.onrender.com/api/health`).
2. Measure cold-load and warm-load response latencies across key API & static endpoints.
3. Run live Chromium E2E & 11-viewport responsive verification directly against `https://nfa-system.onrender.com` without mutating or deleting any institutional records, and update this report with live post-deploy timestamps and metrics.
