# CU-NFA — CHRIST University Need-For-Approval & Budget Management System

Institutional financial governance, multi-stage Need-For-Approval (NFA) workflow, dynamic department/school/centre budget tracking, and analytical PDF/Excel reporting platform for **CHRIST (Deemed to be University), Bengaluru – Kengeri Campus**.

---

## Institutional Roles
- **Faculty:** Create, edit, and submit Event & Purchase NFAs, upload activity reports/annexures, and record event revenues.
- **HOD:** Review and recommend/return department-level NFAs and monitor department budgets.
- **Dean's Office / Associate Dean / Dean:** Verify eligibility and grant academic/school-level approvals across Workflows A, B, and C.
- **Finance Office / Finance Head:** Verify budgets, invoices, honorariums, and revenue collections; grant final financial sanction.
- **Director:** Institutional executive approval and campus-wide reporting oversight.
- **Super Admin / IT Admin:** User onboarding, budget master Excel import/rollover, security audit logs, and system administration.

## Tech Stack
- **Backend:** Node.js (`>=22.0.0`), TypeScript, Express 4, PDFKit, ExcelJS, Multer, Helmet, Express Rate Limit
- **Database & Auth:** Supabase PostgreSQL (`pg` with TLS), Supabase Auth (`@supabase/supabase-js`), JWT + TOTP MFA (`speakeasy`)
- **Frontend:** Vanilla HTML5/CSS3/JS (`public/index.html`, `public/nfa-create.html`)

## Project Structure
```text
├── certs/                  # Public TLS CA certificate (prod-ca-2021.crt)
├── data/                   # Runtime local store (gitignored; see data/db.sample.json)
├── docs/                   # Architecture, deployment, security, testing & audit reports
│   └── audits/             # Historical audit & verification reports
├── public/                 # Static frontend SPA (index.html, nfa-create.html, assets)
├── scripts/                # Verification, backup, migration, and syntax scripts
│   └── archive/            # Archived one-off diagnostic & legacy verification scripts
├── src/
│   ├── db/                 # PG pool, migrations (001–015), sync & foundational seeders
│   ├── lib/                # Budget engine, PDF/Excel generators, vector charts, encryption
│   ├── middleware/         # JWT/Supabase auth, RBAC, emergency read-only freeze
│   ├── routes/             # Express REST API routers
│   └── services/           # Business services (reports, notifications, storage, security)
└── templates/              # Master Excel budget template (reference.xlsx)
```

## Local Setup
1. **Install dependencies:**
   ```bash
   npm install
   ```
2. **Configure environment:**
   Copy `.env.example` to `.env` and fill in your local/staging values.
   For isolated offline JSON testing (`DATA_SOURCE=json`), copy `data/db.sample.json` to `data/db.json` (if not already present).
3. **Build & run:**
   ```bash
   npm run build
   npm run dev
   ```

## Environment Variables (from `.env.example`)

| Variable | Description | Default / Example |
|---|---|---|
| `APP_ENV` | Runtime environment (`development`, `staging`, `production`, `demo`) | `development` |
| `DATA_SOURCE` | Persistence backend (`postgres` or `json`) | `postgres` |
| `PORT` | HTTP server port | `4000` |
| `JWT_SECRET` | Secret for signing Express session JWTs (min 32 chars) | *(secret)* |
| `BANK_DETAILS_ENCRYPTION_KEY` | Dedicated AES-256 key for resource person bank details (min 32 chars) | *(secret)* |
| `DATABASE_URL` | Supabase PostgreSQL connection string | *(secret)* |
| `DATABASE_SSL` | Enable verified TLS (`true` in cloud/production) | `true` |
| `PG_CA_CERT` | Optional path to custom CA certificate file | *(empty)* |
| `SUPABASE_URL` | Supabase project URL | `https://<ref>.supabase.co` |
| `SUPABASE_PUBLISHABLE_KEY` | Supabase client-facing anon/publishable key | *(key)* |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase server-side service role key (confidential) | *(secret)* |
| `APPROVED_EMAIL_DOMAINS` | Comma-separated institutional email domains | `christuniversity.in,christ.edu` |
| `EMAIL_PROVIDER` | Notification provider (`mock` or `resend`) | `mock` |
| `EMAIL_TEST_MODE` | Enable Super Admin email testing UI (`true` / `false`) | `true` |
| `RESEND_API_KEY` | Resend API key (backend only) | *(secret)* |
| `RESEND_FROM_EMAIL` | Sender email for Resend notifications | `onboarding@resend.dev` |
| `RESEND_TEST_RECIPIENT` | Test recipient email for Super Admin email testing | *(email)* |

## Available Scripts
- `npm run dev` — Start development server with `tsx watch`
- `npm run build` — Compile TypeScript (`tsc` → `dist/`)
- `npm start` — Run server (`tsx src/server.ts`)
- `npm run lint` — Run ESLint across `src/`
- `npm run format` / `npm run format:check` — Format or check formatting with Prettier
- `npm run check:frontend` — Validate inline JS & event handlers in `public/index.html`
- `npm test` — Run frontend syntax check and master upgrade verification suite

## Deployment (Render)
See [docs/deployment.md](./docs/deployment.md) and [docs/architecture.md](./docs/architecture.md) for Render build/start commands, environment configuration, health checks (`GET /api/health`), and disaster recovery procedures.

## Security Notes
- Never commit `.env`, private keys, or `data/db.json` runtime data.
- Bank account details are encrypted at rest with `BANK_DETAILS_ENCRYPTION_KEY` (AES-256) and masked in unauthorized responses.
- All financial calculations enforce `Available = Allocated - Approved - Pending` with backend RBAC and PostgreSQL row/advisory locking.
