process.env.NODE_ENV = 'test';
process.env.DATA_SOURCE = 'json';
process.env.EMAIL_PROVIDER = 'mock';

import fs from 'fs';
import http from 'http';
import puppeteer from 'puppeteer-core';
import { v4 as uuid } from 'uuid';

function makeMultipart(fieldName: string, filename: string, mime: string, content: Buffer) {
  const boundary = '----HodPosterBoundary4411';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
    'utf8'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([head, content, tail]),
  };
}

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

  try {
    console.log('\n=== CU-NFA DEPARTMENT HOD POSTER ACCESS & DASHBOARD AUDIT ===\n');

    const deptA = store.data.departments[0];
    const deptB = store.data.departments.find((d) => d.id !== deptA.id) || deptA;
    const fy = store.data.financial_years.find((f) => f.is_active) || store.data.financial_years[0];
    const cat = store.data.budget_categories[0];

    const ownerFacId = uuid();
    const otherFacId = uuid();
    const sameHodId = uuid();
    const otherHodId = uuid();
    const itAdminId = uuid();
    const superAdminId = uuid();
    const eventNfaId = uuid();
    const purchaseNfaId = uuid();
    const now = new Date().toISOString();

    await store.transact((db) => {
      db.users.push(
        { id: ownerFacId, name: 'Dr. Owner Faculty', email: `own_${ownerFacId}@christ.edu`, role: 'faculty', department_id: deptA.id, is_active: true, created_at: now } as any,
        { id: otherFacId, name: 'Dr. Other Faculty', email: `oth_${otherFacId}@christ.edu`, role: 'faculty', department_id: deptA.id, is_active: true, created_at: now } as any,
        { id: sameHodId, name: 'Dr. DeptA HOD', email: `hoda_${sameHodId}@christ.edu`, role: 'hod', department_id: deptA.id, is_active: true, created_at: now } as any,
        { id: otherHodId, name: 'Dr. DeptB HOD', email: `hodb_${otherHodId}@christ.edu`, role: 'hod', department_id: deptB.id, is_active: true, created_at: now } as any
      );
      db.nfas.push(
        {
          id: eventNfaId,
          ref_no: 'NFA/HOD-TEST/2026-27/0001',
          department_id: deptA.id,
          financial_year_id: fy.id,
          budget_category_id: cat.id,
          title: 'Department AI Workshop 2026',
          purpose: 'Workshop',
          description: 'Workshop',
          justification: 'Workshop',
          total_amount: 14000,
          status: 'approved',
          nfa_type: 'event',
          created_by: ownerFacId,
          submitted_by_name: 'Dr. Owner Faculty',
          date: '2026-12-22',
          poster_status: 'pending_upload',
          created_at: now,
          updated_at: now,
        } as any,
        {
          id: purchaseNfaId,
          ref_no: 'NFA/HOD-TEST/2026-27/PUR-01',
          department_id: deptA.id,
          financial_year_id: fy.id,
          budget_category_id: cat.id,
          title: 'Lab Purchase Item',
          purpose: 'Purchase',
          description: 'Purchase',
          justification: 'Purchase',
          total_amount: 25000,
          status: 'approved',
          nfa_type: 'purchase',
          created_by: ownerFacId,
          submitted_by_name: 'Dr. Owner Faculty',
          date: '2026-12-22',
          poster_status: 'not_required',
          created_at: now,
          updated_at: now,
        } as any
      );
    });

    const ownerTok = signToken({ id: ownerFacId, role: 'faculty', department_id: deptA.id, name: 'Dr. Owner Faculty', email: `own_${ownerFacId}@christ.edu` });
    const otherFacTok = signToken({ id: otherFacId, role: 'faculty', department_id: deptA.id, name: 'Dr. Other Faculty', email: `oth_${otherFacId}@christ.edu` });
    const sameHodTok = signToken({ id: sameHodId, role: 'hod', department_id: deptA.id, name: 'Dr. DeptA HOD', email: `hoda_${sameHodId}@christ.edu` });
    const otherHodTok = signToken({ id: otherHodId, role: 'hod', department_id: deptB.id, name: 'Dr. DeptB HOD', email: `hodb_${otherHodId}@christ.edu` });
    const itAdminTok = signToken({ id: itAdminId, role: 'it_admin', department_id: null, name: 'Media IT', email: `it_${itAdminId}@christ.edu` });
    const adminTok = signToken({ id: superAdminId, role: 'super_admin', department_id: null, name: 'Super Admin', email: `adm_${superAdminId}@christ.edu` });

    // 3. Same-dept HOD cannot access poster BEFORE submission + list excludes pending posters
    const preHodPoster = await fetch(`${base}/api/nfas/${eventNfaId}/poster`, { headers: { Authorization: `Bearer ${sameHodTok}` } });
    const preHodList: any[] = await (await fetch(`${base}/api/nfas/department/submitted-posters`, { headers: { Authorization: `Bearer ${sameHodTok}` } })).json();
    check(
      preHodPoster.status === 403 && !preHodList.some((p) => p.nfa_id === eventNfaId),
      '3. Same-department HOD cannot view/download poster BEFORE submission (HTTP 403) & pending poster hidden from HOD list'
    );

    // 9a. Approved NFA PDF still locked before poster submission
    const prePdf = await fetch(`${base}/api/nfas/${eventNfaId}/pdf`, { headers: { Authorization: `Bearer ${ownerTok}` } });
    check(prePdf.status === 403, '9a. Approved Event NFA PDF still locked before poster submission (HTTP 403)');

    // 1. Faculty submits poster successfully
    const mp = makeMultipart('poster', 'dept_ai_workshop_poster.png', 'image/png', fs.readFileSync('public/christ-logo.png'));
    const upRes = await fetch(`${base}/api/nfas/${eventNfaId}/poster`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerTok}`, 'Content-Type': mp.contentType },
      body: mp.body as any,
    });
    const upJson: any = await upRes.json();
    check(upRes.status === 200 && upJson.poster_status === 'submitted', '1. Faculty uploaded & submitted Approved Event Poster');

    // 2. Same-department HOD CAN view (inline) & download (?download=1) after submission + appears in HOD list
    const postHodInline = await fetch(`${base}/api/nfas/${eventNfaId}/poster`, { headers: { Authorization: `Bearer ${sameHodTok}` } });
    const postHodDownload = await fetch(`${base}/api/nfas/${eventNfaId}/poster?download=1`, { headers: { Authorization: `Bearer ${sameHodTok}` } });
    const postHodList: any[] = await (await fetch(`${base}/api/nfas/department/submitted-posters`, { headers: { Authorization: `Bearer ${sameHodTok}` } })).json();
    check(
      postHodInline.status === 200 &&
        postHodDownload.status === 200 &&
        String(postHodDownload.headers.get('content-disposition') || '').startsWith('attachment;') &&
        postHodList.some((p) => p.nfa_id === eventNfaId && p.ref_no === 'NFA/HOD-TEST/2026-27/0001'),
      '2. Same-department HOD can preview & download submitted poster and sees it in department list'
    );

    // 4. Different-department HOD receives HTTP 403 on poster AND cannot spoof ?department_id=deptA on list!
    const otherHodPoster = await fetch(`${base}/api/nfas/${eventNfaId}/poster`, { headers: { Authorization: `Bearer ${otherHodTok}` } });
    const otherHodSpoofList: any[] = await (
      await fetch(`${base}/api/nfas/department/submitted-posters?department_id=${encodeURIComponent(deptA.id)}`, {
        headers: { Authorization: `Bearer ${otherHodTok}` },
      })
    ).json();
    check(
      otherHodPoster.status === 403 && !otherHodSpoofList.some((p) => p.nfa_id === eventNfaId),
      '4. Different-department HOD blocked (HTTP 403) and spoofed ?department_id query ignored'
    );

    // 5. Another Faculty receives HTTP 403
    const otherFacPoster = await fetch(`${base}/api/nfas/${eventNfaId}/poster`, { headers: { Authorization: `Bearer ${otherFacTok}` } });
    check(otherFacPoster.status === 403, '5. Unauthorized faculty blocked from accessing another faculty poster (HTTP 403)');

    // 6. Media & IT (it_admin) access preserved
    const itPoster = await fetch(`${base}/api/nfas/${eventNfaId}/poster`, { headers: { Authorization: `Bearer ${itAdminTok}` } });
    check(itPoster.status === 200, '6. Authorized Media & IT (it_admin) poster access preserved (HTTP 200)');

    // 7. Super Admin access preserved
    const adminPoster = await fetch(`${base}/api/nfas/${eventNfaId}/poster`, { headers: { Authorization: `Bearer ${adminTok}` } });
    check(adminPoster.status === 200, '7. Authorized Super Admin poster access preserved (HTTP 200)');

    // 8. Purchase NFA unchanged
    const purchPdf = await fetch(`${base}/api/nfas/${purchaseNfaId}/pdf`, { headers: { Authorization: `Bearer ${ownerTok}` } });
    check(purchPdf.status === 200, '8. Purchase NFA workflow unchanged (Faculty downloads PDF HTTP 200)');

    // 9b. Owner Faculty PDF unlocked after submission
    const postPdf = await fetch(`${base}/api/nfas/${eventNfaId}/pdf`, { headers: { Authorization: `Bearer ${ownerTok}` } });
    check(postPdf.status === 200, '9b. Owner Faculty Approved Event NFA PDF unlocked after poster submission (HTTP 200)');

    // 10. Real Chromium HOD Dashboard UI check
    const browser = await puppeteer.launch({
      executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1366, height: 820 });
      await page.evaluateOnNewDocument((t, u) => {
        localStorage.setItem('token', t);
        localStorage.setItem('user', JSON.stringify(u));
      }, sameHodTok, { id: sameHodId, name: 'Dr. DeptA HOD', email: `hoda_${sameHodId}@christ.edu`, role: 'hod', department_id: deptA.id });
      await page.goto(`${base}/`, { waitUntil: 'networkidle2', timeout: 20000 });
      await new Promise((r) => setTimeout(r, 800));
      const uiText = await page.evaluate(() => document.getElementById('hodSubmittedPostersSection')?.textContent || '');
      check(
        uiText.includes('Department Submitted Event Posters') &&
          uiText.includes('NFA/HOD-TEST/2026-27/0001') &&
          uiText.includes('Department AI Workshop 2026') &&
          uiText.includes('Dr. Owner Faculty') &&
          uiText.includes('Preview Poster') &&
          uiText.includes('Download'),
        '10. HOD Dashboard renders Department Submitted Event Posters card with Preview & Download actions'
      );
      await page.close();
    } finally {
      await browser.close();
    }

    console.log(`\n=== SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
    if (failed > 0) process.exit(1);
  } finally {
    server.close();
    fs.writeFileSync('data/db.json', origDb, 'utf8');
  }
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});

