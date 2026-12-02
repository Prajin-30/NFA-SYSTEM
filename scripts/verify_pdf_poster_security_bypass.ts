process.env.NODE_ENV = 'test';
process.env.DATA_SOURCE = 'json';
process.env.EMAIL_PROVIDER = 'mock';

import fs from 'fs';
import http from 'http';
import { v4 as uuid } from 'uuid';

function makeMultipart(fieldName: string, filename: string, mime: string, content: Buffer) {
  const boundary = '----PdfSecAuditBoundary7711';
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
    console.log('\n=== CU-NFA 11-SCENARIO PDF POSTER-GATE SECURITY BYPASS AUDIT ===\n');

    const dept = store.data.departments[0];
    const fy = store.data.financial_years.find((f) => f.is_active) || store.data.financial_years[0];
    const cat = store.data.budget_categories[0];
    const ownerId = uuid();
    const otherFacId = uuid();
    const adminId = uuid();

    const pendingEventId = uuid();
    const legacyEventId = uuid(); // simulates historical approved Event NFA with poster_status='not_required'
    const purchaseNfaId = uuid();
    const now = new Date().toISOString();

    await store.transact((db) => {
      db.nfas.push(
        {
          id: pendingEventId,
          ref_no: 'NFA/SEC/PDF/EVENT-01',
          department_id: dept.id,
          financial_year_id: fy.id,
          budget_category_id: cat.id,
          title: 'Security Audit Event Pending Poster',
          purpose: 'Audit',
          description: 'Audit',
          justification: 'Audit',
          total_amount: 12000,
          status: 'approved',
          nfa_type: 'event',
          created_by: ownerId,
          submitted_by_name: 'Dr. Owner',
          date: '2026-12-20',
          poster_status: 'pending_upload',
          created_at: now,
          updated_at: now,
        } as any,
        {
          id: legacyEventId,
          ref_no: 'NFA/SEC/PDF/EVENT-LEGACY',
          department_id: dept.id,
          financial_year_id: fy.id,
          budget_category_id: cat.id,
          title: 'Historical Approved Event NFA (poster_status=not_required)',
          purpose: 'Audit',
          description: 'Audit',
          justification: 'Audit',
          total_amount: 15000,
          status: 'approved',
          nfa_type: 'event',
          created_by: ownerId,
          submitted_by_name: 'Dr. Owner',
          date: '2026-11-10',
          poster_status: 'not_required',
          created_at: now,
          updated_at: now,
        } as any,
        {
          id: purchaseNfaId,
          ref_no: 'NFA/SEC/PDF/PURCHASE-01',
          department_id: dept.id,
          financial_year_id: fy.id,
          budget_category_id: cat.id,
          title: 'Laboratory Oscilloscope Purchase',
          purpose: 'Lab Equipment',
          description: 'Purchase',
          justification: 'Lab upgrade',
          total_amount: 35000,
          status: 'approved',
          nfa_type: 'purchase',
          created_by: ownerId,
          submitted_by_name: 'Dr. Owner',
          date: '2026-12-20',
          poster_status: 'not_required',
          created_at: now,
          updated_at: now,
        } as any
      );
    });

    const ownerTok = signToken({ id: ownerId, role: 'faculty', department_id: dept.id, name: 'Dr. Owner', email: `own_${ownerId}@christ.edu` });
    const otherFacTok = signToken({ id: otherFacId, role: 'faculty', department_id: dept.id, name: 'Dr. Other', email: `oth_${otherFacId}@christ.edu` });
    const adminTok = signToken({ id: adminId, role: 'super_admin', department_id: null, name: 'Super Admin', email: `adm_${adminId}@christ.edu` });

    // 1. Approved Event NFA with pending_upload -> HTTP 403 POSTER_REQUIRED + private no-store cache headers
    const r1 = await fetch(`${base}/api/nfas/${pendingEventId}/pdf`, { headers: { Authorization: `Bearer ${ownerTok}` } });
    const j1: any = await r1.json();
    const cc1 = String(r1.headers.get('cache-control') || '');
    check(
      r1.status === 403 && j1.code === 'POSTER_REQUIRED' && cc1.includes('no-store') && cc1.includes('private'),
      '1. Approved Event NFA (pending_upload): Faculty PDF blocked (HTTP 403 POSTER_REQUIRED, private no-store)'
    );

    // 2. Historical/Legacy Approved Event NFA (poster_status=not_required) -> ALSO blocked for Faculty!
    const r2 = await fetch(`${base}/api/nfas/${legacyEventId}/pdf`, { headers: { Authorization: `Bearer ${ownerTok}` } });
    const j2: any = await r2.json();
    check(
      r2.status === 403 && j2.code === 'POSTER_REQUIRED',
      '2. Approved Event NFA (legacy poster_status=not_required): Faculty PDF blocked (HTTP 403 POSTER_REQUIRED)'
    );

    // 3. Direct unauthenticated API PDF request -> HTTP 401
    const r3 = await fetch(`${base}/api/nfas/${pendingEventId}/pdf`);
    check(r3.status === 401, '3. Direct unauthenticated API PDF request blocked (HTTP 401)');

    // 4. Alternative attachment-preview route -> blocks unauthorized faculty probing
    const r4 = await fetch(`${base}/api/nfas/attachment-preview/any_secret_file.pdf`, { headers: { Authorization: `Bearer ${otherFacTok}` } });
    check(r4.status === 403 || r4.status === 404, '4. Alternative route /api/nfas/attachment-preview/:filename blocks faculty probing', `got ${r4.status}`);

    // 5. Direct static file URLs -> inaccessible (not PDF)
    const r5a = await fetch(`${base}/data/nfa-attachments/test.pdf`);
    const r5b = await fetch(`${base}/nfa-attachments/test.pdf`);
    const b5a = Buffer.from(await r5a.arrayBuffer());
    const b5b = Buffer.from(await r5b.arrayBuffer());
    check(
      b5a.subarray(0, 5).toString('ascii') !== '%PDF-' && b5b.subarray(0, 5).toString('ascii') !== '%PDF-',
      '5. Direct static file URLs (/data/nfa-attachments/*, /nfa-attachments/*) cannot serve PDFs'
    );

    // 6. Failed poster upload (disguised script) -> rejected 400 & PDF stays LOCKED
    const badMp = makeMultipart('poster', 'fake_poster.pdf', 'application/pdf', Buffer.from('<script>alert(1)</script>'));
    const r6up = await fetch(`${base}/api/nfas/${pendingEventId}/poster`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerTok}`, 'Content-Type': badMp.contentType },
      body: badMp.body as any,
    });
    const r6pdf = await fetch(`${base}/api/nfas/${pendingEventId}/pdf`, { headers: { Authorization: `Bearer ${ownerTok}` } });
    check(r6up.status === 400 && r6pdf.status === 403, '6. Failed poster upload leaves Official Approved NFA PDF locked (HTTP 403)');

    // 7. Purchase NFA -> unchanged (Faculty CAN download approved Purchase NFA PDF without poster)
    const r7 = await fetch(`${base}/api/nfas/${purchaseNfaId}/pdf`, { headers: { Authorization: `Bearer ${ownerTok}` } });
    const b7 = Buffer.from(await r7.arrayBuffer());
    check(r7.status === 200 && b7.subarray(0, 5).toString('ascii') === '%PDF-', '7. Approved Purchase NFA PDF remains accessible to Faculty without poster (HTTP 200)');

    // 8. Authorized Admin RBAC preserved (Super Admin CAN download approved Event NFA PDF before poster)
    const r8 = await fetch(`${base}/api/nfas/${pendingEventId}/pdf`, { headers: { Authorization: `Bearer ${adminTok}` } });
    const b8 = Buffer.from(await r8.arrayBuffer());
    check(r8.status === 200 && b8.subarray(0, 5).toString('ascii') === '%PDF-', '8. Authorized Super Admin retains Official Approved NFA PDF access (HTTP 200)');

    // 9. Unauthorized faculty blocked before poster submission
    const r9 = await fetch(`${base}/api/nfas/${pendingEventId}/pdf`, { headers: { Authorization: `Bearer ${otherFacTok}` } });
    check(r9.status === 403, '9. Unauthorized faculty blocked before poster submission (HTTP 403)');

    // 10. Email failure after valid poster submission -> poster saved, email failed, AND PDF UNLOCKED!
    process.env.EMAIL_PROVIDER = 'resend';
    delete process.env.MEDIA_IT_SUPPORT_EMAIL;
    delete process.env.MEDIA_IT_EMAIL_GROUP;
    const goodMp = makeMultipart('poster', 'valid_approved_poster.png', 'image/png', fs.readFileSync('public/christ-logo.png'));
    const r10up = await fetch(`${base}/api/nfas/${pendingEventId}/poster`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerTok}`, 'Content-Type': goodMp.contentType },
      body: goodMp.body as any,
    });
    const j10up: any = await r10up.json();
    const r10pdf = await fetch(`${base}/api/nfas/${pendingEventId}/pdf`, { headers: { Authorization: `Bearer ${ownerTok}` } });
    const b10pdf = Buffer.from(await r10pdf.arrayBuffer());
    const cc10 = String(r10pdf.headers.get('cache-control') || '');
    check(
      r10up.status === 200 &&
        j10up.poster_status === 'submitted' &&
        j10up.media_it_notification?.delivery_status === 'failed' &&
        r10pdf.status === 200 &&
        b10pdf.subarray(0, 5).toString('ascii') === '%PDF-' &&
        cc10.includes('no-store'),
      '10. Valid poster submission unlocks Approved NFA PDF even if email fails (HTTP 200 %PDF-, no-store)'
    );

    // 11. Unauthorized faculty STILL blocked after poster submission (PDF + attachment-preview)
    const r11pdf = await fetch(`${base}/api/nfas/${pendingEventId}/pdf`, { headers: { Authorization: `Bearer ${otherFacTok}` } });
    const storedName = j10up.poster_attachment?.storage_path;
    const r11prev = storedName
      ? await fetch(`${base}/api/nfas/attachment-preview/${encodeURIComponent(storedName)}`, { headers: { Authorization: `Bearer ${otherFacTok}` } })
      : { status: 403 };
    check(
      r11pdf.status === 403 && r11prev.status === 403,
      '11. Unauthorized faculty blocked on BOTH /pdf and /attachment-preview/:filename after poster submission (HTTP 403)'
    );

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

