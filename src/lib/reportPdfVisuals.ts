import type { RegisteredPdfFonts } from './fontResolver.js';
import {
  PDF_COLORS,
  ensurePdfSpace,
  drawSectionBanner,
  drawKpiCardsRow,
  drawDonutChartBox,
  drawHorizontalBarChartBox,
  drawStackedBarChartBox,
  drawLineTrendChartBox,
  drawVerticalBarChartBox,
  formatCurrencyValue,
  formatCompactMetric,
  type KpiCardItem,
} from './pdfCharts.js';

function groupSum(rows: any[], keyFn: (r: any) => string, valFn: (r: any) => number): Array<{ label: string; value: number }> {
  const map = new Map<string, number>();
  rows.forEach((r) => {
    const k = keyFn(r) || 'Other';
    map.set(k, (map.get(k) || 0) + (Number(valFn(r)) || 0));
  });
  return Array.from(map.entries())
    .map(([label, value]) => ({ label, value }))
    .sort((a, b) => b.value - a.value);
}

function groupCount(rows: any[], keyFn: (r: any) => string): Array<{ label: string; value: number }> {
  return groupSum(rows, keyFn, () => 1);
}

function monthlySeries(rows: any[], dateKey: string, valFn: (r: any) => number): { labels: string[]; values: number[] } {
  const map = new Map<string, number>();
  rows.forEach((r) => {
    const raw = String(r[dateKey] || '');
    const m = raw.match(/(\d{4})-(\d{2})/);
    const ym = m ? `${m[1]}-${m[2]}` : 'Unknown';
    if (ym !== 'Unknown') {
      map.set(ym, (map.get(ym) || 0) + (Number(valFn(r)) || 0));
    }
  });
  const sorted = Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  return {
    labels: sorted.map(([ym]) => {
      const [y, m] = ym.split('-');
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      return `${months[Math.max(0, Number(m) - 1)]} ${y.slice(2)}`;
    }),
    values: sorted.map(([, v]) => v),
  };
}

/**
 * Renders unique graphical analytics for the Executive Summary PDF (all scopes: campus, school, department, centre).
 */
export function renderExecutiveSummaryVisuals(
  doc: PDFKit.PDFDocument,
  summary: any,
  startY: number,
  pageWidth: number,
  pageHeight: number,
  leftMargin: number,
  rightMargin: number,
  fonts: RegisteredPdfFonts
): number {
  const contentWidth = pageWidth - leftMargin - rightMargin;
  const m = summary.metrics;
  const analytics = summary.analytics || {};
  let curY = startY;

  // 1. Section 1 KPIs
  curY = drawSectionBanner(
    doc,
    leftMargin,
    curY,
    contentWidth,
    'SECTION 1: FINANCIAL CEILING & OPERATIONAL OVERVIEW',
    `Scope: ${String(summary.scope || '').toUpperCase()} · Academic Year: ${summary.financial_year}`,
    fonts
  );

  const utilPct = m.allocated > 0 ? Math.round(((m.approved + m.pending) / m.allocated) * 100) : 0;
  const kpis: KpiCardItem[] = [
    { label: 'Allocated Budget', value: formatCurrencyValue(m.allocated, fonts), sub: 'Approved ceiling', color: PDF_COLORS.christBlue },
    { label: 'Approved Spend', value: formatCurrencyValue(m.approved, fonts), sub: `${m.approved_nfas} approved NFAs`, color: PDF_COLORS.green },
    { label: 'Active Reservations', value: formatCurrencyValue(m.pending, fonts), sub: `${m.pending_nfas} in-flight NFAs`, color: PDF_COLORS.amber },
    { label: 'Available Balance', value: formatCurrencyValue(m.available, fonts), sub: `${utilPct}% total utilized`, color: PDF_COLORS.cyan },
  ];
  curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, kpis, fonts);

  // Secondary operational strip
  doc.font(fonts.fontRegular).fontSize(8).fillColor(PDF_COLORS.textDark).text(
    `Total NFAs: ${m.total_nfas} (Approved: ${m.approved_nfas} · In-Flight: ${m.pending_nfas} · Rejected: ${m.rejected_nfas}) | Events Completed: ${m.events_completed_count}/${m.event_nfas_count} | Revenue: ${formatCurrencyValue(m.total_revenue, fonts)} (Verified: ${formatCurrencyValue(m.verified_revenue, fonts)}) | Invoices Paid: ${formatCurrencyValue(m.invoices_paid, fonts)}`,
    leftMargin,
    curY,
    { width: contentWidth }
  );
  curY += 22;

  // 2. Charts Row 1: NFA Status Donut + Event vs Purchase Donut
  curY = ensurePdfSpace(doc, curY, 148, pageHeight);
  const halfW = (contentWidth - 10) / 2;
  const st = analytics.nfa_status_distribution || { approved: m.approved_nfas, pending: m.pending_nfas, rejected: m.rejected_nfas, total: m.total_nfas };
  drawDonutChartBox(
    doc,
    leftMargin,
    curY,
    halfW,
    138,
    'NFA Approval Status Distribution',
    'Submitted proposals by current decision outcome',
    [
      { label: 'Approved', value: st.approved || 0, color: PDF_COLORS.green },
      { label: 'In-Flight / Pending', value: st.pending || 0, color: PDF_COLORS.amber },
      { label: 'Rejected', value: st.rejected || 0, color: PDF_COLORS.red },
    ],
    String(st.total || 0),
    'Total NFAs',
    fonts
  );

  const tp = analytics.nfa_type_distribution || { event_count: m.event_nfas_count || 0, purchase_count: m.purchase_nfas_count || 0, event_amount: 0, purchase_amount: 0 };
  drawDonutChartBox(
    doc,
    leftMargin + halfW + 10,
    curY,
    halfW,
    138,
    'Event vs Purchase NFA Mix',
    'Proposal volume and value split by NFA category',
    [
      { label: 'Event NFAs', value: tp.event_count || 0, color: PDF_COLORS.christBlue, displayValue: `${tp.event_count || 0} (${formatCompactMetric(tp.event_amount || 0, true, fonts.hasUnicode)})` },
      { label: 'Purchase NFAs', value: tp.purchase_count || 0, color: PDF_COLORS.cyan, displayValue: `${tp.purchase_count || 0} (${formatCompactMetric(tp.purchase_amount || 0, true, fonts.hasUnicode)})` },
    ],
    String((tp.event_count || 0) + (tp.purchase_count || 0)),
    'Proposals',
    fonts
  );
  curY += 148;

  // 3. Stacked Budget Breakdown (Department/School or Category)
  const deptComp = analytics.department_comparison || [];
  const cats = summary.categories || [];
  const stackRows = deptComp.length > 0
    ? deptComp.slice(0, 8).map((d: any) => ({
        label: d.code || d.name,
        total: Number(d.allocated) || 0,
        segments: { approved: Number(d.approved) || 0, pending: Number(d.pending) || 0, available: Math.max(0, Number(d.available) || 0) },
      }))
    : cats.slice(0, 8).map((c: any) => ({
        label: c.category_name,
        total: Number(c.allocated) || 0,
        segments: { approved: Number(c.approved) || 0, pending: Number(c.pending) || 0, available: Math.max(0, Number(c.available) || 0) },
      }));

  if (stackRows.length > 0) {
    const stackH = Math.min(185, 50 + stackRows.length * 18);
    curY = ensurePdfSpace(doc, curY, stackH + 10, pageHeight);
    drawStackedBarChartBox(
      doc,
      leftMargin,
      curY,
      contentWidth,
      stackH,
      deptComp.length > 0 ? 'Unit-wise Budget Utilization & Balance' : 'Category-wise Budget Utilization & Balance',
      'Approved expenditure, active reservations, and available balance vs allocated ceiling',
      stackRows,
      [
        { key: 'approved', label: 'Approved', color: PDF_COLORS.green },
        { key: 'pending', label: 'Pending', color: PDF_COLORS.amber },
        { key: 'available', label: 'Available', color: PDF_COLORS.christBlue },
      ],
      true,
      fonts
    );
    curY += stackH + 10;
  }

  // 4. Academic-Year Financial Trend Line Chart (if available)
  const fyTrends = analytics.fy_trends || [];
  if (fyTrends.length > 0) {
    curY = ensurePdfSpace(doc, curY, 145, pageHeight);
    drawLineTrendChartBox(
      doc,
      leftMargin,
      curY,
      contentWidth,
      135,
      'Multi-Year Financial Trajectory',
      'Allocated ceiling vs approved expenditure vs revenue across academic years',
      fyTrends.map((t: any) => t.fy_label),
      [
        { label: 'Allocated', color: PDF_COLORS.christBlue, values: fyTrends.map((t: any) => Number(t.allocated) || 0) },
        { label: 'Approved', color: PDF_COLORS.green, values: fyTrends.map((t: any) => Number(t.approved) || 0) },
        { label: 'Revenue', color: PDF_COLORS.amber, values: fyTrends.map((t: any) => Number(t.revenue) || 0) },
      ],
      true,
      fonts
    );
    curY += 145;
  }

  return curY;
}

/**
 * Renders unique, report-specific KPI cards and graphical visualizations for all 14 institutional reports.
 */
export function renderReportVisuals(
  doc: PDFKit.PDFDocument,
  reportType: string,
  data: any[],
  bundle: any,
  startY: number,
  pageWidth: number,
  pageHeight: number,
  leftMargin: number,
  rightMargin: number,
  fonts: RegisteredPdfFonts
): number {
  const contentWidth = pageWidth - leftMargin - rightMargin;
  const halfW = (contentWidth - 10) / 2;
  let curY = startY;

  switch (reportType) {
    case 'nfa_activity': {
      const totalAmt = data.reduce((s, r) => s + (Number(r.amount) || 0), 0);
      const appCount = data.filter((r) => String(r.status).toUpperCase() === 'APPROVED').length;
      const draftCount = data.filter((r) => String(r.status).toUpperCase() === 'DRAFT').length;
      const pendCount = data.filter((r) => !['APPROVED', 'REJECTED', 'DRAFT'].includes(String(r.status).toUpperCase())).length;
      const rejCount = data.filter((r) => String(r.status).toUpperCase() === 'REJECTED').length;
      const evCount = data.filter((r) => String(r.type).toUpperCase() === 'EVENT').length;
      const purCount = data.length - evCount;

      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'Total NFAs', value: String(data.length), sub: `${evCount} Event · ${purCount} Purchase`, color: PDF_COLORS.christBlue },
        { label: 'Total Requested', value: formatCurrencyValue(totalAmt, fonts), sub: 'Cumulative proposal value', color: PDF_COLORS.cyan },
        { label: 'Approved NFAs', value: String(appCount), sub: `${data.length ? Math.round((appCount / data.length) * 100) : 0}% approval rate`, color: PDF_COLORS.green },
        { label: 'In-Flight / Draft', value: `${pendCount} / ${draftCount}`, sub: `${rejCount} rejected`, color: PDF_COLORS.amber },
      ], fonts);

      curY = ensurePdfSpace(doc, curY, 145, pageHeight);
      drawDonutChartBox(
        doc, leftMargin, curY, halfW, 135,
        'NFA Status Distribution', 'Approval outcome breakdown across filtered records',
        [
          { label: 'Approved', value: appCount, color: PDF_COLORS.green },
          { label: 'Pending / Active', value: pendCount, color: PDF_COLORS.amber },
          { label: 'Draft', value: draftCount, color: PDF_COLORS.slate },
          { label: 'Rejected', value: rejCount, color: PDF_COLORS.red },
        ],
        String(data.length), 'Total NFAs', fonts
      );

      const mTrend = monthlySeries(data, 'date', () => 1);
      drawLineTrendChartBox(
        doc, leftMargin + halfW + 10, curY, halfW, 135,
        'Monthly NFA Submission Trend', 'Volume of NFA submissions by month',
        mTrend.labels,
        [{ label: 'Submissions', color: PDF_COLORS.christBlue, values: mTrend.values }],
        false, fonts
      );
      curY += 145;

      const byDept = groupCount(data, (r) => r.department || 'N/A').slice(0, 8);
      if (byDept.length > 0) {
        const h = Math.min(160, 48 + byDept.length * 17);
        curY = ensurePdfSpace(doc, curY, h + 10, pageHeight);
        drawHorizontalBarChartBox(
          doc, leftMargin, curY, contentWidth, h,
          'Department-wise NFA Volume', 'Number of NFA proposals per department/unit',
          byDept.map((d) => ({ label: d.label, value: d.value, color: PDF_COLORS.christBlue })),
          { isCurrency: false }, fonts
        );
        curY += h + 10;
      }
      break;
    }

    case 'faculty_nfa': {
      const totalSub = data.reduce((s, r) => s + (Number(r.total_submitted) || 0), 0);
      const totalReq = data.reduce((s, r) => s + (Number(r.total_requested) || 0), 0);
      const totalAppAmt = data.reduce((s, r) => s + (Number(r.total_approved_amount) || 0), 0);
      const totalEv = data.reduce((s, r) => s + (Number(r.events_completed) || 0), 0);

      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'Faculty Listed', value: String(data.length), sub: 'Scoped faculty members', color: PDF_COLORS.christBlue },
        { label: 'Total Submissions', value: String(totalSub), sub: `${totalEv} events completed`, color: PDF_COLORS.cyan },
        { label: 'Total Requested', value: formatCurrencyValue(totalReq, fonts), sub: 'Cumulative proposals', color: PDF_COLORS.amber },
        { label: 'Total Sanctioned', value: formatCurrencyValue(totalAppAmt, fonts), sub: 'Approved commitments', color: PDF_COLORS.green },
      ], fonts);

      const topFac = [...data].sort((a, b) => (Number(b.total_approved_amount) || 0) - (Number(a.total_approved_amount) || 0)).slice(0, 6);
      const stackFac = [...data].sort((a, b) => (Number(b.total_submitted) || 0) - (Number(a.total_submitted) || 0)).slice(0, 6);

      curY = ensurePdfSpace(doc, curY, 155, pageHeight);
      drawHorizontalBarChartBox(
        doc, leftMargin, curY, halfW, 145,
        'Top Faculty: Requested vs Approved', 'Financial comparison by faculty proposer',
        topFac.map((f) => ({
          label: `${f.faculty_name} (${f.department})`,
          value: Number(f.total_requested) || 0,
          secondaryValue: Number(f.total_approved_amount) || 0,
          color: PDF_COLORS.christBlue,
          secondaryColor: PDF_COLORS.green,
        })),
        { isCurrency: true, primaryLabel: 'Requested', secondaryLabel: 'Approved' }, fonts
      );

      drawStackedBarChartBox(
        doc, leftMargin + halfW + 10, curY, halfW, 145,
        'Faculty Approval Outcomes', 'Approved, pending, and rejected proposal counts',
        stackFac.map((f) => ({
          label: f.faculty_name,
          total: Number(f.total_submitted) || 0,
          segments: { app: Number(f.total_approved) || 0, pend: Number(f.total_pending) || 0, rej: Number(f.total_rejected) || 0 },
          rightNote: `${f.total_submitted} NFAs`,
        })),
        [
          { key: 'app', label: 'Approved', color: PDF_COLORS.green },
          { key: 'pend', label: 'Pending', color: PDF_COLORS.amber },
          { key: 'rej', label: 'Rejected', color: PDF_COLORS.red },
        ],
        false, fonts
      );
      curY += 155;
      break;
    }

    case 'pending_approvals': {
      const totalPendAmt = data.reduce((s, r) => s + (Number(r.amount) || 0), 0);
      const avgDays = data.length ? Math.round(data.reduce((s, r) => s + (Number(r.days_in_review) || 0), 0) / data.length) : 0;
      const maxDays = data.length ? Math.max(...data.map((r) => Number(r.days_in_review) || 0)) : 0;

      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'In-Flight NFAs', value: String(data.length), sub: 'Awaiting decision', color: PDF_COLORS.amber },
        { label: 'Pending Value', value: formatCurrencyValue(totalPendAmt, fonts), sub: 'Reserved commitments', color: PDF_COLORS.christBlue },
        { label: 'Avg Review Age', value: `${avgDays} Days`, sub: 'Mean time in pipeline', color: PDF_COLORS.cyan },
        { label: 'Longest Pending', value: `${maxDays} Days`, sub: 'Max aging duration', color: PDF_COLORS.red },
      ], fonts);

      const byStage = groupCount(data, (r) => r.current_stage || 'IN REVIEW').slice(0, 6);
      const buckets = [
        { label: '0-7 Days', value: data.filter((r) => (Number(r.days_in_review) || 0) <= 7).length, color: PDF_COLORS.green },
        { label: '8-15 Days', value: data.filter((r) => (Number(r.days_in_review) || 0) > 7 && (Number(r.days_in_review) || 0) <= 15).length, color: PDF_COLORS.amber },
        { label: '16-30 Days', value: data.filter((r) => (Number(r.days_in_review) || 0) > 15 && (Number(r.days_in_review) || 0) <= 30).length, color: '#EA580C' },
        { label: '30+ Days', value: data.filter((r) => (Number(r.days_in_review) || 0) > 30).length, color: PDF_COLORS.red },
      ];

      curY = ensurePdfSpace(doc, curY, 145, pageHeight);
      drawHorizontalBarChartBox(
        doc, leftMargin, curY, halfW, 135,
        'Bottleneck by Approval Stage', 'Count of proposals currently held at each stage',
        byStage.map((s) => ({ label: s.label, value: s.value, color: PDF_COLORS.amber })),
        { isCurrency: false }, fonts
      );
      drawVerticalBarChartBox(
        doc, leftMargin + halfW + 10, curY, halfW, 135,
        'Pending Aging Distribution', 'Proposals grouped by days in review',
        buckets, false, fonts
      );
      curY += 145;
      break;
    }

    case 'department_budget': {
      const alloc = data.reduce((s, r) => s + (Number(r.allocated) || 0), 0);
      const app = data.reduce((s, r) => s + (Number(r.approved) || 0), 0);
      const pend = data.reduce((s, r) => s + (Number(r.pending) || 0), 0);
      const avail = alloc - app - pend;

      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'Allocated Budget', value: formatCurrencyValue(alloc, fonts), sub: `${data.length} budget lines`, color: PDF_COLORS.christBlue },
        { label: 'Approved Spend', value: formatCurrencyValue(app, fonts), sub: `${alloc > 0 ? Math.round((app / alloc) * 100) : 0}% of ceiling`, color: PDF_COLORS.green },
        { label: 'Active Reservations', value: formatCurrencyValue(pend, fonts), sub: 'Pending NFAs', color: PDF_COLORS.amber },
        { label: 'Available Balance', value: formatCurrencyValue(avail, fonts), sub: 'Allocated - App - Pend', color: PDF_COLORS.cyan },
      ], fonts);

      const catRows = data.slice(0, 7).map((r) => ({
        label: `${r.department_code}: ${r.category}`,
        total: Number(r.allocated) || 0,
        segments: { approved: Number(r.approved) || 0, pending: Number(r.pending) || 0, available: Math.max(0, Number(r.available) || 0) },
      }));
      curY = ensurePdfSpace(doc, curY, 155, pageHeight);
      drawStackedBarChartBox(
        doc, leftMargin, curY, halfW, 145,
        'Category Budget Composition', 'Approved, reserved, and available balance per line',
        catRows,
        [
          { key: 'approved', label: 'Approved', color: PDF_COLORS.green },
          { key: 'pending', label: 'Pending', color: PDF_COLORS.amber },
          { key: 'available', label: 'Available', color: PDF_COLORS.christBlue },
        ],
        true, fonts
      );

      const utilItems = data.slice(0, 7).map((r) => {
        const pct = r.allocated > 0 ? Math.round(((Number(r.approved) + Number(r.pending)) / Number(r.allocated)) * 100) : 0;
        return {
          label: `${r.department_code}: ${r.category}`,
          value: pct,
          displayValue: `${pct}%`,
          color: pct >= 90 ? PDF_COLORS.red : pct >= 70 ? PDF_COLORS.amber : PDF_COLORS.green,
        };
      });
      drawHorizontalBarChartBox(
        doc, leftMargin + halfW + 10, curY, halfW, 145,
        'Category Utilization Rate (%)', 'Committed (Approved + Pending) % of allocation',
        utilItems, { isCurrency: false }, fonts
      );
      curY += 155;
      break;
    }

    case 'school_budget': {
      const ov = bundle.overview;
      const depts = bundle.departments || [];
      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'Allocated Budget', value: formatCurrencyValue(ov.allocated_budget, fonts), sub: `${ov.total_departments} departments`, color: PDF_COLORS.christBlue },
        { label: 'Approved Spend', value: formatCurrencyValue(ov.approved_expenditure, fonts), sub: `${ov.total_nfas} total NFAs`, color: PDF_COLORS.green },
        { label: 'Active Reservations', value: formatCurrencyValue(ov.pending_reservations, fonts), sub: 'In-flight commitments', color: PDF_COLORS.amber },
        { label: 'Remaining Balance', value: formatCurrencyValue(ov.available_balance, fonts), sub: `${ov.active_faculty_count} active faculty`, color: PDF_COLORS.cyan },
      ], fonts);

      if (depts.length > 0) {
        const stackH = Math.min(185, 50 + depts.length * 18);
        curY = ensurePdfSpace(doc, curY, stackH + 10, pageHeight);
        drawStackedBarChartBox(
          doc, leftMargin, curY, contentWidth, stackH,
          `${ov.school_code} Department-wise Budget Breakdown`,
          'Approved expenditure, pending reservations, and available balance by department',
          depts.slice(0, 8).map((d: any) => ({
            label: d.department_code,
            total: Number(d.allocated) || 0,
            segments: { approved: Number(d.approved) || 0, pending: Number(d.pending) || 0, available: Math.max(0, Number(d.available) || 0) },
          })),
          [
            { key: 'approved', label: 'Approved', color: PDF_COLORS.green },
            { key: 'pending', label: 'Pending', color: PDF_COLORS.amber },
            { key: 'available', label: 'Available', color: PDF_COLORS.christBlue },
          ],
          true, fonts
        );
        curY += stackH + 10;

        curY = ensurePdfSpace(doc, curY, 145, pageHeight);
        drawVerticalBarChartBox(
          doc, leftMargin, curY, contentWidth, 135,
          'Department-wise NFA Proposal Volume', 'Total submitted NFAs across school departments',
          depts.slice(0, 10).map((d: any) => ({ label: d.department_code, value: Number(d.total_nfas) || 0, color: PDF_COLORS.christBlue })),
          false, fonts
        );
        curY += 145;
      }
      break;
    }

    case 'campus_budget': {
      const totalRow = data.find((r) => String(r.segment).includes('TOTAL')) || data[data.length - 1];
      const segments = data.filter((r) => !String(r.segment).includes('TOTAL'));
      if (totalRow) {
        curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
          { label: 'Campus Allocation', value: formatCurrencyValue(totalRow.allocated, fonts), sub: `${totalRow.total_nfas} total NFAs`, color: PDF_COLORS.christBlue },
          { label: 'Approved Spend', value: formatCurrencyValue(totalRow.approved, fonts), sub: `${totalRow.approved_nfas} approved NFAs`, color: PDF_COLORS.green },
          { label: 'Active Reservations', value: formatCurrencyValue(totalRow.pending, fonts), sub: `${totalRow.pending_nfas} pending NFAs`, color: PDF_COLORS.amber },
          { label: 'Available Balance', value: formatCurrencyValue(totalRow.available, fonts), sub: `Rev: ${formatCompactMetric(totalRow.total_revenue, true, fonts.hasUnicode)}`, color: PDF_COLORS.cyan },
        ], fonts);
      }

      curY = ensurePdfSpace(doc, curY, 145, pageHeight);
      drawStackedBarChartBox(
        doc, leftMargin, curY, halfW, 135,
        'Academic vs Centres Budget Split', 'Financial utilization across campus segments',
        segments.map((s) => ({
          label: String(s.segment).includes('Academic') ? 'Academic Schools' : 'Centres / COEs',
          total: Number(s.allocated) || 0,
          segments: { approved: Number(s.approved) || 0, pending: Number(s.pending) || 0, available: Math.max(0, Number(s.available) || 0) },
        })),
        [
          { key: 'approved', label: 'Approved', color: PDF_COLORS.green },
          { key: 'pending', label: 'Pending', color: PDF_COLORS.amber },
          { key: 'available', label: 'Available', color: PDF_COLORS.christBlue },
        ],
        true, fonts
      );

      if (totalRow) {
        drawDonutChartBox(
          doc, leftMargin + halfW + 10, curY, halfW, 135,
          'Campus-wide NFA Status Mix', 'All institutional proposals by outcome',
          [
            { label: 'Approved', value: Number(totalRow.approved_nfas) || 0, color: PDF_COLORS.green },
            { label: 'Pending', value: Number(totalRow.pending_nfas) || 0, color: PDF_COLORS.amber },
            { label: 'Rejected', value: Number(totalRow.rejected_nfas) || 0, color: PDF_COLORS.red },
          ],
          String(totalRow.total_nfas || 0), 'Total NFAs', fonts
        );
      }
      curY += 145;
      break;
    }

    case 'capex': {
      const totalCapex = data.reduce((s, r) => s + (Number(r.amount) || 0), 0);
      const appAmt = data.filter((r) => String(r.status).toUpperCase() === 'APPROVED').reduce((s, r) => s + (Number(r.amount) || 0), 0);
      const pendAmt = data.filter((r) => !['APPROVED', 'REJECTED', 'DRAFT'].includes(String(r.status).toUpperCase())).reduce((s, r) => s + (Number(r.amount) || 0), 0);

      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'CAPEX Proposals', value: String(data.length), sub: 'Capital asset requests', color: PDF_COLORS.christBlue },
        { label: 'Total CAPEX Value', value: formatCurrencyValue(totalCapex, fonts), sub: 'Equipment & labs', color: PDF_COLORS.cyan },
        { label: 'Approved CAPEX', value: formatCurrencyValue(appAmt, fonts), sub: 'Sanctioned assets', color: PDF_COLORS.green },
        { label: 'Pending CAPEX', value: formatCurrencyValue(pendAmt, fonts), sub: 'Under evaluation', color: PDF_COLORS.amber },
      ], fonts);

      curY = ensurePdfSpace(doc, curY, 145, pageHeight);
      const byDept = groupSum(data, (r) => r.department || 'N/A', (r) => r.amount).slice(0, 6);
      drawHorizontalBarChartBox(
        doc, leftMargin, curY, halfW, 135,
        'Department-wise CAPEX Spend', 'Capital expenditure requested per department',
        byDept.map((d) => ({ label: d.label, value: d.value, color: PDF_COLORS.christBlue })),
        { isCurrency: true }, fonts
      );

      drawDonutChartBox(
        doc, leftMargin + halfW + 10, curY, halfW, 135,
        'CAPEX Approval Status', 'Capital proposals by current status',
        [
          { label: 'Approved', value: data.filter((r) => r.status === 'APPROVED').length, color: PDF_COLORS.green },
          { label: 'Pending', value: data.filter((r) => !['APPROVED', 'REJECTED', 'DRAFT'].includes(r.status)).length, color: PDF_COLORS.amber },
          { label: 'Draft', value: data.filter((r) => r.status === 'DRAFT').length, color: PDF_COLORS.slate },
          { label: 'Rejected', value: data.filter((r) => r.status === 'REJECTED').length, color: PDF_COLORS.red },
        ],
        String(data.length), 'CAPEX Items', fonts
      );
      curY += 145;
      break;
    }

    case 'revenue_earnings': {
      const totalRev = data.reduce((s, r) => s + (Number(r.amount) || 0), 0);
      const verRev = data.filter((r) => String(r.status).toUpperCase() === 'VERIFIED').reduce((s, r) => s + (Number(r.amount) || 0), 0);
      const pendRev = totalRev - verRev;

      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'Total Collections', value: String(data.length), sub: 'Recorded entries', color: PDF_COLORS.christBlue },
        { label: 'Total Revenue', value: formatCurrencyValue(totalRev, fonts), sub: 'Gross earnings logged', color: PDF_COLORS.cyan },
        { label: 'Verified Revenue', value: formatCurrencyValue(verRev, fonts), sub: 'Finance verified', color: PDF_COLORS.green },
        { label: 'Pending Verification', value: formatCurrencyValue(pendRev, fonts), sub: 'Awaiting reconciliation', color: PDF_COLORS.amber },
      ], fonts);

      curY = ensurePdfSpace(doc, curY, 145, pageHeight);
      const revTrend = monthlySeries(data, 'date', (r) => r.amount);
      drawLineTrendChartBox(
        doc, leftMargin, curY, halfW, 135,
        'Monthly Revenue Collection Trend', 'Earnings trajectory over collection months',
        revTrend.labels,
        [{ label: 'Revenue', color: PDF_COLORS.green, values: revTrend.values }],
        true, fonts
      );

      const bySrc = groupSum(data, (r) => r.source || 'OTHER', (r) => r.amount).slice(0, 5);
      const srcColors = [PDF_COLORS.christBlue, PDF_COLORS.green, PDF_COLORS.cyan, PDF_COLORS.amber, PDF_COLORS.purple];
      drawDonutChartBox(
        doc, leftMargin + halfW + 10, curY, halfW, 135,
        'Revenue by Source', 'Collection breakdown by earning category',
        bySrc.map((s, i) => ({
          label: s.label,
          value: s.value,
          color: srcColors[i % srcColors.length],
          displayValue: formatCompactMetric(s.value, true, fonts.hasUnicode),
        })),
        formatCompactMetric(totalRev, true, fonts.hasUnicode), 'Total Rev', fonts
      );
      curY += 145;
      break;
    }

    case 'purchase_invoice': {
      const totalInv = data.reduce((s, r) => s + (Number(r.invoice_amount) || 0), 0);
      const totalGst = data.reduce((s, r) => s + (Number(r.gst_amount) || 0), 0);
      const totalPaid = data.reduce((s, r) => s + (Number(r.paid_amount) || 0), 0);
      const outstanding = Math.max(0, totalInv - totalPaid);

      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'Total Invoices', value: String(data.length), sub: `GST: ${formatCompactMetric(totalGst, true, fonts.hasUnicode)}`, color: PDF_COLORS.christBlue },
        { label: 'Invoiced Value', value: formatCurrencyValue(totalInv, fonts), sub: 'Gross vendor billing', color: PDF_COLORS.cyan },
        { label: 'Paid Amount', value: formatCurrencyValue(totalPaid, fonts), sub: 'Settled disbursements', color: PDF_COLORS.green },
        { label: 'Outstanding', value: formatCurrencyValue(outstanding, fonts), sub: 'Pending settlement', color: PDF_COLORS.amber },
      ], fonts);

      curY = ensurePdfSpace(doc, curY, 145, pageHeight);
      const byVendor = groupSum(data, (r) => r.vendor || 'Vendor', (r) => r.invoice_amount).slice(0, 6);
      drawHorizontalBarChartBox(
        doc, leftMargin, curY, halfW, 135,
        'Top Vendors by Invoice Value', 'Cumulative billing per vendor',
        byVendor.map((v) => ({ label: v.label, value: v.value, color: PDF_COLORS.christBlue })),
        { isCurrency: true }, fonts
      );

      const payCounts = groupCount(data, (r) => r.payment_status || 'PENDING');
      const payColors = [PDF_COLORS.green, PDF_COLORS.amber, PDF_COLORS.cyan, PDF_COLORS.red];
      drawDonutChartBox(
        doc, leftMargin + halfW + 10, curY, halfW, 135,
        'Invoice Payment Status', 'Settlement status across all invoices',
        payCounts.map((p, i) => ({ label: p.label, value: p.value, color: payColors[i % payColors.length] })),
        String(data.length), 'Invoices', fonts
      );
      curY += 145;
      break;
    }

    case 'payment_status': {
      const invRows = data.filter((r) => String(r.type).includes('Invoice'));
      const honRows = data.filter((r) => String(r.type).includes('Honorarium'));
      const invTotal = invRows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
      const honTotal = honRows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
      const paidCnt = data.filter((r) => ['PAID', 'SETTLED', 'DISBURSED', 'COMPLETED'].includes(String(r.status).toUpperCase())).length;

      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'Disbursement Items', value: String(data.length), sub: `${paidCnt} settled/paid`, color: PDF_COLORS.christBlue },
        { label: 'Vendor Invoices', value: formatCurrencyValue(invTotal, fonts), sub: `${invRows.length} invoices`, color: PDF_COLORS.cyan },
        { label: 'Honorariums', value: formatCurrencyValue(honTotal, fonts), sub: `${honRows.length} resource persons`, color: PDF_COLORS.purple },
        { label: 'Total Payable', value: formatCurrencyValue(invTotal + honTotal, fonts), sub: 'Combined disbursements', color: PDF_COLORS.green },
      ], fonts);

      curY = ensurePdfSpace(doc, curY, 145, pageHeight);
      drawVerticalBarChartBox(
        doc, leftMargin, curY, halfW, 135,
        'Purchase Invoice vs Honorarium Value', 'Disbursement comparison by payment stream',
        [
          { label: 'Purchase Invoices', value: invTotal, color: PDF_COLORS.christBlue },
          { label: 'Honorariums', value: honTotal, color: PDF_COLORS.purple },
        ],
        true, fonts
      );

      const stCounts = groupCount(data, (r) => r.status || 'PENDING').slice(0, 5);
      const stColors = [PDF_COLORS.green, PDF_COLORS.amber, PDF_COLORS.cyan, PDF_COLORS.red, PDF_COLORS.slate];
      drawDonutChartBox(
        doc, leftMargin + halfW + 10, curY, halfW, 135,
        'Disbursement Status Breakdown', 'Payment pipeline state distribution',
        stCounts.map((s, i) => ({ label: s.label, value: s.value, color: stColors[i % stColors.length] })),
        String(data.length), 'Payments', fonts
      );
      curY += 145;
      break;
    }

    case 'financial_ledger': {
      const uniqueActors = new Set(data.map((r) => r.user)).size;
      const uniqueDepts = new Set(data.map((r) => r.department).filter((d) => d && d !== '—')).size;
      const loggedAmt = data.reduce((s, r) => s + Math.abs(Number(r.amount) || 0), 0);

      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'Audit Entries', value: String(data.length), sub: 'Immutable ledger logs', color: PDF_COLORS.christBlue },
        { label: 'Unique Actors', value: String(uniqueActors), sub: 'Authorized users', color: PDF_COLORS.cyan },
        { label: 'Units Touched', value: String(uniqueDepts), sub: 'Departments / Centres', color: PDF_COLORS.teal },
        { label: 'Logged Volume', value: formatCurrencyValue(loggedAmt, fonts), sub: 'Sum of logged amounts', color: PDF_COLORS.green },
      ], fonts);

      curY = ensurePdfSpace(doc, curY, 145, pageHeight);
      const byEntity = groupCount(data, (r) => r.entity || 'OTHER').slice(0, 6);
      drawHorizontalBarChartBox(
        doc, leftMargin, curY, halfW, 135,
        'Audit Events by Entity Type', 'Distribution of ledger entries across modules',
        byEntity.map((e) => ({ label: e.label, value: e.value, color: PDF_COLORS.christBlue })),
        { isCurrency: false }, fonts
      );

      const byAction = groupCount(data, (r) => String(r.action || 'LOG').toUpperCase()).slice(0, 5);
      const actColors = [PDF_COLORS.green, PDF_COLORS.christBlue, PDF_COLORS.amber, PDF_COLORS.red, PDF_COLORS.purple];
      drawDonutChartBox(
        doc, leftMargin + halfW + 10, curY, halfW, 135,
        'Ledger Action Distribution', 'Transition types recorded in audit trail',
        byAction.map((a, i) => ({ label: a.label, value: a.value, color: actColors[i % actColors.length] })),
        String(data.length), 'Events', fonts
      );
      curY += 145;
      break;
    }

    case 'event_activity': {
      const completed = data.filter((r) => String(r.completion).toUpperCase() === 'COMPLETED').length;
      const verified = data.filter((r) => String(r.report_status).toUpperCase() === 'VERIFIED').length;
      const totalParticipants = data.reduce((s, r) => s + (typeof r.participants === 'number' ? r.participants : Number(r.participants) || 0), 0);

      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'Total Events', value: String(data.length), sub: 'Approved & active events', color: PDF_COLORS.christBlue },
        { label: 'Events Completed', value: String(completed), sub: `${data.length ? Math.round((completed / data.length) * 100) : 0}% completion rate`, color: PDF_COLORS.green },
        { label: 'Verified Reports', value: String(verified), sub: 'Activity reports verified', color: PDF_COLORS.teal },
        { label: 'Total Participants', value: totalParticipants.toLocaleString('en-IN'), sub: 'Reported attendance', color: PDF_COLORS.cyan },
      ], fonts);

      curY = ensurePdfSpace(doc, curY, 145, pageHeight);
      const repCounts = groupCount(data, (r) => r.report_status || 'NOT SUBMITTED').slice(0, 5);
      const repColors = [PDF_COLORS.green, PDF_COLORS.amber, PDF_COLORS.red, PDF_COLORS.slate, PDF_COLORS.cyan];
      drawDonutChartBox(
        doc, leftMargin, curY, halfW, 135,
        'Activity Report Verification Status', 'Post-event report submission & verification',
        repCounts.map((c, i) => ({ label: c.label, value: c.value, color: repColors[i % repColors.length] })),
        String(data.length), 'Events', fonts
      );

      const byDept = groupCount(data, (r) => r.department || 'N/A').slice(0, 6);
      drawHorizontalBarChartBox(
        doc, leftMargin + halfW + 10, curY, halfW, 135,
        'Department-wise Event Volume', 'Number of events organized per department',
        byDept.map((d) => ({ label: d.label, value: d.value, color: PDF_COLORS.christBlue })),
        { isCurrency: false }, fonts
      );
      curY += 145;
      break;
    }

    case 'purchase_activity': {
      const totalVal = data.reduce((s, r) => s + (Number(r.amount) || 0), 0);
      const appVal = data.filter((r) => String(r.status).toUpperCase() === 'APPROVED').reduce((s, r) => s + (Number(r.amount) || 0), 0);
      const totalQuotes = data.reduce((s, r) => s + (Number(r.quotations_count) || 0), 0);
      const avgQuotes = data.length ? (totalQuotes / data.length).toFixed(1) : '0.0';

      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'Purchase NFAs', value: String(data.length), sub: 'Procurement proposals', color: PDF_COLORS.christBlue },
        { label: 'Procurement Value', value: formatCurrencyValue(totalVal, fonts), sub: 'Total requested spend', color: PDF_COLORS.cyan },
        { label: 'Approved Spend', value: formatCurrencyValue(appVal, fonts), sub: 'Sanctioned procurements', color: PDF_COLORS.green },
        { label: 'Avg Quotes / NFA', value: avgQuotes, sub: `${totalQuotes} total quotes`, color: PDF_COLORS.amber },
      ], fonts);

      curY = ensurePdfSpace(doc, curY, 145, pageHeight);
      const byDept = groupSum(data, (r) => r.department || 'N/A', (r) => r.amount).slice(0, 6);
      drawHorizontalBarChartBox(
        doc, leftMargin, curY, halfW, 135,
        'Department-wise Procurement Spend', 'Total purchase NFA value per department',
        byDept.map((d) => ({ label: d.label, value: d.value, color: PDF_COLORS.christBlue })),
        { isCurrency: true }, fonts
      );

      drawDonutChartBox(
        doc, leftMargin + halfW + 10, curY, halfW, 135,
        'Purchase NFA Approval Status', 'Procurement proposals by approval state',
        [
          { label: 'Approved', value: data.filter((r) => r.status === 'APPROVED').length, color: PDF_COLORS.green },
          { label: 'Pending', value: data.filter((r) => !['APPROVED', 'REJECTED', 'DRAFT'].includes(r.status)).length, color: PDF_COLORS.amber },
          { label: 'Draft', value: data.filter((r) => r.status === 'DRAFT').length, color: PDF_COLORS.slate },
          { label: 'Rejected', value: data.filter((r) => r.status === 'REJECTED').length, color: PDF_COLORS.red },
        ],
        String(data.length), 'Purchases', fonts
      );
      curY += 145;
      break;
    }

    case 'centres_offices': {
      const alloc = data.reduce((s, r) => s + (Number(r.allocated) || 0), 0);
      const app = data.reduce((s, r) => s + (Number(r.approved) || 0), 0);
      const pend = data.reduce((s, r) => s + (Number(r.pending) || 0), 0);
      const rev = data.reduce((s, r) => s + (Number(r.revenue_generated) || 0), 0);

      curY = drawKpiCardsRow(doc, leftMargin, curY, contentWidth, [
        { label: 'Active Centres', value: String(data.length), sub: 'COEs & Research Offices', color: PDF_COLORS.christBlue },
        { label: 'Allocated Budget', value: formatCurrencyValue(alloc, fonts), sub: 'Combined ceiling', color: PDF_COLORS.cyan },
        { label: 'Committed Spend', value: formatCurrencyValue(app + pend, fonts), sub: `Approved: ${formatCompactMetric(app, true, fonts.hasUnicode)}`, color: PDF_COLORS.green },
        { label: 'Revenue Generated', value: formatCurrencyValue(rev, fonts), sub: 'Centre earnings', color: PDF_COLORS.amber },
      ], fonts);

      const coeChartH = Math.min(185, Math.max(145, 48 + Math.min(data.length, 8) * 18));
      curY = ensurePdfSpace(doc, curY, coeChartH + 10, pageHeight);
      drawStackedBarChartBox(
        doc, leftMargin, curY, halfW, coeChartH,
        'Centre-wise Budget Utilization', 'Approved, pending, and available balance per COE',
        data.slice(0, 8).map((c) => ({
          label: c.centre_code,
          total: Number(c.allocated) || 0,
          segments: { approved: Number(c.approved) || 0, pending: Number(c.pending) || 0, available: Math.max(0, Number(c.available) || 0) },
        })),
        [
          { key: 'approved', label: 'Approved', color: PDF_COLORS.green },
          { key: 'pending', label: 'Pending', color: PDF_COLORS.amber },
          { key: 'available', label: 'Available', color: PDF_COLORS.christBlue },
        ],
        true, fonts
      );

      drawHorizontalBarChartBox(
        doc, leftMargin + halfW + 10, curY, halfW, coeChartH,
        'Centre NFA Activity & Revenue', 'Submitted NFAs per Centre of Excellence',
        data.slice(0, 8).map((c) => ({
          label: c.centre_code,
          value: Number(c.nfas_count) || 0,
          displayValue: `${c.nfas_count} NFAs`,
          color: PDF_COLORS.christBlue,
        })),
        { isCurrency: false }, fonts
      );
      curY += coeChartH + 10;
      break;
    }

    default:
      break;
  }

  return curY;
}
