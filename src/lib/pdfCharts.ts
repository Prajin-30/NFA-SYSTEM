import type { RegisteredPdfFonts } from './fontResolver.js';
import { formatPdfCurrency } from './fontResolver.js';

export const PDF_COLORS = {
  christBlue: '#003D8F',
  christBlueLight: '#EFF6FF',
  green: '#16A34A',
  amber: '#D97706',
  red: '#DC2626',
  cyan: '#0284C7',
  purple: '#7C3AED',
  teal: '#0D9488',
  slate: '#475569',
  textDark: '#1E293B',
  textMuted: '#64748B',
  border: '#CBD5E1',
  cardBg: '#FFFFFF',
  headerBg: '#F8FAFC',
};

export interface KpiCardItem {
  label: string;
  value: string;
  sub?: string;
  color?: string;
}

export interface DonutSlice {
  label: string;
  value: number;
  color: string;
  displayValue?: string;
}

export interface BarItem {
  label: string;
  value: number;
  secondaryValue?: number;
  color?: string;
  secondaryColor?: string;
  displayValue?: string;
}

export interface StackedSeriesDef {
  key: string;
  label: string;
  color: string;
}

export interface LineSeriesDef {
  label: string;
  color: string;
  values: number[];
}

/**
 * Ensures enough vertical space remains on the current A4 page before drawing a block.
 */
export function ensurePdfSpace(
  doc: PDFKit.PDFDocument,
  curY: number,
  neededHeight: number,
  pageHeight: number,
  topMargin = 36,
  bottomReserve = 42
): number {
  if (curY + neededHeight > pageHeight - bottomReserve) {
    doc.addPage();
    return topMargin;
  }
  return curY;
}

/**
 * Formats large numbers/currency compactly for chart axes and bar annotations.
 */
export function formatCompactMetric(value: number, isCurrency: boolean, hasUnicode: boolean): string {
  const num = Number(value) || 0;
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  const prefix = isCurrency ? (hasUnicode ? '₹' : 'Rs.') : '';

  if (abs >= 1e7) return `${sign}${prefix}${(abs / 1e7).toFixed(1)}Cr`;
  if (abs >= 1e5) return `${sign}${prefix}${(abs / 1e5).toFixed(1)}L`;
  if (abs >= 1e3) return `${sign}${prefix}${(abs / 1e3).toFixed(1)}K`;
  if (isCurrency) return `${sign}${prefix}${Math.round(abs).toLocaleString('en-IN')}`;
  return `${sign}${Math.round(abs).toLocaleString('en-IN')}`;
}

/**
 * Draws a clean section heading banner with CHRIST Blue accent bar.
 */
export function drawSectionBanner(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  width: number,
  title: string,
  subtitle: string | undefined,
  fonts: RegisteredPdfFonts
): number {
  const h = subtitle ? 28 : 20;
  doc.rect(x, y, 3.5, h).fillColor(PDF_COLORS.christBlue).fill();
  doc.font(fonts.fontBold).fontSize(10.5).fillColor(PDF_COLORS.christBlue).text(title, x + 10, y + 1, { width: width - 12 });
  if (subtitle) {
    doc.font(fonts.fontRegular).fontSize(7.5).fillColor(PDF_COLORS.textMuted).text(subtitle, x + 10, y + 15, { width: width - 12 });
  }
  return y + h + 8;
}

/**
 * Draws a row of 3 to 5 institutional KPI cards.
 */
export function drawKpiCardsRow(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  width: number,
  cards: KpiCardItem[],
  fonts: RegisteredPdfFonts
): number {
  if (!cards.length) return y;
  const gap = 8;
  const cardW = (width - gap * (cards.length - 1)) / cards.length;
  const cardH = 50;

  cards.forEach((c, idx) => {
    const cx = x + idx * (cardW + gap);
    const accent = c.color || PDF_COLORS.christBlue;

    doc.roundedRect(cx, y, cardW, cardH, 4).fillColor(PDF_COLORS.headerBg).strokeColor(PDF_COLORS.border).lineWidth(0.75).fillAndStroke();
    doc.rect(cx, y, cardW, 3).fillColor(accent).fill();

    doc.font(fonts.fontBold).fontSize(6.8).fillColor(PDF_COLORS.textMuted).text(c.label.toUpperCase(), cx + 8, y + 8, {
      width: cardW - 16,
      ellipsis: true,
      lineBreak: false,
    });

    const valFontSize = c.value.length > 14 ? 10.5 : c.value.length > 10 ? 11.5 : 13;
    doc.font(fonts.fontBold).fontSize(valFontSize).fillColor(accent).text(c.value, cx + 8, y + 20, {
      width: cardW - 16,
      ellipsis: true,
      lineBreak: false,
    });

    if (c.sub) {
      doc.font(fonts.fontRegular).fontSize(6.8).fillColor(PDF_COLORS.textMuted).text(c.sub, cx + 8, y + 36, {
        width: cardW - 16,
        ellipsis: true,
        lineBreak: false,
      });
    }
  });

  return y + cardH + 10;
}

/**
 * Helper to draw a vector donut/pie wedge in PDFKit using polygon arc approximation.
 */
function drawDonutWedge(
  doc: PDFKit.PDFDocument,
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  startDeg: number,
  endDeg: number,
  color: string
) {
  const span = endDeg - startDeg;
  if (span <= 0.1) return;
  const steps = Math.max(8, Math.ceil(span / 4));
  const toRad = (deg: number) => (deg * Math.PI) / 180;

  doc.save();
  doc.moveTo(cx + outerR * Math.cos(toRad(startDeg)), cy + outerR * Math.sin(toRad(startDeg)));
  for (let i = 1; i <= steps; i++) {
    const a = toRad(startDeg + (span * i) / steps);
    doc.lineTo(cx + outerR * Math.cos(a), cy + outerR * Math.sin(a));
  }
  for (let i = steps; i >= 0; i--) {
    const a = toRad(startDeg + (span * i) / steps);
    doc.lineTo(cx + innerR * Math.cos(a), cy + innerR * Math.sin(a));
  }
  doc.closePath().fillColor(color).fill();
  doc.restore();
}

/**
 * Draws a Donut Chart inside a bordered card with center total and right-side legend.
 */
export function drawDonutChartBox(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  width: number,
  height: number,
  title: string,
  subtitle: string,
  slices: DonutSlice[],
  centerLabel: string,
  centerSub: string,
  fonts: RegisteredPdfFonts
) {
  doc.roundedRect(x, y, width, height, 4).fillColor(PDF_COLORS.cardBg).strokeColor(PDF_COLORS.border).lineWidth(0.75).fillAndStroke();

  doc.font(fonts.fontBold).fontSize(9).fillColor(PDF_COLORS.christBlue).text(title, x + 10, y + 8, { width: width - 20, ellipsis: true, lineBreak: false });
  doc.font(fonts.fontRegular).fontSize(7).fillColor(PDF_COLORS.textMuted).text(subtitle, x + 10, y + 20, { width: width - 20, ellipsis: true, lineBreak: false });

  const validSlices = slices.filter((s) => s.value > 0);
  const total = validSlices.reduce((acc, s) => acc + s.value, 0);

  const bodyTop = y + 34;
  const bodyH = height - 42;
  const outerR = Math.min(44, bodyH * 0.42, width * 0.18);
  const innerR = outerR * 0.56;
  const cx = x + 16 + outerR;
  const cy = bodyTop + bodyH / 2;

  if (total <= 0) {
    doc.circle(cx, cy, outerR).lineWidth(1).strokeColor(PDF_COLORS.border).stroke();
    doc.font(fonts.fontRegular).fontSize(7.5).fillColor(PDF_COLORS.textMuted).text('No data', cx - 22, cy - 5, { width: 44, align: 'center' });
  } else {
    let angle = -90;
    validSlices.forEach((s) => {
      const sweep = (s.value / total) * 360;
      drawDonutWedge(doc, cx, cy, outerR, innerR, angle, angle + sweep, s.color);
      angle += sweep;
    });
    doc.circle(cx, cy, innerR - 0.5).fillColor('#FFFFFF').fill();
    doc.font(fonts.fontBold).fontSize(centerLabel.length > 7 ? 8.5 : 10).fillColor(PDF_COLORS.textDark).text(centerLabel, cx - innerR + 2, cy - 8, {
      width: (innerR - 2) * 2,
      align: 'center',
      lineBreak: false,
    });
    doc.font(fonts.fontRegular).fontSize(6.2).fillColor(PDF_COLORS.textMuted).text(centerSub, cx - innerR + 2, cy + 3, {
      width: (innerR - 2) * 2,
      align: 'center',
      lineBreak: false,
    });
  }

  // Right-side legend
  const legX = cx + outerR + 14;
  const legW = Math.max(60, x + width - legX - 10);
  let legY = bodyTop + Math.max(4, (bodyH - slices.length * 16) / 2);

  slices.slice(0, 6).forEach((s) => {
    const pct = total > 0 ? Math.round((s.value / total) * 100) : 0;
    doc.rect(legX, legY + 2, 7, 7).fillColor(s.color).fill();
    const valStr = s.displayValue || `${s.value.toLocaleString('en-IN')} (${pct}%)`;
    doc.font(fonts.fontBold).fontSize(7.2).fillColor(PDF_COLORS.textDark).text(s.label, legX + 11, legY, {
      width: legW * 0.55,
      ellipsis: true,
      lineBreak: false,
    });
    doc.font(fonts.fontRegular).fontSize(7.2).fillColor(PDF_COLORS.textMuted).text(valStr, legX + legW * 0.56, legY, {
      width: legW * 0.44,
      align: 'right',
      ellipsis: true,
      lineBreak: false,
    });
    legY += 15;
  });
}

/**
 * Draws a Horizontal Bar Chart inside a bordered card (best for department, faculty, or vendor comparisons).
 */
export function drawHorizontalBarChartBox(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  width: number,
  height: number,
  title: string,
  subtitle: string,
  items: BarItem[],
  options: { isCurrency?: boolean; barColor?: string; secondaryLabel?: string; primaryLabel?: string },
  fonts: RegisteredPdfFonts
) {
  doc.roundedRect(x, y, width, height, 4).fillColor(PDF_COLORS.cardBg).strokeColor(PDF_COLORS.border).lineWidth(0.75).fillAndStroke();

  doc.font(fonts.fontBold).fontSize(9).fillColor(PDF_COLORS.christBlue).text(title, x + 10, y + 8, { width: width - 20, ellipsis: true, lineBreak: false });
  doc.font(fonts.fontRegular).fontSize(7).fillColor(PDF_COLORS.textMuted).text(subtitle, x + 10, y + 20, { width: width - 20, ellipsis: true, lineBreak: false });

  if (!items.length) {
    doc.font(fonts.fontRegular).fontSize(8).fillColor(PDF_COLORS.textMuted).text('No records available to plot.', x + 10, y + height / 2 - 5, {
      width: width - 20,
      align: 'center',
    });
    return;
  }

  const isCurr = Boolean(options.isCurrency);
  const hasSecondary = items.some((i) => typeof i.secondaryValue === 'number');
  const maxVal = Math.max(1, ...items.map((i) => Math.max(i.value, i.secondaryValue || 0)));

  let chartTop = y + 34;
  if (hasSecondary && options.primaryLabel && options.secondaryLabel) {
    doc.rect(x + width - 165, y + 9, 7, 7).fillColor(options.barColor || PDF_COLORS.christBlue).fill();
    doc.font(fonts.fontRegular).fontSize(6.8).fillColor(PDF_COLORS.textDark).text(options.primaryLabel, x + width - 155, y + 9, { width: 65, lineBreak: false });
    doc.rect(x + width - 85, y + 9, 7, 7).fillColor(PDF_COLORS.green).fill();
    doc.font(fonts.fontRegular).fontSize(6.8).fillColor(PDF_COLORS.textDark).text(options.secondaryLabel, x + width - 75, y + 9, { width: 65, lineBreak: false });
  }

  const maxRows = Math.min(items.length, Math.floor((height - 44) / (hasSecondary ? 22 : 17)));
  const shown = items.slice(0, maxRows);
  const labelW = Math.min(115, width * 0.3);
  const valW = 58;
  const barAreaW = Math.max(60, width - labelW - valW - 26);
  const rowStep = (height - 42) / Math.max(1, shown.length);

  shown.forEach((item, idx) => {
    const ry = chartTop + idx * rowStep;
    const barX = x + 10 + labelW + 4;
    const barH = hasSecondary ? Math.min(7, rowStep * 0.34) : Math.min(10, rowStep * 0.56);

    doc.font(fonts.fontBold).fontSize(7).fillColor(PDF_COLORS.textDark).text(item.label, x + 10, ry + 1, {
      width: labelW,
      ellipsis: true,
      lineBreak: false,
    });

    // Track
    doc.rect(barX, ry + 1, barAreaW, barH).fillColor('#F1F5F9').fill();
    const w1 = Math.max(1.5, (Math.max(0, item.value) / maxVal) * barAreaW);
    doc.rect(barX, ry + 1, w1, barH).fillColor(item.color || options.barColor || PDF_COLORS.christBlue).fill();

    const valText = item.displayValue || formatCompactMetric(item.value, isCurr, fonts.hasUnicode);
    doc.font(fonts.fontRegular).fontSize(6.8).fillColor(PDF_COLORS.textDark).text(valText, barX + barAreaW + 4, ry + 1, {
      width: valW,
      align: 'right',
      lineBreak: false,
    });

    if (hasSecondary && typeof item.secondaryValue === 'number') {
      const sy = ry + barH + 3;
      doc.rect(barX, sy, barAreaW, barH).fillColor('#F1F5F9').fill();
      const w2 = Math.max(1.5, (Math.max(0, item.secondaryValue) / maxVal) * barAreaW);
      doc.rect(barX, sy, w2, barH).fillColor(item.secondaryColor || PDF_COLORS.green).fill();
      doc.font(fonts.fontRegular).fontSize(6.4).fillColor(PDF_COLORS.green).text(
        formatCompactMetric(item.secondaryValue, isCurr, fonts.hasUnicode),
        barX + barAreaW + 4,
        sy - 1,
        { width: valW, align: 'right', lineBreak: false }
      );
    }
  });
}

/**
 * Draws a Stacked Horizontal Bar Chart (ideal for Approved / Pending / Available or Status mix).
 */
export function drawStackedBarChartBox(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  width: number,
  height: number,
  title: string,
  subtitle: string,
  rows: Array<{ label: string; total: number; segments: Record<string, number>; rightNote?: string }>,
  series: StackedSeriesDef[],
  isCurrency: boolean,
  fonts: RegisteredPdfFonts
) {
  doc.roundedRect(x, y, width, height, 4).fillColor(PDF_COLORS.cardBg).strokeColor(PDF_COLORS.border).lineWidth(0.75).fillAndStroke();

  doc.font(fonts.fontBold).fontSize(9).fillColor(PDF_COLORS.christBlue).text(title, x + 10, y + 8, { width: width * 0.55, ellipsis: true, lineBreak: false });
  doc.font(fonts.fontRegular).fontSize(7).fillColor(PDF_COLORS.textMuted).text(subtitle, x + 10, y + 20, { width: width - 20, ellipsis: true, lineBreak: false });

  // Legend top-right
  let legX = x + width - 10;
  for (let i = series.length - 1; i >= 0; i--) {
    const s = series[i];
    const lblW = Math.min(75, doc.widthOfString(s.label) + 14);
    legX -= lblW;
    doc.rect(legX, y + 9, 7, 7).fillColor(s.color).fill();
    doc.font(fonts.fontRegular).fontSize(6.8).fillColor(PDF_COLORS.textDark).text(s.label, legX + 10, y + 9, { width: lblW - 10, lineBreak: false });
    legX -= 6;
  }

  if (!rows.length) {
    doc.font(fonts.fontRegular).fontSize(8).fillColor(PDF_COLORS.textMuted).text('No records available to plot.', x + 10, y + height / 2 - 5, {
      width: width - 20,
      align: 'center',
    });
    return;
  }

  const maxTotal = Math.max(1, ...rows.map((r) => Math.max(r.total, Object.values(r.segments).reduce((a, b) => a + Math.max(0, b), 0))));
  const maxRows = Math.min(rows.length, Math.floor((height - 44) / 18));
  const shown = rows.slice(0, maxRows);
  const labelW = Math.min(115, width * 0.28);
  const noteW = 68;
  const barAreaW = Math.max(70, width - labelW - noteW - 26);
  const rowStep = (height - 42) / Math.max(1, shown.length);

  shown.forEach((row, idx) => {
    const ry = y + 34 + idx * rowStep;
    const barX = x + 10 + labelW + 4;
    const barH = Math.min(10, rowStep * 0.58);

    doc.font(fonts.fontBold).fontSize(7).fillColor(PDF_COLORS.textDark).text(row.label, x + 10, ry + 1, {
      width: labelW,
      ellipsis: true,
      lineBreak: false,
    });

    doc.rect(barX, ry + 1, barAreaW, barH).fillColor('#F1F5F9').fill();

    let curX = barX;
    series.forEach((s) => {
      const val = Math.max(0, Number(row.segments[s.key] || 0));
      if (val > 0) {
        const segW = (val / maxTotal) * barAreaW;
        doc.rect(curX, ry + 1, segW, barH).fillColor(s.color).fill();
        curX += segW;
      }
    });

    const note = row.rightNote || formatCompactMetric(row.total, isCurrency, fonts.hasUnicode);
    doc.font(fonts.fontRegular).fontSize(6.8).fillColor(PDF_COLORS.textDark).text(note, barX + barAreaW + 4, ry + 1, {
      width: noteW,
      align: 'right',
      lineBreak: false,
    });
  });
}

/**
 * Draws a Multi-Series Line Trend Chart with gridlines, axis ticks, and legend.
 */
export function drawLineTrendChartBox(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  width: number,
  height: number,
  title: string,
  subtitle: string,
  xLabels: string[],
  series: LineSeriesDef[],
  isCurrency: boolean,
  fonts: RegisteredPdfFonts
) {
  doc.roundedRect(x, y, width, height, 4).fillColor(PDF_COLORS.cardBg).strokeColor(PDF_COLORS.border).lineWidth(0.75).fillAndStroke();

  doc.font(fonts.fontBold).fontSize(9).fillColor(PDF_COLORS.christBlue).text(title, x + 10, y + 8, { width: width * 0.55, ellipsis: true, lineBreak: false });
  doc.font(fonts.fontRegular).fontSize(7).fillColor(PDF_COLORS.textMuted).text(subtitle, x + 10, y + 20, { width: width - 20, ellipsis: true, lineBreak: false });

  // Legend top-right
  let legX = x + width - 10;
  for (let i = series.length - 1; i >= 0; i--) {
    const s = series[i];
    const lblW = Math.min(70, doc.widthOfString(s.label) + 14);
    legX -= lblW;
    doc.rect(legX, y + 9, 7, 7).fillColor(s.color).fill();
    doc.font(fonts.fontRegular).fontSize(6.8).fillColor(PDF_COLORS.textDark).text(s.label, legX + 10, y + 9, { width: lblW - 10, lineBreak: false });
    legX -= 6;
  }

  if (!xLabels.length || !series.length) {
    doc.font(fonts.fontRegular).fontSize(8).fillColor(PDF_COLORS.textMuted).text('No trend data available.', x + 10, y + height / 2 - 5, {
      width: width - 20,
      align: 'center',
    });
    return;
  }

  const plotX = x + 46;
  const plotY = y + 36;
  const plotW = width - 58;
  const plotH = height - 58;

  const allVals = series.flatMap((s) => s.values);
  const maxVal = Math.max(1, ...allVals);

  // Horizontal gridlines + Y-axis labels
  const gridSteps = 3;
  for (let i = 0; i <= gridSteps; i++) {
    const gy = plotY + (plotH * i) / gridSteps;
    const tickVal = maxVal * (1 - i / gridSteps);
    doc.moveTo(plotX, gy).lineTo(plotX + plotW, gy).strokeColor('#E2E8F0').lineWidth(0.5).stroke();
    doc.font(fonts.fontRegular).fontSize(6.2).fillColor(PDF_COLORS.textMuted).text(
      formatCompactMetric(tickVal, isCurrency, fonts.hasUnicode),
      x + 4,
      gy - 4,
      { width: 38, align: 'right', lineBreak: false }
    );
  }

  const count = xLabels.length;
  const getX = (idx: number) => (count === 1 ? plotX + plotW / 2 : plotX + (plotW * idx) / (count - 1));
  const getY = (val: number) => plotY + plotH - (Math.max(0, val) / maxVal) * plotH;

  // Draw series lines + dots
  series.forEach((s) => {
    if (!s.values.length) return;
    doc.save();
    doc.strokeColor(s.color).lineWidth(1.5);
    s.values.forEach((v, idx) => {
      const px = getX(idx);
      const py = getY(v);
      if (idx === 0) doc.moveTo(px, py);
      else doc.lineTo(px, py);
    });
    doc.stroke();
    doc.restore();

    s.values.forEach((v, idx) => {
      const px = getX(idx);
      const py = getY(v);
      doc.circle(px, py, 2.5).fillColor(s.color).fill();
    });
  });

  // X-axis labels (skip intermediate if many)
  const step = count > 8 ? Math.ceil(count / 6) : 1;
  xLabels.forEach((lbl, idx) => {
    if (idx % step !== 0 && idx !== count - 1) return;
    const px = getX(idx);
    doc.font(fonts.fontRegular).fontSize(6.3).fillColor(PDF_COLORS.textMuted).text(lbl, px - 22, plotY + plotH + 4, {
      width: 44,
      align: 'center',
      lineBreak: false,
      ellipsis: true,
    });
  });
}

/**
 * Draws a Vertical Column Bar Chart (great for Aging Buckets, Monthly Volumes, or Segment Comparisons).
 */
export function drawVerticalBarChartBox(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  width: number,
  height: number,
  title: string,
  subtitle: string,
  items: BarItem[],
  isCurrency: boolean,
  fonts: RegisteredPdfFonts
) {
  doc.roundedRect(x, y, width, height, 4).fillColor(PDF_COLORS.cardBg).strokeColor(PDF_COLORS.border).lineWidth(0.75).fillAndStroke();

  doc.font(fonts.fontBold).fontSize(9).fillColor(PDF_COLORS.christBlue).text(title, x + 10, y + 8, { width: width - 20, ellipsis: true, lineBreak: false });
  doc.font(fonts.fontRegular).fontSize(7).fillColor(PDF_COLORS.textMuted).text(subtitle, x + 10, y + 20, { width: width - 20, ellipsis: true, lineBreak: false });

  if (!items.length) {
    doc.font(fonts.fontRegular).fontSize(8).fillColor(PDF_COLORS.textMuted).text('No records available to plot.', x + 10, y + height / 2 - 5, {
      width: width - 20,
      align: 'center',
    });
    return;
  }

  const plotX = x + 44;
  const plotY = y + 36;
  const plotW = width - 56;
  const plotH = height - 60;
  const maxVal = Math.max(1, ...items.map((i) => i.value));

  for (let i = 0; i <= 3; i++) {
    const gy = plotY + (plotH * i) / 3;
    const tickVal = maxVal * (1 - i / 3);
    doc.moveTo(plotX, gy).lineTo(plotX + plotW, gy).strokeColor('#E2E8F0').lineWidth(0.5).stroke();
    doc.font(fonts.fontRegular).fontSize(6.2).fillColor(PDF_COLORS.textMuted).text(
      formatCompactMetric(tickVal, isCurrency, fonts.hasUnicode),
      x + 4,
      gy - 4,
      { width: 36, align: 'right', lineBreak: false }
    );
  }

  const shown = items.slice(0, 10);
  const slotW = plotW / shown.length;
  const barW = Math.min(28, slotW * 0.58);

  shown.forEach((item, idx) => {
    const bx = plotX + idx * slotW + (slotW - barW) / 2;
    const bh = Math.max(1, (Math.max(0, item.value) / maxVal) * plotH);
    const by = plotY + plotH - bh;

    doc.rect(bx, by, barW, bh).fillColor(item.color || PDF_COLORS.christBlue).fill();
    doc.font(fonts.fontBold).fontSize(6.2).fillColor(PDF_COLORS.textDark).text(
      item.displayValue || formatCompactMetric(item.value, isCurrency, fonts.hasUnicode),
      bx - 8,
      Math.max(plotY - 9, by - 9),
      { width: barW + 16, align: 'center', lineBreak: false }
    );
    doc.font(fonts.fontRegular).fontSize(6.3).fillColor(PDF_COLORS.textMuted).text(item.label, bx - 6, plotY + plotH + 4, {
      width: barW + 12,
      align: 'center',
      ellipsis: true,
      lineBreak: false,
    });
  });
}

export function formatCurrencyValue(value: number, fonts: RegisteredPdfFonts): string {
  return formatPdfCurrency(value, fonts.hasUnicode);
}
