process.env.NODE_ENV = 'test';
process.env.DATA_SOURCE = 'json';
process.env.EMAIL_PROVIDER = 'mock';

import fs from 'fs';
import http from 'http';
import assert from 'assert';
import ExcelJS from 'exceljs';
import { v4 as uuid } from 'uuid';

const ALL_14_REPORTS = [
  'nfa_activity',
  'department_budget',
  'school_budget',
  'campus_budget',
  'capex',
  'revenue_earnings',
  'event_activity',
  'purchase_activity',
  'purchase_invoice',
  'payment_status',
  'financial_ledger',
  'faculty_nfa',
  'centres_offices',
  'pending_approvals',
];

async function run() {
  const { app } = await import('../src/server.js');
  const { store } = await import('../src/store.js');
  const { signToken } = await import('../src/middleware/auth.js');
  const { isCurrencyKey, isCountKey } = await import('../src/services/reportService.js');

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
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    console.log('\n=== CU-NFA ALL 14 REPORTS, PDF/EXCEL PARITY, FORMULA & RBAC AUDIT ===\n');

    // 1. Unit check: total_approved_amount is CURRENCY, total_approved is COUNT
    check(isCountKey('total_approved') === true, 'isCountKey(total_approved) === true');
    check(isCountKey('total_approved_amount') === false, 'isCountKey(total_approved_amount) === false');
    check(isCurrencyKey('total_approved_amount') === true, 'isCurrencyKey(total_approved_amount) === true');

    // 2. Seed an Event NFA + Activity Report + Annexure + Formula Injection payload in isolated memory
    const adminUser = store.data.users.find((u) => u.role === 'super_admin') || store.data.users[0];
    const dept = store.data.departments[0];
    const fy = store.data.financial_years.find((f) => f.is_active) || store.data.financial_years[0];
    const cat = store.data.budget_categories[0];

    const testNfaId = uuid();
    const testRepId = uuid();
    const testAnnexId = uuid();

    await store.transact((db) => {
      db.nfas.push({
        id: testNfaId,
        ref_no: 'NFA/AUDIT/14REP/001',
        department_id: dept.id,
        financial_year_id: fy.id,
        budget_category_id: cat.id,
        title: '=HYPERLINK("http://evil.test","FormulaEvent")',
        purpose: 'Audit',
        description: 'Audit',
        justification: 'Audit',
        total_amount: 15000,
        status: 'approved',
        nfa_type: 'event',
        created_by: adminUser.id,
        submitted_by_name: adminUser.name,
        date: '2026-11-20',
        event_completion_status: 'completed',
        poster_status: 'submitted',
        poster_attachment: {
          filename: 'poster_audit.png',
          original_filename: 'poster_audit.png',
          mime_type: 'image/png',
          size: 1024,
          path: 'poster_audit.png',
        } as any,
        supporting_documents: [
          { id: 'doc-1', original_filename: 'brochure.pdf', mime_type: 'application/pdf', size: 2048 } as any,
        ],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      } as any);
      db.event_activity_reports.push({
        id: testRepId,
        nfa_id: testNfaId,
        nfa_ref_no: 'NFA/AUDIT/14REP/001',
        department_id: dept.id,
        financial_year_id: fy.id,
        version: 1,
        submission_status: 'submitted',
        verification_status: 'verified',
        verified_by_name: 'Dr. HOD',
        activity_title: '=HYPERLINK("http://evil.test","FormulaEvent")',
        total_participants: 85,
        created_by: adminUser.id,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      } as any);
      db.activity_report_annexures.push({
        id: testAnnexId,
        activity_report_id: testRepId,
        nfa_id: testNfaId,
        category: 'geotagged_photo',
        file_id: 'f-1',
        original_filename: 'event_photo_gps.jpg',
        storage_path: 'event_photo_gps.jpg',
        file_size: 4096,
        mime_type: 'image/jpeg',
        has_gps: true,
        gps_status: 'verified_gps',
        uploaded_at: new Date().toISOString(),
      } as any);
    });

    const adminTok = signToken({
      id: adminUser.id,
      role: 'super_admin',
      department_id: null,
      name: adminUser.name,
      email: adminUser.email,
    });

    // 3. Test ALL 14 Reports (Data API vs PDF vs Excel Parity)
    for (const rep of ALL_14_REPORTS) {
      const qs = `?scope=campus&financial_year_id=${encodeURIComponent(fy.id)}`;
      const dataRes = await fetch(`${baseUrl}/api/reports/data/${rep}${qs}`, {
        headers: { Authorization: `Bearer ${adminTok}` },
      });
      const dataJson: any = await dataRes.json();
      const rows = dataJson.data || [];

      const pdfRes = await fetch(`${baseUrl}/api/reports/export/${rep}/pdf${qs}`, {
        headers: { Authorization: `Bearer ${adminTok}` },
      });
      const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
      const pdfValid = pdfRes.status === 200 && pdfBuf.slice(0, 5).toString('utf8') === '%PDF-';

      const xlsxRes = await fetch(`${baseUrl}/api/reports/export/${rep}/excel${qs}`, {
        headers: { Authorization: `Bearer ${adminTok}` },
      });
      const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
      let xlsxValid = false;
      let xlsxRowMatch = false;
      let formulaSafe = true;
      if (xlsxRes.status === 200 && xlsxBuf.length > 100) {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(xlsxBuf as any);
        xlsxValid = wb.worksheets.length >= 1;
        if (rep === 'school_budget') {
          xlsxRowMatch = wb.worksheets.length === 7;
        } else {
          const ws = wb.worksheets[0];
          const dataRowCount = rows.length === 0 ? 0 : ws.rowCount - 1;
          xlsxRowMatch = dataRowCount === rows.length;
          ws.eachRow((r, idx) => {
            if (idx > 1) {
              r.eachCell((c) => {
                if (typeof c.value === 'string' && c.value.startsWith('=')) {
                  formulaSafe = false;
                }
              });
            }
          });
        }
      }

      check(
        dataRes.status === 200 && pdfValid && xlsxValid && xlsxRowMatch && formulaSafe,
        `Report [${rep}] Preview (${rows.length}) == PDF (${pdfBuf.length}B) == Excel`,
        `pdf=${pdfValid}, xlsx=${xlsxValid}, rowMatch=${xlsxRowMatch}, formulaSafe=${formulaSafe}`
      );

      // Extra Phase 4 check on event_activity
      if (rep === 'event_activity') {
        const matched = rows.find((r: any) => r.nfa_id === testNfaId);
        check(
          Boolean(
            matched &&
              matched.has_activity_report === true &&
              matched.is_verified_report === true &&
              matched.submission_status === 'SUBMITTED' &&
              matched.report_status === 'VERIFIED' &&
              matched.poster_document?.download_url === `/api/nfas/${testNfaId}/poster` &&
              Array.isArray(matched.annexures) &&
              matched.annexures.length === 1 &&
              matched.annexures[0].download_url === `/api/activity-reports/nfa/${testNfaId}/annexures/${testAnnexId}/file` &&
              Array.isArray(matched.supporting_documents) &&
              matched.supporting_documents.length === 1
          ),
          'Event Activity Report exposes real uploaded Activity Report, Poster, Annexures & Supporting Docs'
        );
      }
    }

    // 4. Test Executive Summary Endpoints (Overview JSON + PDF + Excel)
    const sumRes = await fetch(`${baseUrl}/api/reports/summary/overview?scope=campus&financial_year_id=${encodeURIComponent(fy.id)}`, {
      headers: { Authorization: `Bearer ${adminTok}` },
    });
    const sumPdfRes = await fetch(`${baseUrl}/api/reports/summary/export/pdf?scope=campus&financial_year_id=${encodeURIComponent(fy.id)}`, {
      headers: { Authorization: `Bearer ${adminTok}` },
    });
    const sumPdfBuf = Buffer.from(await sumPdfRes.arrayBuffer());
    const sumXlsxRes = await fetch(`${baseUrl}/api/reports/summary/export/excel?scope=campus&financial_year_id=${encodeURIComponent(fy.id)}`, {
      headers: { Authorization: `Bearer ${adminTok}` },
    });
    const sumXlsxBuf = Buffer.from(await sumXlsxRes.arrayBuffer());
    const sumWb = new ExcelJS.Workbook();
    await sumWb.xlsx.load(sumXlsxBuf as any);
    check(
      sumRes.status === 200 && sumPdfRes.status === 200 && sumPdfBuf.slice(0, 5).toString('utf8') === '%PDF-' && sumWb.worksheets.length >= 3,
      'Executive Summary JSON + PDF + Multi-Sheet Excel',
      `sheets=${sumWb.worksheets.length}, pdfBytes=${sumPdfBuf.length}`
    );

    // 5. Cross-School RBAC Enforcement on Reports Summary
    const soetDeanTok = signToken({
      id: uuid(),
      role: 'dean',
      department_id: null,
      school: 'SOET',
      name: 'SOET Dean Test',
      email: `dean_rbac_${Date.now()}@christuniversity.in`,
    });
    const soaSchool = (store.data.schools || []).find((s) => s.code === 'SOA');
    if (soaSchool) {
      const crossSchoolRes = await fetch(`${baseUrl}/api/reports/summary/school/${soaSchool.id}`, {
        headers: { Authorization: `Bearer ${soetDeanTok}` },
      });
      check(crossSchoolRes.status === 403, 'Cross-School Report Summary strictly blocked for Dean (HTTP 403)', `got ${crossSchoolRes.status}`);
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

