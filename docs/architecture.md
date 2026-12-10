# CU-NFA System Architecture

## Overview
The **CHRIST University Need-For-Approval (CU-NFA) & Dynamic Budget Management System** is a full-stack TypeScript/Express application with a vanilla HTML/CSS/JS frontend (`public/index.html` and `public/nfa-create.html`) backed by Supabase PostgreSQL (with an isolated JSON fallback store for local/offline test execution).

## High-Level Layers
- **Frontend (`public/`):**
  - `public/index.html`: Single-page institutional portal covering 8 role-scoped tabs (`Home`, `NFA`, `Approvals`, `Budget`, `Financial Records`, `Reports & Analytics`, `Financial Ledger`, `Settings`).
  - `public/nfa-create.html`: Dedicated Event & Purchase NFA creation/editing form supporting multi-particulars, quotations, UN SDGs, resource persons, and attachments.
- **API & Middleware (`src/server.ts`, `src/middleware/`):**
  - Express 4 server with Helmet CSP/HSTS, CORS, compression, rate limiting, emergency read-only freeze guard (`emergencyMode.ts`), and JWT + Supabase Auth verification with persistent token revocation (`auth.ts`).
- **Domain & Financial Engine (`src/lib/`):**
  - `budgetEngine.ts`: Enforces `Available = Allocated - Approved - Pending` at department, category, and subcategory levels with PostgreSQL advisory/row locks (`withPgBudgetLock`) and duplicate deduction prevention.
  - `pdf.ts` & `activityReportPdf.ts`: Official A4 PDF generators for individual NFA proposals and Event Activity Reports.
  - `pdfCharts.ts` & `reportPdfVisuals.ts`: Vector chart toolkit and unique graphical presentations for the Executive Summary PDF and all 14 institutional report PDFs.
  - `excel.ts`: Multi-sheet Excel budget ingestion, diff preview, and formula-safe ExcelJS exports.
  - `encryption.ts`: AES-256-GCM encryption for resource person bank details.
- **Routes (`src/routes/`):**
  - `auth.ts`, `nfas.ts`, `budgets.ts`, `invoices.ts`, `revenue.ts`, `activityReports.ts`, `reports.ts`, `audit.ts`, `excel.ts`, `projects.ts`, `users.ts`, `admin.ts`.
- **Persistence (`src/store.ts`, `src/db/`):**
  - `pool.ts`: PostgreSQL connection pool with TLS support (`certs/prod-ca-2021.crt` or system CAs).
  - `migrate.ts` & `src/db/migrations/`: Sequential SQL migrations (`001`–`015` with `.down.sql` rollbacks).
  - `sync.ts`: Authoritative store hydration and transactional persistence (`DATA_SOURCE=postgres` vs `json`).

For detailed frontend-backend-database mapping, see [docs/architecture/frontend-backend-database-mapping.md](./architecture/frontend-backend-database-mapping.md).
