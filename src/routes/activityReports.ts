import { Router } from 'express';
import { v4 as uuid } from 'uuid';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import multer from 'multer';
import { fileURLToPath } from 'url';
import { store } from '../store.js';
import { requireAuth, requireRole, AuthedRequest } from '../middleware/auth.js';
import { validateDiskFile } from '../lib/fileValidation.js';
import { inspectImageGpsMetadata } from '../lib/exifGps.js';
import { streamActivityReportPdf } from '../lib/activityReportPdf.js';
import { sendRevenueReminderNotification } from '../services/revenueReminder.js';
import type {
  ActivityReportAnnexure,
  ActivityReportResourcePerson,
  ActivityReportSdgAlignment,
  AnnexureCategory,
  DB,
  EventActivityReport,
  Nfa,
} from '../types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const attachmentsDir = path.join(__dirname, '..', '..', 'data', 'nfa-attachments');

if (!fs.existsSync(attachmentsDir)) {
  fs.mkdirSync(attachmentsDir, { recursive: true });
}

const annexureStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, attachmentsDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `annex_${uuid()}${ext}`);
  },
});

const uploadAnnexure = multer({
  storage: annexureStorage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
});

const VALID_ANNEXURE_CATEGORIES: AnnexureCategory[] = [
  'speaker_profile',
  'geotagged_photo',
  'event_poster',
  'attendance_list',
  'feedback_analysis',
  'impact_analysis',
  'supporting_document',
];

const VERIFIER_ROLES = ['hod', 'dean', 'associate_dean', 'deans_office', 'director', 'super_admin'];

export const activityReportsRouter = Router();
activityReportsRouter.use(requireAuth);

/**
 * Parses an NFA's SDG string ("SDG 4: Quality Education; SDG 9: Industry, Innovation and Infrastructure")
 * into structured { goal_number, description, impact } rows without fabricating impact text.
 */
function parseNfaSdgs(sdgsRaw?: string, existingAlignments?: ActivityReportSdgAlignment[]): ActivityReportSdgAlignment[] {
  const existingMap = new Map<string, string>();
  (existingAlignments || []).forEach((e) => {
    if (e.goal_number) existingMap.set(e.goal_number.trim().toUpperCase(), e.impact || '');
  });

  if (!sdgsRaw || !sdgsRaw.trim()) {
    return existingAlignments && existingAlignments.length > 0 ? existingAlignments : [];
  }

  // Split ONLY on semicolons, newlines, or commas that precede another "SDG N" token
  // (NEVER split on internal commas inside official UN SDG names like "SDG 9: Industry, Innovation and Infrastructure"!)
  const tokens = sdgsRaw
    .split(/(?:[;\n]+|,\s*(?=SDG\s*\d+))/i)
    .map((s) => s.trim())
    .filter(Boolean);

  const results: ActivityReportSdgAlignment[] = [];
  const seen = new Set<string>();

  for (const tok of tokens) {
    const colonMatch = tok.match(/^(SDG\s*\d+)\s*[:\-–—]\s*(.+)$/i);
    let goalNumber = tok;
    let description = '';
    if (colonMatch) {
      goalNumber = colonMatch[1].replace(/\s+/g, ' ').toUpperCase();
      description = colonMatch[2].trim();
    } else {
      const numMatch = tok.match(/^SDG\s*(\d+)$/i);
      if (numMatch) {
        goalNumber = `SDG ${numMatch[1]}`;
      }
    }
    const key = goalNumber.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);

    results.push({
      goal_number: goalNumber,
      description,
      impact: existingMap.get(key) || '',
    });
  }

  return results;
}

/**
 * Automatically populates an Activity Report blueprint directly from the approved NFA.
 * Never fabricates missing data; never overwrites valid faculty entries with empty values.
 */
export function buildAutoPopulatedReportFromNfa(
  db: DB,
  nfa: Nfa,
  existing?: EventActivityReport
): { report: EventActivityReport; missingNfaFields: string[] } {
  const dept = db.departments.find((d) => d.id === nfa.department_id);
  const school = dept?.school_id
    ? (db.schools || []).find((s) => s.id === dept.school_id)
    : (db.schools || []).find((s) => s.code === 'SOET') || (db.schools || [])[0];
  const creator = db.users.find((u) => u.id === nfa.created_by);

  const rpRecords = (db.resource_person_bank_details || []).filter((rp) => rp.nfa_id === nfa.id);
  const autoSpeakers: ActivityReportResourcePerson[] = rpRecords.map((rp) => ({
    id: rp.id,
    name: rp.resource_person_name || '',
    title_position: rp.designation || '',
    organization: rp.organization || '',
    presentation_title: rp.presentation_title || '',
    profile_bio: rp.profile_bio || '',
    email: rp.email || '',
    contact_no: rp.mobile || '',
  }));

  if (autoSpeakers.length === 0 && nfa.event_details?.resource_person_name) {
    autoSpeakers.push({
      name: nfa.event_details.resource_person_name,
      title_position: nfa.event_details.designation || '',
      organization: nfa.event_details.organization || '',
      presentation_title: '',
    });
  }

  // Merge existing speaker edits (e.g. faculty adding presentation title if missing in legacy NFA) without mixing people
  const mergedSpeakers: ActivityReportResourcePerson[] =
    existing && Array.isArray(existing.resource_persons) && existing.resource_persons.length > 0
      ? existing.resource_persons.map((ex, idx) => {
          const autoMatch = (ex.id && autoSpeakers.find((a) => a.id === ex.id)) || autoSpeakers[idx];
          return {
            id: ex.id || autoMatch?.id,
            name: ex.name || autoMatch?.name || '',
            title_position: ex.title_position || autoMatch?.title_position || '',
            organization: ex.organization || autoMatch?.organization || '',
            presentation_title: ex.presentation_title || autoMatch?.presentation_title || '',
            profile_bio: ex.profile_bio || autoMatch?.profile_bio || '',
            email: ex.email || autoMatch?.email || '',
            contact_no: ex.contact_no || autoMatch?.contact_no || '',
          };
        })
      : autoSpeakers;

  const autoEventDates =
    nfa.event_details?.event_end_date &&
    nfa.event_details.event_date &&
    nfa.event_details.event_end_date !== nfa.event_details.event_date
      ? `${nfa.event_details.event_date} to ${nfa.event_details.event_end_date}`
      : nfa.event_details?.event_date || '';

  const schoolName = existing?.school_name || school?.name || 'School of Engineering and Technology';
  const departmentName = existing?.department_name || dept?.name || '';
  const activityType = existing?.activity_type || nfa.event_details?.activity_type || '';
  const activityTitle = existing?.activity_title || nfa.title || '';
  const eventDates = existing?.event_dates || autoEventDates;
  const eventTime = existing?.event_time || nfa.event_details?.event_time || '';
  const venue = existing?.venue || nfa.event_details?.venue || '';
  const collaborationSponsor = existing?.collaboration_sponsor || nfa.event_details?.collaboration_sponsor || '';

  const sdgAlignments = parseNfaSdgs(nfa.sdgs, existing?.sdg_alignments);

  const missingNfaFields: string[] = [];
  if (!activityType) missingNfaFields.push('Type of Activity');
  if (!eventDates) missingNfaFields.push('Event Date/s');
  if (!eventTime) missingNfaFields.push('Event Time');
  if (!venue) missingNfaFields.push('Venue');
  if (mergedSpeakers.length === 0) missingNfaFields.push('Resource Person Details');
  if (mergedSpeakers.some((s) => !s.presentation_title)) missingNfaFields.push('Title of Presentation');

  const now = new Date().toISOString();
  const report: EventActivityReport = existing
    ? {
        ...existing,
        school_name: schoolName,
        department_name: departmentName,
        activity_type: activityType,
        activity_title: activityTitle,
        event_dates: eventDates,
        event_time: eventTime,
        venue,
        collaboration_sponsor: collaborationSponsor,
        resource_persons: mergedSpeakers,
        sdg_alignments: sdgAlignments,
      }
    : {
        id: uuid(),
        nfa_id: nfa.id,
        nfa_ref_no: nfa.ref_no,
        department_id: nfa.department_id,
        school_id: dept?.school_id || school?.id || null,
        financial_year_id: nfa.financial_year_id,
        version: 1,
        submission_status: 'draft',
        verification_status: 'not_submitted',
        school_name: schoolName,
        department_name: departmentName,
        activity_type: activityType,
        activity_title: activityTitle,
        event_dates: eventDates,
        event_time: eventTime,
        venue,
        collaboration_sponsor: collaborationSponsor,
        resource_persons: mergedSpeakers,
        participant_types: [],
        participant_counts: {},
        total_participants: null,
        sdg_alignments: sdgAlignments,
        highlights: ['', ''],
        key_takeaways: ['', ''],
        activity_summary: '',
        follow_up_plan: '',
        rapporteur_name: creator?.name || nfa.submitted_by_name || '',
        rapporteur_email: creator?.email || '',
        rapporteur_contact: '',
        rapporteur_signature: nfa.proposer_signature || creator?.signature_image || undefined,
        actual_completion_date: nfa.event_completion_date || nfa.event_details?.event_date || new Date().toISOString().slice(0, 10),
        created_by: nfa.created_by,
        submitted_by: null,
        submitted_at: null,
        verified_by: null,
        verified_by_name: null,
        verified_by_role: null,
        verified_at: null,
        verification_remarks: null,
        return_reason: null,
        submission_history: [],
        created_at: now,
        updated_at: now,
      };

  return { report, missingNfaFields };
}

function canUserAccessNfaReport(user: AuthedRequest['user'], nfa: Nfa): boolean {
  if (!user) return false;
  if (nfa.created_by === user.id) return true;
  if (['super_admin', 'director', 'finance', 'finance_head'].includes(user.role)) return true;
  if ((user.role === 'hod' || user.role === 'it_admin') && nfa.department_id === user.department_id) return true;
  if (['dean', 'associate_dean', 'deans_office'].includes(user.role)) {
    if (!user.school) return true;
    const deanSchool = store.getSchool(user.school);
    const dept = store.getDepartment(nfa.department_id);
    if (!deanSchool || !dept?.school_id || dept.school_id === deanSchool.id) return true;
  }
  return false;
}

function canUserVerifyNfaReport(user: AuthedRequest['user'], nfa: Nfa): boolean {
  if (!user) return false;
  if (!VERIFIER_ROLES.includes(user.role)) return false;
  if (user.role === 'hod' && nfa.department_id !== user.department_id) return false;
  if (['dean', 'associate_dean', 'deans_office'].includes(user.role) && user.school) {
    const deanSchool = store.getSchool(user.school);
    const dept = store.getDepartment(nfa.department_id);
    if (deanSchool && dept?.school_id && dept.school_id !== deanSchool.id) return false;
  }
  return true;
}

/**
 * Auto-ensures the NFA's approved event poster (if uploaded) is linked as an event_poster annexure.
 */
function ensurePosterLinkedToAnnexures(
  db: DB,
  report: EventActivityReport,
  nfa: Nfa
): ActivityReportAnnexure[] {
  db.activity_report_annexures ||= [];
  const existing = db.activity_report_annexures.filter((a) => a.activity_report_id === report.id);
  const hasPoster = existing.some((a) => a.category === 'event_poster');
  if (!hasPoster && nfa.poster_attachment?.storage_path) {
    const linked: ActivityReportAnnexure = {
      id: uuid(),
      activity_report_id: report.id,
      nfa_id: nfa.id,
      category: 'event_poster',
      sub_label: 'Approved Event Poster (Auto-linked)',
      caption: `Approved Event Poster — ${nfa.ref_no}`,
      file_id: nfa.poster_attachment.file_id,
      original_filename: nfa.poster_attachment.original_filename,
      storage_path: nfa.poster_attachment.storage_path,
      file_size: nfa.poster_attachment.file_size,
      file_hash: nfa.poster_attachment.file_hash,
      mime_type: nfa.poster_attachment.mime_type,
      has_gps: null,
      gps_latitude: null,
      gps_longitude: null,
      gps_status: 'not_applicable',
      uploaded_by: nfa.poster_attachment.uploaded_by,
      uploaded_at: nfa.poster_attachment.uploaded_at,
    };
    return [...existing, linked];
  }
  return existing;
}

/**
 * GET /api/activity-reports — List activity reports according to user scope & filters
 */
activityReportsRouter.get('/', (req: AuthedRequest, res) => {
  const user = req.user!;
  const fyId = req.query.financial_year_id ? String(req.query.financial_year_id) : undefined;
  const schoolId = req.query.school_id ? String(req.query.school_id) : undefined;
  const deptId = req.query.department_id ? String(req.query.department_id) : undefined;
  const nfaRef = req.query.nfa_ref ? String(req.query.nfa_ref).trim().toLowerCase() : undefined;
  const verificationStatus = req.query.verification_status ? String(req.query.verification_status) : undefined;
  const verifiedOnly = req.query.verified_only === 'true';

  const reports = (store.data.event_activity_reports || []).filter((r) => {
    const nfa = store.data.nfas.find((n) => n.id === r.nfa_id && !n.is_deleted);
    if (!nfa) return false;
    if (!canUserAccessNfaReport(user, nfa)) return false;
    if (fyId && r.financial_year_id !== fyId) return false;
    if (schoolId && r.school_id !== schoolId) return false;
    if (deptId && r.department_id !== deptId) return false;
    if (nfaRef && !r.nfa_ref_no.toLowerCase().includes(nfaRef) && !(r.activity_title || '').toLowerCase().includes(nfaRef)) {
      return false;
    }
    if (verifiedOnly && r.verification_status !== 'verified') return false;
    if (verificationStatus && r.verification_status !== verificationStatus) return false;
    return true;
  });

  const enriched = reports.map((r) => {
    const annexCount = (store.data.activity_report_annexures || []).filter((a) => a.activity_report_id === r.id).length;
    return {
      ...r,
      annexures_count: annexCount,
    };
  });

  res.json({ total: enriched.length, reports: enriched });
});

/**
 * GET /api/activity-reports/nfa/:nfaId — Load existing Activity Report or auto-populated blueprint from approved NFA
 */
activityReportsRouter.get('/nfa/:nfaId', (req: AuthedRequest, res) => {
  const user = req.user!;
  const nfa = store.data.nfas.find((n) => n.id === req.params.nfaId && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'Event NFA not found.' });
  if (nfa.nfa_type !== 'event') {
    return res.status(400).json({ error: 'Activity Reports apply only to Event NFAs.' });
  }
  if (nfa.status !== 'approved') {
    return res.status(400).json({ error: 'Event Completion & Activity Report is available only for finally approved Event NFAs.' });
  }
  if (!canUserAccessNfaReport(user, nfa)) {
    return res.status(403).json({ error: 'Forbidden: You do not have permission to access this Event Activity Report.' });
  }

  const existing = (store.data.event_activity_reports || []).find((r) => r.nfa_id === nfa.id);
  const { report, missingNfaFields } = buildAutoPopulatedReportFromNfa(store.data, nfa, existing);
  const annexures = existing ? ensurePosterLinkedToAnnexures(store.data, existing, nfa) : (
    nfa.poster_attachment?.storage_path
      ? [{
          id: 'auto_poster_preview',
          activity_report_id: report.id,
          nfa_id: nfa.id,
          category: 'event_poster' as AnnexureCategory,
          sub_label: 'Approved Event Poster (Auto-linked)',
          caption: `Approved Event Poster — ${nfa.ref_no}`,
          file_id: nfa.poster_attachment.file_id,
          original_filename: nfa.poster_attachment.original_filename,
          storage_path: nfa.poster_attachment.storage_path,
          file_size: nfa.poster_attachment.file_size,
          file_hash: nfa.poster_attachment.file_hash,
          mime_type: nfa.poster_attachment.mime_type,
          has_gps: null,
          gps_latitude: null,
          gps_longitude: null,
          gps_status: 'not_applicable' as const,
          uploaded_by: nfa.poster_attachment.uploaded_by,
          uploaded_at: nfa.poster_attachment.uploaded_at,
        }]
      : []
  );

  const isOwner = nfa.created_by === user.id || user.role === 'super_admin';
  const canEdit = isOwner && report.verification_status !== 'verified';
  const canSubmit = isOwner && report.verification_status !== 'verified';
  const canVerify = canUserVerifyNfaReport(user, nfa) && report.submission_status === 'submitted' && report.verification_status === 'pending';

  res.json({
    exists: Boolean(existing),
    report,
    annexures,
    nfa: {
      id: nfa.id,
      ref_no: nfa.ref_no,
      title: nfa.title,
      status: nfa.status,
      poster_status: nfa.poster_status || 'not_required',
      media_it_status: nfa.media_it_status || 'not_sent',
      event_completion_status: nfa.event_completion_status || 'scheduled',
      activity_report_status: nfa.activity_report_status || 'not_started',
      activity_report_verification_status: nfa.activity_report_verification_status || 'not_submitted',
      will_generate_revenue: Boolean(nfa.will_generate_revenue),
    },
    missing_nfa_fields: missingNfaFields,
    permissions: { can_edit: canEdit, can_submit: canSubmit, can_verify: canVerify },
  });
});

/**
 * PUT /api/activity-reports/nfa/:nfaId — Save Draft (or update returned Activity Report)
 * Never changes event_completion_status to 'completed'; never modifies NFA financial amounts.
 */
activityReportsRouter.put('/nfa/:nfaId', async (req: AuthedRequest, res) => {
  const user = req.user!;
  const nfa = store.data.nfas.find((n) => n.id === req.params.nfaId && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'Event NFA not found.' });
  if (nfa.nfa_type !== 'event' || nfa.status !== 'approved') {
    return res.status(400).json({ error: 'Activity Reports can only be saved for approved Event NFAs.' });
  }
  if (nfa.created_by !== user.id && user.role !== 'super_admin') {
    return res.status(403).json({ error: 'Forbidden: Only the Faculty Coordinator (or Super Admin) may edit this Activity Report.' });
  }

  const b = req.body || {};
  const result = await store.transact((db) => {
    db.event_activity_reports ||= [];
    const targetNfa = db.nfas.find((x) => x.id === nfa.id)!;
    const existing = db.event_activity_reports.find((r) => r.nfa_id === nfa.id);

    if (existing && existing.verification_status === 'verified') {
      return { error: 409 as const, msg: 'This Activity Report has already been verified and is locked.' };
    }

    const { report: base } = buildAutoPopulatedReportFromNfa(db, targetNfa, existing);
    const now = new Date().toISOString();

    const pickNonEmpty = (incoming: any, fallback: string) =>
      incoming !== undefined && String(incoming).trim() !== '' ? String(incoming).trim() : fallback;

    // Participant counts & total calculation
    const participantTypes = Array.isArray(b.participant_types)
      ? b.participant_types.map((t: any) => String(t).trim()).filter(Boolean)
      : base.participant_types;

    const pCounts = b.participant_counts && typeof b.participant_counts === 'object'
      ? {
          student: b.participant_counts.student !== undefined && b.participant_counts.student !== '' ? Math.max(0, Number(b.participant_counts.student) || 0) : undefined,
          faculty: b.participant_counts.faculty !== undefined && b.participant_counts.faculty !== '' ? Math.max(0, Number(b.participant_counts.faculty) || 0) : undefined,
          research_scholar: b.participant_counts.research_scholar !== undefined && b.participant_counts.research_scholar !== '' ? Math.max(0, Number(b.participant_counts.research_scholar) || 0) : undefined,
        }
      : base.participant_counts;

    const summedCounts = (pCounts.student || 0) + (pCounts.faculty || 0) + (pCounts.research_scholar || 0);
    let totalParticipants: number | null = base.total_participants;
    if (b.total_participants !== undefined && b.total_participants !== null && b.total_participants !== '') {
      totalParticipants = Math.max(0, Number(b.total_participants) || 0);
    } else if (summedCounts > 0) {
      totalParticipants = summedCounts;
    }

    // Merge SDG impacts safely (preserve auto-populated goal_number & description)
    let mergedSdgs = base.sdg_alignments;
    if (Array.isArray(b.sdg_alignments)) {
      mergedSdgs = b.sdg_alignments
        .filter((s: any) => s && (s.goal_number || s.description))
        .map((s: any) => ({
          goal_number: String(s.goal_number || '').trim(),
          description: String(s.description || '').trim(),
          impact: String(s.impact || '').trim(),
        }));
    }

    // Merge resource persons safely (preserving NFA speakers, allowing faculty to fill missing presentation_title)
    let mergedRps = base.resource_persons;
    if (Array.isArray(b.resource_persons) && b.resource_persons.length > 0) {
      mergedRps = b.resource_persons
        .filter((rp: any) => rp && String(rp.name || '').trim())
        .map((rp: any, idx: number) => ({
          id: rp.id || base.resource_persons[idx]?.id,
          name: String(rp.name || '').trim(),
          title_position: String(rp.title_position || '').trim(),
          organization: String(rp.organization || '').trim(),
          presentation_title: String(rp.presentation_title || '').trim(),
          profile_bio: rp.profile_bio !== undefined ? String(rp.profile_bio).trim() : (base.resource_persons[idx]?.profile_bio || ''),
          email: rp.email !== undefined ? String(rp.email).trim() : (base.resource_persons[idx]?.email || ''),
          contact_no: rp.contact_no !== undefined ? String(rp.contact_no).trim() : (base.resource_persons[idx]?.contact_no || ''),
        }));
    }

    const highlights = Array.isArray(b.highlights)
      ? b.highlights.map((h: any) => String(h || '').trim())
      : base.highlights;
    const keyTakeaways = Array.isArray(b.key_takeaways)
      ? b.key_takeaways.map((k: any) => String(k || '').trim())
      : base.key_takeaways;

    const updated: EventActivityReport = {
      ...base,
      activity_type: pickNonEmpty(b.activity_type, base.activity_type),
      activity_title: pickNonEmpty(b.activity_title, base.activity_title),
      event_dates: pickNonEmpty(b.event_dates, base.event_dates),
      event_time: pickNonEmpty(b.event_time, base.event_time),
      venue: pickNonEmpty(b.venue, base.venue),
      collaboration_sponsor: b.collaboration_sponsor !== undefined ? String(b.collaboration_sponsor).trim() : base.collaboration_sponsor,
      resource_persons: mergedRps,
      participant_types: participantTypes,
      participant_counts: pCounts,
      total_participants: totalParticipants,
      sdg_alignments: mergedSdgs,
      highlights,
      key_takeaways: keyTakeaways,
      activity_summary: b.activity_summary !== undefined ? String(b.activity_summary).trim() : base.activity_summary,
      follow_up_plan: b.follow_up_plan !== undefined ? String(b.follow_up_plan).trim() : base.follow_up_plan,
      rapporteur_name: b.rapporteur_name !== undefined ? String(b.rapporteur_name).trim() : base.rapporteur_name,
      rapporteur_email: b.rapporteur_email !== undefined ? String(b.rapporteur_email).trim() : base.rapporteur_email,
      rapporteur_contact: b.rapporteur_contact !== undefined ? String(b.rapporteur_contact).trim() : base.rapporteur_contact,
      rapporteur_signature: b.rapporteur_signature !== undefined ? b.rapporteur_signature : base.rapporteur_signature,
      actual_completion_date: b.actual_completion_date ? String(b.actual_completion_date).slice(0, 10) : base.actual_completion_date,
      submission_status: existing?.submission_status === 'returned' ? 'draft' : (existing?.submission_status || 'draft'),
      verification_status: existing?.verification_status === 'returned' ? 'not_submitted' : (existing?.verification_status || 'not_submitted'),
      updated_at: now,
    };

    if (existing) {
      const idx = db.event_activity_reports.findIndex((r) => r.id === existing.id);
      db.event_activity_reports[idx] = updated;
    } else {
      updated.submission_history = [
        {
          version: 1,
          action: 'draft_saved',
          actor_id: user.id,
          actor_name: user.name,
          actor_role: user.role,
          timestamp: now,
        },
      ];
      db.event_activity_reports.push(updated);

      // Persist auto-linked poster annexure if poster was already uploaded
      if (targetNfa.poster_attachment?.storage_path) {
        db.activity_report_annexures ||= [];
        db.activity_report_annexures.push({
          id: uuid(),
          activity_report_id: updated.id,
          nfa_id: targetNfa.id,
          category: 'event_poster',
          sub_label: 'Approved Event Poster (Auto-linked)',
          caption: `Approved Event Poster — ${targetNfa.ref_no}`,
          file_id: targetNfa.poster_attachment.file_id,
          original_filename: targetNfa.poster_attachment.original_filename,
          storage_path: targetNfa.poster_attachment.storage_path,
          file_size: targetNfa.poster_attachment.file_size,
          file_hash: targetNfa.poster_attachment.file_hash,
          mime_type: targetNfa.poster_attachment.mime_type,
          has_gps: null,
          gps_latitude: null,
          gps_longitude: null,
          gps_status: 'not_applicable',
          uploaded_by: targetNfa.poster_attachment.uploaded_by,
          uploaded_at: targetNfa.poster_attachment.uploaded_at,
        });
      }
    }

    // Separate lifecycle statuses — NEVER mark completed on draft save
    targetNfa.activity_report_status = 'draft';
    if (targetNfa.event_completion_status !== 'completed') {
      targetNfa.event_completion_status = 'in_progress';
    }
    targetNfa.updated_at = now;

    return { report: updated };
  });

  if ('error' in result) return res.status(result.error).json({ error: result.msg });

  const annexures = (store.data.activity_report_annexures || []).filter((a) => a.activity_report_id === result.report.id);
  res.json({ success: true, message: 'Activity Report draft saved.', report: result.report, annexures });
});

/**
 * POST /api/activity-reports/nfa/:nfaId/annexures — Upload annexure with magic-byte + EXIF GPS validation
 */
activityReportsRouter.post('/nfa/:nfaId/annexures', (req: AuthedRequest, res) => {
  const user = req.user!;
  const nfa = store.data.nfas.find((n) => n.id === req.params.nfaId && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'Event NFA not found.' });
  if (nfa.nfa_type !== 'event' || nfa.status !== 'approved') {
    return res.status(400).json({ error: 'Annexures can only be uploaded for approved Event NFAs.' });
  }
  if (nfa.created_by !== user.id && user.role !== 'super_admin') {
    return res.status(403).json({ error: 'Forbidden: Only the Faculty Coordinator (or Super Admin) may upload annexures.' });
  }

  uploadAnnexure.single('file')(req as any, res as any, async (err: any) => {
    if (err) return res.status(400).json({ error: err.message || 'Annexure upload failed.' });
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'No file provided (field name: "file").' });

    const category = String(req.body?.category || '').trim() as AnnexureCategory;
    const subLabel = req.body?.sub_label ? String(req.body.sub_label).trim() : '';
    const caption = req.body?.caption ? String(req.body.caption).trim() : '';
    const replaceAnnexureId = req.body?.replace_annexure_id ? String(req.body.replace_annexure_id).trim() : '';

    if (!VALID_ANNEXURE_CATEGORIES.includes(category)) {
      try { fs.unlinkSync(path.join(attachmentsDir, file.filename)); } catch {}
      return res.status(400).json({ error: `Invalid annexure category "${category}".` });
    }

    const fullPath = path.join(attachmentsDir, file.filename);
    const allowedKinds: Array<'image' | 'pdf' | 'excel'> =
      category === 'geotagged_photo' ? ['image'] : ['image', 'pdf', 'excel'];

    const val = validateDiskFile(fullPath, file.originalname, allowedKinds);
    if (!val.valid) {
      return res.status(400).json({ error: val.error });
    }

    // Read raw original bytes (NEVER modifying or stripping metadata!)
    const rawBuffer = fs.readFileSync(fullPath);
    const fileHash = crypto.createHash('sha256').update(rawBuffer).digest('hex');

    // Inspect genuine EXIF GPS metadata for activity photographs
    const gpsInfo =
      category === 'geotagged_photo'
        ? inspectImageGpsMetadata(rawBuffer, file.mimetype)
        : {
            has_gps: null as any,
            gps_latitude: null,
            gps_longitude: null,
            gps_status: 'not_applicable' as const,
            camera_model: null,
            captured_at: null,
          };

    const result = await store.transact((db) => {
      db.event_activity_reports ||= [];
      db.activity_report_annexures ||= [];
      const targetNfa = db.nfas.find((x) => x.id === nfa.id)!;
      let report = db.event_activity_reports.find((r) => r.nfa_id === nfa.id);

      if (report && report.verification_status === 'verified') {
        return { error: 409 as const, msg: 'Verified Activity Reports are locked; annexures cannot be modified.' };
      }

      if (!report) {
        const { report: created } = buildAutoPopulatedReportFromNfa(db, targetNfa);
        db.event_activity_reports.push(created);
        report = created;
        targetNfa.activity_report_status = 'draft';
        if (targetNfa.event_completion_status !== 'completed') {
          targetNfa.event_completion_status = 'in_progress';
        }
      }

      // Enforce maximum 2 geotagged activity photos (unless replacing an existing photo)
      if (category === 'geotagged_photo') {
        const currentPhotos = db.activity_report_annexures.filter(
          (a) => a.activity_report_id === report!.id && a.category === 'geotagged_photo'
        );
        if (!replaceAnnexureId && currentPhotos.length >= 2) {
          return {
            error: 400 as const,
            msg: 'Maximum two (2) geotagged activity photographs are permitted by the CHRIST Activity Report template. Replace or remove an existing photograph first.',
          };
        }
      }

      if (replaceAnnexureId) {
        db.activity_report_annexures = db.activity_report_annexures.filter(
          (a) => !(a.id === replaceAnnexureId && a.activity_report_id === report!.id)
        );
      }

      const annexure: ActivityReportAnnexure = {
        id: uuid(),
        activity_report_id: report.id,
        nfa_id: nfa.id,
        category,
        sub_label: subLabel || undefined,
        caption: caption || undefined,
        file_id: uuid(),
        original_filename: file.originalname,
        storage_path: file.filename,
        file_size: file.size,
        file_hash: fileHash,
        mime_type: file.mimetype || (val.detectedType === 'pdf' ? 'application/pdf' : `image/${val.detectedType}`),
        has_gps: category === 'geotagged_photo' ? gpsInfo.has_gps : null,
        gps_latitude: gpsInfo.gps_latitude,
        gps_longitude: gpsInfo.gps_longitude,
        gps_status: gpsInfo.gps_status,
        camera_model: gpsInfo.camera_model,
        captured_at: gpsInfo.captured_at,
        uploaded_by: user.id,
        uploaded_at: new Date().toISOString(),
      };

      db.activity_report_annexures.push(annexure);
      return { annexure, reportId: report.id };
    });

    if ('error' in result) {
      try { fs.unlinkSync(fullPath); } catch {}
      return res.status(result.error).json({ error: result.msg });
    }

    res.status(201).json({
      success: true,
      annexure: result.annexure,
      gps_warning:
        category === 'geotagged_photo' && !result.annexure.has_gps
          ? 'No GPS EXIF coordinates were detected in this photograph. It has been flagged as "GPS Metadata Missing". You may replace it with a GPS-tagged photograph.'
          : null,
    });
  });
});

/**
 * DELETE /api/activity-reports/nfa/:nfaId/annexures/:annexureId — Remove an annexure
 */
activityReportsRouter.delete('/nfa/:nfaId/annexures/:annexureId', async (req: AuthedRequest, res) => {
  const user = req.user!;
  const nfa = store.data.nfas.find((n) => n.id === req.params.nfaId && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'Event NFA not found.' });
  if (nfa.created_by !== user.id && user.role !== 'super_admin') {
    return res.status(403).json({ error: 'Forbidden: Only the Faculty Coordinator or Super Admin can remove annexures.' });
  }

  let removedStoragePath: string | null = null;
  const result = await store.transact((db) => {
    const report = (db.event_activity_reports || []).find((r) => r.nfa_id === nfa.id);
    if (!report) return { error: 404 as const, msg: 'Activity Report not found.' };
    if (report.verification_status === 'verified') {
      return { error: 409 as const, msg: 'Verified Activity Reports are locked.' };
    }
    db.activity_report_annexures ||= [];
    const target = db.activity_report_annexures.find(
      (a) => a.id === req.params.annexureId && a.activity_report_id === report.id
    );
    if (!target) return { error: 404 as const, msg: 'Annexure not found.' };

    // Only unlink disk file if it is NOT the NFA's approved poster file
    if (target.storage_path && target.storage_path !== nfa.poster_attachment?.storage_path) {
      removedStoragePath = target.storage_path;
    }
    db.activity_report_annexures = db.activity_report_annexures.filter((a) => a.id !== target.id);
    return { removed: target.id };
  });

  if ('error' in result) return res.status(result.error).json({ error: result.msg });

  if (removedStoragePath) {
    try {
      const p = path.join(attachmentsDir, path.basename(removedStoragePath));
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {}
  }

  res.json({ success: true, removed_id: result.removed });
});

/**
 * GET /api/activity-reports/nfa/:nfaId/annexures/:annexureId/file — Authorized file download/preview
 */
activityReportsRouter.get('/nfa/:nfaId/annexures/:annexureId/file', (req: AuthedRequest, res) => {
  const user = req.user!;
  const nfa = store.data.nfas.find((n) => n.id === req.params.nfaId && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'Event NFA not found.' });
  if (!canUserAccessNfaReport(user, nfa)) {
    return res.status(403).json({ error: 'Forbidden: Not authorized to view this annexure.' });
  }

  const annex = (store.data.activity_report_annexures || []).find(
    (a) => a.id === req.params.annexureId && a.nfa_id === nfa.id
  );
  if (!annex) return res.status(404).json({ error: 'Annexure not found.' });

  const fullPath = path.join(attachmentsDir, path.basename(annex.storage_path));
  if (!fs.existsSync(fullPath)) return res.status(404).json({ error: 'Annexure file not found on disk.' });

  res.setHeader('Content-Type', annex.mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${path.basename(annex.original_filename)}"`);
  fs.createReadStream(fullPath).pipe(res);
});

/**
 * POST /api/activity-reports/nfa/:nfaId/submit — Faculty submits Activity Report for Authorized Verification.
 * Updates status to 'submitted' / 'pending_verification' (NOT 'completed' until verified!).
 */
activityReportsRouter.post('/nfa/:nfaId/submit', async (req: AuthedRequest, res) => {
  const user = req.user!;
  const nfa = store.data.nfas.find((n) => n.id === req.params.nfaId && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'Event NFA not found.' });
  if (nfa.nfa_type !== 'event' || nfa.status !== 'approved') {
    return res.status(400).json({ error: 'Only approved Event NFAs can submit an Activity Report.' });
  }
  if (nfa.created_by !== user.id && user.role !== 'super_admin') {
    return res.status(403).json({ error: 'Forbidden: Only the Faculty Coordinator (or Super Admin) may submit this Activity Report.' });
  }

  const result = await store.transact((db) => {
    const targetNfa = db.nfas.find((x) => x.id === nfa.id)!;
    const report = (db.event_activity_reports || []).find((r) => r.nfa_id === nfa.id);
    if (!report) {
      return { error: 400 as const, msg: 'Please complete and save the Event Completion & Activity Report form before submitting.' };
    }
    if (report.verification_status === 'verified') {
      return { error: 409 as const, msg: 'This Activity Report is already verified.' };
    }

    // Validate mandatory institutional fields (never accept fabricated/empty critical data)
    const missing: string[] = [];
    if (!report.activity_title?.trim()) missing.push('Title of the Activity');
    if (!report.activity_type?.trim()) missing.push('Type of Activity');
    if (!report.event_dates?.trim()) missing.push('Date/s');
    if (!report.venue?.trim()) missing.push('Venue');
    if (!Array.isArray(report.participant_types) || report.participant_types.length === 0) {
      missing.push('Type of Participants');
    }
    if (!report.total_participants || report.total_participants <= 0) {
      missing.push('No. of Participants');
    }
    const validHighlights = (report.highlights || []).map((h) => String(h || '').trim()).filter(Boolean);
    if (validHighlights.length < 2) {
      missing.push('At least 2 Highlights of the Activity');
    }
    const validTakeaways = (report.key_takeaways || []).map((k) => String(k || '').trim()).filter(Boolean);
    if (validTakeaways.length < 2) {
      missing.push('At least 2 Key Takeaways');
    }
    if (!report.activity_summary?.trim()) missing.push('Summary of the Activity');
    if (!report.rapporteur_name?.trim()) missing.push('Name of the Rapporteur');
    if (!report.rapporteur_email?.trim()) missing.push('Rapporteur Email');
    if (!report.rapporteur_contact?.trim()) missing.push('Rapporteur Contact Number');

    const missingSdgImpact = (report.sdg_alignments || []).filter((s) => !s.impact?.trim());
    if (missingSdgImpact.length > 0) {
      missing.push(`SDG Impact for ${missingSdgImpact.map((s) => s.goal_number).join(', ')}`);
    }

    if (missing.length > 0) {
      return {
        error: 400 as const,
        msg: `Cannot submit Activity Report. Please complete mandatory fields: ${missing.join('; ')}.`,
        missing,
      };
    }

    const now = new Date().toISOString();
    const isResubmission = report.submission_history.some((h) => h.action === 'submitted');
    if (isResubmission) {
      report.version = (report.version || 1) + 1;
    }

    report.highlights = validHighlights;
    report.key_takeaways = validTakeaways;
    report.submission_status = 'submitted';
    report.verification_status = 'pending';
    report.submitted_by = user.id;
    report.submitted_at = now;
    report.return_reason = null;
    report.updated_at = now;
    report.submission_history.push({
      version: report.version,
      action: 'submitted',
      actor_id: user.id,
      actor_name: user.name,
      actor_role: user.role,
      remarks: isResubmission ? 'Resubmitted after revision' : 'Submitted for authorized verification',
      timestamp: now,
    });

    // Update separate statuses — event_completion_status moves to 'pending_verification', NOT 'completed'!
    targetNfa.activity_report_status = 'submitted';
    targetNfa.activity_report_verification_status = 'pending';
    targetNfa.event_completion_status = 'pending_verification';
    targetNfa.updated_at = now;

    db.audit_logs.push({
      id: uuid(),
      entity_type: 'activity_report',
      entity_id: report.id,
      department_id: targetNfa.department_id,
      old_amount: null,
      new_amount: null,
      difference: null,
      changed_by: user.id,
      role: user.role,
      reason: `Activity Report v${report.version} submitted for verification for Event NFA ${targetNfa.ref_no}`,
      source: 'portal',
      approval_status: 'pending_verification',
      created_at: now,
    });

    return { report };
  });

  if ('error' in result) return res.status(result.error).json({ error: result.msg, missing: (result as any).missing });

  res.json({
    success: true,
    message: 'Activity Report submitted for authorized verification. Event status will update to Completed once verified.',
    report: result.report,
  });
});

/**
 * POST /api/activity-reports/nfa/:nfaId/verify — Authorized Verification or Return for Correction
 * ONLY updates event_completion_status to 'completed' when decision === 'verify'!
 */
activityReportsRouter.post(
  '/nfa/:nfaId/verify',
  requireRole('hod', 'dean', 'associate_dean', 'deans_office', 'director', 'super_admin'),
  async (req: AuthedRequest, res) => {
    const user = req.user!;
    const nfa = store.data.nfas.find((n) => n.id === req.params.nfaId && !n.is_deleted);
    if (!nfa) return res.status(404).json({ error: 'Event NFA not found.' });
    if (!canUserVerifyNfaReport(user, nfa)) {
      return res.status(403).json({ error: 'Forbidden: You are not authorized to verify Activity Reports for this department/school.' });
    }

    const decision = String(req.body?.decision || '').trim().toLowerCase();
    const remarks = String(req.body?.remarks || '').trim();
    if (decision !== 'verify' && decision !== 'return') {
      return res.status(400).json({ error: 'Decision must be either "verify" or "return".' });
    }
    if (decision === 'return' && !remarks) {
      return res.status(400).json({ error: 'Remarks / correction instructions are required when returning an Activity Report.' });
    }

    let triggerRevenueReminder = false;
    let completionDate = '';
    let completionRemarks = '';

    const result = await store.transact((db) => {
      const targetNfa = db.nfas.find((x) => x.id === nfa.id)!;
      const report = (db.event_activity_reports || []).find((r) => r.nfa_id === nfa.id);
      if (!report) return { error: 404 as const, msg: 'Activity Report not found for this NFA.' };
      if (report.submission_status !== 'submitted' || report.verification_status !== 'pending') {
        return { error: 400 as const, msg: 'Only submitted Activity Reports awaiting verification can be verified or returned.' };
      }

      const now = new Date().toISOString();

      if (decision === 'verify') {
        report.verification_status = 'verified';
        report.verified_by = user.id;
        report.verified_by_name = user.name;
        report.verified_by_role = user.role;
        report.verified_at = now;
        report.verification_remarks = remarks || 'Verified and approved for institutional archive';
        report.return_reason = null;
        report.updated_at = now;
        report.submission_history.push({
          version: report.version,
          action: 'verified',
          actor_id: user.id,
          actor_name: user.name,
          actor_role: user.role,
          remarks: report.verification_remarks,
          timestamp: now,
        });

        // Authorized verification -> NOW mark Event Completion as Completed!
        completionDate = report.actual_completion_date || now.slice(0, 10);
        completionRemarks = report.verification_remarks;
        targetNfa.activity_report_verification_status = 'verified';
        targetNfa.event_completion_status = 'completed';
        targetNfa.event_completion_date = completionDate;
        targetNfa.event_completion_remarks = completionRemarks;
        targetNfa.event_completed_by = user.id;
        targetNfa.event_completed_at = now;
        targetNfa.updated_at = now;

        if (targetNfa.will_generate_revenue) {
          triggerRevenueReminder = true;
        }

        db.audit_logs.push({
          id: uuid(),
          entity_type: 'activity_report',
          entity_id: report.id,
          department_id: targetNfa.department_id,
          old_amount: null,
          new_amount: null,
          difference: null,
          changed_by: user.id,
          role: user.role,
          reason: `Activity Report v${report.version} VERIFIED by ${user.name} (${user.role}). Event NFA ${targetNfa.ref_no} marked COMPLETED.`,
          source: 'portal',
          approval_status: 'verified',
          created_at: now,
        });
      } else {
        report.submission_status = 'returned';
        report.verification_status = 'returned';
        report.return_reason = remarks;
        report.updated_at = now;
        report.submission_history.push({
          version: report.version,
          action: 'returned',
          actor_id: user.id,
          actor_name: user.name,
          actor_role: user.role,
          remarks,
          timestamp: now,
        });

        targetNfa.activity_report_status = 'returned';
        targetNfa.activity_report_verification_status = 'returned';
        targetNfa.event_completion_status = 'in_progress';
        targetNfa.updated_at = now;

        db.audit_logs.push({
          id: uuid(),
          entity_type: 'activity_report',
          entity_id: report.id,
          department_id: targetNfa.department_id,
          old_amount: null,
          new_amount: null,
          difference: null,
          changed_by: user.id,
          role: user.role,
          reason: `Activity Report v${report.version} RETURNED for correction by ${user.name}: ${remarks}`,
          source: 'portal',
          approval_status: 'returned',
          created_at: now,
        });
      }

      return { report, nfa: targetNfa };
    });

    if ('error' in result) return res.status(result.error).json({ error: result.msg });

    let reminderSent = false;
    if (triggerRevenueReminder) {
      try {
        await sendRevenueReminderNotification(
          { ...result.nfa, event_completion_date: completionDate, event_completion_remarks: completionRemarks },
          user.name
        );
        reminderSent = true;
      } catch (err: any) {
        console.warn('[RevenueReminder] Failed after activity report verification:', err.message);
      }
    }

    res.json({
      success: true,
      decision,
      reminder_sent: reminderSent,
      message:
        decision === 'verify'
          ? 'Activity Report verified and Event marked as Completed!'
          : 'Activity Report returned to Faculty Coordinator for revision.',
      report: result.report,
    });
  }
);

/**
 * GET /api/activity-reports/nfa/:nfaId/pdf — Stream Exact CHRIST Reference Activity Report PDF
 * Serves the exact same PDF bytes for Preview (?inline=1) and Download.
 */
activityReportsRouter.get('/nfa/:nfaId/pdf', async (req: AuthedRequest, res) => {
  const user = req.user!;
  const nfa = store.data.nfas.find((n) => n.id === req.params.nfaId && !n.is_deleted);
  if (!nfa) return res.status(404).json({ error: 'Event NFA not found.' });
  if (nfa.nfa_type !== 'event') {
    return res.status(400).json({ error: 'Activity Report PDF applies only to Event NFAs.' });
  }
  if (!canUserAccessNfaReport(user, nfa)) {
    return res.status(403).json({ error: 'Forbidden: Not authorized to access this Activity Report PDF.' });
  }

  const existing = (store.data.event_activity_reports || []).find((r) => r.nfa_id === nfa.id);
  const { report } = buildAutoPopulatedReportFromNfa(store.data, nfa, existing);
  const annexures = existing ? ensurePosterLinkedToAnnexures(store.data, existing, nfa) : [];
  const inline = req.query.inline === '1' || req.query.inline === 'true';

  try {
    await streamActivityReportPdf(res, report, annexures, inline);
  } catch (err: any) {
    console.error('[ACTIVITY REPORT PDF ERROR]:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to generate Activity Report PDF: ' + (err?.message || 'Unknown error') });
    }
  }
});
