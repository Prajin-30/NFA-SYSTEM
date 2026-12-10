# CU-NFA — Reports & Analytics Modernization, Budget Mapping Correction & NFA Form Finalization Report

**Date:** December 3, 2026  
**System:** CHRIST (Deemed to be University) — Bengaluru Kengeri Campus Institutional NFA & Budget Management System  
**Scope:** Critical Budget Mapping Fix, DRAS Department Audit, Reports & Analytics UI & Charts Modernization, Compulsory Annexure Statement Automation, Optional Resource Persons, and Full-Stack Verification.

---

## 1. Root Causes of the Incorrect Budget Mapping

1. **Missing `/api/budgets/availability` Backend Endpoint:**
   - `public/nfa-create.html` called `GET /api/budgets/availability?...`, which did **not** exist in `src/routes/budgets.ts`. Because `budgetsRouter` had a catch-all `GET /:department` route, requests to `/api/budgets/availability` were routed into `GET /:department` with `department = "availability"`, returning `403 Forbidden` for non-senior faculty or an empty array `[]` for senior users — causing the UI to hide or display `₹0` across all four metrics.
2. **Name-Based Budget Type Filtering Instead of Stable IDs:**
   - `filterCategories()` in `nfa-create.html` matched `budgetTypes` by substring (`t.name.toLowerCase().includes('revenue')`), which was fragile against database `budget_types` names (`Revenue Expenditure`, `CAPEX`, `Revenue / Earnings`).
3. **Un-enriched `/api/budgets/categories` Response & Stale Subcategory Scoping:**
   - `GET /api/budgets/categories` did not include department-level `allocated_amount`, `approved_amount`, `pending_amount`, or `available_amount`, and `updateNfaBudgetStatusBanner()` in `public/index.html` computed balances from stale client-side `REF.subcategories` rather than querying an authoritative backend endpoint.
4. **Misleading Zero-Allocation Status Label:**
   - Unconfigured categories/subcategories displayed `"Zero Budget Remaining"` instead of explicitly distinguishing `"No Budget Allocation Configured"`, `"Fully Utilized"`, `"Insufficient Budget"`, and `"Available"`.

---

## 2. Original & Corrected UI Screenshots

- **Redesigned Summary Generation & Visual Analytics:** `ui_summary_generation.png` (in artifact directory)
- **Redesigned Horizontal CHRIST Blue Report Generation:** `ui_report_generation.png` (in artifact directory)
- **Corrected NFA Creation Budget Mapping & Form:** `ui_nfa_create_budget_fixed.png` (in artifact directory)

---

## 3. Summary & Report Generation Changes

- **Clean Horizontal CHRIST Blue Navigation (`public/index.html`):**
  - Replaced the vertical left-hand report catalogue sidebar and `"14 Reports"` count badge with a clean horizontal CHRIST Blue button bar (`.cu-pill-bar` + `.cu-nav-btn`) grouped by **Report Domain** (`NFA Proposals & Approvals`, `Institutional Budgets & Allocations`, `Financial Settlements & Revenue`, `Activity, Procurement & Governance`) and **Select Report**.
  - Removed all visible `"14 Reports"` / `"14 Report Types"` labels and badges while preserving **100% of all 14 report definitions, APIs (`/api/reports/data/:reportType`, `/api/reports/export/:reportType/pdf`, `/api/reports/export/:reportType/excel`), and PDF/Excel templates**.
  - Added a **Financial Classification** filter (`All Classifications`, `Revenue Expenditure`, `CAPEX`, `Revenue / Earnings`) to Summary Generation alongside Scope (`Campus`, `School-Wise`, `Department`, `Centres / Offices`) and Academic Year.

---

## 4. Graphical Summary Verification

Implemented interactive SVG charts in `public/index.html` powered by real-time PostgreSQL data returned by `GET /api/reports/summary/overview` (`src/services/reportService.ts`):

1. **Stacked Bar Chart:** Department-wise / Category-wise Allocated, Approved, Pending Reserved, and Available Balance (`buildStackedBudgetChartSvg`).
2. **Donut Chart — NFA Status Distribution:** Approved, Pending/In-Flight, and Rejected NFAs (`buildDonutChartSvg`).
3. **Donut Chart — Event vs Purchase NFA Distribution:** Proposal counts and INR totals.
4. **Line Chart — Academic-Year Financial Trends:** Allocated, Approved Spend, and Revenue across configured financial years (`buildFyTrendLineSvg`).
5. **Progress Bars — Revenue, Honorarium & Purchase Expenditure:** Verified vs Total Revenue, Disbursed vs Total Honorarium, and Paid vs Total Invoiced Purchase Expenditure.
6. **Progress Indicators — Budget Utilization Percentage:** Per-department / per-category utilization percentage bars.
7. **School-wise Financial Summaries:** Stacked comparison across schools when authorized (`Campus` / `School-Wise` scope).

All charts display exact INR figures on hover via `#cuChartTooltip`, update dynamically when filters change, respect RBAC, and reconcile 100% with the summary KPI cards and tables.

---

## 5. Department, Category Mapping & DRAS Audit Results

### Department Master Consistency Audit (DRAS)
- Audited PostgreSQL `departments`, `user_profiles`, `department_budgets`, and `nfas` tables (read-only; **zero records modified or deleted**):
  - **8 academic units** exist in SOET: `ADSE`, `CIVIL`, `CSE`, `DRAS`, `ECE`, `EEE`, `MECH`, `S&H` (plus 6 CoE units: `COE-ARDC`, `COE-AUTO`, `COE-DTICI`, `COE-EMOB`, `COE-FMR`, `COE-RFMW`).
  - **`DRAS` (`Department of Robotics and Autonomous Systems`, ID `5d7b435a-35cf-4970-b2ff-85b1646efa88`)**:
    - `is_active = true`, `school_id = SOET`.
    - **0 users** assigned in `user_profiles`.
    - **0 budget lines** in `department_budgets`.
    - **0 NFAs** in `nfas`.
  - **Conclusion:** `DRAS` is an active-flagged academic department record in SOET with no assigned users, budgets, or NFAs. Per strict data protection rules, no records were deleted, renamed, or merged.

### Critical Mapping Test Results (Active FY `2026-27`)
| Unit / Role | Budget Category / Subcategory | Expected | Observed API / UI | Status |
|---|---|---|---|---|
| **ADSE Faculty** | `Academic & Research Earnings` | ₹58,15,000 | ₹58,15,000 | `available` (PASS) |
| **ADSE Faculty** | `External Projects` (Subcategory 1) | ₹25,50,000 | ₹25,50,000 | `available` (PASS) |
| **ADSE Faculty** | `Consultancy` (Subcategory 2) | ₹10,00,000 | ₹10,00,000 | `available` (PASS) |
| **ADSE Faculty** | `Training` & `Fests` (Subcategories 3 & 4) | ₹0 | ₹0 | `not_configured` (PASS) |
| **ADSE Faculty** | `Seminars / Workshops / Conference / Events` | ₹2,00,000 | ₹2,00,000 | `available` (PASS) |
| **ADSE Faculty** | `Value Added Courses / Specialisations` | ₹1,50,000 | ₹1,50,000 | `available` (PASS) |
| **ADSE Faculty** | `Child Sponsorships` | ₹25,000 | ₹25,000 | `available` (PASS) |
| **ADSE Faculty** | `Gold Medal Sponsorship` | ₹4,50,000 | ₹4,50,000 | `available` (PASS) |
| **ADSE Faculty** | `Honors Course` | ₹14,40,000 | ₹14,40,000 | `available` (PASS) |
| **CIVIL Faculty** | `CAPEX: Infrastructure & Equipment` | ₹1,97,20,000 | ₹1,97,20,000 | `available` (PASS) |
| **CSE Faculty** | `Student Related Expenses` | ₹1,39,78,700 | ₹1,39,78,700 | `available` (PASS) |
| **MECH Faculty** | `Student Related Expenses` | ₹50,00,000 | ₹50,00,000 | `available` (PASS) |
| **EEE / ECE / S&H** | Unconfigured categories | ₹0 | ₹0 | `not_configured` (PASS) |
| **Authorized CoE (`COE-ARDC`)** | `Academic & Research Earnings` | ₹58,15,000 | ₹58,15,000 | `available` (PASS) |
| **Cross-Dept RBAC** | ADSE Faculty querying CSE | `403 Forbidden` | `HTTP 403` | Blocked (PASS) |

---

## 6. Financial Reconciliation

- Campus-wide `2026-27` summary KPI `allocated` = **₹49,88,20,800**; sum of `analytics.department_comparison[].allocated` = **₹49,88,20,800** (exact 100% match).
- Filtered by `Revenue Expenditure`: KPI `allocated` = **₹28,78,15,800**, updating both summary tables and charts identically.
- Financial invariant preserved: `Available = Allocated − Approved − Pending Reservations`.

---

## 7. NFA Form Changes (`public/nfa-create.html` & `public/index.html`)

- Removed the editable `"4. Financial Implication & Annexure Statement"` (`#nfaPoint4` and `#editPoint4`) textarea from both `nfa-create.html` and `index.html`.
- System automatically assigns `'The estimated expenditure details are attached as Annexure-I.'` on save/submit (`src/routes/nfas.ts`) and renders it consistently in Proposal Preview, NFA Details Modal, and generated PDF (`src/lib/pdf.ts`).
- Preserved all Event NFA particulars (`Memento`, `Travel`, `TA/DA`, `Honorarium`, `Refreshments`, `Sampling`, `Lunch`, `Miscellaneous`), Purchase NFA fields (items, qty/rate, 3 quotations, comparative statement), SDGs, and supporting document uploads.

---

## 8. Resource Person Optionality Verification

- `nfa-create.html` boots with **0** resource person cards and an informative optionality notice (`#resourcePersonsEmptyState`).
- Removed `required` attributes from `.rp-name`, `.rp-designation`, and `.rp-org` so forms with 0 resource persons submit cleanly.
- Verified in isolated in-memory tests:
  - Event NFA with **0 resource persons** created (`HTTP 201`) and PDF generated cleanly.
  - Event NFA with **2 resource persons** (one with AES-256-GCM encrypted bank details, one without bank details) created (`HTTP 201`) with independent records and honorarium totals preserved.

---

## 9. PDF Statement Verification

- Verified `src/lib/pdf.ts` (`renderNfaPdf` / `generateNfaPdfBuffer`) automatically renders `'The estimated expenditure details are attached as Annexure-I.'` as Bullet 4 even when `point4` is omitted from the request payload.
- Generated valid `%PDF` buffer (`227,421` bytes) during automated verification.

---

## 10. Files Modified

1. `src/routes/budgets.ts` — Added `GET /api/budgets/availability` with strict RBAC & stable ID resolution; enriched `GET /api/budgets/categories` with department allocations and subcategories.
2. `src/routes/nfas.ts` — Enforced compulsory default `point4` (`The estimated expenditure details are attached as Annexure-I.`).
3. `src/lib/pdf.ts` — Enforced standard Financial Implication & Annexure-I statement in PDF generation.
4. `src/services/reportService.ts` — Added `budget_type_id` filtering and `analytics` payload (department comparison, school comparison, academic-year trends, NFA status/type distributions, revenue, honorarium, and purchase summaries).
5. `public/nfa-create.html` — Fixed hierarchical budget classification/category/subcategory selection using stable IDs & `/api/budgets/availability`; removed `#nfaPoint4` textarea; made resource persons optional by default.
6. `public/index.html` — Redesigned Summary Generation (with 7 interactive SVG charts + classification filter) and Report Generation (clean horizontal CHRIST Blue navigation, removed `"14 Reports"` labels); removed `#nfaPoint4` & `#editPoint4` textareas; updated budget status banner to use `/api/budgets/availability`.

---

## 11. Database Changes

- **Zero destructive or schema-altering changes applied to production Supabase PostgreSQL.** All institutional budgets, allocations, NFAs, users, and approval history remain 100% untouched.

---

## 12. Actual Test Results

- `npm run check:frontend`: **PASSED** (Script #1 639,257 chars valid, 46 static handlers, 332 dynamic handlers).
- `npx tsc --noEmit`: **PASSED** (0 TypeScript errors).
- `verify_modernization.ts` (41 automated assertions against live Supabase read-only data + isolated in-memory NFA/PDF tests): **41 PASSED, 0 FAILED**.
- `verify_browser_ui.ts` (Headless Chrome UI + DevTools verification):
  - All 8 navigation tabs verified (`Home`, `NFA`, `Approvals`, `Budget`, `Financial Records`, `Reports & Analytics`, `Financial Ledger`, `Settings`).
  - Reports & Analytics: 5+ SVG charts rendered, `"14 Reports"` removed, `0` mobile horizontal overflow, `0` console errors, `0` page errors, `0` failed network requests.
  - NFA Creation (`nfa-create.html`): Verified ADSE Faculty -> `Revenue / Earnings` -> `Academic & Research Earnings` -> `External Projects` live balance, no `#nfaPoint4` textarea, and `0` resource person cards by default.

---

## 13. Remaining Errors & Production Notes

- None in the implemented scope.
- Note: `npm test` (`scripts/test_master_upgrade.ts`) requires network access to Supabase (`BypassSandbox`) and performs mutating `POST` tests; it was **not** run against production Supabase to honor the Production Data Protection rule.

---

## 14. Commit & Deployment Status

- Changes are verified locally in the workspace and ready for review/commit. No unapproved production deployment or database mutation was performed.
