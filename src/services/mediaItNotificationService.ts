import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { store } from '../store.js';
import { getResendClient } from './resendService.js';
import type { DB, MediaItNotification, MockEmail, Nfa, ResourcePersonBankDetail } from '../types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const attachmentsDir = path.join(__dirname, '..', '..', 'data', 'nfa-attachments');

const PUBLIC_BASE_URL = (process.env.PUBLIC_APP_URL || 'https://nfa-system.onrender.com').replace(/\/$/, '');

export function getMediaItRecipientGroup(): string[] {
  const raw = (process.env.MEDIA_IT_SUPPORT_EMAIL || process.env.MEDIA_IT_EMAIL_GROUP || '').trim();
  const list = raw
    .split(/[,;]+/)
    .map((e) => e.trim())
    .filter((e) => e.includes('@'));
  if (list.length > 0) return list;
  const provider = (process.env.EMAIL_PROVIDER || 'mock').trim().toLowerCase();
  if (provider === 'mock') {
    return ['media.it.kengeri@christuniversity.in'];
  }
  return [];
}

function escapeHtml(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function resolveEventContext(db: DB, nfa: Nfa) {
  const dept = db.departments.find((d) => d.id === nfa.department_id);
  const school = dept?.school_id ? (db.schools || []).find((s) => s.id === dept.school_id) : (db.schools || [])[0];
  const faculty = db.users.find((u) => u.id === nfa.created_by);
  const speakers = (db.resource_person_bank_details || []).filter((rp) => rp.nfa_id === nfa.id);

  // Build strictly non-financial, non-banking resource person summary
  const speakerProfiles: Array<{
    name: string;
    designation: string;
    organization: string;
    presentation_title: string;
  }> = speakers.map((rp: ResourcePersonBankDetail) => ({
    name: rp.resource_person_name || '—',
    designation: rp.designation || '—',
    organization: rp.organization || '—',
    presentation_title: rp.presentation_title || '—',
  }));

  if (speakerProfiles.length === 0 && nfa.event_details?.resource_person_name) {
    speakerProfiles.push({
      name: nfa.event_details.resource_person_name,
      designation: nfa.event_details.designation || '—',
      organization: nfa.event_details.organization || '—',
      presentation_title: '—',
    });
  }

  const eventDate = nfa.event_details?.event_end_date && nfa.event_details.event_end_date !== nfa.event_details.event_date
    ? `${nfa.event_details?.event_date || 'TBD'} to ${nfa.event_details.event_end_date}`
    : (nfa.event_details?.event_date || 'TBD');

  return {
    schoolName: school?.name || 'School of Engineering and Technology',
    departmentName: dept?.name || 'Department',
    eventDate,
    eventTime: nfa.event_details?.event_time || 'As per event schedule',
    venue: nfa.event_details?.venue || 'CHRIST (Deemed to be University), Kengeri Campus',
    facultyName: faculty?.name || nfa.submitted_by_name || 'Faculty Coordinator',
    facultyEmail: faculty?.email || '',
    eventDescription: [nfa.point1 || nfa.purpose, nfa.point2 || nfa.description].filter(Boolean).join(' '),
    speakerProfiles,
  };
}

/**
 * Builds CHRIST-branded Media & IT Support publicity email.
 * STRICTLY EXCLUDES banking details, honorarium amounts, and financial budget data.
 */
export function buildMediaItEmailContent(db: DB, nfa: Nfa, posterFilename: string): {
  subject: string;
  text: string;
  html: string;
} {
  const ctx = resolveEventContext(db, nfa);
  const subject = `New Approved Event Poster Submitted — ${nfa.title}`;
  const posterDownloadLink = `${PUBLIC_BASE_URL}/api/nfas/${nfa.id}/poster`;

  const speakersText = ctx.speakerProfiles.length > 0
    ? ctx.speakerProfiles
        .map(
          (sp, idx) =>
            `  ${idx + 1}. ${sp.name} — ${sp.designation}, ${sp.organization}` +
            (sp.presentation_title && sp.presentation_title !== '—' ? ` (Topic: ${sp.presentation_title})` : '')
        )
        .join('\n')
    : '  Not specified';

  const speakersHtml = ctx.speakerProfiles.length > 0
    ? ctx.speakerProfiles
        .map(
          (sp, idx) => `
          <tr>
            <td style="padding:8px 10px;border:1px solid #cbd5e1;font-weight:600;color:#0f172a;">${idx + 1}. ${escapeHtml(sp.name)}</td>
            <td style="padding:8px 10px;border:1px solid #cbd5e1;color:#334155;">${escapeHtml(sp.designation)}</td>
            <td style="padding:8px 10px;border:1px solid #cbd5e1;color:#334155;">${escapeHtml(sp.organization)}</td>
            <td style="padding:8px 10px;border:1px solid #cbd5e1;color:#334155;">${escapeHtml(sp.presentation_title)}</td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="4" style="padding:8px 10px;border:1px solid #cbd5e1;color:#64748b;">No external resource persons listed</td></tr>`;

  const text = `
CHRIST (Deemed to be University), Bengaluru – Kengeri Campus
NEW APPROVED EVENT — PUBLICITY PROCESSING REQUIRED

Dear Media & IT Support Team,

An institutional Event NFA has received final approval and the Faculty Coordinator has submitted the approved event poster for campus-wide publicity processing.

EVENT SUMMARY
- NFA Reference Number: ${nfa.ref_no}
- Event Title: ${nfa.title}
- School: ${ctx.schoolName}
- Department / Centre / Office: ${ctx.departmentName}
- Event Date: ${ctx.eventDate}
- Event Time: ${ctx.eventTime}
- Venue: ${ctx.venue}
- Faculty Coordinator: ${ctx.facultyName}${ctx.facultyEmail ? ` (${ctx.facultyEmail})` : ''}

RESOURCE PERSON DETAILS
${speakersText}

EVENT DESCRIPTION
${ctx.eventDescription || 'Refer to attached approved event poster.'}

APPROVED EVENT POSTER
- File: ${posterFilename}
- Secure Portal Link (Requires Institutional Login): ${posterDownloadLink}

REQUIRED ACTIVITIES
1. Review the event poster.
2. Coordinate display through ESPRO.
3. Arrange digital display across the campus.
4. Coordinate publication on the university website, where applicable.

Please record review and processing completion in the CU-NFA Management System once published.

Regards,
CU-NFA Institutional Lifecycle System
CHRIST (Deemed to be University), Bengaluru – Kengeri Campus
`.trim();

  const html = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1e293b;">
  <div style="max-width:680px;margin:0 auto;background:#ffffff;border:1px solid #cbd5e1;border-radius:8px;overflow:hidden;">
    <div style="background:#003D8F;padding:22px 28px;color:#ffffff;">
      <div style="font-size:12px;letter-spacing:0.8px;text-transform:uppercase;color:#bfdbfe;font-weight:600;">CHRIST (Deemed to be University) · Bengaluru – Kengeri Campus</div>
      <h1 style="margin:6px 0 0;font-size:20px;font-weight:700;color:#ffffff;">New Approved Event Poster Submitted — ${escapeHtml(nfa.title)}</h1>
      <div style="margin-top:6px;font-size:13px;color:#dbeafe;">NFA Reference: <strong>${escapeHtml(nfa.ref_no)}</strong></div>
    </div>

    <div style="padding:24px 28px;">
      <p style="margin-top:0;font-size:14px;line-height:1.6;">Dear <strong>Media &amp; IT Support Team</strong>,</p>
      <p style="font-size:14px;line-height:1.6;color:#334155;">
        The following institutional event has received final approval and its official approved event poster has been submitted for campus publicity.
      </p>

      <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:13.5px;">
        <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:600;width:34%;color:#334155;">NFA Reference Number</td><td style="padding:8px 12px;border:1px solid #e2e8f0;font-weight:700;color:#003D8F;">${escapeHtml(nfa.ref_no)}</td></tr>
        <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:600;color:#334155;">Event Title</td><td style="padding:8px 12px;border:1px solid #e2e8f0;font-weight:700;">${escapeHtml(nfa.title)}</td></tr>
        <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:600;color:#334155;">School</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${escapeHtml(ctx.schoolName)}</td></tr>
        <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:600;color:#334155;">Department / Centre</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${escapeHtml(ctx.departmentName)}</td></tr>
        <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:600;color:#334155;">Event Date</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${escapeHtml(ctx.eventDate)}</td></tr>
        <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:600;color:#334155;">Event Time</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${escapeHtml(ctx.eventTime)}</td></tr>
        <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:600;color:#334155;">Venue</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${escapeHtml(ctx.venue)}</td></tr>
        <tr><td style="padding:8px 12px;border:1px solid #e2e8f0;background:#f8fafc;font-weight:600;color:#334155;">Faculty Coordinator</td><td style="padding:8px 12px;border:1px solid #e2e8f0;">${escapeHtml(ctx.facultyName)}${ctx.facultyEmail ? ` &lt;${escapeHtml(ctx.facultyEmail)}&gt;` : ''}</td></tr>
      </table>

      <h3 style="margin:20px 0 8px;font-size:14px;color:#003D8F;text-transform:uppercase;letter-spacing:0.4px;">Resource Person Details</h3>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;font-size:13px;">
        <thead>
          <tr style="background:#003D8F;color:#ffffff;">
            <th style="padding:8px 10px;text-align:left;border:1px solid #003D8F;">Name</th>
            <th style="padding:8px 10px;text-align:left;border:1px solid #003D8F;">Title / Position</th>
            <th style="padding:8px 10px;text-align:left;border:1px solid #003D8F;">Organization</th>
            <th style="padding:8px 10px;text-align:left;border:1px solid #003D8F;">Presentation Title</th>
          </tr>
        </thead>
        <tbody>${speakersHtml}</tbody>
      </table>

      <h3 style="margin:18px 0 6px;font-size:14px;color:#003D8F;text-transform:uppercase;letter-spacing:0.4px;">Event Description</h3>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:12px 14px;font-size:13.5px;line-height:1.55;color:#334155;">
        ${escapeHtml(ctx.eventDescription || 'Refer to the attached approved event poster for complete programme details.')}
      </div>

      <h3 style="margin:20px 0 8px;font-size:14px;color:#003D8F;text-transform:uppercase;letter-spacing:0.4px;">Required Activities</h3>
      <ol style="margin:0 0 18px;padding-left:20px;font-size:13.5px;line-height:1.75;color:#0f172a;">
        <li><strong>Review the event poster.</strong></li>
        <li><strong>Coordinate display through ESPRO.</strong></li>
        <li><strong>Arrange digital display across the campus.</strong></li>
        <li><strong>Coordinate publication on the university website, where applicable.</strong></li>
      </ol>

      <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;padding:14px 16px;margin-top:16px;">
        <div style="font-size:13px;font-weight:700;color:#003D8F;margin-bottom:4px;">Approved Event Poster</div>
        <div style="font-size:13px;color:#334155;margin-bottom:10px;">Attached file: <strong>${escapeHtml(posterFilename)}</strong></div>
        <a href="${escapeHtml(posterDownloadLink)}" style="display:inline-block;background:#003D8F;color:#ffffff;text-decoration:none;padding:9px 18px;border-radius:6px;font-size:13px;font-weight:600;">Download Approved Poster (Portal Login Required)</a>
      </div>
    </div>

    <div style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:14px 28px;font-size:12px;color:#64748b;">
      CU-NFA Management System · CHRIST (Deemed to be University), Bengaluru – Kengeri Campus. Financial and confidential banking details are intentionally excluded from publicity notices.
    </div>
  </div>
</body>
</html>
`.trim();

  return { subject, text, html };
}

/**
 * Dispatches notification to Faculty Coordinator immediately upon final approval of an Event NFA
 * instructing them to upload the Approved Event Poster before downloading the final NFA PDF.
 */
export function recordPosterUploadRequestNotification(db: DB, nfa: Nfa): MockEmail {
  db.mock_emails ||= [];
  const faculty = db.users.find((u) => u.id === nfa.created_by);
  const recipientEmail = faculty?.email || 'faculty@christ.edu';
  const recipientName = faculty?.name || nfa.submitted_by_name || 'Faculty Coordinator';

  const existing = db.mock_emails.find(
    (m) => m.nfa_id === nfa.id && m.event === 'poster_upload_required' && m.recipient_email === recipientEmail
  );
  if (existing) return existing;

  const subject = `[CU-NFA] Action Required: Upload Approved Event Poster | ${nfa.ref_no}`;
  const body = `
Dear ${recipientName},

Congratulations! Your Event NFA (${nfa.ref_no} — ${nfa.title}) has received Final Approval.

Action Required Before Download:
As per CHRIST University institutional publicity workflow, please upload and submit the Approved Event Poster in the CU-NFA portal. Once the poster is submitted:
1. Your Approved NFA PDF will immediately unlock for viewing and downloading.
2. Media & IT Support will be automatically notified for publicity across ESPRO, Campus Digital Displays, and the Official CHRIST University Website.

Regards,
CU-NFA Management System
CHRIST (Deemed to be University), Bengaluru – Kengeri Campus
`.trim();

  const record: MockEmail = {
    id: uuid(),
    nfa_id: nfa.id,
    nfa_ref_no: nfa.ref_no,
    event: 'poster_upload_required',
    recipient_role: 'faculty',
    recipient_email: recipientEmail,
    recipient_name: recipientName,
    subject,
    body,
    has_pdf_attachment: false,
    status: 'mock_delivered',
    created_at: new Date().toISOString(),
  };
  db.mock_emails.push(record);
  return record;
}

/**
 * Sends or queues Media & IT Support publicity notification upon Approved Poster submission.
 * Deduplicates by (nfa_id, poster_hash) so re-submitting the exact same poster never sends duplicate emails.
 */
export async function dispatchMediaItPosterNotification(params: {
  nfa: Nfa;
  posterHash: string;
  posterFilename: string;
  posterStoragePath: string;
  posterBuffer?: Buffer;
  triggeredBy: string;
  forceRetryId?: string;
}): Promise<{ deduplicated: boolean; notification: MediaItNotification }> {
  const { nfa, posterHash, posterFilename, posterStoragePath, posterBuffer, triggeredBy, forceRetryId } = params;
  const recipients = getMediaItRecipientGroup();
  const recipientGroupStr = recipients.join(', ');

  // Deduplication check (unless explicit admin retry of a failed notification)
  if (!forceRetryId) {
    const existingSent = (store.data.media_it_notifications || []).find(
      (m) =>
        m.nfa_id === nfa.id &&
        m.poster_hash === posterHash &&
        ['sent', 'delivered', 'mock_delivered'].includes(m.delivery_status)
    );
    if (existingSent) {
      return { deduplicated: true, notification: existingSent };
    }
  }

  const { subject, text, html } = buildMediaItEmailContent(store.data, nfa, posterFilename);
  const now = new Date().toISOString();
  const provider = (process.env.EMAIL_PROVIDER || 'mock').trim().toLowerCase();

  let notificationId = forceRetryId || uuid();
  let notification!: MediaItNotification;

  // Step 1: Persist queued record (or increment retry count)
  await store.transact((db) => {
    db.media_it_notifications ||= [];
    const existing = forceRetryId ? db.media_it_notifications.find((m) => m.id === forceRetryId) : undefined;
    if (existing) {
      existing.delivery_status = 'queued';
      existing.retry_count = (existing.retry_count || 0) + 1;
      existing.last_attempt_at = now;
      existing.failure_reason = null;
      existing.updated_at = now;
      notification = { ...existing };
    } else {
      notification = {
        id: notificationId,
        nfa_id: nfa.id,
        nfa_ref_no: nfa.ref_no,
        poster_hash: posterHash,
        recipient_group: recipientGroupStr,
        subject,
        body_text: text,
        body_html: html,
        poster_filename: posterFilename,
        poster_storage_path: posterStoragePath,
        delivery_status: 'queued',
        provider,
        provider_message_id: null,
        retry_count: 0,
        failure_reason: null,
        queued_at: now,
        sent_at: null,
        delivered_at: null,
        last_attempt_at: now,
        triggered_by: triggeredBy,
        created_at: now,
        updated_at: now,
      };
      db.media_it_notifications.unshift(notification);
    }
  });

  // Step 2: Execute delivery via Resend (if explicitly enabled) or safe mock outbox
  let deliveryStatus: MediaItNotification['delivery_status'] = 'mock_delivered';
  let providerMsgId: string | null = `mock_media_${notificationId.slice(0, 8)}`;
  let failureReason: string | null = null;
  let sentAt: string | null = new Date().toISOString();
  let deliveredAt: string | null = sentAt;

  if (provider === 'resend') {
    const resend = getResendClient();
    if (recipients.length === 0) {
      deliveryStatus = 'failed';
      providerMsgId = null;
      sentAt = null;
      deliveredAt = null;
      failureReason = 'MEDIA_IT_SUPPORT_EMAIL / MEDIA_IT_EMAIL_GROUP is not configured in environment';
    } else if (!resend) {
      deliveryStatus = 'failed';
      providerMsgId = null;
      sentAt = null;
      deliveredAt = null;
      failureReason = 'RESEND_API_KEY is not configured while EMAIL_PROVIDER=resend';
    } else {
      try {
        let attachmentBuf = posterBuffer;
        if (!attachmentBuf && posterStoragePath) {
          const localPath = path.join(attachmentsDir, path.basename(posterStoragePath));
          if (fs.existsSync(localPath)) {
            attachmentBuf = fs.readFileSync(localPath);
          }
        }
        const fromEmail = (process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev').trim();
        const { data, error } = await resend.emails.send({
          from: fromEmail,
          to: recipients,
          subject,
          text,
          html,
          attachments: attachmentBuf ? [{ filename: posterFilename, content: attachmentBuf }] : undefined,
        });
        if (error) {
          deliveryStatus = 'failed';
          providerMsgId = null;
          sentAt = null;
          deliveredAt = null;
          failureReason = error.message || 'Resend API returned an error';
        } else {
          deliveryStatus = 'sent';
          providerMsgId = data?.id || 'resend-sent';
          sentAt = new Date().toISOString();
          deliveredAt = null; // Delivered confirmation comes from provider webhook if configured
        }
      } catch (err: any) {
        deliveryStatus = 'failed';
        providerMsgId = null;
        sentAt = null;
        deliveredAt = null;
        failureReason = err?.message || 'Unexpected email transport failure';
      }
    }
  }

  // Step 3: Persist final delivery status & mirror into mock_emails + audit_logs
  const doneTs = new Date().toISOString();
  await store.transact((db) => {
    db.media_it_notifications ||= [];
    const target = db.media_it_notifications.find((m) => m.id === notificationId);
    if (target) {
      target.delivery_status = deliveryStatus;
      target.provider_message_id = providerMsgId;
      target.failure_reason = failureReason;
      target.sent_at = sentAt;
      target.delivered_at = deliveredAt;
      target.last_attempt_at = doneTs;
      target.updated_at = doneTs;
      notification = { ...target };
    }

    const nfaRef = db.nfas.find((x) => x.id === nfa.id);
    if (nfaRef && ['sent', 'delivered', 'mock_delivered'].includes(deliveryStatus)) {
      if (!nfaRef.media_it_status || nfaRef.media_it_status === 'not_sent') {
        nfaRef.media_it_status = 'notified';
      }
    }

    db.mock_emails ||= [];
    db.mock_emails.push({
      id: uuid(),
      nfa_id: nfa.id,
      nfa_ref_no: nfa.ref_no,
      event: 'media_it_poster_notification',
      recipient_role: 'media_it_support',
      recipient_email: recipientGroupStr,
      recipient_name: 'Media & IT Support Group',
      subject,
      body: text,
      html_body: html,
      attachment_name: posterFilename,
      has_pdf_attachment: true,
      status: deliveryStatus === 'failed' ? 'failed' : 'mock_delivered',
      error_message: failureReason || undefined,
      created_at: doneTs,
    });

    db.audit_logs.push({
      id: uuid(),
      entity_type: 'media_it_notification',
      entity_id: notificationId,
      department_id: nfa.department_id,
      old_amount: null,
      new_amount: null,
      difference: null,
      changed_by: triggeredBy,
      role: 'faculty',
      reason: `Media & IT Support publicity notification [${deliveryStatus.toUpperCase()}] for NFA ${nfa.ref_no} (Poster: ${posterFilename})`,
      source: 'system',
      approval_status: deliveryStatus,
      created_at: doneTs,
    });
  });

  return { deduplicated: false, notification };
}
