import { Router } from 'express';
import { v4 as uuid } from 'uuid';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import multer from 'multer';
import { fileURLToPath } from 'url';
import { store } from '../store.js';
import { requireAuth, requireRole, AuthedRequest } from '../middleware/auth.js';
import {
  findBudgetLine,
  validateBudget,
  applyNewApproval,
  reviseApprovedAmount,
  finalizePendingRevision,
  reserveNfaBudget,
  releaseNfaReservation,
  BudgetError,
} from '../lib/budgetEngine.js';
import { renderNfaPdf } from '../lib/pdf.js';
import { dispatchWorkflowNotification } from '../services/notifications.js';
import {
  dispatchMediaItPosterNotification,
  recordPosterUploadRequestNotification,
} from '../services/mediaItNotificationService.js';
import {
  encryptAccountNumber,
  decryptAccountNumber,
  validateIfsc,
} from '../lib/encryption.js';
import type {
  Nfa,
  NfaStatus,
  Role,
  ResourcePersonAdditionalBankAccount,
  ResourcePersonBankDetail,
  ResourcePersonBankDetailDTO,
  SupportingDocument,
  ApprovedPosterAttachment,
} from '../types.js';
import { validateDiskFile } from '../lib/fileValidation.js';

// Server-side Idempotency Cache to prevent duplicate NFA creation
interface IdempotencyRecord {
  id: string;
  ref_no: string;
  payload: any;
  timestamp: number;
}
const idempotencyCache = new Map<string, IdempotencyRecord>();
const inFlightIdempotency = new Map<string, Promise<{ status: number; payload: any }>>();

function cleanIdempotencyCache() {
  const tenMinsAgo = Date.now() - 10 * 60 * 1000;
  for (const [key, val] of idempotencyCache.entries()) {
    if (val.timestamp < tenMinsAgo) {
      idempotencyCache.delete(key);
    }
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const signaturesDir = path.join(__dirname, '..', '..', 'data', 'signatures');
const attachmentsDir = path.join(__dirname, '..', '..', 'data', 'nfa-attachments');

if (!fs.existsSync(attachmentsDir)) {
  fs.mkdirSync(attachmentsDir, { recursive: true });
}

const attachmentStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, attachmentsDir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const uniqueName = `${uuid()}${ext}`;
    cb(null, uniqueName);
  },
});

const allowedMimes = [
  'application/pdf',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
];
const allowedExts = ['.pdf', '.jpg', '.jpeg', '.png', '.xlsx', '.xls'];

const uploadAttachment = multer({
  storage: attachmentStorage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowedMimes.includes(file.mimetype) || allowedExts.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid document format. Allowed: PDF, JPG, JPEG, PNG, XLSX (Max 10MB).'));
    }
  },
});

function computeFileHash(filePath: string): string {
  try {
    const buffer = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(buffer).digest('hex');
  } catch {
    return '';
  }
}

export const nfasRouter = Router();
nfasRouter.use(requireAuth);

/** POST /api/nfas/upload-attachment — Upload quotation or comparative statement file */
nfasRouter.post('/upload-attachment', (req: AuthedRequest, res) => {
  uploadAttachment.single('file')(req as any, res as any, (err: any) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'File upload failed' });
    }
    const file = req.file;
    if (!file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const fullPath = path.join(attachmentsDir, file.filename);
    const validation = validateDiskFile(fullPath, file.originalname, ['pdf', 'image', 'excel']);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }
    const hash = computeFileHash(fullPath);

    res.json({
      file_id: uuid(),
      original_filename: file.originalname,
      file_path: file.filename,
      file_size: file.size,
      file_hash: hash,
      mime_type: file.mimetype,
      uploaded_at: new Date().toISOString(),
    });
  });
});

/**
 * Centralized Backend Authorization Guard for Official Approved NFA PDF Access.
 * Enforces:
 *  - Draft privacy (only creator)
 *  - Faculty ownership (only own NFAs)
 *  - HOD / IT Admin department scope
 *  - Dean / Associate Dean / Dean's Office school scope
 *  - MANDATORY EVENT POSTER GATE: For Faculty accessing an Approved Event NFA,
 *    poster_status MUST be 'submitted' (blocks 'pending_upload', 'not_required', or unset).
 *  - Purchase NFAs and authorized institutional Admins/Executives retain existing RBAC access.
 */
function authorizeOfficialNfaPdfAccess(
  nfa: Nfa,
  user?: AuthedRequest['user']
): { allowed: true } | { allowed: false; status: number; body: Record<string, any> } {
  if (!user) {
    return { allowed: false, status: 401, body: { error: 'Authentication required' } };
  }
  const { role, id, department_id } = user;

  // 1. Strict Draft Privacy
  if (nfa.status === 'draft' && nfa.created_by !== id) {
    return {
      allowed: false,
      status: 403,
      body: { error: 'Forbidden: Draft NFAs are private to their creator until submitted for approval' },
    };
  }

  // 2. Role & Organizational Scope Checks
  if (role === 'faculty' && nfa.created_by !== id) {
    return {
      allowed: false,
      status: 403,
      body: { error: 'You are only authorized to download your own NFAs' },
    };
  }
  if ((role === 'hod' || role === 'it_admin') && nfa.department_id !== department_id) {
    return {
      allowed: false,
      status: 403,
      body: { error: 'You can only download NFAs from your own department' },
    };
  }
  if (['dean', 'associate_dean', 'deans_office'].includes(role) && user.school) {
    const deanSchool = store.getSchool(user.school);
    const dept = store.getDepartment(nfa.department_id);
    if (deanSchool && dept?.school_id && dept.school_id !== deanSchool.id) {
      return {
        allowed: false,
        status: 403,
        body: { error: 'You can only download NFAs from departments in your authorized School' },
      };
    }
  }

  // 3. Mandatory Post-Approval Event Poster Gate for Faculty (blocks ANY poster_status !== 'submitted')
  const normRole = String(role || '').trim().toLowerCase();
  const isEventNfa = String(nfa.nfa_type || 'event').trim().toLowerCase() === 'event';
  const isApproved = String(nfa.status || '').trim().toLowerCase() === 'approved';
  const isPosterSubmitted = String(nfa.poster_status || '').trim().toLowerCase() === 'submitted';
  if (normRole === 'faculty' && isEventNfa && isApproved && !isPosterSubmitted) {
    return {
      allowed: false,
      status: 403,
      body: {
        error: 'Approved Event Poster must be uploaded and submitted before viewing or downloading the Official Approved NFA PDF.',
        code: 'POSTER_REQUIRED',
        poster_status: nfa.poster_status || 'pending_upload',
      },
    };
  }

  return { allowed: true };
}

function setProtectedDocumentHeaders(res: any) {
  res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

/** GET /api/nfas/attachment-preview/:filename — Authorized preview of uploaded file */
nfasRouter.get('/attachment-preview/:filename', (req: AuthedRequest, res) => {
  setProtectedDocumentHeaders(res);
  const safeBase = path.basename(req.params.filename);
  const fullPath = path.join(attachmentsDir, safeBase);

  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'Attachment file not found' });
  }

  // Enforce ownership & RBAC by resolving which NFA owns this stored file
  const ownerNfa = store.data.nfas.find((n) => {
    if (n.is_deleted) return false;
    if (n.poster_attachment?.storage_path && path.basename(n.poster_attachment.storage_path) === safeBase) return true;
    if ((n.quotations || []).some((q) => q.file_path && path.basename(q.file_path) === safeBase)) return true;
    if (n.comparative_statement?.file_path && path.basename(n.comparative_statement.file_path) === safeBase) return true;
    if ((n.supporting_documents || []).some((d) => d.file_path && path.basename(d.file_path) === safeBase)) return true;
    return false;
  });

  if (ownerNfa && req.user) {
    const u = req.user;
    const isCreator = ownerNfa.created_by === u.id;
    const isSenior = ['super_admin', 'director', 'finance', 'finance_head', 'it_admin'].includes(u.role);
    const isDean = ['dean', 'associate_dean', 'deans_office'].includes(u.role);
    const isSameDept = ownerNfa.department_id === u.department_id;
    if (ownerNfa.status === 'draft' && !isCreator) {
      return res.status(403).json({ error: 'Forbidden: Draft attachments are private to their creator' });
    }
    if (u.role === 'faculty' && !isCreator) {
      return res.status(403).json({ error: 'Forbidden: You are only authorized to access your own NFA attachments' });
    }
    if (u.role === 'hod' && !isSameDept) {
      return res.status(403).json({ error: 'Forbidden: You can only access attachments from your own department' });
    }
    if (!isCreator && !isSenior && !isDean && !isSameDept) {
      return res.status(403).json({ error: 'Forbidden: Not authorized to access this attachment' });
    }
  } else if (req.user && req.user.role === 'faculty') {
    // Unmapped/orphan file in storage: deny arbitrary faculty filename probing
    return res.status(403).json({ error: 'Forbidden: Direct filename access is restricted to authorized document owners' });
  }

  const ext = path.extname(safeBase).toLowerCase();
  const mimeTypes: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  };
  const mime = mimeTypes[ext] || 'application/octet-stream';

  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `inline; filename="${safeBase}"`);
  fs.createReadStream(fullPath).pipe(res);
});

/** GET /api/nfas/:id/attachments/:type/:index? — Secure download / stream for NFA attachments */
nfasRouter.get('/:id/attachments/:type/:index?', (req: AuthedRequest, res) => {
  const nfa = store.data.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'NFA not found' });

  // Role-based / ownership access verification
  const u = req.user!;
  // Strict Draft Privacy: Unsubmitted draft attachments are strictly private to creator (even super_admin)
  if (nfa.status === 'draft' && nfa.created_by !== u.id) {
    return res.status(403).json({ error: 'Forbidden: Draft attachments are private to the creator until submitted for approval' });
  }
  const isSenior = ['super_admin', 'finance', 'director'].includes(u.role);
  const isDean = ['dean', 'associate_dean', 'deans_office'].includes(u.role);
  const isCreator = nfa.created_by === u.id;
  const isSameDept = nfa.department_id === u.department_id;

  if (u.role === 'faculty' && !isCreator) {
    return res.status(403).json({ error: 'You are only authorized to access attachments of your own NFAs' });
  }
  if ((u.role === 'hod' || u.role === 'it_admin') && !isSameDept) {
    return res.status(403).json({ error: 'You are only authorized to access attachments from your own department' });
  }
  if (isDean && u.school) {
    const deanSchool = store.getSchool(u.school);
    const dept = store.getDepartment(nfa.department_id);
    if (deanSchool && dept?.school_id && dept.school_id !== deanSchool.id) {
      return res.status(403).json({ error: 'You are only authorized to access attachments from departments in your authorized School' });
    }
  }
  if (!isSenior && !isDean && !isCreator && !isSameDept) {
    return res.status(403).json({ error: 'Not authorized to access this attachment' });
  }

  const { type, index } = req.params;
  let targetAttachment: { file_path: string; original_filename: string; mime_type?: string } | undefined;

  if (type === 'quotation') {
    const idx = parseInt(index || '0', 10);
    const quotes = nfa.quotations || [];
    targetAttachment = quotes[idx];
  } else if (type === 'comparative-statement' || type === 'comparative_statement') {
    targetAttachment = nfa.comparative_statement;
  }

  if (!targetAttachment || !targetAttachment.file_path) {
    return res.status(404).json({ error: 'Attachment record not found' });
  }

  const safeBase = path.basename(targetAttachment.file_path);
  const fullPath = path.join(attachmentsDir, safeBase);

  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'Attachment file not found on disk' });
  }

  const ext = path.extname(safeBase).toLowerCase();
  const mimeTypes: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  };
  const mime = targetAttachment.mime_type || mimeTypes[ext] || 'application/octet-stream';

  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(targetAttachment.original_filename || safeBase)}"`);
  fs.createReadStream(fullPath).pipe(res);
});

/** GET /api/nfas/:id/bank-details — Fetch masked bank details for Event NFA */
nfasRouter.get('/:id/bank-details', async (req: AuthedRequest, res) => {
  const nfa = store.data.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'NFA not found' });

  const isCreator = req.user!.id === nfa.created_by;
  const isFinanceOrAdmin = ['finance', 'finance_head', 'super_admin'].includes(req.user!.role);

  // Strict RBAC: Creator gets masked details; Finance & Super Admin get reveal authorization; all others forbidden
  if (!isCreator && !isFinanceOrAdmin) {
    return res.status(403).json({ error: 'Forbidden: Access to confidential bank details is strictly restricted to Finance and Super Admin.' });
  }

  const details = (store.data.resource_person_bank_details || []).filter((d) => d.nfa_id === nfa.id);
  const responseData: ResourcePersonBankDetailDTO[] = details.map((d) => ({
    id: d.id,
    nfa_id: d.nfa_id,
    resource_person_name: d.resource_person_name,
    designation: d.designation,
    organization: d.organization,
    email: d.email,
    mobile: d.mobile,
    presentation_title: d.presentation_title || '',
    profile_bio: d.profile_bio || '',
    has_bank_details: d.has_bank_details !== undefined ? Boolean(d.has_bank_details) : Boolean(d.encrypted_account_number),
    honorarium_amount: d.honorarium_amount,
    account_holder_name: d.account_holder_name,
    bank_name: d.bank_name,
    masked_account_number: d.masked_account_number,
    ifsc_code: d.ifsc_code,
    branch_name: d.branch_name,
    remarks: d.remarks,
    bank_accounts: (d.bank_accounts || []).map((ab) => ({
      id: ab.id,
      account_label: ab.account_label || 'Additional Account',
      account_holder_name: ab.account_holder_name,
      bank_name: ab.bank_name,
      masked_account_number: ab.masked_account_number,
      ifsc_code: ab.ifsc_code,
      branch_name: ab.branch_name || '',
      is_primary: Boolean(ab.is_primary),
    })),
    tracking_status: d.tracking_status || (d.has_bank_details === false ? 'details_pending' : 'details_submitted'),
    approved_honorarium: d.approved_honorarium,
    deductions: d.deductions,
    net_payable_amount: d.net_payable_amount,
    payment_date: d.payment_date,
    payment_ref_utr: d.payment_ref_utr,
    payment_remarks: d.payment_remarks,
    created_at: d.created_at,
    can_reveal: isFinanceOrAdmin && Boolean(d.encrypted_account_number),
  }));

  res.json(responseData);
});

/** POST /api/nfas/:id/bank-details/:bankDetailId/payment-tracking — Update payment tracking for Resource Person (Finance only) */
nfasRouter.post('/:id/bank-details/:bankDetailId/payment-tracking', async (req: AuthedRequest, res) => {
  const nfa = store.data.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'NFA not found' });

  const isFinanceOrAdmin = ['finance', 'finance_head', 'super_admin'].includes(req.user!.role);
  if (!isFinanceOrAdmin) {
    return res.status(403).json({
      error: 'Forbidden: Only Finance Office, Finance Officer (Head), and Super Admin may update payment tracking.',
    });
  }

  const detail = (store.data.resource_person_bank_details || []).find(
    (d) => d.id === req.params.bankDetailId && d.nfa_id === nfa.id
  );
  if (!detail) return res.status(404).json({ error: 'Bank details not found for this NFA' });

  const {
    tracking_status,
    approved_honorarium,
    deductions,
    net_payable_amount,
    payment_date,
    payment_ref_utr,
    payment_remarks,
  } = req.body;

  const validStatuses = [
    'details_pending',
    'details_submitted',
    'finance_verification',
    'ready_for_payment',
    'payment_processing',
    'paid',
    'returned_for_correction',
    'payment_failed',
  ];

  if (tracking_status && !validStatuses.includes(tracking_status)) {
    return res.status(400).json({ error: 'Invalid tracking status value.' });
  }

  await store.transact((db) => {
    const d = (db.resource_person_bank_details || []).find((x) => x.id === detail.id);
    if (!d) return;

    if (tracking_status) d.tracking_status = tracking_status;
    if (approved_honorarium !== undefined) d.approved_honorarium = Number(approved_honorarium) || 0;
    if (deductions !== undefined) d.deductions = Number(deductions) || 0;
    if (net_payable_amount !== undefined) d.net_payable_amount = Number(net_payable_amount) || 0;
    else if (d.approved_honorarium !== undefined) {
      d.net_payable_amount = Math.max(0, (d.approved_honorarium || 0) - (d.deductions || 0));
    }
    if (payment_date !== undefined) d.payment_date = payment_date;
    if (payment_ref_utr !== undefined) d.payment_ref_utr = String(payment_ref_utr).trim();
    if (payment_remarks !== undefined) d.payment_remarks = String(payment_remarks).trim();
    d.updated_at = new Date().toISOString();

    db.audit_logs.push({
      id: uuid(),
      entity_type: 'bank_detail',
      entity_id: d.id,
      department_id: nfa.department_id,
      old_amount: null,
      new_amount: d.net_payable_amount || null,
      difference: null,
      changed_by: req.user!.id,
      role: req.user!.role,
      reason: `Honorarium payment tracking updated for "${d.resource_person_name}" to "${d.tracking_status}" (Net: ₹${d.net_payable_amount || 0}, UTR: ${d.payment_ref_utr || 'N/A'}) by ${req.user!.name} (${req.user!.role}).`,
      source: 'portal',
      approval_status: d.tracking_status || 'updated',
      created_at: new Date().toISOString(),
    });
  });

  res.json({ message: 'Honorarium payment tracking updated successfully.' });
});

/** POST /api/nfas/:id/bank-details/:bankDetailId/reveal — Decrypt and view plaintext account number with audit log */
nfasRouter.post('/:id/bank-details/:bankDetailId/reveal', async (req: AuthedRequest, res) => {
  const nfa = store.data.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'NFA not found' });

  const isFinanceOrAdmin = ['finance', 'finance_head', 'super_admin'].includes(req.user!.role);
  if (!isFinanceOrAdmin) {
    return res.status(403).json({
      error: 'Forbidden: Only Finance Office, Finance Officer (Head), and Super Admin are authorized to decrypt confidential bank details.',
    });
  }

  const detail = (store.data.resource_person_bank_details || []).find(
    (d) => d.id === req.params.bankDetailId && d.nfa_id === nfa.id
  );
  if (!detail) return res.status(404).json({ error: 'Bank details not found for this NFA' });

  const requestedAccountId = req.query.account_id ? String(req.query.account_id).trim() : '';
  if (requestedAccountId && requestedAccountId !== detail.id) {
    const addAcct = (detail.bank_accounts || []).find((a) => a.id === requestedAccountId);
    if (!addAcct) {
      return res.status(404).json({ error: 'Additional bank account not found for this resource person.' });
    }
    if (!addAcct.encrypted_account_number || !addAcct.iv || !addAcct.auth_tag) {
      return res.status(400).json({ error: 'No encrypted credentials stored for this additional bank account.' });
    }
    await store.transact((db) => {
      db.audit_logs.push({
        id: uuid(),
        entity_type: 'bank_detail',
        entity_id: addAcct.id,
        department_id: nfa.department_id,
        old_amount: null,
        new_amount: null,
        difference: null,
        changed_by: req.user!.id,
        role: req.user!.role,
        reason: `Confidential additional bank account (${addAcct.account_label || 'Additional'}) revealed for Resource Person "${detail.resource_person_name}" on NFA ${nfa.ref_no} by ${req.user!.name} (${req.user!.role}).`,
        source: 'portal',
        approval_status: 'revealed',
        created_at: new Date().toISOString(),
      });
    });
    try {
      const plain = decryptAccountNumber(addAcct.encrypted_account_number, addAcct.iv, addAcct.auth_tag);
      return res.json({
        id: addAcct.id,
        resource_person_id: detail.id,
        resource_person_name: detail.resource_person_name,
        account_label: addAcct.account_label || 'Additional Account',
        account_holder_name: addAcct.account_holder_name,
        bank_name: addAcct.bank_name,
        account_number: plain,
        ifsc_code: addAcct.ifsc_code,
        branch_name: addAcct.branch_name || '',
      });
    } catch (err: any) {
      return res.status(500).json({ error: 'Failed to decrypt additional bank account number: ' + err.message });
    }
  }

  if (detail.has_bank_details === false || !detail.encrypted_account_number || !detail.iv || !detail.auth_tag) {
    return res.status(400).json({ error: 'No bank account credentials stored for this resource person (marked not applicable).' });
  }

  // Security Audit Logging: Log access action WITHOUT storing plaintext account number
  await store.transact((db) => {
    db.audit_logs.push({
      id: uuid(),
      entity_type: 'bank_detail',
      entity_id: detail.id,
      department_id: nfa.department_id,
      old_amount: null,
      new_amount: null,
      difference: null,
      changed_by: req.user!.id,
      role: req.user!.role,
      reason: `Confidential bank details revealed for Resource Person "${detail.resource_person_name}" on NFA ${nfa.ref_no} by ${req.user!.name} (${req.user!.role}).`,
      source: 'portal',
      approval_status: 'revealed',
      created_at: new Date().toISOString(),
    });
  });

  try {
    const plainAccountNumber = decryptAccountNumber(detail.encrypted_account_number, detail.iv, detail.auth_tag);
    const decryptedAdditional = (detail.bank_accounts || []).map((ab) => ({
      id: ab.id,
      account_label: ab.account_label || 'Additional Account',
      account_holder_name: ab.account_holder_name,
      bank_name: ab.bank_name,
      account_number: (ab.encrypted_account_number && ab.iv && ab.auth_tag)
        ? decryptAccountNumber(ab.encrypted_account_number, ab.iv, ab.auth_tag)
        : '',
      ifsc_code: ab.ifsc_code,
      branch_name: ab.branch_name || '',
    }));
    res.json({
      id: detail.id,
      resource_person_name: detail.resource_person_name,
      account_holder_name: detail.account_holder_name,
      bank_name: detail.bank_name,
      account_number: plainAccountNumber,
      ifsc_code: detail.ifsc_code,
      branch_name: detail.branch_name,
      remarks: detail.remarks,
      additional_accounts: decryptedAdditional,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to decrypt bank account number: ' + err.message });
  }
});

function processAdditionalBankAccounts(
  rawAccounts: any,
  personName: string,
  rpId: string,
  nfaId: string,
  existingAccounts: ResourcePersonAdditionalBankAccount[] | undefined,
  seenBankKeys: Set<string>,
  bankDisabled: boolean
): { accounts: ResourcePersonAdditionalBankAccount[]; error?: string } {
  if (bankDisabled || !Array.isArray(rawAccounts) || rawAccounts.length === 0) {
    return { accounts: [] };
  }
  if (rawAccounts.length > 2) {
    return { accounts: [], error: `Maximum 3 bank accounts (1 primary + 2 additional) allowed per resource person ("${personName}").` };
  }

  const out: ResourcePersonAdditionalBankAccount[] = [];
  for (let i = 0; i < rawAccounts.length; i++) {
    const ab = rawAccounts[i];
    if (!ab) continue;
    const rawAcct = ab.account_number ? String(ab.account_number).trim() : '';
    const rawIfsc = ab.ifsc_code ? String(ab.ifsc_code).trim().toUpperCase() : '';
    const rawBankName = ab.bank_name ? String(ab.bank_name).trim() : '';
    const rawHolder = ab.account_holder_name ? String(ab.account_holder_name).trim() : '';
    const rawBranch = ab.branch_name ? String(ab.branch_name).trim() : '';
    const label = ab.account_label ? String(ab.account_label).trim() : `Additional Account ${i + 1}`;
    const existing = ab.id ? (existingAccounts || []).find((e) => e.id === ab.id) : undefined;

    if (rawAcct) {
      const conf = ab.confirm_account_number !== undefined ? String(ab.confirm_account_number).trim() : rawAcct;
      if (rawAcct !== conf) {
        return { accounts: [], error: `Additional bank account #${i + 2} and confirmation do not match for "${personName}".` };
      }
      if (rawAcct.length < 6) {
        return { accounts: [], error: `Invalid additional bank account #${i + 2} for "${personName}": must be at least 6 digits.` };
      }
      if (!validateIfsc(rawIfsc)) {
        return { accounts: [], error: `Invalid IFSC Code "${rawIfsc}" on additional bank account #${i + 2} for "${personName}".` };
      }
      const dk = `${rawAcct.replace(/\s+/g, '')}::${rawIfsc}`;
      if (seenBankKeys.has(dk)) {
        return { accounts: [], error: `Duplicate bank account detected on additional account #${i + 2} for "${personName}".` };
      }
      seenBankKeys.add(dk);
      const enc = encryptAccountNumber(rawAcct);
      out.push({
        id: existing?.id || uuid(),
        resource_person_id: rpId,
        nfa_id: nfaId,
        account_label: label,
        account_holder_name: rawHolder || personName,
        bank_name: rawBankName,
        encrypted_account_number: enc.encrypted_account_number,
        iv: enc.iv,
        auth_tag: enc.auth_tag,
        masked_account_number: enc.masked_account_number,
        ifsc_code: rawIfsc,
        branch_name: rawBranch,
        is_primary: false,
        created_at: existing?.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    } else if (existing && existing.encrypted_account_number) {
      if (rawIfsc && !validateIfsc(rawIfsc)) {
        return { accounts: [], error: `Invalid IFSC Code "${rawIfsc}" on additional bank account #${i + 2} for "${personName}".` };
      }
      out.push({
        ...existing,
        account_label: label || existing.account_label,
        account_holder_name: rawHolder || existing.account_holder_name,
        bank_name: rawBankName || existing.bank_name,
        ifsc_code: rawIfsc || existing.ifsc_code,
        branch_name: rawBranch || existing.branch_name,
        updated_at: new Date().toISOString(),
      });
    }
  }
  return { accounts: out };
}

function withItems(nfaId: string) {
  return store.data.nfa_items.filter((i) => i.nfa_id === nfaId).sort((a, b) => a.sl_no - b.sl_no);
}

function withApprovals(nfaId: string) {
  return store.data.approvals
    .filter((a) => a.nfa_id === nfaId)
    .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
    .map((a) => {
      const u = store.data.users.find((user) => user.id === a.approver_id);
      return {
        ...a,
        approver_name: a.approver_name || u?.name || a.approver_role,
      };
    });
}

export function isCseOrAdseDepartment(deptId?: string | null): boolean {
  if (!deptId) return false;
  const dept = store.data.departments.find((d) => d.id === deptId);
  if (!dept) return false;
  const code = (dept.code || '').trim().toUpperCase();
  const name = (dept.name || '').trim().toLowerCase();
  if (code === 'CSE' || code === 'ADSE') return true;
  if (deptId === 'b5643609-22d9-4b21-9ce0-2f6eb5b9d04e' || deptId === '330ada81-5246-4c92-9ca2-688eae0f28d4') return true;
  if (name.includes('computer science') || name.includes('data science') || name.includes('artificial intelligence')) {
    return true;
  }
  return false;
}

function countWords(str: string): number {
  if (!str) return 0;
  return str.trim().split(/\s+/).filter(Boolean).length;
}

/** GET /api/nfas/inbox — NFAs requiring immediate action from logged in user */
nfasRouter.get('/inbox', (req: AuthedRequest, res) => {
  const { role, id, department_id } = req.user!;
  let list = store.data.nfas.filter((n) => !n.is_deleted);

  if (role === 'faculty') {
    list = list.filter((n) => n.created_by === id && (n.status === 'draft' || n.status === 'revision_required'));
  } else if (role === 'hod') {
    // HOD only reviews department NFAs that are pending HOD review (skips Centre/Office NFAs)
    list = list.filter(
      (n) =>
        n.department_id === department_id &&
        n.organization_type !== 'centre_or_office' &&
        (n.status === 'pending_hod_review' || n.status === 'submitted' || n.status === 'under_review')
    );
  } else if (role === 'deans_office') {
    list = list.filter((n) => n.status === 'pending_deans_office_verification');
  } else if (role === 'associate_dean') {
    list = list.filter((n) => n.status === 'pending_associate_dean_approval');
  } else if (role === 'dean') {
    list = list.filter((n) => n.status === 'pending_dean_approval' || n.status === 'dean_review');
  } else if (role === 'finance') {
    list = list.filter(
      (n) => n.status === 'pending_finance_office_approval' || n.status === 'accounts_review' || n.status === 'budget_validation'
    );
  } else if (role === 'director') {
    list = list.filter((n) => n.status === 'pending_director_approval' || n.status === 'pending_higher_approval');
  } else if (role === 'finance_head') {
    list = list.filter((n) => n.status === 'pending_finance_head_approval');
  } else if (role === 'super_admin') {
    list = list.filter((n) =>
      [
        'submitted',
        'pending_hod_review',
        'pending_deans_office_verification',
        'pending_associate_dean_approval',
        'dean_review',
        'pending_dean_approval',
        'accounts_review',
        'pending_finance_office_approval',
        'pending_director_approval',
        'pending_finance_head_approval',
        'pending_higher_approval',
      ].includes(n.status)
    );
  } else {
    list = [];
  }
  res.json(list.map((n) => ({ ...n, items: withItems(n.id), approvals: withApprovals(n.id) })));
});

/** GET /api/nfas — role-scoped list with strict draft privacy & optional server-side pagination */
nfasRouter.get('/', (req: AuthedRequest, res) => {
  let list = store.data.nfas.filter((n) => !n.is_deleted);
  const { role, id, department_id } = req.user!;
  if (role === 'faculty') {
    list = list.filter((n) => n.created_by === id);
  } else if (role === 'hod' || role === 'it_admin') {
    list = list.filter((n) => n.department_id === department_id);
  } else if (['dean', 'associate_dean', 'deans_office'].includes(role)) {
    const deanSchool = req.user!.school ? store.getSchool(req.user!.school) : null;
    if (deanSchool) {
      list = list.filter((n) => {
        const dept = store.getDepartment(n.department_id);
        return dept?.school_id === deanSchool.id;
      });
    }
  }
  // director, finance, finance_head, super_admin see all departments

  // Strict Draft Privacy: Unsubmitted draft NFAs are strictly private to their creator.
  // Super Admin, HOD, Dean, Finance, Director, and other users must NOT see another user's draft.
  // There is NO exception for Super Admin (all_drafts=true removed).
  list = list.filter((n) => {
    if (n.status === 'draft') {
      return n.created_by === id;
    }
    return true;
  });

  if (req.query.status) list = list.filter((n) => n.status === req.query.status);
  if (req.query.department) list = list.filter((n) => n.department_id === req.query.department);
  const seen = new Set<string>();
  const uniqueList = list.filter((n) => {
    if (seen.has(n.id)) return false;
    seen.add(n.id);
    return true;
  });

  // Pre-index items and approvals for O(1) correlation
  const itemsByNfa = new Map<string, typeof store.data.nfa_items>();
  for (const item of store.data.nfa_items) {
    let arr = itemsByNfa.get(item.nfa_id);
    if (!arr) {
      arr = [];
      itemsByNfa.set(item.nfa_id, arr);
    }
    arr.push(item);
  }

  const userMap = new Map(store.data.users.map((u) => [u.id, u.name]));
  const approvalsByNfa = new Map<string, any[]>();
  for (const a of store.data.approvals) {
    let arr = approvalsByNfa.get(a.nfa_id);
    if (!arr) {
      arr = [];
      approvalsByNfa.set(a.nfa_id, arr);
    }
    arr.push({
      ...a,
      approver_name: a.approver_name || userMap.get(a.approver_id) || a.approver_role,
    });
  }

  const mapNfa = (n: (typeof uniqueList)[0]) => {
    const items = (itemsByNfa.get(n.id) || []).slice().sort((a, b) => a.sl_no - b.sl_no);
    const approvals = (approvalsByNfa.get(n.id) || []).slice().sort(
      (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    );
    return { ...n, items, approvals };
  };

  // Optional server-side pagination
  if (req.query.page !== undefined || req.query.limit !== undefined) {
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(String(req.query.limit || '20'), 10) || 20));
    const total = uniqueList.length;
    const totalPages = Math.ceil(total / limit) || 1;
    const startIndex = (page - 1) * limit;
    const slice = uniqueList.slice(startIndex, startIndex + limit);
    return res.json({
      nfas: slice.map(mapNfa),
      pagination: {
        total,
        page,
        limit,
        totalPages,
      },
    });
  }

  // Full dataset for unpaginated requests & exports
  res.json(uniqueList.map(mapNfa));
});

function generateUniqueNfaRefNo(db: any, departmentId: string, financialYearId: string): string {
  const dept = db.departments.find((d: any) => d.id === departmentId);
  const fy = db.financial_years.find((f: any) => f.id === financialYearId);
  const deptCode = dept ? dept.code : 'GEN';
  const fyLabel = fy ? fy.label : String(new Date().getFullYear());
  const prefix = `NFA/${deptCode}/${fyLabel}/`;

  let maxSeq = 0;
  for (const n of db.nfas) {
    if (n.ref_no && n.ref_no.startsWith(prefix)) {
      const suffix = n.ref_no.slice(prefix.length);
      const num = parseInt(suffix, 10);
      if (!isNaN(num) && num > maxSeq) {
        maxSeq = num;
      }
    }
  }

  const deptCount = db.nfas.filter((n: any) => n.department_id === departmentId).length;
  let nextSeq = Math.max(maxSeq + 1, deptCount + 1);
  let candidate = `${prefix}${String(nextSeq).padStart(4, '0')}`;
  while (db.nfas.some((n: any) => n.ref_no && n.ref_no.toLowerCase() === candidate.toLowerCase())) {
    nextSeq++;
    candidate = `${prefix}${String(nextSeq).padStart(4, '0')}`;
  }
  return candidate;
}

/**
 * GET /api/nfas/department/submitted-posters
 * Returns ONLY successfully submitted Approved Event Posters scoped strictly by authoritative DB department for HODs.
 * Never trusts client-supplied department_id for HOD role and never returns pending/unsubmitted posters.
 */
nfasRouter.get(
  '/department/submitted-posters',
  requireRole('hod', 'super_admin', 'it_admin', 'director', 'dean', 'associate_dean', 'deans_office'),
  (req: AuthedRequest, res) => {
    setProtectedDocumentHeaders(res);
    const user = req.user!;
    const dbUser = store.data.users.find((u) => u.id === user.id);
    const trustedDeptId = dbUser?.department_id ?? user.department_id ?? null;

    if (user.role === 'hod' && !trustedDeptId) {
      return res.json([]);
    }

    const deptMap = new Map(store.data.departments.map((d) => [d.id, d]));
    const userMap = new Map(store.data.users.map((u) => [u.id, u.name]));

    let list = store.data.nfas.filter((n) => {
      if (n.is_deleted) return false;
      if (String(n.nfa_type || 'event').trim().toLowerCase() !== 'event') return false;
      if (String(n.status || '').trim().toLowerCase() !== 'approved') return false;
      if (String(n.poster_status || '').trim().toLowerCase() !== 'submitted') return false;
      if (!n.poster_attachment?.storage_path) return false;
      return true;
    });

    if (user.role === 'hod') {
      list = list.filter((n) => n.department_id === trustedDeptId);
    } else if (['dean', 'associate_dean', 'deans_office'].includes(user.role) && user.school) {
      const deanSchool = store.getSchool(user.school);
      if (deanSchool) {
        list = list.filter((n) => {
          const d = deptMap.get(n.department_id);
          return !d?.school_id || d.school_id === deanSchool.id;
        });
      }
    }

    const rows = list
      .sort((a, b) => String(b.poster_submitted_at || b.updated_at || '').localeCompare(String(a.poster_submitted_at || a.updated_at || '')))
      .map((n) => {
        const d = deptMap.get(n.department_id);
        return {
          nfa_id: n.id,
          ref_no: n.ref_no,
          event_title: n.title,
          faculty_name: userMap.get(n.created_by) || n.submitted_by_name || 'Faculty',
          department_id: n.department_id,
          department_code: d?.code || '',
          department_name: d?.name || 'Department',
          poster_filename: n.poster_attachment?.original_filename || 'event_poster',
          poster_version: n.poster_attachment?.version || 1,
          poster_submitted_at: n.poster_submitted_at || n.poster_attachment?.uploaded_at || null,
          media_it_status: n.media_it_status || 'poster_received',
          poster_url: `/api/nfas/${n.id}/poster`,
        };
      });

    res.json(rows);
  }
);

/** GET /api/nfas/next-ref — generate auto reference number */
nfasRouter.get('/next-ref', (req: AuthedRequest, res) => {
  const deptId = String(req.query.department_id || req.user?.department_id || '');
  const fyId = String(req.query.financial_year_id || store.data.financial_years.find((f) => f.is_active)?.id || '');
  const refNo = generateUniqueNfaRefNo(store.data, deptId, fyId);
  res.json({ ref_no: refNo });
});

/** GET /api/nfas/:id */
nfasRouter.get('/:id', (req: AuthedRequest, res) => {
  const nfa = store.data.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'NFA not found' });
  if (req.user) {
    const { role, id, department_id } = req.user;
    // Strict Draft Privacy: An unsubmitted Draft NFA is strictly private to its creator (even super_admin)
    if (nfa.status === 'draft' && nfa.created_by !== id) {
      return res.status(403).json({ error: 'Forbidden: Draft NFAs are private to their creator until submitted for approval' });
    }
    if (role === 'faculty' && nfa.created_by !== id) {
      return res.status(403).json({ error: 'You are only authorized to view your own NFAs' });
    }
    if ((role === 'hod' || role === 'it_admin') && nfa.department_id !== department_id) {
      return res.status(403).json({ error: 'You can only view NFAs from your own department' });
    }
    if (['dean', 'associate_dean', 'deans_office'].includes(role) && req.user.school) {
      const deanSchool = store.getSchool(req.user.school);
      const dept = store.getDepartment(nfa.department_id);
      if (deanSchool && dept?.school_id && dept.school_id !== deanSchool.id) {
        return res.status(403).json({ error: 'You can only view NFAs from departments in your authorized School' });
      }
    }
  }
  const isCreator = req.user?.id === nfa.created_by;
  const isFinanceOrAdmin = Boolean(req.user && ['finance', 'finance_head', 'super_admin'].includes(req.user.role));
  const allRpDetails = (store.data.resource_person_bank_details || []).filter((d) => d.nfa_id === nfa.id);

  // Non-sensitive resource person profiles visible to all authorized NFA viewers (NO banking credentials)
  const publicResourcePersons = allRpDetails.map((d) => ({
    id: d.id,
    nfa_id: d.nfa_id,
    resource_person_name: d.resource_person_name,
    designation: d.designation || '',
    organization: d.organization || '',
    email: d.email || '',
    mobile: d.mobile || '',
    presentation_title: d.presentation_title || '',
    profile_bio: d.profile_bio || '',
    honorarium_amount: d.honorarium_amount || 0,
    has_bank_details: d.has_bank_details !== undefined ? Boolean(d.has_bank_details) : Boolean(d.encrypted_account_number),
    created_at: d.created_at,
  }));

  // Confidential banking credentials strictly restricted to creator (masked) and Finance/Super Admin
  let bankDetailsDTO: any[] = [];
  if (isCreator || isFinanceOrAdmin) {
    bankDetailsDTO = allRpDetails.map((d) => ({
      id: d.id,
      nfa_id: d.nfa_id,
      resource_person_name: d.resource_person_name,
      designation: d.designation || '',
      organization: d.organization || '',
      email: d.email || '',
      mobile: d.mobile || '',
      presentation_title: d.presentation_title || '',
      profile_bio: d.profile_bio || '',
      has_bank_details: d.has_bank_details !== undefined ? Boolean(d.has_bank_details) : Boolean(d.encrypted_account_number),
      honorarium_amount: d.honorarium_amount || 0,
      account_holder_name: d.account_holder_name || '',
      bank_name: d.bank_name || '',
      masked_account_number: d.masked_account_number || '',
      ifsc_code: d.ifsc_code || '',
      branch_name: d.branch_name || '',
      remarks: d.remarks || '',
      bank_accounts: (d.bank_accounts || []).map((ab) => ({
        id: ab.id,
        account_label: ab.account_label || 'Additional Account',
        account_holder_name: ab.account_holder_name,
        bank_name: ab.bank_name,
        masked_account_number: ab.masked_account_number,
        ifsc_code: ab.ifsc_code,
        branch_name: ab.branch_name || '',
        is_primary: Boolean(ab.is_primary),
      })),
      tracking_status: d.tracking_status || (d.has_bank_details === false ? 'details_pending' : 'details_submitted'),
      approved_honorarium: d.approved_honorarium,
      deductions: d.deductions,
      net_payable_amount: d.net_payable_amount,
      payment_date: d.payment_date,
      payment_ref_utr: d.payment_ref_utr,
      payment_remarks: d.payment_remarks,
      created_at: d.created_at,
      can_reveal: isFinanceOrAdmin && Boolean(d.encrypted_account_number),
    }));
  }

  const mediaItNotifications = (store.data.media_it_notifications || []).filter((m) => m.nfa_id === nfa.id);
  const activityReport = (store.data.event_activity_reports || []).find((r) => r.nfa_id === nfa.id);

  res.json({
    ...nfa,
    items: withItems(nfa.id),
    approvals: withApprovals(nfa.id),
    resource_person_bank_details: bankDetailsDTO,
    resource_persons: isCreator || isFinanceOrAdmin ? bankDetailsDTO : publicResourcePersons,
    media_it_notifications: mediaItNotifications.map((m) => ({
      id: m.id,
      delivery_status: m.delivery_status,
      provider: m.provider,
      retry_count: m.retry_count,
      failure_reason: m.failure_reason,
      recipient_group: m.recipient_group,
      poster_filename: m.poster_filename,
      queued_at: m.queued_at,
      sent_at: m.sent_at,
      delivered_at: m.delivered_at,
      last_attempt_at: m.last_attempt_at,
    })),
    activity_report_summary: activityReport ? {
      id: activityReport.id,
      version: activityReport.version,
      submission_status: activityReport.submission_status,
      verification_status: activityReport.verification_status,
      submitted_at: activityReport.submitted_at,
      verified_at: activityReport.verified_at,
      verified_by_name: activityReport.verified_by_name,
    } : null,
  });
});

/** GET /api/nfas/:id/pdf */
nfasRouter.get('/:id/pdf', (req: AuthedRequest, res) => {
  setProtectedDocumentHeaders(res);
  const nfa = store.data.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'NFA not found' });

  const authCheck = authorizeOfficialNfaPdfAccess(nfa, req.user);
  if (authCheck.allowed === false) {
    return res.status(authCheck.status).json(authCheck.body);
  }
  const dept = store.data.departments.find((d) => d.id === nfa.department_id) || {
    id: nfa.department_id,
    name: (nfa as any).custom_department_name || 'Department',
    code: (nfa as any).custom_department_code || 'DEPT',
    hod_name: nfa.hod_name || '',
  };
  const cat = store.data.budget_categories.find((c) => c.id === nfa.budget_category_id) || {
    id: nfa.budget_category_id,
    name: 'General Budget',
    budget_type_id: '',
  };
  const project = store.data.projects.find((p) => p.id === nfa.project_id);
  const creator = store.data.users.find((u) => u.id === nfa.created_by);
  const fy = store.data.financial_years.find((f) => f.id === nfa.financial_year_id);
  const budgetType = store.data.budget_types.find((b) => b.id === (nfa.budget_type_id || cat.budget_type_id));
  const subcat = store.data.budget_subcategories?.find((s) => s.id === nfa.budget_subcategory_id);
  const budgetLine = store.data.department_budgets.find(
    (b) => b.department_id === nfa.department_id && b.financial_year_id === nfa.financial_year_id && b.budget_category_id === nfa.budget_category_id
  );

  // 1. Budget Nature Total
  const targetTypeId = nfa.budget_type_id || cat.budget_type_id || budgetType?.id;
  const catsInType = store.data.budget_categories
    .filter((c) => !targetTypeId || c.budget_type_id === targetTypeId)
    .map((c) => c.id);

  let totalBudgetNature = store.data.department_budgets
    .filter((b) => b.department_id === nfa.department_id && b.financial_year_id === nfa.financial_year_id && catsInType.includes(b.budget_category_id))
    .reduce((sum, b) => sum + (b.allocated_amount || 0), 0);

  if (!totalBudgetNature || totalBudgetNature === 0) {
    totalBudgetNature = store.data.department_budgets
      .filter((b) => b.financial_year_id === nfa.financial_year_id && catsInType.includes(b.budget_category_id))
      .reduce((sum, b) => sum + (b.allocated_amount || 0), 0);
  }
  if (!totalBudgetNature || totalBudgetNature === 0) {
    totalBudgetNature = (budgetType?.name || '').includes('CAPEX') ? 5000000 : 31138700;
  }

  // 2. Main Budget Category Total
  const totalAllocationCategory = budgetLine?.allocated_amount || (subcat?.allocated_amount ? subcat.allocated_amount * 2 : 13978700);

  // 3. Subcategory Total
  const totalAllocationSubcategory = subcat?.allocated_amount || (budgetLine?.allocated_amount ? Math.round(budgetLine.allocated_amount * 0.1) : 117700);

  // 4. Available Subcategory Budget (strictly preserving deficits, no zero-clamping)
  let currentAvailable = 0;
  if (subcat && subcat.allocated_amount !== undefined) {
    currentAvailable = subcat.allocated_amount - subcat.approved_amount - subcat.pending_amount;
  } else if (budgetLine && budgetLine.allocated_amount !== undefined) {
    currentAvailable = budgetLine.allocated_amount - budgetLine.approved_amount - budgetLine.pending_amount;
  } else {
    currentAvailable = totalAllocationSubcategory;
  }

  // Determine if NFA total_amount was already deducted in pending or approved
  const isAlreadyDeducted = ['pending_director_approval', 'pending_finance_head_approval', 'pending_higher_approval', 'approved'].includes(nfa.status);
  let availableBudget = 0;
  let balanceAfter = 0;

  if (isAlreadyDeducted) {
    balanceAfter = currentAvailable;
    availableBudget = balanceAfter + nfa.total_amount;
  } else {
    availableBudget = currentAvailable;
    balanceAfter = availableBudget - nfa.total_amount;
  }

  const budgetDetails = {
    classification: budgetType?.name || (cat.name.includes('CAPEX') ? 'Capital Expenditure' : 'Revenue Expenditure'),
    categoryName: cat.name || 'General Category',
    subcategoryName: nfa.budget_subcategory_name || subcat?.name || 'General Allocation',
    totalBudgetNature,
    totalAllocationCategory,
    totalAllocationSubcategory,
    availableBudget,
    amountRequested: nfa.total_amount,
    balanceAfter,
  };

  // Signatures retrieval
  const creatorUser = store.data.users.find((u) => u.id === nfa.created_by);
  const proposerSig = nfa.proposer_signature || creatorUser?.signature_image || (fs.existsSync(path.join(signaturesDir, `${nfa.created_by}.png`)) ? `${nfa.created_by}.png` : undefined);

  const enrichedApprovals = withApprovals(nfa.id).map((a) => {
    if (a.signature_image) return a;
    const approverUser = store.data.users.find((u) => u.id === a.approver_id);
    const sig = approverUser?.signature_image || (fs.existsSync(path.join(signaturesDir, `${a.approver_id}.png`)) ? `${a.approver_id}.png` : undefined);
    return { ...a, signature_image: sig };
  });

  try {
    renderNfaPdf(
      res,
      {
        ...nfa,
        submitted_by_name: creator?.name || nfa.submitted_by_name,
        hod_name: dept.hod_name || nfa.hod_name,
        budget_subcategory_name: nfa.budget_subcategory_name || subcat?.name,
        proposer_signature: proposerSig,
      },
      withItems(nfa.id),
      dept,
      cat,
      project?.name,
      enrichedApprovals,
      fy?.label,
      budgetType?.name,
      budgetDetails
    );
  } catch (pdfErr: any) {
    console.error('[PDF GENERATION ERROR]:', pdfErr);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to generate PDF: ' + pdfErr.message });
    } else {
      res.end();
    }
  }
});

/** DELETE /api/nfas/:id — permanently remove a draft NFA when authorized. */
nfasRouter.delete('/:id', async (req: AuthedRequest, res) => {
  const attachmentsToDelete: string[] = [];
  let deletedNfaForNotify: any = null;

  const result = await store.transact((db) => {
    const nfa = db.nfas.find((item) => item.id === req.params.id && !item.is_deleted);
    if (!nfa) return { error: 404 as const, msg: 'NFA not found' };

    // Strict Deletion Permission:
    // Only the faculty creator can delete their Draft or Returned for Correction NFA.
    if (nfa.created_by !== req.user!.id) {
      return { error: 403 as const, msg: 'Forbidden: Only the creator may delete their NFA' };
    }

    // Only Drafts and Returned for Correction NFAs can be deleted
    if (!['draft', 'revision_required'].includes(nfa.status)) {
      return {
        error: 400 as const,
        msg: 'Forbidden: Only draft NFAs and Returned for Correction NFAs can be deleted. In-progress, approved, or rejected NFAs cannot be deleted.',
      };
    }

    // Release any pending reservation if present atomically
    if (nfa.status === 'revision_required') {
      try {
        releaseNfaReservation(db, nfa, {
          changed_by: req.user!.id,
          role: req.user!.role,
          reason: `NFA ${nfa.ref_no} soft-deleted by creator while in Returned for Correction status`,
        });
      } catch (err: any) {
        console.warn(`[WARN] Reservation release on delete skipped: ${err.message}`);
      }
    }

    // Soft delete: mark is_deleted = true and record deletion timestamp
    // Preserves NFA reference, audit history, and approval trail
    nfa.is_deleted = true;
    nfa.deleted_at = new Date().toISOString();
    nfa.updated_at = new Date().toISOString();

    db.audit_logs.push({
      id: uuid(),
      entity_type: 'nfa',
      entity_id: nfa.id,
      department_id: nfa.department_id,
      old_amount: nfa.total_amount,
      new_amount: 0,
      difference: -nfa.total_amount,
      changed_by: req.user!.id,
      role: req.user!.role,
      reason: `NFA ${nfa.ref_no} soft-deleted by creator (${req.user!.name}).`,
      source: 'portal',
      approval_status: 'deleted',
      created_at: new Date().toISOString(),
    });

    deletedNfaForNotify = { ...nfa };
    return { deleted: true, id: nfa.id, soft_deleted: true };
  });

  if ('error' in result) {
    return res.status(result.error).json({ error: result.msg || (result.error === 404 ? 'NFA not found' : 'Not authorized to delete this NFA') });
  }

  // Dispatch mock email deletion confirmation to Faculty
  if (deletedNfaForNotify) {
    try {
      await dispatchWorkflowNotification(store.data, {
        nfa: deletedNfaForNotify,
        actor: req.user!,
        event: 'nfa_deleted',
        comments: 'NFA proposal was safely deleted by creator.',
      });
    } catch (e: any) {
      console.warn(`[WARN] Failed to dispatch deletion mock notification: ${e.message}`);
    }
  }

  res.json(result);
});

/**
 * POST /api/nfas — Faculty, HOD, and administrators can create an NFA.
 * Note: project_id is completely OPTIONAL.
 * Department can be chosen or custom entered.
 * Ref No is automatically generated if not provided.
 */
nfasRouter.post('/', requireRole('faculty', 'hod', 'dean', 'super_admin'), async (req: AuthedRequest, res) => {
  const b = req.body || {};

  // Idempotency check: if client sent an idempotency key and we already processed it, return cached response
  const idempotencyKey = (req.headers['idempotency-key'] as string || b.idempotency_key || '').trim();
  if (idempotencyKey) {
    if (idempotencyCache.has(idempotencyKey)) {
      const cached = idempotencyCache.get(idempotencyKey)!;
      console.log(`[IDEMPOTENCY] Returning cached NFA ${cached.ref_no} (${cached.id}) for key ${idempotencyKey}`);
      return res.status(200).json(cached.payload);
    }
    if (inFlightIdempotency.has(idempotencyKey)) {
      console.log(`[IDEMPOTENCY] Awaiting in-flight submission for key ${idempotencyKey}`);
      const inFlight = await inFlightIdempotency.get(idempotencyKey)!;
      return res.status(200).json(inFlight.payload);
    }
  }

  let resolveInFlight: ((val: { status: number; payload: any }) => void) | undefined;
  let rejectInFlight: ((err: any) => void) | undefined;
  if (idempotencyKey) {
    const p = new Promise<{ status: number; payload: any }>((resolve, reject) => {
      resolveInFlight = resolve;
      rejectInFlight = reject;
    });
    inFlightIdempotency.set(idempotencyKey, p);
  }

  // Organization Type: 'department' (Option A) vs 'centre_or_office' (Option B)
  const orgType: 'department' | 'centre_or_office' = b.organization_type === 'centre_or_office' ? 'centre_or_office' : 'department';
  let targetDepartmentId = b.department_id;
  let targetCentreId: string | null = null;

  if (orgType === 'department') {
    // Option A: Faculty belongs to an assigned department. Automatically identify & enforce.
    if (['faculty', 'hod'].includes(req.user!.role)) {
      if (!req.user!.department_id) {
        return res.status(400).json({ error: 'No valid department assignment exists for your profile. Please contact Super Admin.' });
      }
      targetDepartmentId = req.user!.department_id;
    } else {
      // Super admin / Dean
      if (!targetDepartmentId) {
        targetDepartmentId = req.user?.department_id || store.data.departments[0]?.id;
      }
    }

    const deptObj = store.data.departments.find((d) => d.id === targetDepartmentId);
    if (!deptObj) {
      return res.status(400).json({ error: 'Assigned department does not exist' });
    }
    targetCentreId = null;
  } else {
    // Option B: Centres or Offices
    targetDepartmentId = b.centre_id || b.department_id;
    if (!targetDepartmentId) {
      return res.status(400).json({ error: 'Please select an authorized Centre or Office' });
    }
    const centreObj = store.data.departments.find((d) => d.id === targetDepartmentId);
    if (!centreObj) {
      return res.status(400).json({ error: 'Selected Centre or Office does not exist' });
    }
    if (centreObj.category !== 'coe' && !centreObj.code.startsWith('COE-')) {
      return res.status(400).json({ error: `'${centreObj.name}' is an Academic Department, not a Centre or Office` });
    }

    // Backend validation: non-super_admin faculty can only select units they are authorized to access
    if (req.user!.role !== 'super_admin') {
      const authorizedCentres = req.user!.authorized_centre_ids || [];
      if (!authorizedCentres.includes(targetDepartmentId)) {
        return res.status(403).json({ error: 'Forbidden: You are not authorized to create an NFA for this Centre or Office' });
      }
    }
    targetCentreId = targetDepartmentId;
  }

  // Handle custom department if applicant specified (super_admin only)
  if ((b.department_id === '__custom__' || !targetDepartmentId) && b.custom_department_name) {
    const trimmed = b.custom_department_name.trim();
    let existing = store.data.departments.find((d) => d.name.toLowerCase() === trimmed.toLowerCase());
    if (!existing) {
      const code = (b.custom_department_code || trimmed.slice(0, 4)).toUpperCase().replace(/[^A-Z0-9]/g, '');
      existing = {
        id: uuid(),
        name: trimmed,
        code: code || 'DEPT',
        hod_name: b.hod_name || '',
      };
      store.data.departments.push(existing);

      // Seed baseline budget lines for this department for all active/available FYs
      const activeFy = store.data.financial_years.find((f) => f.is_active) || store.data.financial_years[0];
      store.data.budget_categories.forEach((cat) => {
        store.data.department_budgets.push({
          id: uuid(),
          department_id: existing!.id,
          financial_year_id: activeFy.id,
          budget_category_id: cat.id,
          allocated_amount: 1500000, // 15 Lakhs default base budget
          approved_amount: 0,
          pending_amount: 0,
          revised_amount: 0,
        });
      });
    }
    targetDepartmentId = existing.id;
  }

  const required = ['financial_year_id', 'budget_category_id', 'title'];
  for (const f of required) {
    if (!b[f]) return res.status(400).json({ error: `${f} is required` });
  }

  if (b.point1 && countWords(b.point1) > 50) {
    return res.status(400).json({ error: `Point 1 (Purpose) exceeds the 50-word limit (${countWords(b.point1)}/50)` });
  }
  if (b.point2 && countWords(b.point2) > 50) {
    return res.status(400).json({ error: `Point 2 (Logistics) exceeds the 50-word limit (${countWords(b.point2)}/50)` });
  }
  if (b.point3 && countWords(b.point3) > 50) {
    return res.status(400).json({ error: `Point 3 (Justification) exceeds the 50-word limit (${countWords(b.point3)}/50)` });
  }
  if (b.point4 && countWords(b.point4) > 50) {
    return res.status(400).json({ error: `Point 4 (Expenditure Statement) exceeds the 50-word limit (${countWords(b.point4)}/50)` });
  }

  const isPurchase = b.nfa_type === 'purchase';
  const targetNfaType: 'event' | 'purchase' = isPurchase ? 'purchase' : 'event';

  const items = Array.isArray(b.items) ? b.items : [];
  const processedItems = items.map((it: any, i: number) => {
    const qtyNum = Number(it.quantity);
    const rateNum = Number(it.rate);
    let computedAmount = Number(it.amount) || 0;
    if (!isNaN(qtyNum) && qtyNum > 0 && !isNaN(rateNum) && rateNum >= 0) {
      computedAmount = Math.round(qtyNum * rateNum * 100) / 100;
    }
    if (isNaN(computedAmount) || !isFinite(computedAmount) || computedAmount < 0) {
      computedAmount = 0;
    }
    const isPredefined = !isPurchase && Boolean(it.is_predefined);
    return {
      id: uuid(),
      sl_no: i + 1,
      particulars: String(it.particulars || '').trim(),
      quantity: it.quantity !== undefined && it.quantity !== null ? String(it.quantity).trim() : '',
      rate: it.rate !== undefined && it.rate !== null ? String(it.rate).trim() : '',
      amount: computedAmount,
      comments: it.comments || '',
      justification: it.justification || '',
      basis_of_budget: it.basis_of_budget || '',
      previous_year_budget: Number(it.previous_year_budget) || 0,
      previous_year_actual: Number(it.previous_year_actual) || 0,
      is_predefined: isPredefined,
      predefined_key: isPredefined ? (it.predefined_key || undefined) : undefined,
      distance_km: isPredefined ? (it.distance_km || undefined) : undefined,
      carry_back_arrangement: isPredefined ? (it.carry_back_arrangement || undefined) : undefined,
      sampling_required: isPredefined ? Boolean(it.sampling_required) : false,
      item_type: isPurchase ? 'purchase' : (isPredefined ? 'predefined' : 'custom'),
    };
  });
  const total = processedItems.reduce((s: number, it: any) => s + (Number(it.amount) || 0), 0);

  // Rapid submission debounce: detect identical submission within 15 seconds from the same user (new NFAs only)
  const fifteenSecsAgo = Date.now() - 15 * 1000;
  const isExistingDraftUpdate = Boolean(b.draft_id || b.id);
  const recentDuplicate = !isExistingDraftUpdate && store.data.nfas.find((n) => {
    if (n.is_deleted || n.created_by !== req.user!.id) return false;
    const createdTime = new Date(n.created_at).getTime();
    if (createdTime < fifteenSecsAgo) return false;
    return (
      String(n.title || '').trim().toLowerCase() === String(b.title || '').trim().toLowerCase() &&
      n.department_id === targetDepartmentId &&
      Math.abs(n.total_amount - total) < 0.01
    );
  });
  if (recentDuplicate) {
    console.log(`[RAPID SUBMISSION BLOCKED] Duplicate NFA creation prevented: ${recentDuplicate.ref_no} (${recentDuplicate.id})`);
    const existingPayload = {
      ...recentDuplicate,
      items: withItems(recentDuplicate.id),
      approvals: withApprovals(recentDuplicate.id)
    };
    if (idempotencyKey) {
      idempotencyCache.set(idempotencyKey, {
        id: recentDuplicate.id,
        ref_no: recentDuplicate.ref_no,
        payload: existingPayload,
        timestamp: Date.now()
      });
      resolveInFlight?.({ status: 200, payload: existingPayload });
      inFlightIdempotency.delete(idempotencyKey);
    }
    return res.status(200).json(existingPayload);
  }

  // Auto reference number calculation with enforced uniqueness
  let refNo = b.ref_no ? String(b.ref_no).trim() : '';
  const refExists = refNo && store.data.nfas.some((n) => n.ref_no.toLowerCase() === refNo.toLowerCase());
  if (!refNo || refExists) {
    refNo = generateUniqueNfaRefNo(store.data, targetDepartmentId, b.financial_year_id);
  }

  const creatorUser = store.data.users.find((u) => u.id === req.user!.id);
  const proposerSig = creatorUser?.signature_image || (fs.existsSync(path.join(signaturesDir, `${req.user!.id}.png`)) ? `${req.user!.id}.png` : undefined);

  // Check if updating an existing unsubmitted draft created by this user
  const existingDraftId = b.draft_id || b.id;
  const existingDraft = existingDraftId
    ? store.data.nfas.find((n) => n.id === existingDraftId && n.status === 'draft' && n.created_by === req.user!.id)
    : null;

  let nfa: any;
  let isNewNfa = false;

  if (existingDraft) {
    nfa = existingDraft;
    nfa.title = b.title;
    nfa.department_id = targetDepartmentId;
    nfa.centre_id = targetCentreId;
    nfa.organization_type = orgType;
    nfa.workflow_type = orgType;
    nfa.financial_year_id = b.financial_year_id;
    nfa.budget_type_id = b.budget_type_id || undefined;
    nfa.budget_category_id = b.budget_category_id;
    nfa.budget_subcategory_id = b.budget_subcategory_id || null;
    nfa.budget_subcategory_name = b.budget_subcategory_name || '';
    nfa.purpose = b.point1 || b.purpose || '';
    nfa.description = b.point2 || b.description || '';
    nfa.justification = b.point3 || b.justification || '';
    nfa.sdgs = b.sdgs || (Array.isArray(b.sdg_goals) ? b.sdg_goals.join(', ') : '');
    nfa.requirements = b.requirements || '';
    nfa.total_amount = total;
    nfa.submitted_by_name = b.submitted_by_name || req.user!.name;
    nfa.submitted_by_designation = b.submitted_by_designation || 'Faculty';
    nfa.updated_at = new Date().toISOString();
    nfa.nfa_type = targetNfaType;
    nfa.point1 = b.point1 || b.purpose || '';
    nfa.point2 = b.point2 || b.description || '';
    nfa.point3 = b.point3 || b.justification || '';
    nfa.point4 = (b.point4 && String(b.point4).trim()) || 'The estimated expenditure details are attached as Annexure-I.';
    nfa.event_details = isPurchase ? undefined : (b.event_details || {
      activity_type: b.event_activity_type || '',
      resource_person_name: b.event_resource_person_name || '',
      designation: b.event_designation || '',
      organization: b.event_organization || '',
      event_date: b.event_date || '',
      event_end_date: b.event_end_date || '',
      event_time: b.event_time || '',
      venue: b.event_venue || '',
      collaboration_sponsor: b.event_collaboration_sponsor || '',
      target_audience: b.event_target_audience || '',
      additional_info: b.event_additional_info || '',
    });
    nfa.purchase_details = isPurchase ? (b.purchase_details || {
      item_name: b.purchase_item_name || '',
      description: b.purchase_description || '',
      quantity: b.purchase_quantity || '',
      purpose: b.purchase_purpose || '',
      additional_info: b.purchase_additional_info || '',
    }) : undefined;
    nfa.quotations = isPurchase && Array.isArray(b.quotations) ? b.quotations : [];
    nfa.comparative_statement = isPurchase ? (b.comparative_statement || undefined) : undefined;
    nfa.supporting_documents = !isPurchase && Array.isArray(b.supporting_documents) ? b.supporting_documents : (nfa.supporting_documents || []);
    nfa.proposer_signature = proposerSig || nfa.proposer_signature;
    nfa.will_generate_revenue = !isPurchase && Boolean(b.will_generate_revenue);
  } else {
    isNewNfa = true;
    nfa = {
      id: uuid(),
      ref_no: refNo,
      project_id: b.project_id || null, // Project is optional!
      department_id: targetDepartmentId,
      centre_id: targetCentreId,
      organization_type: orgType,
      workflow_type: orgType,
      financial_year_id: b.financial_year_id,
      budget_type_id: b.budget_type_id || undefined,
      budget_category_id: b.budget_category_id,
      budget_subcategory_id: b.budget_subcategory_id || null,
      budget_subcategory_name: b.budget_subcategory_name || '',
      title: b.title,
      purpose: b.point1 || b.purpose || '',
      description: b.point2 || b.description || '',
      justification: b.point3 || b.justification || '',
      sdgs: b.sdgs || (Array.isArray(b.sdg_goals) ? b.sdg_goals.join(', ') : ''),
      requirements: b.requirements || '',
      total_amount: total,
      status: 'draft' as NfaStatus,
      created_by: req.user!.id,
      submitted_by_name: b.submitted_by_name || req.user!.name,
      submitted_by_designation: b.submitted_by_designation || 'Faculty',
      hod_name: '',
      date: new Date().toISOString().slice(0, 10),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      // Specific requirements
      nfa_type: targetNfaType,
      point1: b.point1 || b.purpose || '',
      point2: b.point2 || b.description || '',
      point3: b.point3 || b.justification || '',
      point4: (b.point4 && String(b.point4).trim()) || 'The estimated expenditure details are attached as Annexure-I.',
      event_details: isPurchase ? undefined : (b.event_details || {
        activity_type: b.event_activity_type || '',
        resource_person_name: b.event_resource_person_name || '',
        designation: b.event_designation || '',
        organization: b.event_organization || '',
        event_date: b.event_date || '',
        event_end_date: b.event_end_date || '',
        event_time: b.event_time || '',
        venue: b.event_venue || '',
        collaboration_sponsor: b.event_collaboration_sponsor || '',
        target_audience: b.event_target_audience || '',
        additional_info: b.event_additional_info || '',
      }),
      purchase_details: isPurchase ? (b.purchase_details || {
        item_name: b.purchase_item_name || '',
        description: b.purchase_description || '',
        quantity: b.purchase_quantity || '',
        purpose: b.purchase_purpose || '',
        additional_info: b.purchase_additional_info || '',
      }) : undefined,
      quotations: isPurchase && Array.isArray(b.quotations) ? b.quotations : [],
      comparative_statement: isPurchase ? (b.comparative_statement || undefined) : undefined,
      supporting_documents: !isPurchase && Array.isArray(b.supporting_documents) ? b.supporting_documents : [],
      proposer_signature: proposerSig,
      will_generate_revenue: !isPurchase && Boolean(b.will_generate_revenue),
      event_completion_status: 'not_started' as const,
      poster_status: 'not_required' as const,
      media_it_status: 'not_sent' as const,
      activity_report_status: 'not_started' as const,
      activity_report_verification_status: 'not_submitted' as const,
    };
  }

  const bankDetailEntries: ResourcePersonBankDetail[] = [];
  const rawResourcePersons = !isPurchase && Array.isArray(b.resource_person_bank_details)
    ? b.resource_person_bank_details
    : (!isPurchase && Array.isArray(b.resource_persons) ? b.resource_persons : null);

  if (rawResourcePersons) {
    const existingForDraft = !isNewNfa
      ? (store.data.resource_person_bank_details || []).filter((d) => d.nfa_id === nfa.id)
      : [];
    const seenBankKeys = new Set<string>();

    for (const bd of rawResourcePersons) {
      if (!bd) continue;
      const personName = String(bd.resource_person_name || bd.name || '').trim();
      if (!personName) continue;

      const existing = bd.id ? existingForDraft.find((d) => d.id === bd.id) : undefined;
      const rawAcct = bd.account_number ? String(bd.account_number).trim() : '';
      const rawIfsc = bd.ifsc_code ? String(bd.ifsc_code).trim().toUpperCase() : '';
      const rawBankName = bd.bank_name ? String(bd.bank_name).trim() : '';
      const rawHolder = bd.account_holder_name ? String(bd.account_holder_name).trim() : '';
      const bankExplicitlyDisabled = bd.has_bank_details === false;
      const honorarium = bd.honorarium_amount !== undefined ? Number(bd.honorarium_amount) || 0 : 0;

      if (!bankExplicitlyDisabled && rawAcct) {
        const conf = bd.confirm_account_number !== undefined ? String(bd.confirm_account_number).trim() : rawAcct;
        if (rawAcct !== conf) {
          return res.status(400).json({
            error: `Bank account number and confirmation do not match for "${personName}".`,
          });
        }
        if (rawAcct.length < 6) {
          return res.status(400).json({
            error: `Invalid account number for "${personName}": must be at least 6 digits.`,
          });
        }
        if (!validateIfsc(rawIfsc)) {
          return res.status(400).json({
            error: `Invalid IFSC Code "${rawIfsc}" for "${personName}". Must match standard format (e.g. SBIN0001234).`,
          });
        }
        const dedupeBankKey = `${rawAcct.replace(/\s+/g, '')}::${rawIfsc}`;
        if (seenBankKeys.has(dedupeBankKey)) {
          return res.status(400).json({
            error: `Duplicate bank account detected for "${personName}". Each resource person must have their own distinct mapped bank account.`,
          });
        }
        seenBankKeys.add(dedupeBankKey);

        const rpId = existing?.id || uuid();
        const addRes = processAdditionalBankAccounts(
          bd.bank_accounts, personName, rpId, nfa.id, existing?.bank_accounts, seenBankKeys, false
        );
        if (addRes.error) return res.status(400).json({ error: addRes.error });

        const enc = encryptAccountNumber(rawAcct);
        bankDetailEntries.push({
          id: rpId,
          nfa_id: nfa.id,
          resource_person_name: personName,
          designation: bd.designation ? String(bd.designation).trim() : '',
          organization: bd.organization ? String(bd.organization).trim() : '',
          email: bd.email ? String(bd.email).trim() : '',
          mobile: bd.mobile ? String(bd.mobile).trim() : '',
          presentation_title: bd.presentation_title ? String(bd.presentation_title).trim() : '',
          profile_bio: bd.profile_bio ? String(bd.profile_bio).trim() : '',
          has_bank_details: true,
          honorarium_amount: honorarium,
          account_holder_name: rawHolder || personName,
          bank_name: rawBankName,
          encrypted_account_number: enc.encrypted_account_number,
          iv: enc.iv,
          auth_tag: enc.auth_tag,
          masked_account_number: enc.masked_account_number,
          ifsc_code: rawIfsc,
          branch_name: bd.branch_name ? String(bd.branch_name).trim() : '',
          remarks: bd.remarks ? String(bd.remarks).trim() : '',
          bank_accounts: addRes.accounts,
          tracking_status: existing?.tracking_status || 'details_submitted',
          approved_honorarium: honorarium,
          deductions: existing?.deductions || 0,
          net_payable_amount: honorarium,
          created_at: existing?.created_at || new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
      } else if (!bankExplicitlyDisabled && existing && existing.encrypted_account_number) {
        // Re-saving draft without re-typing password-masked account number: preserve encrypted credentials mapped to this exact person!
        if (rawIfsc && !validateIfsc(rawIfsc)) {
          return res.status(400).json({
            error: `Invalid IFSC Code "${rawIfsc}" for "${personName}".`,
          });
        }
        const addRes = processAdditionalBankAccounts(
          bd.bank_accounts !== undefined ? bd.bank_accounts : existing.bank_accounts,
          personName, existing.id, nfa.id, existing.bank_accounts, seenBankKeys, false
        );
        if (addRes.error) return res.status(400).json({ error: addRes.error });

        bankDetailEntries.push({
          ...existing,
          resource_person_name: personName,
          designation: bd.designation !== undefined ? String(bd.designation).trim() : existing.designation,
          organization: bd.organization !== undefined ? String(bd.organization).trim() : existing.organization,
          email: bd.email !== undefined ? String(bd.email).trim() : existing.email,
          mobile: bd.mobile !== undefined ? String(bd.mobile).trim() : existing.mobile,
          presentation_title: bd.presentation_title !== undefined ? String(bd.presentation_title).trim() : (existing.presentation_title || ''),
          profile_bio: bd.profile_bio !== undefined ? String(bd.profile_bio).trim() : (existing.profile_bio || ''),
          has_bank_details: true,
          honorarium_amount: honorarium,
          account_holder_name: rawHolder || existing.account_holder_name,
          bank_name: rawBankName || existing.bank_name,
          ifsc_code: rawIfsc || existing.ifsc_code,
          branch_name: bd.branch_name !== undefined ? String(bd.branch_name).trim() : existing.branch_name,
          remarks: bd.remarks !== undefined ? String(bd.remarks).trim() : existing.remarks,
          bank_accounts: addRes.accounts,
          updated_at: new Date().toISOString(),
        });
      } else {
        // Resource person without bank details (bank details not applicable or ₹0 honorarium) — ALWAYS preserved!
        bankDetailEntries.push({
          id: existing?.id || uuid(),
          nfa_id: nfa.id,
          resource_person_name: personName,
          designation: bd.designation ? String(bd.designation).trim() : '',
          organization: bd.organization ? String(bd.organization).trim() : '',
          email: bd.email ? String(bd.email).trim() : '',
          mobile: bd.mobile ? String(bd.mobile).trim() : '',
          presentation_title: bd.presentation_title ? String(bd.presentation_title).trim() : '',
          profile_bio: bd.profile_bio ? String(bd.profile_bio).trim() : '',
          has_bank_details: false,
          honorarium_amount: honorarium,
          account_holder_name: '',
          bank_name: '',
          encrypted_account_number: '',
          iv: '',
          auth_tag: '',
          masked_account_number: '',
          ifsc_code: '',
          branch_name: '',
          remarks: bd.remarks ? String(bd.remarks).trim() : '',
          tracking_status: 'details_pending',
          approved_honorarium: honorarium,
          deductions: 0,
          net_payable_amount: honorarium,
          created_at: existing?.created_at || new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
      }
    }
  }

  await store.transact((db) => {
    if (isNewNfa) {
      db.nfas.push(nfa);
    } else {
      db.nfa_items = db.nfa_items.filter((it) => it.nfa_id !== nfa.id);
      if (db.resource_person_bank_details && rawResourcePersons !== null) {
        db.resource_person_bank_details = db.resource_person_bank_details.filter((bd) => bd.nfa_id !== nfa.id);
      }
    }
    processedItems.forEach((it: any) => {
      db.nfa_items.push({
        ...it,
        nfa_id: nfa.id,
      });
    });
    if (bankDetailEntries.length > 0) {
      db.resource_person_bank_details = db.resource_person_bank_details || [];
      bankDetailEntries.forEach((entry) => db.resource_person_bank_details!.push(entry));
    }
  });

  const responsePayload = { ...nfa, items: withItems(nfa.id) };
  if (idempotencyKey) {
    cleanIdempotencyCache();
    idempotencyCache.set(idempotencyKey, {
      id: nfa.id,
      ref_no: nfa.ref_no,
      payload: responsePayload,
      timestamp: Date.now()
    });
    resolveInFlight?.({ status: 201, payload: responsePayload });
    inFlightIdempotency.delete(idempotencyKey);
  }

  res.status(201).json(responsePayload);
});

/**
 * PUT /api/nfas/:id — Edit NFA:
 * - Faculty (proposer) can edit until final approval
 * - HOD can review & edit while in department review
 * - Dean & Associate Dean can review & edit while in dean review
 * - Super admin can edit anytime pre-approval
 * - Post-approval editing is locked (must use /revise)
 */
nfasRouter.put('/:id', async (req: AuthedRequest, res) => {
  const result = await store.transact((db) => {
    const nfa = db.nfas.find((n) => n.id === req.params.id);
    if (!nfa) return { error: 404 as const };

    if (nfa.status === 'approved') {
      return { error: 400 as const, msg: 'This NFA is already approved. Direct editing is locked; please use the formal budget revision route.' };
    }
    if (nfa.status === 'rejected') {
      return { error: 400 as const, msg: 'This NFA has been rejected. Direct editing is locked.' };
    }

    const isOwner = nfa.created_by === req.user!.id;
    const isHod = req.user!.role === 'hod' && req.user!.department_id === nfa.department_id;
    let isDean = ['dean', 'associate_dean'].includes(req.user!.role);
    if (isDean && req.user!.school) {
      const deanSchool = store.getSchool(req.user!.school);
      const dept = store.getDepartment(nfa.department_id);
      if (deanSchool && dept?.school_id && dept.school_id !== deanSchool.id) {
        isDean = false;
      }
    }
    const isSuperAdmin = req.user!.role === 'super_admin';

    // Strict Draft Editing: An unsubmitted Draft can ONLY be edited by its creator
    if (nfa.status === 'draft') {
      if (!isOwner) {
        return { error: 403 as const, msg: 'Forbidden: Only the creator may edit a draft NFA' };
      }
    } else {
      const canOwnerEdit = isOwner && !['approved', 'rejected'].includes(nfa.status);
      if (!canOwnerEdit && !isHod && !isDean && !isSuperAdmin) {
        return { error: 403 as const, msg: 'Not authorized to edit this NFA' };
      }
    }

    const b = req.body || {};

    if (b.point1 && countWords(b.point1) > 50) {
      return { error: 400 as const, msg: `Point 1 (Purpose) exceeds the 50-word limit (${countWords(b.point1)}/50)` };
    }
    if (b.point2 && countWords(b.point2) > 50) {
      return { error: 400 as const, msg: `Point 2 (Logistics) exceeds the 50-word limit (${countWords(b.point2)}/50)` };
    }
    if (b.point3 && countWords(b.point3) > 50) {
      return { error: 400 as const, msg: `Point 3 (Justification) exceeds the 50-word limit (${countWords(b.point3)}/50)` };
    }
    if (b.point4 && countWords(b.point4) > 50) {
      return { error: 400 as const, msg: `Point 4 (Expenditure Statement) exceeds the 50-word limit (${countWords(b.point4)}/50)` };
    }

    // Capture old financial coordinates
    const oldDeptId = nfa.department_id;
    const oldFyId = nfa.financial_year_id;
    const oldCatId = nfa.budget_category_id;
    const oldSubcatId = nfa.budget_subcategory_id;
    const oldSubcatName = (nfa as any).budget_subcategory_name;
    const oldAmount = nfa.total_amount;
    const oldStatus = nfa.status;
    const hasActiveReservation = !['draft', 'revision_required'].includes(oldStatus);

    let targetDeptId = oldDeptId;
    let targetOrgType: 'department' | 'centre_or_office' = nfa.organization_type || 'department';
    let targetCentreId = nfa.centre_id || null;

    if (nfa.status === 'draft') {
      if (b.organization_type) {
        targetOrgType = b.organization_type === 'centre_or_office' ? 'centre_or_office' : 'department';
      }
      if (targetOrgType === 'department') {
        if (['faculty', 'hod'].includes(req.user!.role)) {
          if (!req.user!.department_id) {
            return { error: 400 as const, msg: 'No valid department assignment exists for your profile' };
          }
          targetDeptId = req.user!.department_id;
        } else if (b.department_id) {
          targetDeptId = b.department_id;
        }
        targetCentreId = null;
      } else {
        const candidateCentre = b.centre_id || b.department_id || (nfa.organization_type === 'centre_or_office' ? nfa.department_id : null);
        if (!candidateCentre) {
          return { error: 400 as const, msg: 'Centre or Office selection is required' };
        }
        if (req.user!.role !== 'super_admin') {
          const userCentres = req.user!.authorized_centre_ids || [];
          if (!userCentres.includes(candidateCentre)) {
            return { error: 403 as const, msg: 'Forbidden: You are not authorized for this Centre or Office' };
          }
        }
        targetDeptId = candidateCentre;
        targetCentreId = candidateCentre;
      }
    } else {
      if ((b.organization_type && b.organization_type !== (nfa.organization_type || 'department')) ||
        (b.department_id && b.department_id !== nfa.department_id)) {
        return { error: 400 as const, msg: 'Organizational unit cannot be changed after submission.' };
      }
    }

    let targetFyId = oldFyId;
    if (b.financial_year_id && db.financial_years.some((f) => f.id === b.financial_year_id)) {
      targetFyId = b.financial_year_id;
    }

    const targetCatId = b.budget_category_id !== undefined ? b.budget_category_id : oldCatId;
    const targetSubcatId = b.budget_subcategory_id !== undefined ? b.budget_subcategory_id : oldSubcatId;
    const targetSubcatName = b.budget_subcategory_name !== undefined ? b.budget_subcategory_name : oldSubcatName;

    // Compute updated total amount from items if provided
    const targetType = (b.nfa_type !== undefined ? b.nfa_type : nfa.nfa_type) === 'purchase' ? 'purchase' : 'event';
    const isPurchase = targetType === 'purchase';
    let newTotalAmount = oldAmount;

    let updatedItems: any[] | null = null;
    if (Array.isArray(b.items)) {
      updatedItems = [];
      b.items.forEach((it: any, i: number) => {
        const qtyNum = Number(it.quantity);
        const rateNum = Number(it.rate);
        let computedAmount = Number(it.amount) || 0;
        if (!isNaN(qtyNum) && qtyNum > 0 && !isNaN(rateNum) && rateNum >= 0) {
          computedAmount = Math.round(qtyNum * rateNum * 100) / 100;
        }
        if (isNaN(computedAmount) || !isFinite(computedAmount) || computedAmount < 0) {
          computedAmount = 0;
        }
        const isPredefined = !isPurchase && Boolean(it.is_predefined);
        const isSampling = !isPurchase && (Boolean(it.sampling_required) || it.predefined_key === 'sampling');
        if (isSampling) {
          computedAmount = 0; // Sampling has zero financial budget impact
        }
        updatedItems!.push({
          id: it.id || uuid(),
          nfa_id: nfa.id,
          sl_no: i + 1,
          particulars: String(it.particulars || '').trim(),
          quantity: isSampling ? '' : (it.quantity !== undefined && it.quantity !== null ? String(it.quantity).trim() : ''),
          rate: isSampling ? '' : (it.rate !== undefined && it.rate !== null ? String(it.rate).trim() : ''),
          amount: computedAmount,
          comments: it.comments || '',
          justification: it.justification || '',
          basis_of_budget: it.basis_of_budget || '',
          previous_year_budget: Number(it.previous_year_budget) || 0,
          previous_year_actual: Number(it.previous_year_actual) || 0,
          is_predefined: isPredefined,
          predefined_key: isPredefined ? (it.predefined_key || undefined) : undefined,
          distance_km: isPredefined ? (it.distance_km || undefined) : undefined,
          carry_back_arrangement: isPredefined ? (it.carry_back_arrangement || undefined) : undefined,
          sampling_required: isSampling,
          item_type: isPurchase ? 'purchase' : (isPredefined ? 'predefined' : 'custom'),
        });
      });
      newTotalAmount = updatedItems.reduce((s: number, it: any) => s + (Number(it.amount) || 0), 0);
    }

    const financialChanged = (
      targetDeptId !== oldDeptId ||
      targetFyId !== oldFyId ||
      targetCatId !== oldCatId ||
      targetSubcatId !== oldSubcatId ||
      newTotalAmount !== oldAmount
    );

    // If submitted and financial details changed: atomically adjust reservation and return to HOD review
    if (hasActiveReservation && financialChanged) {
      // 1. Release old reservation
      releaseNfaReservation(
        db,
        {
          id: nfa.id,
          department_id: oldDeptId,
          financial_year_id: oldFyId,
          budget_category_id: oldCatId,
          budget_subcategory_id: oldSubcatId,
          budget_subcategory_name: oldSubcatName,
          total_amount: oldAmount,
          ref_no: nfa.ref_no,
        },
        {
          changed_by: req.user!.id,
          role: req.user!.role,
          reason: `NFA updated: adjusting budget reservation from ₹${oldAmount.toLocaleString('en-IN')} to ₹${newTotalAmount.toLocaleString('en-IN')}`,
        }
      );

      // 2. Reserve new amount on target line
      try {
        reserveNfaBudget(
          db,
          {
            id: nfa.id,
            department_id: targetDeptId,
            financial_year_id: targetFyId,
            budget_category_id: targetCatId,
            budget_subcategory_id: targetSubcatId,
            budget_subcategory_name: targetSubcatName,
            total_amount: newTotalAmount,
            ref_no: nfa.ref_no,
          },
          {
            changed_by: req.user!.id,
            role: req.user!.role,
          }
        );
      } catch (err: any) {
        // Rollback: re-reserve old line
        reserveNfaBudget(
          db,
          {
            id: nfa.id,
            department_id: oldDeptId,
            financial_year_id: oldFyId,
            budget_category_id: oldCatId,
            budget_subcategory_id: oldSubcatId,
            budget_subcategory_name: oldSubcatName,
            total_amount: oldAmount,
            ref_no: nfa.ref_no,
          },
          {
            changed_by: req.user!.id,
            role: req.user!.role,
          }
        );
        return { error: 400 as const, msg: `Budget allocation check failed: ${err.message}` };
      }

      // Requirement: Return NFA to HOD review for fresh approvals when financial details change
      nfa.status = 'submitted';
      db.audit_logs.push({
        id: uuid(),
        entity_type: 'nfa',
        entity_id: nfa.id,
        department_id: targetDeptId,
        old_amount: oldAmount,
        new_amount: newTotalAmount,
        difference: newTotalAmount - oldAmount,
        changed_by: req.user!.id,
        role: req.user!.role,
        reason: `Financial details edited (amount/category/department/FY). Reset to HOD review for fresh approvals.`,
        source: 'portal',
        approval_status: 'submitted',
        created_at: new Date().toISOString(),
      });
    } else if (hasActiveReservation && !financialChanged) {
      // Non-financial corrections: preserve the current review stage and record audit log
      db.audit_logs.push({
        id: uuid(),
        entity_type: 'nfa',
        entity_id: nfa.id,
        department_id: nfa.department_id,
        old_amount: oldAmount,
        new_amount: oldAmount,
        difference: 0,
        changed_by: req.user!.id,
        role: req.user!.role,
        reason: `Non-financial details updated by ${req.user!.name} (${req.user!.role}). Preserving current review stage (${nfa.status}).`,
        source: 'portal',
        approval_status: nfa.status,
        created_at: new Date().toISOString(),
      });
    }

    // Commit items
    if (updatedItems) {
      db.nfa_items = db.nfa_items.filter((i) => i.nfa_id !== nfa.id);
      updatedItems.forEach((it) => db.nfa_items.push(it));
      nfa.total_amount = newTotalAmount;
    }

    // Commit fields
    nfa.department_id = targetDeptId;
    nfa.centre_id = targetCentreId;
    nfa.organization_type = targetOrgType;
    nfa.workflow_type = targetOrgType;
    nfa.financial_year_id = targetFyId;
    nfa.budget_category_id = targetCatId;
    nfa.budget_subcategory_id = targetSubcatId || null;
    nfa.budget_subcategory_name = targetSubcatName || '';
    nfa.nfa_type = targetType;

    [
      'title',
      'purpose',
      'description',
      'justification',
      'sdgs',
      'requirements',
      'submitted_by_name',
      'submitted_by_designation',
      'point1',
      'point2',
      'point3',
      'point4',
    ].forEach((f) => {
      if (b[f] !== undefined) (nfa as any)[f] = b[f];
    });

    if (isPurchase) {
      nfa.event_details = undefined;
      nfa.will_generate_revenue = false;
      if (b.purchase_details !== undefined) {
        nfa.purchase_details = b.purchase_details;
      }
      if (b.quotations !== undefined) {
        nfa.quotations = Array.isArray(b.quotations) ? b.quotations : [];
      }
      if (b.comparative_statement !== undefined) {
        nfa.comparative_statement = b.comparative_statement || undefined;
      }
    } else {
      nfa.purchase_details = undefined;
      nfa.quotations = [];
      nfa.comparative_statement = undefined;
      if (b.will_generate_revenue !== undefined) {
        nfa.will_generate_revenue = Boolean(b.will_generate_revenue);
      }
      if (b.event_details !== undefined) {
        nfa.event_details = b.event_details;
      }
      if (Array.isArray(b.supporting_documents)) {
        nfa.supporting_documents = b.supporting_documents;
      }
      if (Array.isArray(b.resource_person_bank_details) || Array.isArray(b.resource_persons)) {
        const incomingRps = Array.isArray(b.resource_person_bank_details)
          ? b.resource_person_bank_details
          : b.resource_persons;
        db.resource_person_bank_details = db.resource_person_bank_details || [];
        const existingDetails = db.resource_person_bank_details.filter((d) => d.nfa_id === nfa.id);
        const updatedList: ResourcePersonBankDetail[] = [];
        const seenBankKeys = new Set<string>();

        for (const bd of incomingRps) {
          if (!bd) continue;
          const personName = String(bd.resource_person_name || bd.name || '').trim();
          if (!personName) continue;
          const bankDisabled = bd.has_bank_details === false;

          if (bd.id) {
            const existing = existingDetails.find((d) => d.id === bd.id);
            if (existing) {
              if (!bankDisabled && bd.account_number) {
                const acct = String(bd.account_number).trim();
                const conf = bd.confirm_account_number !== undefined ? String(bd.confirm_account_number).trim() : acct;
                if (acct !== conf) {
                  return { error: 400, msg: `Bank account number and confirmation do not match for "${personName}".` };
                }
                if (acct.length < 6) {
                  return { error: 400, msg: `Invalid account number: must be at least 6 digits.` };
                }
                const ifscCheck = String(bd.ifsc_code || existing.ifsc_code || '').trim().toUpperCase();
                if (!validateIfsc(ifscCheck)) {
                  return { error: 400, msg: `Invalid IFSC Code "${ifscCheck}" for "${personName}".` };
                }
                const dk = `${acct.replace(/\s+/g, '')}::${ifscCheck}`;
                if (seenBankKeys.has(dk)) {
                  return { error: 400, msg: `Duplicate bank account detected for "${personName}".` };
                }
                seenBankKeys.add(dk);
                const enc = encryptAccountNumber(acct);
                existing.encrypted_account_number = enc.encrypted_account_number;
                existing.iv = enc.iv;
                existing.auth_tag = enc.auth_tag;
                existing.masked_account_number = enc.masked_account_number;
                existing.ifsc_code = ifscCheck;
                existing.has_bank_details = true;
              } else if (bankDisabled) {
                existing.has_bank_details = false;
                existing.account_holder_name = '';
                existing.bank_name = '';
                existing.encrypted_account_number = '';
                existing.iv = '';
                existing.auth_tag = '';
                existing.masked_account_number = '';
                existing.ifsc_code = '';
              } else if (bd.ifsc_code) {
                const ifsc = String(bd.ifsc_code).trim().toUpperCase();
                if (!validateIfsc(ifsc)) {
                  return { error: 400, msg: `Invalid IFSC Code "${ifsc}".` };
                }
                existing.ifsc_code = ifsc;
              }
              existing.resource_person_name = personName;
              if (bd.designation !== undefined) existing.designation = String(bd.designation).trim();
              if (bd.organization !== undefined) existing.organization = String(bd.organization).trim();
              if (bd.email !== undefined) existing.email = String(bd.email).trim();
              if (bd.mobile !== undefined) existing.mobile = String(bd.mobile).trim();
              if (bd.presentation_title !== undefined) existing.presentation_title = String(bd.presentation_title).trim();
              if (bd.profile_bio !== undefined) existing.profile_bio = String(bd.profile_bio).trim();
              if (bd.honorarium_amount !== undefined) {
                existing.honorarium_amount = Number(bd.honorarium_amount) || 0;
                if (!existing.approved_honorarium) existing.approved_honorarium = existing.honorarium_amount;
                if (!existing.net_payable_amount) existing.net_payable_amount = existing.honorarium_amount;
              }
              if (!bankDisabled && bd.account_holder_name !== undefined) existing.account_holder_name = String(bd.account_holder_name).trim();
              if (!bankDisabled && bd.bank_name !== undefined) existing.bank_name = String(bd.bank_name).trim();
              if (bd.branch_name !== undefined) existing.branch_name = String(bd.branch_name).trim();
              if (bd.remarks !== undefined) existing.remarks = String(bd.remarks).trim();
              if (bankDisabled) {
                existing.bank_accounts = [];
              } else if (Array.isArray(bd.bank_accounts)) {
                const addRes = processAdditionalBankAccounts(
                  bd.bank_accounts, personName, existing.id, nfa.id, existing.bank_accounts, seenBankKeys, false
                );
                if (addRes.error) return { error: 400, msg: addRes.error };
                existing.bank_accounts = addRes.accounts;
              }
              existing.updated_at = new Date().toISOString();
              updatedList.push(existing);
              continue;
            }
          }

          const honorarium = bd.honorarium_amount !== undefined ? Number(bd.honorarium_amount) || 0 : 0;
          if (!bankDisabled && bd.account_number) {
            const acct = String(bd.account_number).trim();
            const conf = bd.confirm_account_number !== undefined ? String(bd.confirm_account_number).trim() : acct;
            if (acct !== conf) {
              return { error: 400, msg: `Bank account number and confirmation do not match for "${personName}".` };
            }
            if (acct.length < 6) {
              return { error: 400, msg: `Invalid account number: must be at least 6 digits.` };
            }
            const ifsc = String(bd.ifsc_code || '').trim().toUpperCase();
            if (!validateIfsc(ifsc)) {
              return { error: 400, msg: `Invalid IFSC Code "${ifsc}".` };
            }
            const dk = `${acct.replace(/\s+/g, '')}::${ifsc}`;
            if (seenBankKeys.has(dk)) {
              return { error: 400, msg: `Duplicate bank account detected for "${personName}".` };
            }
            seenBankKeys.add(dk);
            const newRpId = uuid();
            const addRes = processAdditionalBankAccounts(
              bd.bank_accounts, personName, newRpId, nfa.id, undefined, seenBankKeys, false
            );
            if (addRes.error) return { error: 400, msg: addRes.error };
            const enc = encryptAccountNumber(acct);
            updatedList.push({
              id: newRpId,
              nfa_id: nfa.id,
              resource_person_name: personName,
              designation: bd.designation ? String(bd.designation).trim() : '',
              organization: bd.organization ? String(bd.organization).trim() : '',
              email: bd.email ? String(bd.email).trim() : '',
              mobile: bd.mobile ? String(bd.mobile).trim() : '',
              presentation_title: bd.presentation_title ? String(bd.presentation_title).trim() : '',
              profile_bio: bd.profile_bio ? String(bd.profile_bio).trim() : '',
              has_bank_details: true,
              honorarium_amount: honorarium,
              account_holder_name: String(bd.account_holder_name || personName).trim(),
              bank_name: String(bd.bank_name || '').trim(),
              encrypted_account_number: enc.encrypted_account_number,
              iv: enc.iv,
              auth_tag: enc.auth_tag,
              masked_account_number: enc.masked_account_number,
              ifsc_code: ifsc,
              branch_name: bd.branch_name ? String(bd.branch_name).trim() : '',
              remarks: bd.remarks ? String(bd.remarks).trim() : '',
              bank_accounts: addRes.accounts,
              tracking_status: 'details_submitted',
              approved_honorarium: honorarium,
              deductions: 0,
              net_payable_amount: honorarium,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            });
          } else {
            updatedList.push({
              id: uuid(),
              nfa_id: nfa.id,
              resource_person_name: personName,
              designation: bd.designation ? String(bd.designation).trim() : '',
              organization: bd.organization ? String(bd.organization).trim() : '',
              email: bd.email ? String(bd.email).trim() : '',
              mobile: bd.mobile ? String(bd.mobile).trim() : '',
              presentation_title: bd.presentation_title ? String(bd.presentation_title).trim() : '',
              profile_bio: bd.profile_bio ? String(bd.profile_bio).trim() : '',
              has_bank_details: false,
              honorarium_amount: honorarium,
              account_holder_name: '',
              bank_name: '',
              encrypted_account_number: '',
              iv: '',
              auth_tag: '',
              masked_account_number: '',
              ifsc_code: '',
              branch_name: '',
              remarks: bd.remarks ? String(bd.remarks).trim() : '',
              tracking_status: 'details_pending',
              approved_honorarium: honorarium,
              deductions: 0,
              net_payable_amount: honorarium,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            });
          }
        }
        db.resource_person_bank_details = db.resource_person_bank_details.filter((d) => d.nfa_id !== nfa.id).concat(updatedList);
      }
    }

    if (b.point1) nfa.purpose = b.point1;
    if (b.point2) nfa.description = b.point2;
    if (b.point3) nfa.justification = b.point3;

    if (nfa.status === 'revision_required' && isOwner) {
      nfa.status = 'draft';
    }
    nfa.updated_at = new Date().toISOString();
    return { nfa };
  });

  if ('error' in result) {
    if (result.error === 404) return res.status(404).json({ error: 'NFA not found' });
    if (result.error === 400) return res.status(400).json({ error: (result as any).msg });
    return res.status(403).json({ error: (result as any).msg || 'Not authorized to edit this NFA at current stage' });
  }
  res.json({ ...result.nfa, items: withItems(result.nfa!.id), approvals: withApprovals(result.nfa!.id) });
});

/** POST /api/nfas/:id/submit — Faculty submits draft or returned NFA */
nfasRouter.post('/:id/submit', async (req: AuthedRequest, res) => {
  let notifyEvent: 'nfa_submitted' | 'nfa_resubmitted' = 'nfa_submitted';

  const result = await store.transact((db) => {
    const nfa = db.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
    if (!nfa) return { error: 404 as const };
    if (nfa.created_by !== req.user!.id) return { error: 403 as const };
    if (!['draft', 'revision_required'].includes(nfa.status)) {
      // Safe submission deduplication: if already submitted, return current NFA state
      if (['pending_hod_review', 'pending_deans_office_verification', 'submitted', 'in_review'].includes(nfa.status)) {
        return { error: 'already_submitted' as const, nfa };
      }
      return { error: 'bad_status' as const };
    }

    const items = db.nfa_items.filter((i) => i.nfa_id === nfa.id);
    if (items.length === 0) return { error: 'no_items' as const };

    // Strict Submission Validation for Purchase NFA
    if (nfa.nfa_type === 'purchase') {
      const validItems = items.filter((it) => it.particulars && it.amount > 0);
      if (validItems.length === 0) {
        return { error: 'validation_error' as const, msg: 'Purchase NFA must contain at least one valid item with description, quantity, rate, and amount.' };
      }

      const quotes = nfa.quotations || [];
      if (quotes.length < 3) {
        return { error: 'validation_error' as const, msg: 'Three vendor quotations (Vendor A, Vendor B, Vendor C) are mandatory before submitting a Purchase NFA.' };
      }

      const quoteFiles: string[] = [];
      const quoteHashes: string[] = [];
      const vLabels = ['Vendor A (Quotation 1)', 'Vendor B (Quotation 2)', 'Vendor C (Quotation 3)'];

      for (let i = 0; i < 3; i++) {
        const q = quotes[i];
        const vLabel = vLabels[i];
        if (!q || !q.vendor_name || !q.vendor_name.trim()) {
          return { error: 'validation_error' as const, msg: `${vLabel}: Vendor Name is required.` };
        }
        if (!q.file_path) {
          return { error: 'validation_error' as const, msg: `${vLabel}: Quotation document upload is missing.` };
        }
        const fullP = path.join(attachmentsDir, path.basename(q.file_path));
        if (!fs.existsSync(fullP)) {
          return { error: 'validation_error' as const, msg: `${vLabel}: Uploaded quotation file could not be found in storage.` };
        }
        quoteFiles.push(path.basename(q.file_path).toLowerCase());
        if (q.file_hash) quoteHashes.push(q.file_hash);
      }

      // Check for duplicate files across quotations
      const uniqueFiles = new Set(quoteFiles);
      if (uniqueFiles.size < quoteFiles.length) {
        return { error: 'validation_error' as const, msg: 'Identical quotation documents detected. Each vendor quotation must be a distinct document.' };
      }
      if (quoteHashes.length === 3) {
        const uniqueHashes = new Set(quoteHashes);
        if (uniqueHashes.size < quoteHashes.length) {
          return { error: 'validation_error' as const, msg: 'Identical quotation document contents detected. Each vendor quotation must be an independent document.' };
        }
      }

      // Comparative Statement validation
      if (!nfa.comparative_statement || !nfa.comparative_statement.file_path) {
        return { error: 'validation_error' as const, msg: 'Comparative Statement document upload is mandatory before submitting a Purchase NFA.' };
      }
      const csPath = path.join(attachmentsDir, path.basename(nfa.comparative_statement.file_path));
      if (!fs.existsSync(csPath)) {
        return { error: 'validation_error' as const, msg: 'Comparative Statement file could not be found in storage.' };
      }
    } else {
      // Event NFA validation
      const validItems = items.filter((it) => it.particulars && it.amount > 0);
      if (validItems.length === 0) {
        return { error: 'validation_error' as const, msg: 'Event NFA must contain at least one valid expense item with quantity, rate, and calculated amount.' };
      }
    }

    const creatorUser = db.users.find((u) => u.id === req.user!.id);
    if (!nfa.proposer_signature) {
      nfa.proposer_signature = creatorUser?.signature_image || (fs.existsSync(path.join(signaturesDir, `${req.user!.id}.png`)) ? `${req.user!.id}.png` : undefined);
    }

    // Reserve budget for this active proposal
    try {
      reserveNfaBudget(db, nfa, { changed_by: req.user!.id, role: req.user!.role });
    } catch (e: any) {
      return { error: 'budget_error' as const, msg: e.message || 'Budget reservation failed' };
    }

    notifyEvent = nfa.status === 'revision_required' ? 'nfa_resubmitted' : 'nfa_submitted';
    const prevStatus = nfa.status;

    // Route to appropriate workflow entry stage:
    // Centres or Offices -> Pending Dean's Office Verification (skips HOD entirely)
    // Department -> Pending HOD Review
    const isCentre = nfa.organization_type === 'centre_or_office';
    nfa.status = isCentre ? 'pending_deans_office_verification' : 'pending_hod_review';
    nfa.updated_at = new Date().toISOString();

    db.audit_logs.push({
      id: uuid(),
      entity_type: 'nfa',
      entity_id: nfa.id,
      department_id: nfa.department_id,
      old_amount: 0,
      new_amount: nfa.total_amount,
      difference: nfa.total_amount,
      changed_by: req.user!.id,
      role: req.user!.role,
      reason: notifyEvent === 'nfa_resubmitted' ? `NFA resubmitted after correction.` : `NFA submitted for review.`,
      source: 'portal',
      approval_status: nfa.status,
      created_at: new Date().toISOString(),
    });

    return { nfa, event: notifyEvent, prevStatus };
  });

  if ('error' in result) {
    if (result.error === 'already_submitted') {
      const existingNfa = result.nfa!;
      console.log(`[SUBMIT DEDUPLICATED] NFA ${req.params.id} already submitted in status ${existingNfa.status}`);
      return res.status(200).json({
        ...existingNfa,
        items: withItems(existingNfa.id),
        approvals: withApprovals(existingNfa.id),
        message: 'NFA has already been submitted for review'
      });
    }
    if (result.error === 'validation_error' || result.error === 'budget_error') {
      return res.status(400).json({ error: (result as any).msg });
    }
    const map: Record<string, [number, string]> = {
      404: [404, 'NFA not found'],
      403: [403, 'Only the creator can submit this NFA'],
      bad_status: [409, 'NFA is not in a submittable state'],
      no_items: [400, 'Add at least one budget item before submitting'],
    };
    const [code, msg] = map[result.error];
    return res.status(code).json({ error: msg });
  }

  // Dispatch mock email notification (never throws or reverses successful submission)
  try {
    await dispatchWorkflowNotification(store.data, {
      nfa: result.nfa!,
      actor: req.user!,
      event: result.event!,
    });
  } catch (err: any) {
    console.warn(`[WARN] Failed to dispatch submission mock notification: ${err.message}`);
  }

  res.json({ ...result.nfa, items: withItems(result.nfa!.id), approvals: withApprovals(result.nfa!.id) });
});

/**
 * POST /api/nfas/:id/review — Multi-tier hierarchical university review:
 * Workflow A — CSE and ADSE Departments (7 stages):
 * 1. Faculty: Submitted -> pending_hod_review
 * 2. HOD: Reviewed -> pending_deans_office_verification
 * 3. Dean's Office: Verified -> pending_associate_dean_approval
 * 4. Associate Dean: Approved -> pending_finance_office_approval
 * 5. Finance Office: Approved -> pending_director_approval
 * 6. Director: Approved -> pending_finance_head_approval
 * 7. Finance Officer (Head): Final Approved -> approved (Debits budget)
 *
 * Workflow B — Other Academic Departments (7 stages):
 * 1. Faculty: Submitted -> pending_hod_review
 * 2. HOD: Reviewed -> pending_deans_office_verification
 * 3. Dean's Office: Verified -> pending_dean_approval
 * 4. Dean: Approved -> pending_finance_office_approval
 * 5. Finance Office: Approved -> pending_director_approval
 * 6. Director: Approved -> pending_finance_head_approval
 * 7. Finance Officer (Head): Final Approved -> approved (Debits budget)
 *
 * Workflow C — Centres or Offices (6 stages):
 * 1. Faculty / Coordinator: Submitted -> pending_deans_office_verification (skips HOD only)
 * 2. Dean's Office: Verified -> pending_dean_approval
 * 3. Dean: Approved -> pending_finance_office_approval
 * 4. Finance Office: Approved -> pending_director_approval
 * 5. Director: Approved -> pending_finance_head_approval
 * 6. Finance Officer (Head): Final Approved -> approved (Debits budget)
 */
nfasRouter.post('/:id/review', async (req: AuthedRequest, res) => {
  const { decision, comments } = req.body || {};
  if (!['approve', 'reject', 'revision_required'].includes(decision)) {
    return res.status(400).json({ error: "decision must be 'approve', 'reject', or 'revision_required'" });
  }

  if ((decision === 'reject' || decision === 'revision_required') && (!comments || !String(comments).trim())) {
    return res.status(400).json({
      error: decision === 'reject' ? 'Rejection reason is mandatory.' : 'Correction reason is mandatory when returning an NFA to faculty.',
    });
  }

  const result = await store.transact((db) => {
    const nfa = db.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
    if (!nfa) return { error: 404 as const, msg: 'NFA not found' };

    const role = req.user!.role;

    // Super Admin is an administrative role and must NOT approve financial proposals
    if (role === 'super_admin') {
      return {
        error: 403 as const,
        msg: 'Super Admin is an administrative role and cannot approve financial proposals. Approvals must be performed by the designated institutional authority.',
      };
    }

    const isCentre = nfa.organization_type === 'centre_or_office';
    const isCseOrAdse = !isCentre && isCseOrAdseDepartment(nfa.department_id);
    let level: number;
    let requiredRoles: Role[];
    let nextApprovedStatus: NfaStatus;
    let approvedDecision: 'recommended' | 'verified' | 'approved' = 'recommended';
    let eventName: any;

    if (nfa.status === 'submitted' || nfa.status === 'pending_hod_review' || nfa.status === 'under_review') {
      if (isCentre) {
        return { error: 400 as const, msg: 'Centres or Offices NFAs do not require HOD review.' };
      }
      level = 1;
      requiredRoles = ['hod'];
      nextApprovedStatus = 'pending_deans_office_verification';
      approvedDecision = 'recommended';
      eventName = 'hod_reviewed';
    } else if (nfa.status === 'pending_deans_office_verification') {
      level = 2;
      requiredRoles = ['deans_office'];
      // Workflow A (CSE/ADSE) -> Associate Dean; Workflow B & C -> Dean
      nextApprovedStatus = isCseOrAdse ? 'pending_associate_dean_approval' : 'pending_dean_approval';
      approvedDecision = 'verified';
      eventName = 'deans_office_verified';
    } else if (nfa.status === 'pending_associate_dean_approval') {
      // Academic approval strictly by Associate Dean for Workflow A (CSE/ADSE)
      level = 3;
      requiredRoles = ['associate_dean'];
      nextApprovedStatus = 'pending_finance_office_approval';
      approvedDecision = 'approved';
      eventName = 'associate_dean_approved';
    } else if (nfa.status === 'dean_review' || nfa.status === 'pending_dean_approval') {
      // Academic approval strictly by Dean for Workflow B (Other Departments) & C (Centres)
      level = 3;
      requiredRoles = ['dean'];
      nextApprovedStatus = 'pending_finance_office_approval';
      approvedDecision = 'approved';
      eventName = 'dean_approved';
    } else if (nfa.status === 'accounts_review' || nfa.status === 'pending_finance_office_approval' || nfa.status === 'budget_validation') {
      level = 4;
      requiredRoles = ['finance'];
      nextApprovedStatus = 'pending_director_approval';
      approvedDecision = 'approved';
      eventName = 'finance_office_approved';
    } else if (nfa.status === 'pending_director_approval' || nfa.status === 'pending_higher_approval') {
      level = 5;
      requiredRoles = ['director'];
      nextApprovedStatus = 'pending_finance_head_approval';
      approvedDecision = 'approved';
      eventName = 'director_approved';
    } else if (nfa.status === 'pending_finance_head_approval') {
      level = 6;
      requiredRoles = ['finance_head'];
      nextApprovedStatus = 'approved';
      approvedDecision = 'approved';
      eventName = 'finance_head_approved';
    } else {
      return { error: 409 as const, msg: `NFA in status '${nfa.status}' is not awaiting review` };
    }

    const matchesRole = requiredRoles.includes(role);
    if (!matchesRole) {
      return { error: 403 as const, msg: `This stage requires review by '${requiredRoles.join(' or ')}'` };
    }

    // Segregation of Duties (SoD): Proposers cannot approve or review their own proposals
    if (nfa.created_by === req.user!.id) {
      return {
        error: 403 as const,
        msg: 'Segregation of Duties: Proposers cannot approve or review their own proposals.',
      };
    }

    if (role === 'hod' && req.user!.department_id !== nfa.department_id) {
      return { error: 403 as const, msg: 'You can only review NFAs in your own department' };
    }

    if (['dean', 'associate_dean', 'deans_office'].includes(role) && req.user!.school) {
      const deanSchool = store.getSchool(req.user!.school);
      const dept = store.getDepartment(nfa.department_id);
      if (deanSchool && dept?.school_id && dept.school_id !== deanSchool.id) {
        return { error: 403 as const, msg: 'You can only review NFAs from departments in your authorized School' };
      }
    }

    const approverUser = db.users.find((u) => u.id === req.user!.id);
    const sigFilename = approverUser?.signature_image || (fs.existsSync(path.join(signaturesDir, `${req.user!.id}.png`)) ? `${req.user!.id}.png` : undefined);
    const prevStatus = nfa.status;

    if (decision === 'reject') {
      releaseNfaReservation(db, nfa, { changed_by: req.user!.id, role, reason: comments || 'Proposal rejected during review' });
      // If there was a pending revision, release its reservation
      if ((nfa as any).pending_revision_amount !== undefined && (nfa as any).pending_revision_amount !== null) {
        const diff = (nfa as any).pending_revision_amount - nfa.total_amount;
        if (diff > 0) {
          let line = db.department_budgets.find((b) => b.department_id === nfa.department_id && b.financial_year_id === nfa.financial_year_id && b.budget_category_id === nfa.budget_category_id);
          if (line) {
            line.pending_amount = Math.max(0, line.pending_amount - diff);
          }
        }
        (nfa as any).pending_revision_amount = undefined;
        (nfa as any).pending_revision_reason = undefined;
        delete (nfa as any).pending_revision_items;
      }

      nfa.status = 'rejected';
      nfa.updated_at = new Date().toISOString();

      db.approvals.push({
        id: uuid(),
        nfa_id: nfa.id,
        approver_role: role,
        approver_id: req.user!.id,
        approver_name: req.user!.name,
        decision: 'rejected',
        comments: comments || '',
        level,
        previous_status: prevStatus,
        new_status: 'rejected',
        signature_image: undefined,
        created_at: new Date().toISOString(),
      });

      return { nfa, validation: null, event: 'nfa_rejected' as const, prevStatus };
    }

    if (decision === 'revision_required') {
      releaseNfaReservation(db, nfa, { changed_by: req.user!.id, role, reason: comments || 'Revision requested by reviewer' });
      if ((nfa as any).pending_revision_amount !== undefined && (nfa as any).pending_revision_amount !== null) {
        const diff = (nfa as any).pending_revision_amount - nfa.total_amount;
        if (diff > 0) {
          let line = db.department_budgets.find((b) => b.department_id === nfa.department_id && b.financial_year_id === nfa.financial_year_id && b.budget_category_id === nfa.budget_category_id);
          if (line) {
            line.pending_amount = Math.max(0, line.pending_amount - diff);
          }
        }
        (nfa as any).pending_revision_amount = undefined;
        (nfa as any).pending_revision_reason = undefined;
        delete (nfa as any).pending_revision_items;
      }

      nfa.status = 'revision_required';
      nfa.updated_at = new Date().toISOString();

      db.approvals.push({
        id: uuid(),
        nfa_id: nfa.id,
        approver_role: role,
        approver_id: req.user!.id,
        approver_name: req.user!.name,
        decision: 'revision_required',
        comments: comments || '',
        level,
        previous_status: prevStatus,
        new_status: 'revision_required',
        signature_image: undefined,
        created_at: new Date().toISOString(),
      });

      return { nfa, validation: null, event: 'revision_required' as const, prevStatus };
    }

    // decision === 'approve'
    db.approvals.push({
      id: uuid(),
      nfa_id: nfa.id,
      approver_role: role,
      approver_id: req.user!.id,
      approver_name: req.user!.name,
      decision: approvedDecision,
      comments: comments || '',
      level,
      previous_status: prevStatus,
      new_status: nextApprovedStatus,
      signature_image: sigFilename,
      created_at: new Date().toISOString(),
    });

    if (level === 1) {
      nfa.status = nextApprovedStatus;
      nfa.hod_name = req.user!.name;
      nfa.updated_at = new Date().toISOString();
      return { nfa, validation: null, event: eventName, prevStatus };
    }

    if (level >= 2 && level <= 5) {
      nfa.status = nextApprovedStatus;
      nfa.updated_at = new Date().toISOString();
      return { nfa, validation: null, event: eventName, prevStatus };
    }

    // level === 6: Finance Officer (Head) gives FINAL APPROVAL!
    // Converts reservation into approved expenditure atomically
    if ((nfa.status as string) === 'approved') {
      return { error: 409 as const, msg: 'NFA is already approved. Cannot apply duplicate approval deduction.' };
    }

    let line;
    try {
      line = findBudgetLine(db, nfa.department_id, nfa.financial_year_id, nfa.budget_category_id);
    } catch (e) {
      return { error: 400 as const, msg: (e as BudgetError).message };
    }

    if ((nfa as any).pending_revision_amount !== undefined && (nfa as any).pending_revision_amount !== null) {
      const revAmount = (nfa as any).pending_revision_amount;
      const diff = revAmount - nfa.total_amount;
      finalizePendingRevision(db, line.id, diff, {
        nfa_id: nfa.id,
        project_id: nfa.project_id || '',
        changed_by: req.user!.id,
        role,
        department_id: nfa.department_id,
        reason: (nfa as any).pending_revision_reason || 'Approved revision by Finance Officer (Head)',
      });
      nfa.total_amount = revAmount;
      if ((nfa as any).pending_revision_items) {
        db.nfa_items = db.nfa_items.filter((i) => i.nfa_id !== nfa.id);
        ((nfa as any).pending_revision_items as any[]).forEach((it: any, i: number) => {
          db.nfa_items.push({ id: uuid(), nfa_id: nfa.id, sl_no: i + 1, particulars: it.particulars, quantity: it.quantity || '', amount: Number(it.amount) || 0 });
        });
        delete (nfa as any).pending_revision_items;
      }
      (nfa as any).pending_revision_amount = undefined;
      (nfa as any).pending_revision_reason = undefined;
    } else {
      applyNewApproval(db, line.id, nfa.total_amount, {
        nfa_id: nfa.id,
        project_id: nfa.project_id || '',
        changed_by: req.user!.id,
        role,
        department_id: nfa.department_id,
      });
    }

    nfa.status = 'approved';
    if (nfa.nfa_type === 'event') {
      // Phase 4: Require approved event poster upload before approved Event NFA PDF download
      if (nfa.poster_status !== 'submitted') {
        nfa.poster_status = 'pending_upload';
      }
      if (!nfa.event_completion_status || nfa.event_completion_status === 'not_started') {
        nfa.event_completion_status = 'scheduled';
      }
      recordPosterUploadRequestNotification(db, nfa);
    } else {
      nfa.poster_status = 'not_required';
    }
    nfa.updated_at = new Date().toISOString();
    return { nfa, validation: null, event: eventName, prevStatus };
  });

  if ('error' in result) return res.status(result.error).json({ error: result.msg });

  // Dispatch mock email notification for this approval stage
  try {
    await dispatchWorkflowNotification(store.data, {
      nfa: result.nfa!,
      actor: req.user!,
      event: result.event!,
      comments: comments || '',
    });
  } catch (err: any) {
    console.warn(`[WARN] Failed to dispatch workflow mock notification: ${err.message}`);
  }

  res.json({
    ...result.nfa,
    items: withItems(result.nfa!.id),
    approvals: withApprovals(result.nfa!.id),
    validation: (result as any).validation,
  });
});

/**
 * POST /api/nfas/:id/complete-event — Mark an approved event as completed
 */
nfasRouter.post('/:id/complete-event', async (req: AuthedRequest, res) => {
  const user = req.user!;
  const { id } = req.params;
  const { completion_date, completion_remarks } = req.body || {};

  const nfa = store.data.nfas.find((n) => n.id === id);
  if (!nfa) {
    return res.status(404).json({ error: 'Note for Approval not found' });
  }

  if (nfa.nfa_type !== 'event') {
    return res.status(400).json({ error: 'Event completion tracking only applies to Event NFAs' });
  }

  if (nfa.status !== 'approved') {
    return res.status(400).json({ error: 'Only finally approved events can be marked as completed' });
  }

  const isOwner = nfa.created_by === user.id;
  const isHod = user.role === 'hod' && user.department_id === nfa.department_id;
  const isCentre = Boolean(nfa.centre_id && user.authorized_centre_ids?.includes(nfa.centre_id));
  const isSenior = ['super_admin', 'director', 'finance', 'finance_head', 'dean', 'associate_dean', 'deans_office'].includes(user.role);

  if (!isOwner && !isHod && !isCentre && !isSenior) {
    return res.status(403).json({ error: 'Forbidden: You do not have permission to manage this NFA' });
  }

  const finalDate = completion_date ? String(completion_date).slice(0, 10) : new Date().toISOString().slice(0, 10);
  const finalRemarks = completion_remarks ? String(completion_remarks).trim() : 'Event completed successfully';

  await store.transact((db) => {
    const target = db.nfas.find((n) => n.id === id);
    if (target) {
      target.event_completion_status = 'completed';
      target.event_completion_date = finalDate;
      target.event_completion_remarks = finalRemarks;
      target.event_completed_by = user.id;
      target.event_completed_at = new Date().toISOString();
      target.updated_at = new Date().toISOString();
    }

    db.audit_logs.push({
      id: uuid(),
      entity_type: 'nfa',
      entity_id: nfa.id,
      department_id: nfa.department_id,
      old_amount: null,
      new_amount: null,
      difference: null,
      changed_by: user.name,
      role: user.role,
      reason: `Event marked as COMPLETED by ${user.name} on ${finalDate}: ${finalRemarks}`,
      source: 'portal',
      approval_status: 'completed',
      created_at: new Date().toISOString(),
    });
  });

  let reminderSent = false;
  if (nfa.will_generate_revenue) {
    try {
      const { sendRevenueReminderNotification } = await import('../services/revenueReminder.js');
      await sendRevenueReminderNotification({ ...nfa, event_completion_date: finalDate, event_completion_remarks: finalRemarks }, user.name);
      reminderSent = true;
    } catch (err: any) {
      console.warn('[REVENUE REMINDER] Notification warning:', err.message);
    }
  }

  res.json({
    success: true,
    message: 'Event successfully marked as completed',
    reminder_sent: reminderSent,
  });
});

/**
 * GET /api/nfas/dev/mock-emails — Developer & Super Admin Mock Email Log
 */
nfasRouter.get('/dev/mock-emails', requireRole('super_admin'), (req: AuthedRequest, res) => {
  const list = store.data.mock_emails || [];
  res.json(list);
});

/**
 * POST /api/nfas/dev/mock-emails/clear — Clear mock email logs
 */
nfasRouter.post('/dev/mock-emails/clear', requireRole('super_admin'), (req: AuthedRequest, res) => {
  store.data.mock_emails = [];
  res.json({ success: true, count: 0 });
});

/**
 * POST /api/nfas/:id/revise — Faculty/HOD change the budget on an ALREADY-APPROVED NFA
 * (requirements #10, #11, #12). Computes the difference; small changes apply immediately,
 * large ones escalate to Finance via 'pending_higher_approval'.
 * body: { new_total_amount, reason, items? }
 */
nfasRouter.post('/:id/revise', requireRole('faculty', 'hod', 'super_admin'), async (req: AuthedRequest, res) => {
  const { new_total_amount, reason, items } = req.body || {};
  if (typeof new_total_amount !== 'number' || new_total_amount < 0) {
    return res.status(400).json({ error: 'new_total_amount must be a non-negative number' });
  }
  if (!reason) return res.status(400).json({ error: 'reason is required for any budget revision' });

  const result = await store.transact((db) => {
    const nfa = db.nfas.find((n) => n.id === req.params.id);
    if (!nfa) return { error: 404 as const, msg: 'NFA not found' };
    if (nfa.status !== 'approved') return { error: 409 as const, msg: 'Only an approved NFA can be revised' };
    if (req.user!.department_id !== nfa.department_id && req.user!.role !== 'super_admin') {
      return { error: 403 as const, msg: 'You can only revise NFAs in your own department' };
    }

    const line = findBudgetLine(db, nfa.department_id, nfa.financial_year_id, nfa.budget_category_id);
    const oldAmount = nfa.total_amount;

    const outcome = reviseApprovedAmount(db, line.id, oldAmount, new_total_amount, {
      nfa_id: nfa.id,
      project_id: nfa.project_id,
      changed_by: req.user!.id,
      role: req.user!.role,
      department_id: nfa.department_id,
      reason,
      source: 'portal',
    });

    if (outcome.status === 'pending_higher_approval') {
      // Revisions with significant increases route through the complete institutional workflow:
      // Department -> pending_hod_review; Centres or Offices -> pending_deans_office_verification
      // Both ending at pending_finance_head_approval
      const isCentre = nfa.organization_type === 'centre_or_office';
      nfa.status = isCentre ? 'pending_deans_office_verification' : 'pending_hod_review';
      nfa.pending_revision_amount = new_total_amount;
      nfa.pending_revision_reason = reason;
      if (Array.isArray(items)) {
        (nfa as any).pending_revision_items = items;
      }
    } else {
      nfa.total_amount = new_total_amount;
      if (Array.isArray(items)) {
        db.nfa_items = db.nfa_items.filter((i) => i.nfa_id !== nfa.id);
        items.forEach((it: any, i: number) => {
          db.nfa_items.push({ id: uuid(), nfa_id: nfa.id, sl_no: i + 1, particulars: it.particulars, quantity: it.quantity || '', amount: Number(it.amount) || 0 });
        });
      }
    }
    nfa.updated_at = new Date().toISOString();
    return { nfa, outcome };
  });

  if ('error' in result) return res.status(result.error).json({ error: result.msg });
  res.json({ ...result.nfa, items: withItems(result.nfa!.id), revision: { difference: result.outcome!.difference, status: result.outcome!.status } });
});

// =========================================================================
// PHASE 3, 4 & 5: SUPPORTING DOCUMENTS, APPROVED POSTER GATE & MEDIA/IT
// =========================================================================

/** GET /api/nfas/:id/attachments/supporting/:docId — Authorized download of Event supporting document */
nfasRouter.get('/:id/attachments/supporting/:docId', (req: AuthedRequest, res) => {
  const nfa = store.data.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'NFA not found' });

  const user = req.user!;
  const isCreator = nfa.created_by === user.id;
  const isSenior = ['super_admin', 'director', 'finance', 'finance_head', 'dean', 'associate_dean', 'deans_office', 'it_admin'].includes(user.role);
  const isDeptHod = user.role === 'hod' && nfa.department_id === user.department_id;
  if (nfa.status === 'draft' && !isCreator) {
    return res.status(403).json({ error: 'Forbidden: Draft NFA attachments are private to creator' });
  }
  if (!isCreator && !isSenior && !isDeptHod) {
    return res.status(403).json({ error: 'Forbidden: Not authorized to view this attachment' });
  }

  const doc = (nfa.supporting_documents || []).find((d: SupportingDocument) => d.id === req.params.docId || d.file_id === req.params.docId);
  if (!doc || !doc.file_path) return res.status(404).json({ error: 'Supporting document not found' });

  const fullPath = path.join(attachmentsDir, path.basename(doc.file_path));
  if (!fs.existsSync(fullPath)) return res.status(404).json({ error: 'Supporting document file missing on storage' });

  res.setHeader('Content-Type', doc.mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${path.basename(doc.original_filename || doc.file_path)}"`);
  fs.createReadStream(fullPath).pipe(res);
});

/**
 * POST /api/nfas/:id/poster — Upload & submit Approved Event Poster for an approved Event NFA.
 * Unlocks approved NFA PDF viewing/downloading and automatically notifies Media & IT Support (deduplicated).
 */
nfasRouter.post('/:id/poster', (req: AuthedRequest, res) => {
  const nfa = store.data.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'NFA not found' });

  if (nfa.nfa_type !== 'event') {
    return res.status(400).json({ error: 'Approved Event Poster upload applies only to Event NFAs.' });
  }
  if (nfa.status !== 'approved') {
    return res.status(400).json({ error: 'Approved Event Poster can only be uploaded after the Event NFA receives final approval.' });
  }

  const user = req.user!;
  const isCreator = nfa.created_by === user.id;
  const isAdmin = ['super_admin', 'hod', 'deans_office'].includes(user.role);
  if (!isCreator && !isAdmin) {
    return res.status(403).json({ error: 'Forbidden: Only the Faculty Coordinator or authorized administrator can submit the approved poster.' });
  }

  uploadAttachment.single('poster')(req as any, res as any, async (err: any) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'Poster upload failed' });
    }
    const file = req.file;
    if (!file) {
      return res.status(400).json({ error: 'No poster file uploaded (field name: "poster").' });
    }

    const fullPath = path.join(attachmentsDir, file.filename);
    const validation = validateDiskFile(fullPath, file.originalname, ['image', 'pdf']);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }

    const fileBuffer = fs.readFileSync(fullPath);
    const fileHash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
    const now = new Date().toISOString();

    const posterAttachment: ApprovedPosterAttachment = {
      file_id: uuid(),
      original_filename: file.originalname,
      storage_path: file.filename,
      file_size: file.size,
      file_hash: fileHash,
      mime_type: file.mimetype || (validation.detectedType === 'pdf' ? 'application/pdf' : `image/${validation.detectedType}`),
      uploaded_at: now,
      uploaded_by: user.id,
      uploaded_by_name: user.name,
      version: ((nfa.poster_attachment?.version) || 0) + 1,
    };

    let updatedNfa!: typeof nfa;
    await store.transact((db) => {
      const target = db.nfas.find((x) => x.id === nfa.id);
      if (!target) return;
      target.poster_status = 'submitted';
      target.poster_attachment = posterAttachment;
      target.poster_submitted_at = now;
      target.poster_submitted_by = user.id;
      target.media_it_status = 'poster_received';
      target.media_it_status_history = Array.isArray(target.media_it_status_history) ? target.media_it_status_history : [];
      target.media_it_status_history.push({
        status: 'poster_received',
        label: 'Poster Received',
        updated_by: user.id,
        updated_by_name: user.name,
        role: user.role,
        remarks: `Approved event poster v${posterAttachment.version} (${posterAttachment.original_filename}) submitted by Faculty Coordinator`,
        timestamp: now,
      });
      target.updated_at = now;
      updatedNfa = target;

      // Auto-sync poster to existing Activity Report annexure if report already exists
      const existingReport = (db.event_activity_reports || []).find((r) => r.nfa_id === nfa.id);
      if (existingReport) {
        db.activity_report_annexures ||= [];
        db.activity_report_annexures = db.activity_report_annexures.filter(
          (a) => !(a.activity_report_id === existingReport.id && a.category === 'event_poster')
        );
        db.activity_report_annexures.push({
          id: uuid(),
          activity_report_id: existingReport.id,
          nfa_id: nfa.id,
          category: 'event_poster',
          sub_label: 'Approved Event Poster (Auto-linked)',
          caption: `Approved Event Poster — ${nfa.ref_no}`,
          file_id: posterAttachment.file_id,
          original_filename: posterAttachment.original_filename,
          storage_path: posterAttachment.storage_path,
          file_size: posterAttachment.file_size,
          file_hash: posterAttachment.file_hash,
          mime_type: posterAttachment.mime_type,
          has_gps: null,
          gps_latitude: null,
          gps_longitude: null,
          gps_status: 'not_applicable',
          uploaded_by: user.id,
          uploaded_at: now,
        });
      }

      db.audit_logs.push({
        id: uuid(),
        entity_type: 'event_poster',
        entity_id: nfa.id,
        department_id: nfa.department_id,
        old_amount: null,
        new_amount: null,
        difference: null,
        changed_by: user.id,
        role: user.role,
        reason: `Approved event poster "${file.originalname}" (v${posterAttachment.version}) uploaded & submitted for NFA ${nfa.ref_no}. Approved NFA PDF unlocked.`,
        source: 'portal',
        approval_status: 'submitted',
        created_at: now,
      });
    });

    // Automatically trigger Media & IT Support notification (deduplicated by nfa_id + poster_hash)
    const notifyResult = await dispatchMediaItPosterNotification({
      nfa: updatedNfa,
      posterHash: fileHash,
      posterFilename: file.originalname,
      posterStoragePath: file.filename,
      posterBuffer: fileBuffer,
      triggeredBy: user.id,
    });

    res.json({
      success: true,
      message: notifyResult.deduplicated
        ? 'Approved event poster recorded. Media & IT Support was already notified for this exact poster.'
        : 'Approved event poster submitted! Approved NFA PDF is now unlocked and Media & IT Support has been notified.',
      poster_status: 'submitted',
      poster_attachment: posterAttachment,
      media_it_notification: {
        id: notifyResult.notification.id,
        deduplicated: notifyResult.deduplicated,
        delivery_status: notifyResult.notification.delivery_status,
        recipient_group: notifyResult.notification.recipient_group,
        subject: notifyResult.notification.subject,
        sent_at: notifyResult.notification.sent_at,
        failure_reason: notifyResult.notification.failure_reason,
      },
    });
  });
});

/** GET /api/nfas/:id/poster — Authorized download/view of submitted Approved Event Poster */
nfasRouter.get('/:id/poster', (req: AuthedRequest, res) => {
  setProtectedDocumentHeaders(res);
  const nfa = store.data.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'NFA not found' });

  const user = req.user!;
  const dbUser = store.data.users.find((u) => u.id === user.id);
  const trustedDeptId = dbUser?.department_id ?? user.department_id ?? null;

  const isCreator = nfa.created_by === user.id;
  const isAuthorizedStaff = [
    'super_admin', 'it_admin', 'director', 'dean', 'associate_dean', 'deans_office', 'finance', 'finance_head',
  ].includes(user.role);
  const isMatchingDeptHod = user.role === 'hod' && Boolean(trustedDeptId) && nfa.department_id === trustedDeptId;

  if (!isCreator && !isAuthorizedStaff && !isMatchingDeptHod) {
    return res.status(403).json({ error: 'Forbidden: You do not have permission to access this event poster.' });
  }

  // Strictly block access before successful poster submission (especially for HODs)
  if (String(nfa.poster_status || '').trim().toLowerCase() !== 'submitted' || !nfa.poster_attachment?.storage_path) {
    return res.status(403).json({
      error: 'Approved event poster has not been submitted yet.',
      code: 'POSTER_NOT_SUBMITTED',
      poster_status: nfa.poster_status || 'pending_upload',
    });
  }

  const fullPath = path.join(attachmentsDir, path.basename(nfa.poster_attachment.storage_path));
  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'Poster file not found on storage.' });
  }

  const disposition = req.query.download === '1' || req.query.download === 'true' ? 'attachment' : 'inline';
  res.setHeader('Content-Type', nfa.poster_attachment.mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `${disposition}; filename="${path.basename(nfa.poster_attachment.original_filename || 'event_poster')}"`);
  fs.createReadStream(fullPath).pipe(res);
});

/** GET /api/nfas/:id/media-it-status — View Media & IT Support notification & processing status */
nfasRouter.get('/:id/media-it-status', (req: AuthedRequest, res) => {
  const nfa = store.data.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'NFA not found' });

  const user = req.user!;
  const canView =
    nfa.created_by === user.id ||
    ['super_admin', 'it_admin', 'director', 'dean', 'associate_dean', 'deans_office'].includes(user.role) ||
    (user.role === 'hod' && nfa.department_id === user.department_id);
  if (!canView) {
    return res.status(403).json({ error: 'Forbidden: Not authorized to view Media & IT status for this NFA.' });
  }

  const notifications = (store.data.media_it_notifications || []).filter((m) => m.nfa_id === nfa.id);
  res.json({
    nfa_id: nfa.id,
    nfa_ref_no: nfa.ref_no,
    poster_status: nfa.poster_status || 'not_required',
    poster_attachment: nfa.poster_attachment || null,
    media_it_status: nfa.media_it_status || 'not_sent',
    media_it_processed_by: nfa.media_it_processed_by || null,
    media_it_processed_by_name: nfa.media_it_processed_by_name || null,
    media_it_processed_at: nfa.media_it_processed_at || null,
    media_it_remarks: nfa.media_it_remarks || null,
    media_it_status_history: Array.isArray(nfa.media_it_status_history) ? nfa.media_it_status_history : [],
    notifications,
  });
});

/** POST /api/nfas/:id/media-it-process — Media & IT records that the approved poster was reviewed/processed */
nfasRouter.post(
  '/:id/media-it-process',
  requireRole('it_admin', 'super_admin', 'director', 'deans_office'),
  async (req: AuthedRequest, res) => {
    const nfa = store.data.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
    if (!nfa) return res.status(404).json({ error: 'NFA not found' });
    if (nfa.poster_status !== 'submitted') {
      return res.status(400).json({ error: 'Cannot record Media & IT processing before the approved event poster is submitted.' });
    }

    const { status, remarks } = req.body || {};
    const MEDIA_IT_STATUS_LABELS: Record<string, string> = {
      poster_received: 'Poster Received',
      pending_media_review: 'Pending Media Review',
      scheduled_espro: 'Scheduled for ESPRO',
      scheduled_campus_displays: 'Scheduled for Campus Digital Displays',
      website_publication_pending: 'Website Publication Pending',
      completed: 'Completed',
      in_review: 'Pending Media Review',
      processed: 'Completed',
    };
    const requestedStatus = String(status || 'completed').trim().toLowerCase();
    if (!MEDIA_IT_STATUS_LABELS[requestedStatus]) {
      return res.status(400).json({
        error: `Invalid Media & IT status "${requestedStatus}". Allowed: poster_received, pending_media_review, scheduled_espro, scheduled_campus_displays, website_publication_pending, completed.`,
      });
    }
    const targetStatus = requestedStatus as any;
    const statusLabel = MEDIA_IT_STATUS_LABELS[requestedStatus];
    const now = new Date().toISOString();

    let updatedHistory: any[] = [];
    await store.transact((db) => {
      const target = db.nfas.find((x) => x.id === nfa.id);
      if (!target) return;
      target.media_it_status = targetStatus;
      target.media_it_processed_by = req.user!.id;
      target.media_it_processed_by_name = req.user!.name;
      target.media_it_processed_at = now;
      target.media_it_remarks = remarks ? String(remarks).trim() : `${statusLabel} recorded by ${req.user!.name}`;
      target.media_it_status_history = Array.isArray(target.media_it_status_history) ? target.media_it_status_history : [];
      target.media_it_status_history.push({
        status: targetStatus,
        label: statusLabel,
        updated_by: req.user!.id,
        updated_by_name: req.user!.name,
        role: req.user!.role,
        remarks: target.media_it_remarks,
        timestamp: now,
      });
      updatedHistory = target.media_it_status_history;
      target.updated_at = now;

      db.audit_logs.push({
        id: uuid(),
        entity_type: 'media_it_notification',
        entity_id: nfa.id,
        department_id: nfa.department_id,
        old_amount: null,
        new_amount: null,
        difference: null,
        changed_by: req.user!.id,
        role: req.user!.role,
        reason: `Media & IT Support updated status to "${statusLabel}" (${targetStatus}) for NFA ${nfa.ref_no}: ${target.media_it_remarks}`,
        source: 'portal',
        approval_status: targetStatus,
        created_at: now,
      });
    });

    res.json({
      success: true,
      media_it_status: targetStatus,
      media_it_status_label: statusLabel,
      media_it_processed_by: req.user!.id,
      media_it_processed_by_name: req.user!.name,
      media_it_processed_at: now,
      media_it_status_history: updatedHistory,
    });
  }
);

/** POST /api/nfas/:id/media-it-retry — Retry failed Media & IT notification (Admin / IT Admin) */
nfasRouter.post(
  '/:id/media-it-retry',
  requireRole('super_admin', 'it_admin'),
  async (req: AuthedRequest, res) => {
    const nfa = store.data.nfas.find((n) => n.id === req.params.id && !n.is_deleted);
    if (!nfa) return res.status(404).json({ error: 'NFA not found' });
    if (!nfa.poster_attachment) {
      return res.status(400).json({ error: 'No approved poster uploaded for this NFA.' });
    }

    const latestFailed = (store.data.media_it_notifications || []).find(
      (m) => m.nfa_id === nfa.id && m.delivery_status === 'failed'
    );

    const result = await dispatchMediaItPosterNotification({
      nfa,
      posterHash: nfa.poster_attachment.file_hash,
      posterFilename: nfa.poster_attachment.original_filename,
      posterStoragePath: nfa.poster_attachment.storage_path,
      triggeredBy: req.user!.id,
      forceRetryId: latestFailed?.id,
    });

    res.json({ success: true, ...result });
  }
);
