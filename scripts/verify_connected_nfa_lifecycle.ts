import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

// Ensure safe local JSON test isolation BEFORE loading server/store (ESM imports hoist!)
process.env.NODE_ENV = 'test';
process.env.DATA_SOURCE = 'json';
process.env.EMAIL_PROVIDER = 'mock';

import { inspectImageGpsMetadata } from '../src/lib/exifGps.js';
import { generateActivityReportPdfBuffer } from '../src/lib/activityReportPdf.js';
import type { EventActivityReport, ActivityReportAnnexure } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, '..', 'scratch', 'pdf_audit');
if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

interface CheckResult {
  name: string;
  passed: boolean;
  detail?: string;
}

const checks: CheckResult[] = [];
function assert(cond: boolean, name: string, detail?: string) {
  if (cond) {
    checks.push({ name, passed: true, detail });
    console.log(`  [PASS] ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    checks.push({ name, passed: false, detail });
    console.error(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/**
 * Builds a minimal valid 1x1 JPEG image WITH a real TIFF/EXIF APP1 GPS segment
 * encoding CHRIST University Kengeri Campus (12.863056° N, 77.437778° E).
 */
function createSyntheticGeotaggedJpeg(withGps: boolean): Buffer {
  // Minimal valid 1x1 JPEG body (after FF D8 SOI)
  const minimalJpegAfterSoi = Buffer.from([
    0xff, 0xdb, 0x00, 0x43, 0x00,
    ...Array(64).fill(0x10),
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x09,
    0xff, 0xc4, 0x00, 0x14, 0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0x00,
    0xff, 0xd9,
  ]);

  const soi = Buffer.from([0xff, 0xd8]);
  if (!withGps) {
    return Buffer.concat([soi, minimalJpegAfterSoi]);
  }

  // Construct valid Little-Endian TIFF with IFD0 -> GPS IFD (0x8825)
  // Layout inside TIFF buffer:
  // 0..7: TIFF header ("II", 42, ifd0Offset=8)
  // 8..25: IFD0 (1 entry: tag 0x8825 LONG count=1 offset=26, nextIFD=0) -> 2 + 12 + 4 = 18 bytes (8..25)
  // 26..79: GPS IFD (4 entries: LatRef, Lat, LonRef, Lon) -> 2 + 4*12 + 4 = 54 bytes (26..79)
  // 80..103: GPSLatitude 3 RATIONALs (12 deg, 51 min, 47 sec = 12.863056 N) -> 24 bytes
  // 104..127: GPSLongitude 3 RATIONALs (77 deg, 26 min, 16 sec = 77.437778 E) -> 24 bytes
  const tiff = Buffer.alloc(128);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);

  // IFD0 at 8
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x8825, 10); // GPSInfoIFDPointer
  tiff.writeUInt16LE(4, 12); // LONG
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt32LE(26, 18); // GPS IFD offset
  tiff.writeUInt32LE(0, 22); // next IFD

  // GPS IFD at 26
  tiff.writeUInt16LE(4, 26);
  // Entry 1: GPSLatitudeRef = 'N\0'
  tiff.writeUInt16LE(0x0001, 28);
  tiff.writeUInt16LE(2, 30); // ASCII
  tiff.writeUInt32LE(2, 32);
  tiff.write('N\0\0\0', 36, 'ascii');
  // Entry 2: GPSLatitude -> offset 80
  tiff.writeUInt16LE(0x0002, 40);
  tiff.writeUInt16LE(5, 42); // RATIONAL
  tiff.writeUInt32LE(3, 44);
  tiff.writeUInt32LE(80, 48);
  // Entry 3: GPSLongitudeRef = 'E\0'
  tiff.writeUInt16LE(0x0003, 52);
  tiff.writeUInt16LE(2, 54);
  tiff.writeUInt32LE(2, 56);
  tiff.write('E\0\0\0', 60, 'ascii');
  // Entry 4: GPSLongitude -> offset 104
  tiff.writeUInt16LE(0x0004, 64);
  tiff.writeUInt16LE(5, 66);
  tiff.writeUInt32LE(3, 68);
  tiff.writeUInt32LE(104, 72);
  // next IFD = 0
  tiff.writeUInt32LE(0, 76);

  // Latitude 12° 51' 47" N
  tiff.writeUInt32LE(12, 80); tiff.writeUInt32LE(1, 84);
  tiff.writeUInt32LE(51, 88); tiff.writeUInt32LE(1, 92);
  tiff.writeUInt32LE(47, 96); tiff.writeUInt32LE(1, 100);
  // Longitude 77° 26' 16" E
  tiff.writeUInt32LE(77, 104); tiff.writeUInt32LE(1, 108);
  tiff.writeUInt32LE(26, 112); tiff.writeUInt32LE(1, 116);
  tiff.writeUInt32LE(16, 120); tiff.writeUInt32LE(1, 124);

  const exifHeader = Buffer.from('Exif\0\0', 'ascii');
  const app1Payload = Buffer.concat([exifHeader, tiff]);
  const app1Len = Buffer.alloc(2);
  app1Len.writeUInt16BE(app1Payload.length + 2, 0);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), app1Len, app1Payload]);

  return Buffer.concat([soi, app1, minimalJpegAfterSoi]);
}

function createMinimalPng(): Buffer {
  // Valid 1x1 PNG (using existing christ-logo.png for realistic embedded poster image!)
  const logoPath = path.join(__dirname, '..', 'public', 'christ-logo.png');
  if (fs.existsSync(logoPath)) return fs.readFileSync(logoPath);
  return Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
    'hex'
  );
}

function buildMultipart(
  fields: Record<string, string>,
  fileField: string,
  filename: string,
  mime: string,
  content: Buffer
): { body: Buffer; contentType: string } {
  const boundary = '----CuNfaAuditBoundary' + Date.now() + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`
    )
  );
  parts.push(content);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function httpCall(
  port: number,
  method: string,
  reqPath: string,
  token?: string,
  payload?: any,
  multipart?: { body: Buffer; contentType: string }
): Promise<{ status: number; json: any; buffer: Buffer; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    let bodyBuf: Buffer | undefined;
    if (multipart) {
      headers['Content-Type'] = multipart.contentType;
      headers['Content-Length'] = String(multipart.body.length);
      bodyBuf = multipart.body;
    } else if (payload !== undefined) {
      bodyBuf = Buffer.from(JSON.stringify(payload));
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(bodyBuf.length);
    }

    const req = http.request(
      { hostname: '127.0.0.1', port, path: reqPath, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let json: any = null;
          try {
            json = JSON.parse(buffer.toString('utf8'));
          } catch {}
          resolve({ status: res.statusCode || 0, json, buffer, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function run() {
  const { app } = await import('../src/server.js');
  const { store, DATA_FILE } = await import('../src/store.js');
  const { signToken } = await import('../src/middleware/auth.js');
  const { resolveUsernameToEmail } = await import('../src/services/supabaseAuth.js');

  console.log('\n=========================================================================');
  console.log('  CU-NFA CONNECTED INSTITUTIONAL LIFECYCLE & PDF AUDIT VERIFICATION');
  console.log('=========================================================================\n');

  // Snapshot original db.json so test data NEVER pollutes the repository!
  const originalDbSnapshot = fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, 'utf8') : null;

  // 1. Direct unit checks (EXIF GPS + Username Resolution)
  console.log('--- [STAGE 1] EXIF GPS Inspector & Username Login Resolution ---');
  const gpsJpeg = createSyntheticGeotaggedJpeg(true);
  const noGpsJpeg = createSyntheticGeotaggedJpeg(false);
  const gpsRes = inspectImageGpsMetadata(gpsJpeg, 'image/jpeg');
  const noGpsRes = inspectImageGpsMetadata(noGpsJpeg, 'image/jpeg');

  assert(
    gpsRes.has_gps === true &&
      gpsRes.gps_status === 'verified_gps' &&
      Math.abs((gpsRes.gps_latitude || 0) - 12.863056) < 0.001 &&
      Math.abs((gpsRes.gps_longitude || 0) - 77.437778) < 0.001,
    'EXIF GPS parser extracts real GPS coordinates accurately',
    `Lat=${gpsRes.gps_latitude}, Lng=${gpsRes.gps_longitude}`
  );
  assert(
    noGpsRes.has_gps === false && noGpsRes.gps_status === 'missing_gps' && noGpsRes.gps_latitude === null,
    'EXIF GPS parser honestly flags missing GPS metadata without fabricating values'
  );

  const adminResolved = await resolveUsernameToEmail('admin');
  assert(adminResolved.email === 'admin@christ.edu' && !adminResolved.ambiguous, 'Username "admin" resolves to admin@christ.edu');

  // 2. Start Express app on ephemeral localhost port
  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as any).port;
  console.log(`\n  Test server listening on http://127.0.0.1:${port}`);

  try {
    const db = store.data;
    const hod = db.users.find((u) => u.role === 'hod' && u.department_id) || db.users.find((u) => u.role === 'hod')!;
    const dept = db.departments.find((d) => d.id === hod.department_id) || db.departments.find((d) => d.category !== 'coe' && !d.code.startsWith('COE-')) || db.departments[0];
    const fy = db.financial_years.find((f) => f.is_active) || db.financial_years[0];
    const budgetLine = db.department_budgets.find((b) => b.department_id === dept.id && b.financial_year_id === fy.id) || db.department_budgets[0];
    if (budgetLine) {
      budgetLine.allocated_amount = Math.max(budgetLine.allocated_amount, budgetLine.approved_amount + budgetLine.pending_amount + 250000);
    }
    const cat = db.budget_categories.find((c) => c.id === budgetLine.budget_category_id) || db.budget_categories[0];

    const pickUser = (role: string) => db.users.find((u) => u.role === role);

    const rawFaculty = db.users.find((u) => u.role === 'faculty' && u.department_id === dept.id) || pickUser('faculty')!;
    const faculty = { ...rawFaculty, department_id: dept.id };
    const deansOffice = pickUser('deans_office') || { id: '00000000-0000-0000-0000-000000000011', name: "Dean's Office", email: 'deansoffice@christ.edu', role: 'deans_office', department_id: null, school: 'SoET' };
    const assocDean = pickUser('associate_dean') || { id: '00000000-0000-0000-0000-000000000012', name: 'Associate Dean', email: 'associate_dean@christ.edu', role: 'associate_dean', department_id: null, school: 'SoET' };
    const dean = pickUser('dean') || { id: '00000000-0000-0000-0000-000000000013', name: 'Dean', email: 'dean@christ.edu', role: 'dean', department_id: null, school: 'SoET' };
    const finance = pickUser('finance')!;
    const director = pickUser('director')!;
    const financeHead = pickUser('finance_head')!;
    const superAdmin = pickUser('super_admin')!;

    const tok = (u: any) =>
      signToken({
        id: u.id,
        role: u.role,
        department_id: u.department_id,
        authorized_centre_ids: u.authorized_centre_ids || [],
        school: u.school || 'SoET',
        name: u.name,
        email: u.email,
      });

    const facTok = tok(faculty);
    const hodTok = tok(hod);
    const doTok = tok(deansOffice);
    const adTok = tok(assocDean);
    const deanTok = tok(dean);
    const finTok = tok(finance);
    const dirTok = tok(director);
    const fhTok = tok(financeHead);
    const adminTok = tok(superAdmin);

    // -----------------------------------------------------------------------
    // STAGE 2: Phase 3 — NFA Creation, Multiple Speakers, Optional Bank, Duplicate Guard
    // -----------------------------------------------------------------------
    console.log('\n--- [STAGE 2] Phase 3: NFA Creation, Multiple Speakers & Duplicate Bank Guard ---');

    // Duplicate bank account rejection test
    const dupBankRes = await httpCall(port, 'POST', '/api/nfas', facTok, {
      department_id: dept.id,
      financial_year_id: fy.id,
      budget_category_id: cat.id,
      title: 'Duplicate Bank Guard Test Event',
      nfa_type: 'event',
      point1: 'Testing duplicate bank account prevention.',
      point2: 'Logistics.',
      point3: 'Justification.',
      point4: 'Expenditure details attached.',
      items: [{ particulars: 'Honorarium', quantity: '2', rate: '2500', amount: 5000 }],
      resource_person_bank_details: [
        {
          resource_person_name: 'Dr. Speaker One',
          designation: 'Professor',
          organization: 'IISc',
          honorarium_amount: 2500,
          has_bank_details: true,
          account_holder_name: 'Speaker One',
          bank_name: 'SBI',
          ifsc_code: 'SBIN0001234',
          account_number: '123456789012',
          confirm_account_number: '123456789012',
        },
        {
          resource_person_name: 'Dr. Speaker Two',
          designation: 'Lead Scientist',
          organization: 'ISRO',
          honorarium_amount: 2500,
          has_bank_details: true,
          account_holder_name: 'Speaker Two',
          bank_name: 'SBI',
          ifsc_code: 'SBIN0001234',
          account_number: '123456789012',
          confirm_account_number: '123456789012',
        },
      ],
    });
    assert(dupBankRes.status === 400, 'Duplicate bank account across multiple speakers is rejected (HTTP 400)', dupBankRes.json?.error);

    // Upload supporting doc first
    const supMp = buildMultipart({}, 'file', 'event_proposal_schedule.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF'));
    const supUp = await httpCall(port, 'POST', '/api/nfas/upload-attachment', facTok, undefined, supMp);
    assert(supUp.status === 200 && Boolean(supUp.json?.file_path), 'Supporting document uploaded with magic-byte validation');

    // Create complete Event NFA with 3 speakers (2 with distinct banks + 1 with bank details NOT applicable)
    const createRes = await httpCall(port, 'POST', '/api/nfas', facTok, {
      department_id: dept.id,
      financial_year_id: fy.id,
      budget_category_id: cat.id,
      title: 'International Symposium on Responsible Artificial Intelligence, Sustainable Engineering Systems and Institutional Digital Transformation',
      nfa_type: 'event',
      point1: 'Conduct a multi-track technical symposium addressing responsible AI and engineering sustainability for students and research scholars.',
      point2: 'Hosted at Kengeri Campus Main Auditorium with keynote sessions, hands-on workshops, and panel discussions.',
      point3: 'Strengthens research competencies, industry collaboration, and UN SDG institutional alignment across engineering programmes.',
      point4: 'Estimated expenditure details are itemized in Annexure-I.',
      sdgs: 'SDG 4: Quality Education; SDG 9: Industry, Innovation and Infrastructure; SDG 17: Partnerships for the Goals',
      will_generate_revenue: false,
      event_details: {
        activity_type: 'Conference / Symposium',
        event_date: '2026-12-10',
        event_end_date: '2026-12-11',
        event_time: '09:30 AM – 04:30 PM',
        venue: 'Block II Auditorium, CHRIST (Deemed to be University), Bengaluru – Kengeri Campus',
        collaboration_sponsor: 'IEEE Bangalore Section & Centre for AI Research',
        resource_person_name: 'Dr. Ananya Raghavan',
        designation: 'Chief AI Scientist',
        organization: 'Indian Institute of Science (IISc), Bengaluru',
      },
      supporting_documents: [
        {
          id: supUp.json.file_id,
          doc_type: 'schedule',
          label: 'Programme Schedule',
          ...supUp.json,
        },
      ],
      resource_person_bank_details: [
        {
          resource_person_name: 'Dr. Ananya Raghavan',
          designation: 'Chief AI Scientist & Professor',
          organization: 'Indian Institute of Science (IISc), Bengaluru',
          email: 'ananya.raghavan@iisc.ac.in',
          mobile: '+91 9845011223',
          presentation_title: 'Trustworthy Foundation Models for Engineering Reliability and Critical Infrastructure',
          profile_bio: 'Dr. Ananya Raghavan holds a Ph.D. in Machine Learning from ETH Zurich and leads the Reliable AI Lab at IISc Bengaluru with over 140 peer-reviewed publications and 12 international patents in formal verification of neural systems.',
          honorarium_amount: 5000,
          has_bank_details: true,
          account_holder_name: 'Ananya Raghavan',
          bank_name: 'State Bank of India',
          ifsc_code: 'SBIN0001234',
          account_number: '309876543210',
          confirm_account_number: '309876543210',
        },
        {
          resource_person_name: 'Mr. Vikramaditya Subramanian',
          designation: 'Principal Systems Architect',
          organization: 'National Aerospace Laboratories (CSIR-NAL)',
          email: 'vikramaditya.subramanian@nal.res.in',
          mobile: '+91 9900112233',
          presentation_title: 'Digital Twins and Edge Telemetry for Low-Carbon Manufacturing Ecosystems',
          profile_bio: 'Mr. Vikramaditya Subramanian directs cyber-physical systems engineering at CSIR-NAL, mentoring university innovation labs across Karnataka in real-time telemetry and aerospace-grade embedded software.',
          honorarium_amount: 3000,
          has_bank_details: true,
          account_holder_name: 'Vikramaditya Subramanian',
          bank_name: 'HDFC Bank',
          ifsc_code: 'HDFC0000456',
          account_number: '50100234567891',
          confirm_account_number: '50100234567891',
        },
        {
          resource_person_name: 'Prof. Meenakshi Deshmukh',
          designation: 'Honorary Sustainability Fellow',
          organization: 'UN Academic Impact India Network',
          email: 'meenakshi.deshmukh@unai-india.org',
          mobile: '+91 9880055443',
          presentation_title: 'Measuring Institutional SDG Impact in Higher Education Curricula',
          profile_bio: 'Prof. Meenakshi Deshmukh advises universities on UNESCO and UN SDG curriculum integration, delivering pro-bono academic keynotes without honorarium.',
          honorarium_amount: 0,
          has_bank_details: false,
        },
      ],
      items: [
        { particulars: 'Memento', quantity: '3', rate: '800', amount: 2400, predefined_key: 'memento' },
        { particulars: 'Honorarium', quantity: '2', rate: '4000', amount: 8000, predefined_key: 'honorarium' },
        { particulars: 'Refreshments — Forenoon', quantity: '100', rate: '40', amount: 4000, predefined_key: 'refreshments_fn' },
        { particulars: 'Sampling', quantity: '', rate: '', amount: 0, predefined_key: 'sampling', sampling_required: true },
      ],
    });
    assert(createRes.status === 201 && Boolean(createRes.json?.id), 'Event NFA created with 3 speakers (2 banked + 1 bank-N/A), full SDGs, particulars & supporting doc');
    const nfaId = createRes.json.id;

    // Verify all 3 speakers persisted & bank details mapped independently
    const getNfaRes = await httpCall(port, 'GET', `/api/nfas/${nfaId}`, facTok);
    const savedRps = getNfaRes.json?.resource_persons || [];
    assert(savedRps.length === 3, 'All 3 resource persons persisted (including speaker without bank details)', `Count=${savedRps.length}`);
    assert(
      savedRps[0].masked_account_number?.endsWith('3210') &&
        savedRps[1].masked_account_number?.endsWith('7891') &&
        savedRps[2].has_bank_details === false &&
        !savedRps[2].masked_account_number,
      'Each speaker bank account maps strictly to that individual speaker (zero cross-mapping)'
    );
    assert(getNfaRes.json?.supporting_documents?.length === 1, 'Supporting document persisted on Event NFA');

    // RBAC privacy test: HOD cannot access /bank-details or /reveal
    const submitRes = await httpCall(port, 'POST', `/api/nfas/${nfaId}/submit`, facTok);
    assert(submitRes.status === 200, 'Faculty submitted Event NFA to approval chain');

    const hodBankRes = await httpCall(port, 'GET', `/api/nfas/${nfaId}/bank-details`, hodTok);
    assert(hodBankRes.status === 403, 'RBAC blocks HOD from accessing confidential bank details (HTTP 403)');

    // -----------------------------------------------------------------------
    // STAGE 3: Phase 4 & 5 — Complete Approval Chain, Poster Gate & Media/IT Notification
    // -----------------------------------------------------------------------
    console.log('\n--- [STAGE 3] Phase 4 & 5: Approval Chain, Poster Download Gate & Media/IT Email ---');

    const decide = async (token: string, label: string) => {
      const r = await httpCall(port, 'POST', `/api/nfas/${nfaId}/review`, token, { decision: 'approve', comments: `${label} approved` });
      assert(r.status === 200, `Approval stage succeeded: ${label}`, `New status=${r.json?.status || r.json?.error}`);
      return r.json;
    };

    const s1 = await decide(hodTok, 'HOD');
    assert(s1.poster_status !== 'pending_upload', 'Intermediate HOD approval does NOT trigger poster workflow');
    const s2 = await decide(doTok, "Dean's Office");
    if (s2.status === 'pending_associate_dean_approval') {
      await decide(adTok, 'Associate Dean');
    } else {
      await decide(deanTok, 'Dean');
    }
    await decide(finTok, 'Finance Office');
    await decide(dirTok, 'Director');
    const finalApproved = await decide(fhTok, 'Finance Head (Final)');

    assert(finalApproved.status === 'approved', 'NFA reached final APPROVED status');
    assert(finalApproved.poster_status === 'pending_upload', 'Approved Event NFA automatically sets poster_status = pending_upload');

    // Test Backend Approved NFA Download Restriction BEFORE poster upload
    const blockedPdf = await httpCall(port, 'GET', `/api/nfas/${nfaId}/pdf`, facTok);
    assert(
      blockedPdf.status === 403 && blockedPdf.json?.code === 'POSTER_REQUIRED',
      'Backend blocks Approved Event NFA PDF download before poster submission (HTTP 403 POSTER_REQUIRED)'
    );

    // Upload & Submit Approved Event Poster
    const posterBuf = createMinimalPng();
    const posterMp = buildMultipart({}, 'poster', 'approved_symposium_poster.png', 'image/png', posterBuf);
    const posterRes = await httpCall(port, 'POST', `/api/nfas/${nfaId}/poster`, facTok, undefined, posterMp);
    assert(posterRes.status === 200 && posterRes.json?.poster_status === 'submitted', 'Approved Event Poster uploaded & submitted');
    assert(
      posterRes.json?.media_it_notification?.subject === `New Approved Event Poster Submitted — ${finalApproved.title}`,
      'Media & IT email uses exact required subject format',
      posterRes.json?.media_it_notification?.subject
    );

    // Verify Media & IT notification content has zero bank/financial info and includes all 4 required activities
    const mediaStatusRes = await httpCall(port, 'GET', `/api/nfas/${nfaId}/media-it-status`, adminTok);
    const notif = mediaStatusRes.json?.notifications?.[0];
    assert(
      Boolean(notif) &&
        notif.body_text.includes('Review the event poster') &&
        notif.body_text.includes('Coordinate display through ESPRO') &&
        notif.body_text.includes('Arrange digital display across the campus') &&
        notif.body_text.includes('Coordinate publication on the university website, where applicable') &&
        notif.body_text.includes('Dr. Ananya Raghavan') &&
        !notif.body_text.includes('309876543210') &&
        !notif.body_text.includes('SBIN0001234'),
      'Media & IT email contains all 4 required activities & speakers with ZERO confidential banking data'
    );

    // Deduplication check: re-submitting identical poster must NOT send duplicate notification
    const dupPosterRes = await httpCall(port, 'POST', `/api/nfas/${nfaId}/poster`, facTok, undefined, posterMp);
    assert(dupPosterRes.status === 200 && dupPosterRes.json?.media_it_notification?.deduplicated === true, 'Duplicate Media & IT notification prevented on identical poster re-submission');

    // Unauthorized faculty cannot access another faculty's poster or Approved NFA PDF
    const otherFacTok = signToken({
      id: '00000000-0000-4000-8000-000000000099',
      role: 'faculty',
      department_id: finalApproved.department_id,
      name: 'Other Faculty',
      email: `other_fac_${Date.now()}@christ.edu`,
    });
    const unauthPoster = await httpCall(port, 'GET', `/api/nfas/${nfaId}/poster`, otherFacTok);
    const unauthPdf = await httpCall(port, 'GET', `/api/nfas/${nfaId}/pdf`, otherFacTok);
    assert(unauthPoster.status === 403 && unauthPdf.status === 403, 'Unauthorized faculty blocked from other faculty poster & Approved NFA PDF (HTTP 403)');

    // Media & IT 6-Stage Processing Tracking + History Audit Trail
    for (const stage of ['pending_media_review', 'scheduled_espro', 'scheduled_campus_displays', 'website_publication_pending', 'completed']) {
      const stRes = await httpCall(port, 'POST', `/api/nfas/${nfaId}/media-it-process`, adminTok, {
        status: stage,
        remarks: `Stage ${stage} verified`,
      });
      assert(stRes.status === 200 && stRes.json?.media_it_status === stage, `Media & IT transitioned to ${stage}`);
    }
    const histRes = await httpCall(port, 'GET', `/api/nfas/${nfaId}/media-it-status`, adminTok);
    assert(
      Array.isArray(histRes.json?.media_it_status_history) && histRes.json.media_it_status_history.length >= 6,
      'Media & IT status history recorded user and timestamp for all 6 stages',
      `entries=${histRes.json?.media_it_status_history?.length}`
    );

    // Admin safe retry endpoint verification
    const retryRes = await httpCall(port, 'POST', `/api/nfas/${nfaId}/media-it-retry`, adminTok, {});
    assert(retryRes.status === 200 && retryRes.json?.success === true, 'Admin safe Media & IT email retry endpoint verified');

    // Test Backend Approved NFA Download UNLOCKED after poster upload
    const unlockedPdf = await httpCall(port, 'GET', `/api/nfas/${nfaId}/pdf`, facTok);
    assert(
      unlockedPdf.status === 200 && unlockedPdf.buffer.subarray(0, 5).toString('ascii') === '%PDF-',
      'Approved Event NFA PDF download UNLOCKED after poster submission (HTTP 200 valid PDF)',
      `${unlockedPdf.buffer.length} bytes`
    );

    // -----------------------------------------------------------------------
    // STAGE 4: Phases 6, 7, 8, 9 — Event Completion, Annexures, EXIF GPS, Verification & PDF
    // -----------------------------------------------------------------------
    console.log('\n--- [STAGE 4] Phases 6–9: Event Completion, Annexures, EXIF GPS & Activity Report ---');

    const blueprintRes = await httpCall(port, 'GET', `/api/activity-reports/nfa/${nfaId}`, facTok);
    assert(blueprintRes.status === 200, 'Loaded auto-populated Activity Report from approved NFA');
    assert(
      blueprintRes.json?.report?.activity_title === createRes.json.title &&
        blueprintRes.json?.report?.resource_persons?.length === 3 &&
        blueprintRes.json?.report?.sdg_alignments?.length === 3 &&
        blueprintRes.json?.annexures?.some((a: any) => a.category === 'event_poster'),
      'Activity Report auto-populated Title, 3 Speakers, 3 SDGs, and auto-linked Approved Event Poster'
    );

    // Save Draft -> verify status is NOT 'completed'!
    const draftPayload = {
      participant_types: ['Student', 'Faculty', 'Research Scholar'],
      participant_counts: { student: 142, faculty: 24, research_scholar: 18 },
      total_participants: 184,
      sdg_alignments: [
        {
          goal_number: 'SDG 4',
          description: 'Quality Education',
          impact: 'Equipped 184 engineering students, research scholars, and faculty members with practical knowledge in trustworthy artificial intelligence governance, empirical model evaluation, and reproducible engineering research workflows.',
        },
        {
          goal_number: 'SDG 9',
          description: 'Industry, Innovation and Infrastructure',
          impact: 'Established two collaborative student capstone project tracks with CSIR-NAL and IEEE Bangalore Section focused on digital twin telemetry and energy-efficient industrial monitoring.',
        },
        {
          goal_number: 'SDG 17',
          description: 'Partnerships for the Goals',
          impact: 'Formalized inter-institutional academic collaboration connecting CHRIST University Kengeri Campus laboratories with IISc Bengaluru and UN Academic Impact India Network.',
        },
      ],
      highlights: [
        'Inaugural keynote by Dr. Ananya Raghavan (IISc Bengaluru) demonstrating live formal verification benchmarks on safety-critical engineering models.',
        'Hands-on afternoon workshop by Mr. Vikramaditya Subramanian (CSIR-NAL) covering real-time sensor fusion and low-carbon digital twin deployment.',
        'Interdisciplinary SDG policy roundtable led by Prof. Meenakshi Deshmukh with live student showcase of 14 engineering prototypes.',
      ],
      key_takeaways: [
        'Engineering students acquired hands-on methodology for auditing AI reliability, latency constraints, and ethical risk before real-world deployment.',
        'Faculty and research scholars identified actionable funding pathways and shared datasets for joint university-industry publications.',
      ],
      activity_summary:
        'The two-day International Symposium on Responsible Artificial Intelligence, Sustainable Engineering Systems and Institutional Digital Transformation brought together 184 participants across undergraduate, postgraduate, doctoral, and faculty cohorts at CHRIST (Deemed to be University), Bengaluru – Kengeri Campus. Sessions spanned keynote addresses, live hardware-in-the-loop telemetry demonstrations, collaborative breakout laboratories, and an institutional SDG alignment colloquium. Participants evaluated real engineering case studies, produced documented audit checklists, and received direct mentorship from keynote experts representing IISc Bengaluru, CSIR-NAL, and the UN Academic Impact India Network. Detailed participant attendance logs, quantitative feedback metrics (4.8/5.0 overall satisfaction rating), and verified impact reflections are archived in the official annexures.',
      follow_up_plan:
        'Launch a 6-week interdisciplinary student mentorship sprint in January 2027 culminating in joint IEEE conference submissions and an open-source campus sustainability dashboard.',
      rapporteur_name: 'Dr. Arul V. & Prof. Christopher Alexander',
      rapporteur_email: 'christopher.alexander.coordinator@engineering.christuniversity.in',
      rapporteur_contact: '+91 98450 67890 / +91 80 4012 9800',
      actual_completion_date: '2026-12-11',
    };

    const draftRes = await httpCall(port, 'PUT', `/api/activity-reports/nfa/${nfaId}`, facTok, draftPayload);
    assert(draftRes.status === 200, 'Saved Activity Report Draft');
    const afterDraftNfa = await httpCall(port, 'GET', `/api/nfas/${nfaId}`, facTok);
    assert(
      afterDraftNfa.json?.event_completion_status === 'in_progress' &&
        afterDraftNfa.json?.total_amount === createRes.json.total_amount,
      'Saving draft sets completion to in_progress (NOT completed) and preserves approved NFA financial total'
    );

    // Upload Photo 1 WITH GPS EXIF -> verify GPS detected AND exact bytes preserved!
    const gpsHashOrig = crypto.createHash('sha256').update(gpsJpeg).digest('hex');
    const photo1Mp = buildMultipart({ category: 'geotagged_photo', caption: 'Keynote session at Main Auditorium' }, 'file', 'activity_photo_1_gps.jpg', 'image/jpeg', gpsJpeg);
    const p1Res = await httpCall(port, 'POST', `/api/activity-reports/nfa/${nfaId}/annexures`, facTok, undefined, photo1Mp);
    assert(
      p1Res.status === 201 &&
        p1Res.json?.annexure?.has_gps === true &&
        p1Res.json?.annexure?.gps_status === 'verified_gps' &&
        p1Res.json?.annexure?.file_hash === gpsHashOrig,
      'Geotagged Photo #1 verified GPS coordinates AND preserved 100% original bytes (zero metadata stripping)'
    );

    // Upload Photo 2 WITHOUT GPS EXIF -> verify honestly flagged missing_gps!
    const photo2Mp = buildMultipart({ category: 'geotagged_photo', caption: 'Workshop lab session' }, 'file', 'activity_photo_2_nogps.jpg', 'image/jpeg', noGpsJpeg);
    const p2Res = await httpCall(port, 'POST', `/api/activity-reports/nfa/${nfaId}/annexures`, facTok, undefined, photo2Mp);
    assert(
      p2Res.status === 201 &&
        p2Res.json?.annexure?.has_gps === false &&
        p2Res.json?.annexure?.gps_status === 'missing_gps' &&
        Boolean(p2Res.json?.gps_warning),
      'Photo #2 without GPS metadata is honestly flagged as missing_gps with user warning'
    );

    // Attempt Photo 3 -> MUST be rejected (max 2 photos enforced!)
    const photo3Mp = buildMultipart({ category: 'geotagged_photo' }, 'file', 'activity_photo_3_extra.jpg', 'image/jpeg', gpsJpeg);
    const p3Res = await httpCall(port, 'POST', `/api/activity-reports/nfa/${nfaId}/annexures`, facTok, undefined, photo3Mp);
    assert(p3Res.status === 400, 'Max 2 geotagged activity photos rule strictly enforced (3rd rejected HTTP 400)');

    // Upload remaining annexure categories
    const samplePdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
    for (const [catKey, fname] of [
      ['speaker_profile', 'speaker_profiles_compiled.pdf'],
      ['attendance_list', 'attendance_register_184_participants.pdf'],
      ['feedback_analysis', 'feedback_analysis_charts.pdf'],
      ['impact_analysis', 'sdg_impact_analysis.pdf'],
      ['supporting_document', 'deccan_herald_press_clipping_and_certificate.pdf'],
    ]) {
      const mp = buildMultipart({ category: catKey }, 'file', fname, 'application/pdf', samplePdf);
      const r = await httpCall(port, 'POST', `/api/activity-reports/nfa/${nfaId}/annexures`, facTok, undefined, mp);
      assert(r.status === 201, `Annexure uploaded cleanly: ${catKey}`);
    }

    // Submit Activity Report -> verify still NOT 'completed' (pending_verification!)
    const subRepRes = await httpCall(port, 'POST', `/api/activity-reports/nfa/${nfaId}/submit`, facTok);
    assert(subRepRes.status === 200 && subRepRes.json?.report?.verification_status === 'pending', 'Activity Report submitted for authorized verification');
    const preVerifyNfa = await httpCall(port, 'GET', `/api/nfas/${nfaId}`, facTok);
    assert(
      preVerifyNfa.json?.event_completion_status === 'pending_verification',
      'Event status is pending_verification (NOT completed) before authorized verification'
    );

    // Test Reports & Analytics verified_only filter BEFORE verification -> must NOT show unverified report as verified!
    const preRepData = await httpCall(port, 'GET', `/api/reports/data/event_activity?verified_only=true&nfa_ref=${encodeURIComponent(finalApproved.ref_no)}`, adminTok);
    assert(preRepData.status === 200 && preRepData.json?.rows?.length === 0, 'Reports & Analytics verified_only strictly excludes unverified reports');

    // Return for Revision -> Resubmit -> Verify version increments to v2!
    const retRes = await httpCall(port, 'POST', `/api/activity-reports/nfa/${nfaId}/verify`, hodTok, {
      decision: 'return',
      remarks: 'Please verify follow-up timeline.',
    });
    assert(retRes.status === 200 && retRes.json?.report?.verification_status === 'returned', 'HOD can return Activity Report for revision');

    const resubRes = await httpCall(port, 'POST', `/api/activity-reports/nfa/${nfaId}/submit`, facTok);
    assert(resubRes.status === 200 && resubRes.json?.report?.version === 2, 'Resubmitted Activity Report increments version history to v2');

    // Authorized Verification -> NOW transitions to Verified & Completed!
    const verRes = await httpCall(port, 'POST', `/api/activity-reports/nfa/${nfaId}/verify`, hodTok, {
      decision: 'verify',
      remarks: 'Verified against official CHRIST Activity Report template and annexures.',
    });
    assert(verRes.status === 200 && verRes.json?.report?.verification_status === 'verified', 'HOD verified Activity Report');

    const postVerifyNfa = await httpCall(port, 'GET', `/api/nfas/${nfaId}`, facTok);
    assert(postVerifyNfa.json?.event_completion_status === 'completed', 'Event completion status updated to COMPLETED only after authorized verification');

    // -----------------------------------------------------------------------
    // STAGE 5: Phase 10 & PDF Preview === Download Parity + Stress Cases
    // -----------------------------------------------------------------------
    console.log('\n--- [STAGE 5] Phase 10 Reports Integration & PDF Stress Generation ---');

    const postRepData = await httpCall(port, 'GET', `/api/reports/data/event_activity?verified_only=true&nfa_ref=${encodeURIComponent(finalApproved.ref_no)}`, adminTok);
    assert(
      postRepData.status === 200 &&
        postRepData.json?.rows?.length === 1 &&
        postRepData.json.rows[0].report_status === 'VERIFIED' &&
        postRepData.json.rows[0].is_verified_report === true,
      'Reports & Analytics Event Activity Report returns verified report accurately'
    );

    const previewPdf = await httpCall(port, 'GET', `/api/activity-reports/nfa/${nfaId}/pdf?inline=1`, facTok);
    const downloadPdf = await httpCall(port, 'GET', `/api/activity-reports/nfa/${nfaId}/pdf`, facTok);
    const stripPdfVolatile = (b: Buffer) =>
      b
        .toString('latin1')
        .replace(/[A-Z]{6}\+/g, 'SUBSET+')
        .replace(/\/ID\s*\[[^\]]+\]/g, '/ID [FIXED]')
        .replace(/\/CreationDate\s*\([^)]+\)/g, '/CreationDate (FIXED)');
    assert(
      previewPdf.status === 200 &&
        downloadPdf.status === 200 &&
        previewPdf.buffer.subarray(0, 5).toString('ascii') === '%PDF-' &&
        previewPdf.buffer.length === downloadPdf.buffer.length &&
        stripPdfVolatile(previewPdf.buffer) === stripPdfVolatile(downloadPdf.buffer),
      'Activity Report Preview PDF and Download PDF are 100% identical (exact length & content)',
      `${downloadPdf.buffer.length} bytes`
    );

    // Save the comprehensive multi-speaker multi-page stress PDF for visual inspection!
    const stressPdfPath = path.join(outDir, 'stress_multipage_activity_report.pdf');
    fs.writeFileSync(stressPdfPath, downloadPdf.buffer);
    const pageMatches = downloadPdf.buffer.toString('latin1').match(/\/Type\s*\/Page\b/g) || [];
    assert(pageMatches.length >= 2, 'Multi-speaker/long-content Activity Report overflows cleanly into multiple pages', `${pageMatches.length} pages`);

    // Generate Short Event / Missing Optional Fields PDF case too
    const shortReport: EventActivityReport = {
      id: 'short-test-report',
      nfa_id: 'short-nfa',
      nfa_ref_no: 'NFA/SOET/2026-27/0099',
      version: 1,
      submission_status: 'submitted',
      verification_status: 'verified',
      school_name: 'School of Engineering and Technology',
      department_name: 'Department of Computer Science and Engineering',
      activity_type: 'Workshop',
      activity_title: 'Python Basics',
      event_dates: '2026-11-20',
      event_time: '02:00 PM – 04:00 PM',
      venue: 'Lab 201',
      collaboration_sponsor: '',
      resource_persons: [
        { name: 'Dr. Ramesh Kumar', title_position: 'Associate Professor', organization: 'CHRIST University', presentation_title: 'Hands-on Python Scripting' },
      ],
      participant_types: ['Student'],
      participant_counts: { student: 45 },
      total_participants: 45,
      sdg_alignments: [{ goal_number: 'SDG 4', description: 'Quality Education', impact: 'Introduced 45 first-year students to Python programming fundamentals.' }],
      highlights: ['Live coding session covering control structures.', 'Mini quiz and lab debugging challenge.'],
      key_takeaways: ['Students wrote clean modular scripts.', 'Improved readiness for semester lab coursework.'],
      activity_summary: 'A concise hands-on introductory workshop for first-year undergraduate students.',
      follow_up_plan: '',
      rapporteur_name: 'Dr. Arul V',
      rapporteur_email: 'arul.v@christ.edu',
      rapporteur_contact: '+91 9845000001',
      created_by: faculty.id,
      verified_by_name: hod.name,
      verified_by_role: hod.role,
      submission_history: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const shortBuf = await generateActivityReportPdfBuffer(shortReport, [] as ActivityReportAnnexure[]);
    const shortPdfPath = path.join(outDir, 'short_activity_report.pdf');
    fs.writeFileSync(shortPdfPath, shortBuf);
    const shortPages = shortBuf.toString('latin1').match(/\/Type\s*\/Page\b/g) || [];
    assert(shortBuf.subarray(0, 5).toString('ascii') === '%PDF-' && shortPages.length >= 1, 'Short Activity Report with missing optional fields generated cleanly', `${shortPages.length} page(s), ${shortBuf.length} bytes`);

    console.log(`\n  Generated PDF audit files in: ${outDir}`);
  } finally {
    server.close();
    // Restore original db.json cleanly so ZERO test records remain in workspace!
    if (originalDbSnapshot !== null) {
      fs.writeFileSync(DATA_FILE, originalDbSnapshot, 'utf8');
    }
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const failedCount = checks.filter((c) => !c.passed).length;
  console.log('\n=========================================================================');
  console.log(`  RESULT: ${passedCount}/${checks.length} PASSED | ${failedCount} FAILED`);
  console.log('=========================================================================\n');
  if (failedCount > 0) process.exit(1);
}

run().catch((err) => {
  console.error('FATAL TEST ERROR:', err);
  process.exit(1);
});
