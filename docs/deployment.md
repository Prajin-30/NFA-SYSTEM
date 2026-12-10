# CU-NFA Deployment Guide (Render + Supabase)

## Infrastructure
- **Application Host:** Render Web Service (`https://nfa-system.onrender.com`)
- **Database & Auth:** Supabase PostgreSQL + Supabase Auth
- **Repository:** `https://github.com/Prajin-30/NFA-SYSTEM` (`main` branch)
- **Node Version:** `>=22.0.0` (see `.node-version` and `package.json`)

## Build & Start Commands
- **Install:** `npm install`
- **Build:** `npm run build` (`tsc` → `dist/`)
- **Start:** `npm start` (`tsx src/server.ts`)

## Required Production Environment Variables
Configure these in the Render Dashboard (never commit `.env` or secrets):
- `APP_ENV=production`
- `DATA_SOURCE=postgres`
- `DATABASE_URL` (Supabase pooler connection string)
- `DATABASE_SSL=true`
- `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
- `JWT_SECRET` (minimum 32 characters)
- `BANK_DETAILS_ENCRYPTION_KEY` (dedicated AES-256 key, minimum 32 characters, decoupled from `JWT_SECRET`)
- `APPROVED_EMAIL_DOMAINS=christuniversity.in,christ.edu`
- `EMAIL_PROVIDER` (`mock` or `resend`), `EMAIL_TEST_MODE`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`

## Health Check & Rollback
- **Health Endpoint:** `GET /api/health` returns `{ ok: true, env: { db_connected, supabase_auth_ok, ... } }`.
- **Rollback & Disaster Recovery:** See [docs/deployment/rollback-and-disaster-recovery.md](./deployment/rollback-and-disaster-recovery.md) and [docs/deployment/database-backup-and-migration-report.md](./deployment/database-backup-and-migration-report.md).
