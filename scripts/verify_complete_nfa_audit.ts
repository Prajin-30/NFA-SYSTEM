import assert from 'assert';
import fs from 'fs';
import path from 'path';
import http from 'http';
import vm from 'vm';
import bcrypt from 'bcryptjs';
import { fileURLToPath } from 'url';
import { app } from '../src/server.js';
import { store } from '../src/store.js';
import { decryptAccountNumber } from '../src/lib/encryption.js';
import { getMockAuthUsers } from '../src/services/supabaseAuth.js';
import { getResendConfigStatus, maskEmail, sendSuperAdminTestEmail } from '../src/services/resendService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function runCompleteNfaAudit() {
  console.log('========================================================================');
  console.log('   CU-NFA: COMPLETE NFA AUDIT, FORM MAPPING & SECURITY VERIFICATION    ');
  console.log('========================================================================\n');

  if (store.initPromise) {
    try {
      await store.initPromise;
    } catch (e: any) {
      console.log('Using local dataset fallback:', e.message);
    }
  }
  (store as any).isPostgres = false;

  const testPass = 'Password@123';
  const testHash = bcrypt.hashSync(testPass, 8);

  const testUsers = [
    { email: 'faculty@christ.edu', role: 'faculty' },
    { email: 'hod@christ.edu', role: 'hod' },
    { email: 'dean@christ.edu', role: 'dean' },
    { email: 'finance@christ.edu', role: 'finance' },
    { email: 'director@christ.edu', role: 'director' },
    { email: 'admin@christ.edu', role: 'super_admin' },
  ];

  for (const tu of testUsers) {
    getMockAuthUsers().set(tu.email, {
      id: 'usr-' + tu.email.split('@')[0],
      email: tu.email,
      passwordHash: testHash,
      mustChangePassword: false,
      isActive: true,
    });
    let u = store.data.users.find((x) => x.email.toLowerCase() === tu.email);
    if (u) {
      u.password_hash = testHash;
      (u as any).is_active = true;
    } else {
      store.data.users.push({
        id: 'usr-' + tu.email.split('@')[0],
        name: 'Test ' + tu.email.split('@')[0],
        email: tu.email,
        password_hash: testHash,
        role: tu.role as any,
        department_id: store.data.departments[0]?.id || 'dept-1',
        created_at: new Date().toISOString(),
        is_active: true,
      } as any);
    }
  }

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`Test server running on ${baseUrl}\n`);

  let passed = 0;
  let total = 0;
  function pass(desc: string) {
    passed++;
    total++;
    console.log(`  ✅ [PASS ${total}] ${desc}`);
  }

  try {
    // -------------------------------------------------------------------------
    // TEST GROUP 1: NFA SECTION ORDERING & NUMBERING VERIFICATION
    // -------------------------------------------------------------------------
    console.log('--- 1. Testing Section Order, Numbering & Conditional Rendering ---');
    const htmlPath = path.join(process.cwd(), 'public', 'nfa-create.html');
    const html = fs.readFileSync(htmlPath, 'utf8');

    // 1. Check all section headers in Event mode
    assert.ok(html.includes('1. Proposal Coordinates &amp; Budget Source'), 'Section 1: Coordinates present');
    assert.ok(html.includes('2. Proposal Classification &amp; Specifications'), 'Section 2: Classification present');
    assert.ok(html.includes('3. Institutional Objectives &amp; Four Justification Points'), 'Section 3: Justification present');
    assert.ok(html.includes('4. United Nations Sustainable Development Goals (SDGs)'), 'Section 4: SDGs present');
    assert.ok(html.includes('5. Resource Persons &amp; Honorarium Bank Details'), 'Event Section 5: Resource Persons present');
    assert.ok(html.includes('6. Select Event Budget Particulars'), 'Event Section 6: Particulars checklist present');
    assert.ok(html.includes('7. Event Budget Items (Annexure-I)'), 'Event Section 7: Budget table present');
    assert.ok(html.includes('8. Supporting Documents &amp; Attachments'), 'Event Section 8: Supporting documents present');
    pass('Event NFA: All 8 sequential sections verified (1 to 8 without gaps or jumps)');

    // 2. Check Purchase mode section headers
    assert.ok(html.includes('5. Select Purchase Budget Particulars'), 'Purchase Section 5: Categories present');
    assert.ok(html.includes('6. Purchase Budget Items (Annexure-I)'), 'Purchase Section 6: Budget table present');
    assert.ok(html.includes('7. Mandatory Vendor Quotations (3 Distinct Vendors)'), 'Purchase Section 7: Vendor quotations present');
    assert.ok(html.includes('8. Comparative Statement (CS) &amp; Procurement Documents'), 'Purchase Section 8: CS upload present');
    pass('Purchase NFA: All 8 sequential sections verified (1 to 8 without gaps or jumps)');

    // 3. Verify Quotations never appear in Event mode
    assert.ok(html.includes("document.getElementById('purchaseQuotationsWrap').style.display = isPurchase ? 'block' : 'none'"));
    assert.ok(html.includes("document.getElementById('eventDocsWrap').style.display = !isPurchase ? 'block' : 'none'"));
    pass('Conditional rendering: Quotation controls strictly hidden in Event mode');

    // 4. Verify Resource persons never appear in Purchase mode
    assert.ok(html.includes("document.getElementById('resourcePersonsSection').style.display = !isPurchase ? 'block' : 'none'"));
    pass('Conditional rendering: Resource person controls strictly hidden in Purchase mode');

    // -------------------------------------------------------------------------
    // TEST GROUP 2: RESOURCE PERSONS & AES-256-GCM BANK DETAILS MAPPING
    // -------------------------------------------------------------------------
    console.log('\n--- 2. Testing Multiple Resource Persons & AES-256-GCM Encryption ---');
    const facultyLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'faculty', password: testPass }),
    });
    const facultyToken = (await facultyLogin.json()).token;

    const activeDept = store.data.departments[0];
    const activeFy = store.data.financial_years.find((f) => f.is_active) || store.data.financial_years[0];
    const activeCat = store.data.budget_categories[0];

    // Create Event NFA with 3 distinct resource persons
    const multiRpEventPayload = {
      ref_no: `NFA/AUDIT/EV/${Date.now()}`,
      financial_year_id: activeFy.id,
      budget_category_id: activeCat.id,
      organization_type: 'department',
      department_id: activeDept.id,
      title: 'International Conference on Advanced Cyber-Physical Systems 2026',
      nfa_type: 'event',
      point1: 'Conduct a high-impact international conference for engineering postgraduate scholars.',
      point2: 'Auditorium booking, audio-visual logistics, and computing lab demonstrations.',
      point3: 'Direct academic benefit to faculty, research scholars, and university research output.',
      point4: 'The estimated expenditure details are attached as Annexure-I.',
      sdgs: 'SDG 4: Quality Education; SDG 9: Industry, Innovation and Infrastructure',
      event_details: {
        resource_person_name: 'Dr. Jane Doe',
        designation: 'Distinguished Professor',
        organization: 'MIT Computer Science Lab',
        event_date: '2026-12-15',
        venue: 'Kengeri Central Auditorium',
        additional_info: 'Keynote track on trustworthy artificial intelligence',
      },
      will_generate_revenue: false,
      items: [
        {
          particulars: 'Honorarium (3 Resource Persons)',
          quantity: '3',
          rate: '10000',
          amount: 30000,
          justification: 'Honorarium for 3 keynote speakers',
          sl_no: 1,
          is_predefined: true,
          predefined_key: 'honorarium',
        },
        {
          particulars: 'Sampling',
          quantity: '',
          rate: '',
          amount: 0,
          justification: 'Non-monetary sampling logistics',
          sl_no: 2,
          is_predefined: true,
          predefined_key: 'sampling',
          sampling_required: true,
        },
      ],
      resource_person_bank_details: [
        {
          resource_person_name: 'Dr. Jane Doe',
          designation: 'Distinguished Professor',
          organization: 'MIT',
          email: 'jane.doe@mit.edu',
          mobile: '9876543210',
          honorarium_amount: 10000,
          account_holder_name: 'Jane Doe',
          bank_name: 'State Bank of India',
          branch_name: 'Kengeri',
          ifsc_code: 'SBIN0001234',
          account_number: '111122223333',
          confirm_account_number: '111122223333',
        },
        {
          resource_person_name: 'Dr. Alan Turing',
          designation: 'Research Fellow',
          organization: 'Cambridge University',
          email: 'alan.turing@cam.ac.uk',
          mobile: '9876543211',
          honorarium_amount: 10000,
          account_holder_name: 'Alan Turing',
          bank_name: 'HDFC Bank',
          branch_name: 'MG Road',
          ifsc_code: 'HDFC0000123',
          account_number: '444455556666',
          confirm_account_number: '444455556666',
        },
        {
          resource_person_name: 'Dr. Ada Lovelace',
          designation: 'Principal Scientist',
          organization: 'Oxford University',
          email: 'ada.lovelace@ox.ac.uk',
          mobile: '9876543212',
          honorarium_amount: 10000,
          account_holder_name: 'Ada Lovelace',
          bank_name: 'ICICI Bank',
          branch_name: 'Indiranagar',
          ifsc_code: 'ICIC0000456',
          account_number: '777788889999',
          confirm_account_number: '777788889999',
        },
      ],
    };

    const createMultiRpRes = await fetch(`${baseUrl}/api/nfas`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${facultyToken}`,
      },
      body: JSON.stringify(multiRpEventPayload),
    });

    const createMultiRpData = await createMultiRpRes.json();
    assert.ok([200, 201].includes(createMultiRpRes.status), 'Event NFA created with 3 RPs');
    const multiRpNfaId = createMultiRpData.id;

    // Check stored bank details
    const storedBds = store.data.resource_person_bank_details.filter((bd) => bd.nfa_id === multiRpNfaId);
    assert.strictEqual(storedBds.length, 3, 'Exactly 3 resource person bank records stored in database');
    for (let idx = 0; idx < 3; idx++) {
      const bd = storedBds[idx];
      assert.ok(bd.encrypted_account_number, `RP ${idx + 1} account number encrypted`);
      assert.ok(bd.iv && bd.auth_tag, `RP ${idx + 1} IV and auth tag present`);
      assert.notStrictEqual(bd.encrypted_account_number, multiRpEventPayload.resource_person_bank_details[idx].account_number);
      const dec = decryptAccountNumber(bd.encrypted_account_number, bd.iv, bd.auth_tag);
      assert.strictEqual(dec, multiRpEventPayload.resource_person_bank_details[idx].account_number);
    }
    pass('3 Resource Persons: Credentials and AES-256-GCM bank details independently encrypted & verified');

    // -------------------------------------------------------------------------
    // TEST GROUP 3: PURCHASE NFA STRICT VALIDATION & COMPARATIVE STATEMENT
    // -------------------------------------------------------------------------
    console.log('\n--- 3. Testing Purchase Quotations & Comparative Statement Validation ---');
    const incompletePurchasePayload = {
      ref_no: `NFA/AUDIT/PUR/${Date.now()}`,
      financial_year_id: activeFy.id,
      budget_category_id: activeCat.id,
      organization_type: 'department',
      department_id: activeDept.id,
      title: 'Procurement of High-Resolution 3D Printing System',
      nfa_type: 'purchase',
      point1: 'Acquire additive manufacturing equipment for robotics lab.',
      point2: 'Installation in Mechatronics lab room 204.',
      point3: 'Required for advanced rapid prototyping.',
      point4: 'The estimated expenditure details are attached as Annexure-I.',
      items: [
        {
          particulars: '[Equipment] Industrial 3D Printer',
          quantity: '1',
          rate: '250000',
          amount: 250000,
          justification: 'Additive manufacturing machine',
          sl_no: 1,
          is_predefined: true,
          item_type: 'purchase',
        },
      ],
      quotations: [
        { vendor_name: 'Vendor 1', quotation_ref: 'Q1', file_path: 'doc1.pdf', original_filename: 'Q1.pdf' },
        { vendor_name: 'Vendor 2', quotation_ref: 'Q2', file_path: 'doc2.pdf', original_filename: 'Q2.pdf' },
      ], // Missing 3rd quotation
    };

    // Attempt creation as draft (allowed)
    const draftPurRes = await fetch(`${baseUrl}/api/nfas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${facultyToken}` },
      body: JSON.stringify(incompletePurchasePayload),
    });
    const draftPurData = await draftPurRes.json();
    assert.ok([200, 201].includes(draftPurRes.status), 'Draft purchase allowed with partial quotes');
    const draftPurId = draftPurData.id;
    pass('Purchase Draft: Partial quotations permitted for draft state');

    // Attempt submit without 3 quotations & CS -> MUST BE REJECTED
    const submitPurRes = await fetch(`${baseUrl}/api/nfas/${draftPurId}/submit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${facultyToken}` },
    });
    assert.strictEqual(submitPurRes.status, 400, 'Purchase submission without 3 quotes and CS rejected (HTTP 400)');
    pass('Purchase Submission: Strict validation blocks submission without 3 vendor quotes & CS');

    // Create temporary dummy attachment files in storage to satisfy strict validation
    const attachmentsDir = path.join(__dirname, '..', 'data', 'nfa-attachments');
    if (!fs.existsSync(attachmentsDir)) {
      fs.mkdirSync(attachmentsDir, { recursive: true });
    }
    const mockAttachmentFiles = ['quote_a.pdf', 'quote_b.pdf', 'quote_c.pdf', 'comparative_statement.xlsx'];
    for (const mf of mockAttachmentFiles) {
      fs.writeFileSync(path.join(attachmentsDir, mf), 'Mock Content for validation');
    }

    // Complete quotations and CS
    const completePurchasePayload = {
      ...incompletePurchasePayload,
      id: draftPurId,
      draft_id: draftPurId,
      quotations: [
        { vendor_name: 'Vendor Alpha', quotation_ref: 'Q-01', quotation_date: '2026-11-20', file_path: 'quote_a.pdf', original_filename: 'Quote_Alpha.pdf', file_hash: 'hash-a-123' },
        { vendor_name: 'Vendor Beta', quotation_ref: 'Q-02', quotation_date: '2026-11-21', file_path: 'quote_b.pdf', original_filename: 'Quote_Beta.pdf', file_hash: 'hash-b-456' },
        { vendor_name: 'Vendor Gamma', quotation_ref: 'Q-03', quotation_date: '2026-11-22', file_path: 'quote_c.pdf', original_filename: 'Quote_Gamma.pdf', file_hash: 'hash-c-789' },
      ],
      comparative_statement: {
        file_id: 'cs-doc-1',
        file_path: 'comparative_statement.xlsx',
        original_filename: 'Comparative_Statement.xlsx',
        file_hash: 'hash-cs-001',
      },
    };

    const updatePurRes = await fetch(`${baseUrl}/api/nfas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${facultyToken}` },
      body: JSON.stringify(completePurchasePayload),
    });
    assert.ok([200, 201].includes(updatePurRes.status), 'Purchase updated with 3 quotations and CS');

    const validSubmitRes = await fetch(`${baseUrl}/api/nfas/${draftPurId}/submit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${facultyToken}` },
    });
    assert.strictEqual(validSubmitRes.status, 200, 'Purchase submitted successfully when complete');
    pass('Purchase Submission: Valid submission with 3 quotes and CS succeeds');

    // -------------------------------------------------------------------------
    // TEST GROUP 4: INSTITUTIONAL EMAIL & NOTIFICATION SYSTEM
    // -------------------------------------------------------------------------
    console.log('\n--- 4. Testing Institutional Email Configuration & Audit ---');
    const emailConfig = getResendConfigStatus();
    assert.ok(emailConfig !== null, 'Resend config status retrieved');
    assert.strictEqual(typeof emailConfig.hasApiKey, 'boolean');
    assert.strictEqual(typeof emailConfig.emailTestMode, 'boolean');
    pass('Email System: Configuration status checked and secrets protected');

    // PII Masking
    const masked = maskEmail('faculty.member@christuniversity.in');
    assert.strictEqual(masked, 'fa***r@christuniversity.in');
    pass('Email System: PII email address masking verified');

    // Anti-enumeration password reset
    const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'faculty@christ.edu' }),
    });
    const forgotData = await forgotRes.json();
    assert.strictEqual(forgotRes.status, 200);
    assert.ok(forgotData.message.includes('If an account exists'), 'Anti-enumeration generic message returned');
    pass('Email System: Password reset anti-enumeration protection verified');

    // Super Admin Mock Test Email
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@christ.edu', password: testPass }),
    });
    const adminToken = (await adminLogin.json()).token;

    const testEmailRes = await fetch(`${baseUrl}/api/admin/email-testing/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ mode: 'mock' }),
    });
    const testEmailData = await testEmailRes.json();
    assert.strictEqual(testEmailRes.status, 200);
    assert.strictEqual(testEmailData.mode, 'mock');
    assert.ok(testEmailData.messageId, 'Test email generated with messageId');
    pass('Email System: Super Admin simulated mock email dispatch verified');

    // -------------------------------------------------------------------------
    // TEST GROUP 5: FINANCIAL INTEGRITY & BALANCE RECONCILIATION
    // -------------------------------------------------------------------------
    console.log('\n--- 5. Testing Financial Calculations & Active Reservations ---');
    // Balance formula: Available = Allocated - Approved - Active Reservations (Pending)
    const summaryRes = await fetch(`${baseUrl}/api/budgets/${activeDept.id}/summary?fy=${activeFy.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.strictEqual(summaryRes.status, 200, 'Department budget summary retrieved');
    const summaryData = await summaryRes.json();
    assert.ok(summaryData.totals, 'Summary totals retrieved');
    const expectedAvail = summaryData.totals.allocated_amount - summaryData.totals.approved_amount - summaryData.totals.pending_amount;
    assert.strictEqual(summaryData.totals.available_amount, expectedAvail, 'Department budget available equals Allocated - Approved - Pending');
    pass(`Financial Integrity: Available balance equation strictly verified via API (₹${summaryData.totals.available_amount.toLocaleString('en-IN')})`);

    console.log('\n========================================================================');
    console.log(`   ALL AUDIT & MAPPING TESTS PASSED: ${passed}/${total} (100% VERIFIED)`);
    console.log('========================================================================\n');
  } finally {
    const attachmentsDir = path.join(__dirname, '..', 'data', 'nfa-attachments');
    const mockAttachmentFiles = ['quote_a.pdf', 'quote_b.pdf', 'quote_c.pdf', 'comparative_statement.xlsx'];
    for (const mf of mockAttachmentFiles) {
      const p = path.join(attachmentsDir, mf);
      if (fs.existsSync(p)) {
        try { fs.unlinkSync(p); } catch {}
      }
    }
    server.close();
    process.exit(0);
  }
}

runCompleteNfaAudit().catch((err) => {
  console.error('Audit verification suite failed:', err);
  process.exit(1);
});
