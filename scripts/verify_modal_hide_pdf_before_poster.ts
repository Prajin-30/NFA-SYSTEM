process.env.NODE_ENV = 'test';
process.env.DATA_SOURCE = 'json';
process.env.EMAIL_PROVIDER = 'mock';

import fs from 'fs';
import http from 'http';
import path from 'path';
import puppeteer from 'puppeteer-core';
import { v4 as uuid } from 'uuid';

async function run() {
  const { app } = await import('../src/server.js');
  const { store } = await import('../src/store.js');
  const { signToken } = await import('../src/middleware/auth.js');
  (store as any).isPostgres = false;
  const origDb = fs.readFileSync('data/db.json', 'utf8');

  let passed = 0;
  let failed = 0;
  function check(cond: boolean, label: string, detail = '') {
    if (cond) {
      passed++;
      console.log(`  [PASS] ${label}${detail ? ` — ${detail}` : ''}`);
    } else {
      failed++;
      console.error(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
    }
  }

  const server = http.createServer(app);
  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => res());
  });
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  const browser = await puppeteer.launch({
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    console.log('\n=== CHROMIUM NFA DETAILS MODAL: HIDE PDF BEFORE POSTER AUDIT ===\n');

    const dept = store.data.departments[0];
    const fy = store.data.financial_years.find((f) => f.is_active) || store.data.financial_years[0];
    const cat = store.data.budget_categories[0];
    const faculty = store.data.users.find((u) => u.role === 'faculty') || store.data.users[0];
    const admin = store.data.users.find((u) => u.role === 'super_admin') || store.data.users[0];

    const pendingId = uuid();
    const legacyId = uuid();
    const purchaseId = uuid();
    const now = new Date().toISOString();

    await store.transact((db) => {
      db.nfas.push(
        {
          id: pendingId,
          ref_no: 'NFA/TEST/MODAL/PENDING',
          department_id: dept.id,
          financial_year_id: fy.id,
          budget_category_id: cat.id,
          title: 'Test Event Pending Poster',
          purpose: 'Modal Audit',
          description: 'Modal Audit',
          justification: 'Modal Audit',
          total_amount: 10000,
          status: 'approved',
          nfa_type: 'event',
          created_by: faculty.id,
          submitted_by_name: faculty.name,
          date: '2026-12-20',
          poster_status: 'pending_upload',
          created_at: now,
          updated_at: now,
        } as any,
        {
          id: legacyId,
          ref_no: 'NFA/TEST/MODAL/LEGACY-0029',
          department_id: dept.id,
          financial_year_id: fy.id,
          budget_category_id: cat.id,
          title: 'AI Research Conference (Legacy not_required Test)',
          purpose: 'Modal Audit',
          description: 'Modal Audit',
          justification: 'Modal Audit',
          total_amount: 20000,
          status: 'approved',
          nfa_type: 'event',
          created_by: faculty.id,
          submitted_by_name: faculty.name,
          date: '2026-12-20',
          poster_status: 'not_required',
          created_at: now,
          updated_at: now,
        } as any,
        {
          id: purchaseId,
          ref_no: 'NFA/TEST/MODAL/PURCHASE',
          department_id: dept.id,
          financial_year_id: fy.id,
          budget_category_id: cat.id,
          title: 'Test Purchase NFA',
          purpose: 'Modal Audit',
          description: 'Modal Audit',
          justification: 'Modal Audit',
          total_amount: 30000,
          status: 'approved',
          nfa_type: 'purchase',
          created_by: faculty.id,
          submitted_by_name: faculty.name,
          date: '2026-12-20',
          poster_status: 'not_required',
          created_at: now,
          updated_at: now,
        } as any
      );
    });

    const facTok = signToken({ id: faculty.id, role: 'faculty', department_id: dept.id, name: faculty.name, email: faculty.email });
    const adminTok = signToken({ id: admin.id, role: 'super_admin', department_id: null, name: admin.name, email: admin.email });

    const inspectModal = async (page: puppeteer.Page, nfaId: string) => {
      await page.evaluate((id) => (window as any).openNfa(id), nfaId);
      await new Promise((r) => setTimeout(r, 700));
      return page.evaluate(() => {
        const modal = document.querySelector('#modalRoot') || document.querySelector('.modal') || document.body;
        const text = modal ? modal.textContent || '' : '';
        const buttons = modal ? Array.from(modal.querySelectorAll('button')).map((b) => b.textContent?.trim() || '') : [];
        const hasAnyPdfBtn = buttons.some((t) => /download official pdf|official pdf|unlock pdf/i.test(t));
        const hasUploadPosterBtn = buttons.some((t) => /upload & submit approved poster/i.test(t));
        const hasPendingBadge = text.includes('Approved — Poster Submission Pending');
        return { hasAnyPdfBtn, hasUploadPosterBtn, hasPendingBadge, buttons };
      });
    };

    // Faculty session
    const facPage = await browser.newPage();
    await facPage.setViewport({ width: 1366, height: 820 });
    await facPage.evaluateOnNewDocument((t, u) => {
      localStorage.setItem('token', t);
      localStorage.setItem('user', JSON.stringify(u));
    }, facTok, { id: faculty.id, name: faculty.name, email: faculty.email, role: 'faculty', department_id: dept.id });
    await facPage.goto(`${base}/`, { waitUntil: 'networkidle2', timeout: 20000 });

    // 1 & 2. Approved Event NFA with pending_upload -> ZERO PDF buttons in modal + upload visible
    const m1 = await inspectModal(facPage, pendingId);
    check(!m1.hasAnyPdfBtn && m1.hasUploadPosterBtn && m1.hasPendingBadge, '1-2. Faculty modal (poster_status=pending_upload): ZERO PDF buttons, poster upload & pending badge visible');

    // 3 & 4. Approved Event NFA with legacy not_required (reproducing NFA/ADSE/2026-27/0029) -> ZERO PDF buttons + upload visible
    const m2 = await inspectModal(facPage, legacyId);
    check(!m2.hasAnyPdfBtn && m2.hasUploadPosterBtn && m2.hasPendingBadge, '3-4. Faculty modal (legacy poster_status=not_required): ZERO PDF buttons, poster upload & pending badge visible');

    // 5, 6, 7. Upload valid test poster on legacyId -> re-open modal -> Download Official PDF appears!
    const fileInput = await facPage.$(`#nfaPosterFileInput_${legacyId}`);
    if (!fileInput) throw new Error('Poster file input not found in modal');
    await fileInput.uploadFile(path.resolve('public/christ-logo.png'));
    await facPage.evaluate((id) => (window as any).uploadApprovedEventPoster(id), legacyId);
    await new Promise((r) => setTimeout(r, 1200));

    const m3 = await facPage.evaluate(() => {
      const modal = document.querySelector('#modalRoot') || document.querySelector('.modal') || document.body;
      const buttons = modal ? Array.from(modal.querySelectorAll('button')).map((b) => b.textContent?.trim() || '') : [];
      return {
        hasOfficialPdfBtn: buttons.some((t) => t === 'Download Official PDF'),
        hasSubmittedBadge: (modal?.textContent || '').includes('Poster: SUBMITTED'),
      };
    });
    check(m3.hasOfficialPdfBtn && m3.hasSubmittedBadge, '5-7. After poster submission & refresh: "Download Official PDF" appears in modal');

    // 8. Backend allows owner to download PDF after submission
    const pdfRes = await fetch(`${base}/api/nfas/${legacyId}/pdf`, { headers: { Authorization: `Bearer ${facTok}` } });
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    check(pdfRes.status === 200 && pdfBuf.subarray(0, 5).toString('ascii') === '%PDF-', '8. Backend allows owner to download Official PDF after submission (HTTP 200 %PDF-)');

    // 9a. Purchase NFA -> Faculty still sees Download Official PDF
    const mPurch = await inspectModal(facPage, purchaseId);
    check(mPurch.hasAnyPdfBtn, '9a. Approved Purchase NFA: Faculty still sees "Download Official PDF"');
    await facPage.close();

    // 9b. Super Admin -> still sees Download Official PDF on pending_upload Event NFA
    const adminPage = await browser.newPage();
    await adminPage.setViewport({ width: 1366, height: 820 });
    await adminPage.evaluateOnNewDocument((t, u) => {
      localStorage.setItem('token', t);
      localStorage.setItem('user', JSON.stringify(u));
    }, adminTok, { id: admin.id, name: admin.name, email: admin.email, role: 'super_admin', department_id: null });
    await adminPage.goto(`${base}/`, { waitUntil: 'networkidle2', timeout: 20000 });
    const mAdmin = await inspectModal(adminPage, pendingId);
    check(mAdmin.hasAnyPdfBtn, '9b. Authorized Super Admin: retains "Download Official PDF" on pending Event NFA');
    await adminPage.close();

    console.log(`\n=== SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
    if (failed > 0) process.exit(1);
  } finally {
    await browser.close();
    server.close();
    fs.writeFileSync('data/db.json', origDb, 'utf8');
  }
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
