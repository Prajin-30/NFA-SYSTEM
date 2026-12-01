import PDFDocument from 'pdfkit';
import type { Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { registerUnicodeFonts } from './fontResolver.js';
import type { EventActivityReport, ActivityReportAnnexure, AnnexureCategory } from '../types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logoPath = path.join(__dirname, '..', '..', 'public', 'christ-logo.png');
const attachmentsDir = path.join(__dirname, '..', '..', 'data', 'nfa-attachments');
const signaturesDir = path.join(__dirname, '..', '..', 'data', 'signatures');

// Institutional Palette (matches CHRIST University Activity Report reference template)
const CHRIST_BLUE = '#003D8F';
const TEXT_DARK = '#111827';
const TEXT_MUTED = '#4B5563';
const BORDER_COLOR = '#334155';
const LABEL_BG = '#F1F5F9';

const PAGE_WIDTH = 595.28; // A4 width in pt
const PAGE_HEIGHT = 841.89; // A4 height in pt
const MARGIN_LEFT = 45;
const MARGIN_RIGHT = 45;
const MARGIN_TOP = 38;
const MARGIN_BOTTOM = 48; // Guaranteed clearance for footer & page numbers
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_LEFT - MARGIN_RIGHT; // 505.28 pt
const USABLE_BOTTOM = PAGE_HEIGHT - MARGIN_BOTTOM;

// 2-Column Institutional Table Geometry (Exact CHRIST Activity Report Template)
const LABEL_COL_W = 165;
const VALUE_COL_W = CONTENT_WIDTH - LABEL_COL_W; // 340.28 pt
const CELL_PAD_X = 8;
const CELL_PAD_Y = 6;

function safeFileName(value: string): string {
  return (
    String(value || 'Activity_Report')
      .replace(/[—–]/g, '-')
      .replace(/[^\x20-\x7E]/g, '')
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '-')
      .replace(/\s+/g, '_')
      .trim()
      .slice(0, 100) || 'Activity_Report'
  );
}

/**
 * Splits an oversized single token (such as a very long email address or URL)
 * ONLY at natural semantic delimiters (@, ., /, -, _) so words are NEVER broken
 * arbitrarily in the middle unless a single uninterrupted sequence exceeds maxWidth.
 */
function splitOversizedToken(
  doc: PDFKit.PDFDocument,
  token: string,
  maxWidth: number
): string[] {
  if (doc.widthOfString(token) <= maxWidth) return [token];

  // Try splitting at natural breakpoints while keeping delimiters attached cleanly
  const segments = token.split(/(?=[@./\-_])/g).filter(Boolean);
  if (segments.length > 1) {
    const out: string[] = [];
    let current = '';
    for (const seg of segments) {
      const candidate = current ? current + seg : seg;
      if (doc.widthOfString(candidate) <= maxWidth) {
        current = candidate;
      } else {
        if (current) out.push(current);
        if (doc.widthOfString(seg) <= maxWidth) {
          current = seg;
        } else {
          // Last resort for an uninterrupted single segment wider than the column
          let chunk = '';
          for (const ch of seg) {
            if (doc.widthOfString(chunk + ch) <= maxWidth) {
              chunk += ch;
            } else {
              if (chunk) out.push(chunk);
              chunk = ch;
            }
          }
          current = chunk;
        }
      }
    }
    if (current) out.push(current);
    return out;
  }

  // Fallback for uninterrupted non-delimited string longer than the cell width
  const out: string[] = [];
  let chunk = '';
  for (const ch of token) {
    if (doc.widthOfString(chunk + ch) <= maxWidth) {
      chunk += ch;
    } else {
      if (chunk) out.push(chunk);
      chunk = ch;
    }
  }
  if (chunk) out.push(chunk);
  return out;
}

/**
 * Strict Word-Boundary Line Wrapper.
 * Guarantees ZERO mid-word breaking for normal prose, titles, names, and SDG descriptions,
 * and readable delimiter-aware wrapping for long emails/URLs.
 */
export function wrapTextNoWordBreak(
  doc: PDFKit.PDFDocument,
  rawText: string,
  maxWidth: number,
  fontName: string,
  fontSize: number
): string[] {
  doc.font(fontName).fontSize(fontSize);
  const text = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text.trim()) return ['—'];

  const paragraphs = text.split('\n');
  const lines: string[] = [];

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      lines.push('');
      continue;
    }
    const words = trimmed.split(/\s+/).filter(Boolean);
    let currentLine = '';

    for (const word of words) {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (doc.widthOfString(candidate) <= maxWidth) {
        currentLine = candidate;
      } else {
        if (currentLine) {
          lines.push(currentLine);
          currentLine = '';
        }
        if (doc.widthOfString(word) <= maxWidth) {
          currentLine = word;
        } else {
          const pieces = splitOversizedToken(doc, word, maxWidth);
          for (let pIdx = 0; pIdx < pieces.length - 1; pIdx++) {
            lines.push(pieces[pIdx]);
          }
          currentLine = pieces[pieces.length - 1] || '';
        }
      }
    }
    if (currentLine) {
      lines.push(currentLine);
    }
  }

  return lines.length > 0 ? lines : ['—'];
}

function resolveSignaturePath(sig?: string | null): string | null {
  if (!sig) return null;
  const clean = path.basename(sig);
  const p1 = path.join(signaturesDir, clean);
  if (fs.existsSync(p1) && fs.statSync(p1).size >= 300) return p1;
  const p2 = path.join(attachmentsDir, clean);
  if (fs.existsSync(p2) && fs.statSync(p2).size >= 300) return p2;
  return null;
}

function resolveAnnexureFilePath(storagePath?: string | null): string | null {
  if (!storagePath) return null;
  const direct = path.join(attachmentsDir, storagePath);
  if (fs.existsSync(direct)) return direct;
  const base = path.join(attachmentsDir, path.basename(storagePath));
  if (fs.existsSync(base)) return base;
  return null;
}

const ANNEXURE_TEMPLATE_ITEMS: Array<{ category: AnnexureCategory; label: string }> = [
  { category: 'speaker_profile', label: 'Speaker Profile' },
  { category: 'geotagged_photo', label: 'Photos of the activity (Geotagged Photos not more than two)' },
  { category: 'event_poster', label: 'Poster of the Activity' },
  { category: 'attendance_list', label: 'Attendance list of participants' },
  { category: 'feedback_analysis', label: 'Feedback Analysis' },
  { category: 'impact_analysis', label: 'Impact Analysis' },
  { category: 'supporting_document', label: 'Supporting documents, if available' },
];

/**
 * Core renderer writing the Exact CHRIST Activity Report Template onto a PDFKit document.
 */
function buildActivityReportDocument(
  doc: PDFKit.PDFDocument,
  report: EventActivityReport,
  annexures: ActivityReportAnnexure[]
): void {
  const fonts = registerUnicodeFonts(doc);
  const fontReg = fonts.fontRegular;
  const fontBold = fonts.fontBold;
  const fontItalic = fonts.fontItalic;

  let curY = MARGIN_TOP;
  const FONT_BODY = 10;
  const LINE_HEIGHT = 13.8;

  const ensureSpace = (requiredHeight: number) => {
    if (curY + requiredHeight > USABLE_BOTTOM) {
      doc.addPage();
      curY = MARGIN_TOP;
    }
  };

  const drawSectionHeading = (title: string, minFirstRowHeight: number = 28) => {
    // Never orphan a section heading at the bottom of a page
    ensureSpace(22 + minFirstRowHeight);
    curY += 6;
    doc
      .font(fontBold)
      .fontSize(11)
      .fillColor(CHRIST_BLUE)
      .text(title, MARGIN_LEFT, curY, { width: CONTENT_WIDTH, lineBreak: false });
    curY += 16;
  };

  /**
   * Draws a 2-column institutional row with dynamic height, strict word-boundary wrapping,
   * page-break awareness, and multi-page continuation for very long text blocks.
   */
  const drawTwoColRow = (
    label: string,
    value: string,
    opts?: {
      valueBold?: boolean;
      labelBg?: boolean;
      signatureImagePath?: string | null;
      minHeight?: number;
    }
  ) => {
    const labelTextW = LABEL_COL_W - CELL_PAD_X * 2;
    const valueTextW = VALUE_COL_W - CELL_PAD_X * 2;
    const valFont = opts?.valueBold ? fontBold : fontReg;

    const labelLines = wrapTextNoWordBreak(doc, label, labelTextW, fontBold, FONT_BODY);
    const valueLines = wrapTextNoWordBreak(doc, value || '—', valueTextW, valFont, FONT_BODY);

    const hasSig = Boolean(opts?.signatureImagePath);
    const sigExtraH = hasSig ? 48 : 0;
    const labelBlockH = labelLines.length * LINE_HEIGHT + CELL_PAD_Y * 2;
    const valueBlockH = valueLines.length * LINE_HEIGHT + CELL_PAD_Y * 2 + sigExtraH;
    const fullRowH = Math.max(opts?.minHeight || 24, labelBlockH, valueBlockH);
    const maxSinglePageH = USABLE_BOTTOM - MARGIN_TOP - 8;

    // Case A: Row fits cleanly on current page or on a fresh page -> keep label & value together!
    if (fullRowH <= maxSinglePageH) {
      ensureSpace(fullRowH);

      // Draw cell backgrounds & crisp borders
      if (opts?.labelBg !== false) {
        doc.rect(MARGIN_LEFT, curY, LABEL_COL_W, fullRowH).fillColor(LABEL_BG).fill();
      }
      doc.lineWidth(0.6).strokeColor(BORDER_COLOR);
      doc.rect(MARGIN_LEFT, curY, LABEL_COL_W, fullRowH).stroke();
      doc.rect(MARGIN_LEFT + LABEL_COL_W, curY, VALUE_COL_W, fullRowH).stroke();

      // Render label lines
      doc.font(fontBold).fontSize(FONT_BODY).fillColor(TEXT_DARK);
      labelLines.forEach((ln, idx) => {
        doc.text(ln, MARGIN_LEFT + CELL_PAD_X, curY + CELL_PAD_Y + idx * LINE_HEIGHT, {
          lineBreak: false,
        });
      });

      // Render value lines
      let valDrawY = curY + CELL_PAD_Y;
      if (hasSig && opts?.signatureImagePath) {
        try {
          doc.image(opts.signatureImagePath, MARGIN_LEFT + LABEL_COL_W + CELL_PAD_X, valDrawY, {
            fit: [130, 42],
          });
          valDrawY += 46;
        } catch {
          // If signature image fails to decode, fall through to text
        }
      }
      doc.font(valFont).fontSize(FONT_BODY).fillColor(TEXT_DARK);
      valueLines.forEach((ln, idx) => {
        doc.text(ln, MARGIN_LEFT + LABEL_COL_W + CELL_PAD_X, valDrawY + idx * LINE_HEIGHT, {
          lineBreak: false,
        });
      });

      curY += fullRowH;
      return;
    }

    // Case B: Very long multi-page text block -> split cleanly at line boundaries across pages!
    let lineCursor = 0;
    let chunkIndex = 0;
    while (lineCursor < valueLines.length) {
      let availH = USABLE_BOTTOM - curY;
      if (availH < 60) {
        doc.addPage();
        curY = MARGIN_TOP;
        availH = USABLE_BOTTOM - curY;
      }
      const maxLinesHere = Math.max(1, Math.floor((availH - CELL_PAD_Y * 2) / LINE_HEIGHT));
      const slice = valueLines.slice(lineCursor, lineCursor + maxLinesHere);
      const chunkLabel = chunkIndex === 0 ? label : `${label} (contd.)`;
      const chunkLabelLines = wrapTextNoWordBreak(doc, chunkLabel, labelTextW, fontBold, FONT_BODY);
      const chunkH = Math.max(
        24,
        chunkLabelLines.length * LINE_HEIGHT + CELL_PAD_Y * 2,
        slice.length * LINE_HEIGHT + CELL_PAD_Y * 2
      );

      doc.rect(MARGIN_LEFT, curY, LABEL_COL_W, chunkH).fillColor(LABEL_BG).fill();
      doc.lineWidth(0.6).strokeColor(BORDER_COLOR);
      doc.rect(MARGIN_LEFT, curY, LABEL_COL_W, chunkH).stroke();
      doc.rect(MARGIN_LEFT + LABEL_COL_W, curY, VALUE_COL_W, chunkH).stroke();

      doc.font(fontBold).fontSize(FONT_BODY).fillColor(TEXT_DARK);
      chunkLabelLines.forEach((ln, idx) => {
        doc.text(ln, MARGIN_LEFT + CELL_PAD_X, curY + CELL_PAD_Y + idx * LINE_HEIGHT, {
          lineBreak: false,
        });
      });

      doc.font(valFont).fontSize(FONT_BODY).fillColor(TEXT_DARK);
      slice.forEach((ln, idx) => {
        doc.text(ln, MARGIN_LEFT + LABEL_COL_W + CELL_PAD_X, curY + CELL_PAD_Y + idx * LINE_HEIGHT, {
          lineBreak: false,
        });
      });

      curY += chunkH;
      lineCursor += slice.length;
      chunkIndex++;
      if (lineCursor < valueLines.length) {
        doc.addPage();
        curY = MARGIN_TOP;
      }
    }
  };

  // =========================================================================
  // PAGE 1 HEADER — EXACT CHRIST UNIVERSITY ACTIVITY REPORT TEMPLATE
  // =========================================================================
  if (fs.existsSync(logoPath)) {
    const logoW = 165;
    const logoH = Math.round(logoW * (608 / 1794)); // ~56 pt (exact aspect ratio)
    const logoX = (PAGE_WIDTH - logoW) / 2;
    doc.image(logoPath, logoX, curY, { width: logoW });
    curY += logoH + 10;
  }

  const drawCenteredHeaderLine = (text: string, font: string, size: number, color: string, gapAfter: number) => {
    const lines = wrapTextNoWordBreak(doc, text, CONTENT_WIDTH, font, size);
    doc.font(font).fontSize(size).fillColor(color);
    lines.forEach((ln) => {
      const w = doc.widthOfString(ln);
      doc.text(ln, MARGIN_LEFT + Math.max(0, (CONTENT_WIDTH - w) / 2), curY, { lineBreak: false });
      curY += size + 3.5;
    });
    curY += gapAfter;
  };

  drawCenteredHeaderLine('CHRIST (Deemed to be University), Bangalore', fontBold, 13.5, CHRIST_BLUE, 1);
  drawCenteredHeaderLine(report.school_name || 'School of Engineering and Technology', fontBold, 11.5, TEXT_DARK, 1);
  drawCenteredHeaderLine(report.department_name || 'Department / Centre / Office', fontBold, 11, TEXT_DARK, 4);

  // "Activity Report" official title bar
  doc
    .moveTo(MARGIN_LEFT, curY)
    .lineTo(MARGIN_LEFT + CONTENT_WIDTH, curY)
    .lineWidth(1.2)
    .strokeColor(CHRIST_BLUE)
    .stroke();
  curY += 6;
  drawCenteredHeaderLine('Activity Report', fontBold, 13, CHRIST_BLUE, 2);

  // Verification / Ref metadata line (subtle institutional authenticity line)
  const metaLine = `NFA Reference: ${report.nfa_ref_no}  |  Status: ${
    report.verification_status === 'verified'
      ? `Verified (${report.verified_by_name || 'Authorized Authority'})`
      : report.submission_status === 'submitted'
      ? 'Submitted — Pending Verification'
      : 'Draft Preview (Not Yet Verified)'
  }  |  Version: v${report.version || 1}`;
  drawCenteredHeaderLine(metaLine, fontItalic, 8.5, TEXT_MUTED, 4);

  // =========================================================================
  // 1. GENERAL INFORMATION
  // =========================================================================
  drawSectionHeading('General Information:', 30);
  drawTwoColRow('Type of Activity', report.activity_type || '—');
  drawTwoColRow('Title of the Activity', report.activity_title || '—', { valueBold: true });
  drawTwoColRow('Date/s', report.event_dates || '—');
  drawTwoColRow('Time', report.event_time || '—');
  drawTwoColRow('Venue', report.venue || '—');
  drawTwoColRow('Collaboration/Sponsor (if any)', report.collaboration_sponsor || 'None');

  // =========================================================================
  // 2. RESOURCE PERSON DETAILS (Repeats cleanly for multiple speakers!)
  // =========================================================================
  const speakers = Array.isArray(report.resource_persons) && report.resource_persons.length > 0
    ? report.resource_persons
    : [{ name: '—', title_position: '—', organization: '—', presentation_title: '—' }];

  const estimateTwoColRowHeight = (label: string, value: string, valueBold: boolean = false): number => {
    const lLines = wrapTextNoWordBreak(doc, label, LABEL_COL_W - CELL_PAD_X * 2, fontBold, FONT_BODY);
    const vLines = wrapTextNoWordBreak(doc, value || '—', VALUE_COL_W - CELL_PAD_X * 2, valueBold ? fontBold : fontReg, FONT_BODY);
    return Math.max(24, lLines.length * LINE_HEIGHT + CELL_PAD_Y * 2, vLines.length * LINE_HEIGHT + CELL_PAD_Y * 2);
  };

  drawSectionHeading('Resource Person Details:', 48);
  speakers.forEach((sp, idx) => {
    const spBlockH =
      (speakers.length > 1 ? 20 : 0) +
      estimateTwoColRowHeight('Name', sp.name || '—', true) +
      estimateTwoColRowHeight('Title/Position', sp.title_position || '—') +
      estimateTwoColRowHeight('Organization', sp.organization || '—') +
      estimateTwoColRowHeight('Title of Presentation', sp.presentation_title || '—');
    if (spBlockH < USABLE_BOTTOM - MARGIN_TOP - 20) {
      ensureSpace(spBlockH);
    }
    if (speakers.length > 1) {
      doc.rect(MARGIN_LEFT, curY, CONTENT_WIDTH, 20).fillColor('#EBF3FF').fill();
      doc.lineWidth(0.6).strokeColor(BORDER_COLOR).rect(MARGIN_LEFT, curY, CONTENT_WIDTH, 20).stroke();
      doc
        .font(fontBold)
        .fontSize(9.5)
        .fillColor(CHRIST_BLUE)
        .text(`Resource Person ${idx + 1} of ${speakers.length}`, MARGIN_LEFT + CELL_PAD_X, curY + 5, {
          lineBreak: false,
        });
      curY += 20;
    }
    drawTwoColRow('Name', sp.name || '—', { valueBold: true });
    drawTwoColRow('Title/Position', sp.title_position || '—');
    drawTwoColRow('Organization', sp.organization || '—');
    drawTwoColRow('Title of Presentation', sp.presentation_title || '—');
  });

  // =========================================================================
  // 3. PARTICIPANT'S PROFILE
  // =========================================================================
  drawSectionHeading("Participant's Profile:", 48);
  const pTypes = Array.isArray(report.participant_types) && report.participant_types.length > 0
    ? report.participant_types.join(' / ')
    : '—';

  const counts = report.participant_counts || {};
  const breakdownParts: string[] = [];
  if (counts.student) breakdownParts.push(`Students: ${counts.student}`);
  if (counts.faculty) breakdownParts.push(`Faculty: ${counts.faculty}`);
  if (counts.research_scholar) breakdownParts.push(`Research Scholars: ${counts.research_scholar}`);

  const totalCountStr =
    report.total_participants !== null && report.total_participants !== undefined
      ? breakdownParts.length > 0
        ? `${report.total_participants} (${breakdownParts.join(', ')})`
        : String(report.total_participants)
      : '—';

  drawTwoColRow('Type of Participants', pTypes);
  drawTwoColRow('No. of Participants', totalCountStr, { valueBold: true });

  // =========================================================================
  // 4. SDG ALIGNMENT
  // =========================================================================
  const sdgs = Array.isArray(report.sdg_alignments) && report.sdg_alignments.length > 0
    ? report.sdg_alignments
    : [{ goal_number: '—', description: '—', impact: '—' }];

  drawSectionHeading('SDG Alignment:', 54);
  sdgs.forEach((sdg, idx) => {
    const sdgBlockH =
      (sdgs.length > 1 ? 19 : 0) +
      estimateTwoColRowHeight('Goal Number', sdg.goal_number || '—', true) +
      estimateTwoColRowHeight('Description', sdg.description || '—') +
      estimateTwoColRowHeight('Impact', sdg.impact || '—');
    if (sdgBlockH < USABLE_BOTTOM - MARGIN_TOP - 20) {
      ensureSpace(sdgBlockH);
    }
    if (sdgs.length > 1) {
      doc.rect(MARGIN_LEFT, curY, CONTENT_WIDTH, 19).fillColor('#EBF3FF').fill();
      doc.lineWidth(0.6).strokeColor(BORDER_COLOR).rect(MARGIN_LEFT, curY, CONTENT_WIDTH, 19).stroke();
      doc
        .font(fontBold)
        .fontSize(9.5)
        .fillColor(CHRIST_BLUE)
        .text(`Aligned SDG ${idx + 1} of ${sdgs.length}`, MARGIN_LEFT + CELL_PAD_X, curY + 4.5, {
          lineBreak: false,
        });
      curY += 19;
    }
    drawTwoColRow('Goal Number', sdg.goal_number || '—', { valueBold: true });
    drawTwoColRow('Description', sdg.description || '—');
    drawTwoColRow('Impact', sdg.impact || '—');
  });

  // =========================================================================
  // 5. SYNOPSIS OF THE ACTIVITY (DESCRIPTION)
  // =========================================================================
  drawSectionHeading('Synopsis of the Activity (Description):', 56);

  const highlightsFormatted =
    Array.isArray(report.highlights) && report.highlights.filter((h) => String(h || '').trim()).length > 0
      ? report.highlights
          .map((h) => String(h || '').trim())
          .filter(Boolean)
          .map((h, i) => `${i + 1}. ${h}`)
          .join('\n')
      : '—';

  const takeawaysFormatted =
    Array.isArray(report.key_takeaways) && report.key_takeaways.filter((k) => String(k || '').trim()).length > 0
      ? report.key_takeaways
          .map((k) => String(k || '').trim())
          .filter(Boolean)
          .map((k, i) => `${i + 1}. ${k}`)
          .join('\n')
      : '—';

  drawTwoColRow('Highlights of the Activity', highlightsFormatted);
  drawTwoColRow('Key Takeaways', takeawaysFormatted);
  drawTwoColRow('Summary of the Activity', report.activity_summary || '—');
  drawTwoColRow('Follow-up plan, if any', report.follow_up_plan || 'None');

  // =========================================================================
  // 6. REPORT PREPARED BY
  // =========================================================================
  drawSectionHeading('Report Prepared by:', 60);
  const emailAndContact = [report.rapporteur_email, report.rapporteur_contact]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join('\n');

  const sigFile = resolveSignaturePath(report.rapporteur_signature);
  const signatureCaption =
    report.verification_status === 'verified'
      ? `Digitally Submitted by ${report.rapporteur_name || 'Rapporteur'}\nVerified by ${report.verified_by_name || 'Authorized Authority'} (${(report.verified_by_role || '').replace(/_/g, ' ').toUpperCase()})`
      : report.rapporteur_name
      ? `Prepared by ${report.rapporteur_name}`
      : 'Pending Signature';

  drawTwoColRow('Name of the Rapporteur', report.rapporteur_name || '—', { valueBold: true });
  drawTwoColRow('Email and Contact No.', emailAndContact || '—');
  drawTwoColRow('Signature', signatureCaption, { signatureImagePath: sigFile, minHeight: sigFile ? 68 : 34 });

  // =========================================================================
  // 7. ANNEXURE INDEX (Exact 7 Template Items)
  // =========================================================================
  drawSectionHeading('Annexure:', 48);

  ANNEXURE_TEMPLATE_ITEMS.forEach((item, idx) => {
    const matched = annexures.filter((a) => a.category === item.category);
    let statusStr = 'Not uploaded';
    if (matched.length > 0) {
      statusStr = matched
        .map((m, mIdx) => {
          let detail = `${matched.length > 1 ? `${mIdx + 1}. ` : ''}${m.original_filename}`;
          if (item.category === 'geotagged_photo') {
            if (m.has_gps && m.gps_latitude !== null && m.gps_longitude !== null) {
              detail += ` [GPS Verified: ${m.gps_latitude.toFixed(5)}, ${m.gps_longitude.toFixed(5)}]`;
            } else {
              detail += ' [GPS Metadata Missing]';
            }
          }
          if (m.sub_label) detail += ` (${m.sub_label})`;
          return detail;
        })
        .join('\n');
    } else if (item.category === 'speaker_profile') {
      const bios = speakers.filter((s) => s.profile_bio && s.profile_bio.trim());
      if (bios.length > 0) {
        statusStr = `Included in Speaker Profile section (${bios.length} speaker profile(s) from approved NFA)`;
      }
    }
    drawTwoColRow(`${idx + 1}. ${item.label}`, statusStr);
  });

  // =========================================================================
  // CONTINUATION ANNEXURE PAGES — SPEAKER PROFILES & EMBEDDED IMAGES
  // =========================================================================
  const speakersWithBio = speakers.filter((s) => s.profile_bio && s.profile_bio.trim());
  const imageAnnexures = annexures.filter((a) => {
    const isImg = ['image/jpeg', 'image/jpg', 'image/png'].includes((a.mime_type || '').toLowerCase()) ||
      /\.(jpe?g|png)$/i.test(a.original_filename || '');
    return isImg && Boolean(resolveAnnexureFilePath(a.storage_path));
  });

  if (speakersWithBio.length > 0) {
    doc.addPage();
    curY = MARGIN_TOP;
    drawSectionHeading('Annexure 1 — Speaker Profile(s)', 44);
    speakersWithBio.forEach((sp, i) => {
      drawTwoColRow(
        `Speaker ${i + 1}`,
        `${sp.name}\n${sp.title_position ? `${sp.title_position}, ` : ''}${sp.organization || ''}\n\n${sp.profile_bio}`
      );
    });
  }

  // Group visual annexures in exact institutional order: Geotagged Photos -> Poster -> Others
  const visualOrder: AnnexureCategory[] = [
    'geotagged_photo',
    'event_poster',
    'speaker_profile',
    'attendance_list',
    'feedback_analysis',
    'impact_analysis',
    'supporting_document',
  ];

  const orderedVisuals = [...imageAnnexures].sort(
    (a, b) => visualOrder.indexOf(a.category) - visualOrder.indexOf(b.category)
  );

  orderedVisuals.forEach((ann) => {
    const filePath = resolveAnnexureFilePath(ann.storage_path);
    if (!filePath) return;

    const categoryMeta = ANNEXURE_TEMPLATE_ITEMS.find((t) => t.category === ann.category);
    const headingText = `Annexure — ${categoryMeta ? categoryMeta.label : ann.category}`;
    const captionLines: string[] = [ann.original_filename];
    if (ann.caption) captionLines.push(ann.caption);
    if (ann.category === 'geotagged_photo') {
      if (ann.has_gps && ann.gps_latitude !== null && ann.gps_longitude !== null) {
        captionLines.push(
          `GPS Coordinates Verified: Lat ${ann.gps_latitude.toFixed(6)}, Lng ${ann.gps_longitude.toFixed(6)}` +
            (ann.camera_model ? ` | Camera: ${ann.camera_model}` : '') +
            (ann.captured_at ? ` | Captured: ${ann.captured_at}` : '')
        );
      } else {
        captionLines.push('GPS Metadata Status: GPS Coordinates Not Present in Image EXIF');
      }
    }

    // Reserve enough vertical space for heading + image + caption so heading is never orphaned
    const boxMaxH = 260;
    const captionWrapped = wrapTextNoWordBreak(doc, captionLines.join('\n'), CONTENT_WIDTH - 16, fontReg, 9);
    const captionH = captionWrapped.length * 12.5 + 12;
    const blockH = 26 + boxMaxH + captionH + 14;

    ensureSpace(blockH);
    doc.font(fontBold).fontSize(10.5).fillColor(CHRIST_BLUE).text(headingText, MARGIN_LEFT, curY, {
      width: CONTENT_WIDTH,
      lineBreak: false,
    });
    curY += 18;

    // Frame border
    doc.lineWidth(0.6).strokeColor(BORDER_COLOR).rect(MARGIN_LEFT, curY, CONTENT_WIDTH, boxMaxH + captionH).stroke();
    try {
      doc.image(filePath, MARGIN_LEFT + 8, curY + 8, {
        fit: [CONTENT_WIDTH - 16, boxMaxH - 16],
        align: 'center',
        valign: 'center',
      });
    } catch {
      doc
        .font(fontItalic)
        .fontSize(9.5)
        .fillColor(TEXT_MUTED)
        .text(`[Image file attached: ${ann.original_filename}]`, MARGIN_LEFT + 12, curY + boxMaxH / 2);
    }

    // Caption footer inside frame
    const capY = curY + boxMaxH;
    doc.rect(MARGIN_LEFT, capY, CONTENT_WIDTH, captionH).fillColor('#F8FAFC').fill();
    doc.lineWidth(0.5).strokeColor(BORDER_COLOR).moveTo(MARGIN_LEFT, capY).lineTo(MARGIN_LEFT + CONTENT_WIDTH, capY).stroke();
    doc.font(fontReg).fontSize(9).fillColor(TEXT_DARK);
    captionWrapped.forEach((ln, idx) => {
      doc.text(ln, MARGIN_LEFT + 8, capY + 6 + idx * 12.5, { lineBreak: false });
    });

    curY += boxMaxH + captionH + 14;
  });

  // =========================================================================
  // PAGE NUMBERS & INSTITUTIONAL FOOTER ACROSS ALL PAGES (with clean clearance)
  // =========================================================================
  const range = doc.bufferedPageRange();
  const totalPages = range.count;
  for (let i = range.start; i < range.start + totalPages; i++) {
    doc.switchToPage(i);
    const footerY = PAGE_HEIGHT - 30;
    doc
      .moveTo(MARGIN_LEFT, footerY - 6)
      .lineTo(MARGIN_LEFT + CONTENT_WIDTH, footerY - 6)
      .lineWidth(0.5)
      .strokeColor('#CBD5E1')
      .stroke();

    doc
      .font(fontReg)
      .fontSize(8)
      .fillColor(TEXT_MUTED)
      .text(
        `CHRIST (Deemed to be University), Bangalore  |  Activity Report  |  ${report.nfa_ref_no}`,
        MARGIN_LEFT,
        footerY,
        { lineBreak: false }
      );

    const pageNumText = `Page ${i - range.start + 1} of ${totalPages}`;
    const pageNumW = doc.widthOfString(pageNumText);
    doc.text(pageNumText, MARGIN_LEFT + CONTENT_WIDTH - pageNumW, footerY, { lineBreak: false });
  }
}

/**
 * Generates an Activity Report PDF into a Buffer (used for verification, testing, and preview/download parity).
 */
export function generateActivityReportPdfBuffer(
  report: EventActivityReport,
  annexures: ActivityReportAnnexure[]
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: MARGIN_TOP, right: MARGIN_RIGHT, bottom: MARGIN_BOTTOM, left: MARGIN_LEFT },
      bufferPages: true,
      info: {
        Title: `Activity Report - ${report.nfa_ref_no} - ${report.activity_title}`,
        Author: 'CHRIST (Deemed to be University), Bangalore',
        Subject: 'Official Institutional Activity Report',
        CreationDate: new Date(report.updated_at || report.created_at || '2026-01-01T00:00:00Z'),
      },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    try {
      buildActivityReportDocument(doc, report, annexures);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Streams the exact same CHRIST Activity Report PDF to an Express HTTP response.
 */
export async function streamActivityReportPdf(
  res: Response,
  report: EventActivityReport,
  annexures: ActivityReportAnnexure[],
  inline: boolean = false
): Promise<void> {
  const buffer = await generateActivityReportPdfBuffer(report, annexures);
  const filename = `Activity_Report_${safeFileName(report.nfa_ref_no)}_${safeFileName(report.activity_title)}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', String(buffer.length));
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename}"`);
  res.send(buffer);
}
