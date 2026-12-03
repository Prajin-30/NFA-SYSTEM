import { Router } from 'express';
import { v4 as uuid } from 'uuid';
import multer from 'multer';
import { store } from '../store.js';
import { requireAuth, requireRole, AuthedRequest } from '../middleware/auth.js';
import { availableAmount } from '../lib/budgetEngine.js';
import {
  exportBudgetReportExcel,
  exportMasterBudgetExcel,
  generateBlankBudgetTemplateExcel,
  analyzeMasterBudgetWorkbook,
  applyMasterBudgetImport,
  parseAndLoadMasterBudgetExcel,
} from '../lib/excel.js';

export const budgetsRouter = Router();
budgetsRouter.use(requireAuth);
const upload = multer({ storage: multer.memoryStorage() });

/**
 * Helper to compute next financial year label: e.g. "2026-27" -> "2027-28"
 */
function getNextFinancialYearLabel(currentLabel: string): string {
  const match = currentLabel.match(/^(\d{4})[-/](\d{2,4})$/);
  if (match) {
    const startYear = parseInt(match[1], 10) + 1;
    const endYearPart = match[2];
    if (endYearPart.length === 2) {
      const endYear = (parseInt(endYearPart, 10) + 1) % 100;
      return `${startYear}-${String(endYear).padStart(2, '0')}`;
    } else {
      const endYear = parseInt(endYearPart, 10) + 1;
      return `${startYear}-${endYear}`;
    }
  }
  const curr = new Date().getFullYear();
  return `${curr + 1}-${String((curr + 2) % 100).padStart(2, '0')}`;
}

/** GET /api/budgets/departments - reference data */
budgetsRouter.get('/departments', (_req, res) => res.json(store.data.departments));

/** GET /api/budgets/financial-years - reference data */
budgetsRouter.get('/financial-years', (_req, res) => res.json(store.data.financial_years));

function sortBySlNo(a: { sl_no?: number | string }, b: { sl_no?: number | string }) {
  const aNum = typeof a.sl_no === 'number' ? a.sl_no : parseFloat(String(a.sl_no));
  const bNum = typeof b.sl_no === 'number' ? b.sl_no : parseFloat(String(b.sl_no));
  if (!isNaN(aNum) && !isNaN(bNum)) return aNum - bNum;
  if (!isNaN(aNum)) return -1;
  if (!isNaN(bNum)) return 1;
  return 0;
}

/** GET /api/budgets/budget-types - reference data */
budgetsRouter.get('/budget-types', (_req, res) => res.json(store.data.budget_types || []));

/** GET /api/budgets/categories - reference data with subcategories & optional department budget enrichment */
budgetsRouter.get('/categories', (req: AuthedRequest, res) => {
  const isSenior = ['super_admin', 'director', 'finance', 'finance_head', 'dean', 'associate_dean', 'deans_office'].includes(req.user!.role);
  const requestedDept = req.query.department_id ? String(req.query.department_id) : undefined;
  const userCentres = req.user!.authorized_centre_ids || [];

  // Never trust an unauthorized department_id from frontend
  let deptId: string | undefined = requestedDept;
  if (!isSenior) {
    if (requestedDept) {
      const authorized = req.user!.department_id === requestedDept || userCentres.includes(requestedDept);
      if (!authorized) {
        return res.status(403).json({ error: 'Forbidden: You do not have permission to view budget categories for this organizational unit' });
      }
    } else if (req.user!.department_id) {
      deptId = req.user!.department_id;
    }
  }

  let fyId = req.query.financial_year_id
    ? String(req.query.financial_year_id)
    : (store.data.financial_years.find((f) => f.is_active)?.id || store.data.financial_years[0]?.id);
  const fyObj = store.data.financial_years.find((f) => f.id === fyId || f.label === fyId);
  if (fyObj) fyId = fyObj.id;

  const typeMap = new Map((store.data.budget_types || []).map((t) => [t.id, t.name]));
  const subcats = store.data.budget_subcategories || [];
  const deptLines = deptId
    ? store.data.department_budgets.filter((b) => b.department_id === deptId && (!fyId || b.financial_year_id === fyId))
    : [];
  const lineByCat = new Map(deptLines.map((l) => [l.budget_category_id, l]));

  const list = store.data.budget_categories.map((c) => {
    const line = lineByCat.get(c.id);
    const catSubcats = subcats
      .filter((s) => s.budget_category_id === c.id && (!deptId || s.department_id === deptId || (!s.department_id && deptId === 'b5643609-22d9-4b21-9ce0-2f6eb5b9d04e')))
      .map((s) => {
        const alloc = Number(s.allocated_amount) || 0;
        const appr = Number(s.approved_amount) || 0;
        const pend = Number(s.pending_amount) || 0;
        return {
          ...s,
          allocated_amount: alloc,
          approved_amount: appr,
          pending_amount: pend,
          available_amount: alloc - appr - pend,
        };
      })
      .sort(sortBySlNo);

    const alloc = line ? Number(line.allocated_amount) || 0 : 0;
    const appr = line ? Number(line.approved_amount) || 0 : 0;
    const pend = line ? Number(line.pending_amount) || 0 : 0;

    return {
      ...c,
      budget_type_name: c.budget_type_id ? (typeMap.get(c.budget_type_id) || '') : '',
      has_allocation: Boolean(line && alloc > 0),
      allocated_amount: alloc,
      approved_amount: appr,
      pending_amount: pend,
      available_amount: alloc - appr - pend,
      subcategories: catSubcats,
    };
  });
  res.json(list);
});

/**
 * GET /api/budgets/availability
 * Authoritative live budget balance check for NFA creation & validation.
 * Resolves: Authenticated User -> Authorized Department ID -> Financial Year -> Budget Category -> Subcategory -> Financial Balance.
 */
budgetsRouter.get('/availability', (req: AuthedRequest, res) => {
  const isSenior = ['super_admin', 'director', 'finance', 'finance_head', 'dean', 'associate_dean', 'deans_office'].includes(req.user!.role);
  const requestedDeptParam = req.query.department_id ? String(req.query.department_id).trim() : '';
  const userCentres = req.user!.authorized_centre_ids || [];

  // Resolve department by stable ID or code
  let dept = requestedDeptParam
    ? store.data.departments.find((d) => d.id === requestedDeptParam || d.code.toLowerCase() === requestedDeptParam.toLowerCase())
    : undefined;

  // Never trust frontend department_id for non-senior users
  if (!isSenior) {
    const resolvedId = dept ? dept.id : (requestedDeptParam || req.user!.department_id || '');
    const isAuthorized = Boolean(resolvedId && (req.user!.department_id === resolvedId || userCentres.includes(resolvedId)));
    if (!isAuthorized) {
      return res.status(403).json({ error: 'Forbidden: You are not authorized to access budget availability for this department or centre' });
    }
    if (!dept && resolvedId) {
      dept = store.data.departments.find((d) => d.id === resolvedId);
    }
  }

  const deptId = dept ? dept.id : requestedDeptParam;
  if (!deptId) {
    return res.status(400).json({ error: 'department_id is required' });
  }

  // School of Architecture isolation check
  if (dept && dept.school === 'SoA' && req.user!.role !== 'super_admin') {
    return res.status(403).json({ error: 'Forbidden: You do not have access to School of Architecture financial budgets' });
  }

  let fyId = String(req.query.financial_year_id || req.query.fy || store.data.financial_years.find((f) => f.is_active)?.id || '');
  const fyObj = store.data.financial_years.find((f) => f.id === fyId || f.label === fyId);
  if (fyObj) fyId = fyObj.id;

  const catId = req.query.budget_category_id ? String(req.query.budget_category_id).trim() : '';
  const subcatId = req.query.budget_subcategory_id ? String(req.query.budget_subcategory_id).trim() : '';

  if (!catId) {
    return res.status(400).json({ error: 'budget_category_id is required' });
  }

  const cat = store.data.budget_categories.find((c) => c.id === catId);
  const budgetType = cat?.budget_type_id
    ? (store.data.budget_types || []).find((t) => t.id === cat.budget_type_id)
    : undefined;

  const line = store.data.department_budgets.find(
    (b) => b.department_id === deptId && b.financial_year_id === fyId && b.budget_category_id === catId
  );

  const deptSubcats = (store.data.budget_subcategories || [])
    .filter((s) => s.budget_category_id === catId && (s.department_id === deptId || (!s.department_id && deptId === 'b5643609-22d9-4b21-9ce0-2f6eb5b9d04e')))
    .sort(sortBySlNo);

  const parentAllocated = line ? Number(line.allocated_amount) || 0 : 0;
  const parentApproved = line ? Number(line.approved_amount) || 0 : 0;
  const parentPending = line ? Number(line.pending_amount) || 0 : 0;
  const parentAvailable = parentAllocated - parentApproved - parentPending;

  if (subcatId && subcatId !== '__direct__') {
    const sub = deptSubcats.find((s) => s.id === subcatId);
    if (!sub) {
      return res.status(404).json({ error: 'Selected budget line item / subcategory was not found for this department and category' });
    }
    const alloc = Number(sub.allocated_amount) || 0;
    const appr = Number(sub.approved_amount) || 0;
    const pend = Number(sub.pending_amount) || 0;
    const avail = alloc - appr - pend;
    const configured = alloc > 0;
    const status = !configured ? 'not_configured' : avail <= 0 ? 'fully_utilized' : 'available';

    return res.json({
      level: 'subcategory',
      configured,
      status,
      department_id: deptId,
      department_code: dept?.code || '',
      department_name: dept?.name || '',
      financial_year_id: fyId,
      financial_year_label: fyObj?.label || '',
      budget_type_id: budgetType?.id || null,
      budget_type_name: budgetType?.name || '',
      budget_category_id: catId,
      category_name: cat?.name || '',
      budget_subcategory_id: sub.id,
      subcategory_name: sub.name,
      allocated_amount: alloc,
      approved_amount: appr,
      pending_amount: pend,
      reserved_amount: pend,
      available_amount: avail,
      has_subcategories: deptSubcats.length > 0,
      subcategory_count: deptSubcats.length,
      parent_category: {
        configured: Boolean(line && parentAllocated > 0),
        allocated_amount: parentAllocated,
        approved_amount: parentApproved,
        pending_amount: parentPending,
        available_amount: parentAvailable,
      },
    });
  }

  const configured = Boolean(line && parentAllocated > 0);
  const status = !configured ? 'not_configured' : parentAvailable <= 0 ? 'fully_utilized' : 'available';

  return res.json({
    level: 'category',
    configured,
    status,
    department_id: deptId,
    department_code: dept?.code || '',
    department_name: dept?.name || '',
    financial_year_id: fyId,
    financial_year_label: fyObj?.label || '',
    budget_type_id: budgetType?.id || null,
    budget_type_name: budgetType?.name || '',
    budget_category_id: catId,
    category_name: cat?.name || '',
    budget_subcategory_id: null,
    subcategory_name: null,
    allocated_amount: parentAllocated,
    approved_amount: parentApproved,
    pending_amount: parentPending,
    reserved_amount: parentPending,
    available_amount: parentAvailable,
    has_subcategories: deptSubcats.length > 0,
    subcategory_count: deptSubcats.length,
  });
});

/** GET /api/budgets/subcategories?category=&department_id= */
budgetsRouter.get('/subcategories', (req: AuthedRequest, res) => {
  const isSenior = ['super_admin', 'director', 'finance', 'finance_head', 'dean', 'associate_dean', 'deans_office'].includes(req.user!.role);
  const targetDept = req.query.department_id ? String(req.query.department_id) : undefined;
  const userCentres = req.user!.authorized_centre_ids || [];
  const isAuthorized = targetDept ? (req.user!.department_id === targetDept || userCentres.includes(targetDept)) : true;
  if (!isSenior && targetDept && !isAuthorized) {
    return res.status(403).json({ error: 'Forbidden: You do not have permission to view subcategories for this organizational unit' });
  }

  let list = store.data.budget_subcategories || [];
  if (req.query.category) list = list.filter((s) => s.budget_category_id === req.query.category);
  if (req.query.department_id) list = list.filter((s) => s.department_id === req.query.department_id || !s.department_id);
  list = [...list].sort(sortBySlNo);
  res.json(list);
});

/** GET /api/budgets/template — Admin-only: download clean budget template Excel */
budgetsRouter.get('/template', requireRole('super_admin'), async (_req, res) => {
  try {
    await generateBlankBudgetTemplateExcel(res);
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to generate budget template' });
  }
});

/**
 * POST /api/budgets/master-excel/preview — Step 1: Upload & analyze workbook, return detailed preview.
 * Nothing is committed to the database until user reviews and clicks Confirm.
 */
budgetsRouter.post('/master-excel/preview', requireRole('super_admin', 'finance'), upload.single('file'), async (req: AuthedRequest, res) => {
  if (!req.file) return res.status(400).json({ error: 'Excel file (.xlsx) is required' });
  const deptId = req.body.department_id ? String(req.body.department_id) : undefined;
  const fyId = req.body.financial_year_id ? String(req.body.financial_year_id) : undefined;

  try {
    const preview = await analyzeMasterBudgetWorkbook(req.file.buffer, req.file.originalname, store.data, {
      department_id: deptId,
      financial_year_id: fyId,
    });
    res.json(preview);
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Failed to analyze budget workbook' });
  }
});

/**
 * POST /api/budgets/master-excel/confirm — Step 2: User confirms import with chosen mode (replace | merge).
 * Safely applies the budget allocations without ever deleting existing NFAs or approval records.
 */
budgetsRouter.post('/master-excel/confirm', requireRole('super_admin', 'finance'), async (req: AuthedRequest, res) => {
  const { preview_id, mode = 'replace', department_id, financial_year_id } = req.body || {};
  if (!preview_id) return res.status(400).json({ error: 'preview_id is required' });

  const activeFy = store.data.financial_years.find((f) => f.id === financial_year_id) || store.data.financial_years.find((f) => f.is_active) || store.data.financial_years[0];
  const targetDeptId = department_id || store.data.departments[0]?.id || 'CSE';

  try {
    const result = await store.transact(async (db) => {
      return applyMasterBudgetImport(
        preview_id,
        {
          mode: mode === 'merge' ? 'merge' : 'replace',
          department_id: targetDeptId,
          financial_year_id: activeFy.id,
          user_id: req.user!.id,
          role: req.user!.role,
        },
        db
      );
    });
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Failed to apply budget import' });
  }
});

/**
 * POST /api/budgets/upload-master-excel — Admin-only: direct upload fallback
 */
budgetsRouter.post('/upload-master-excel', requireRole('super_admin'), upload.single('file'), async (req: AuthedRequest, res) => {
  if (!req.file) return res.status(400).json({ error: 'Excel file (.xlsx) is required' });
  const mode = req.body.mode === 'merge' ? 'merge' : 'replace';
  const fyId = String(req.body.financial_year_id || store.data.financial_years.find((f) => f.is_active)?.id || store.data.financial_years[0]?.id);
  const deptId = String(req.body.department_id || store.data.departments[0]?.id || '');

  try {
    let resultSummary: any;
    await store.transact(async (db) => {
      const preview = await analyzeMasterBudgetWorkbook(req.file!.buffer, req.file!.originalname, db, {
        department_id: deptId,
        financial_year_id: fyId,
      });
      resultSummary = await applyMasterBudgetImport(
        preview.preview_id,
        {
          mode,
          department_id: preview.detected_department?.id || deptId || db.departments[0]?.id,
          financial_year_id: preview.detected_financial_year?.id || fyId,
          user_id: req.user!.id,
          role: req.user!.role,
        },
        db
      );
    });
    res.json({ success: true, ...resultSummary });
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Failed to parse and load budget workbook' });
  }
});

/**
 * GET /api/budgets/rollover-preview — Simulate & preview next financial year budget allocation
 */
budgetsRouter.get('/rollover-preview', (req: AuthedRequest, res) => {
  const sourceFyId = String(req.query.source_fy || store.data.financial_years.find((f) => f.is_active)?.id || store.data.financial_years[0]?.id);
  const sourceFy = store.data.financial_years.find((f) => f.id === sourceFyId);
  if (!sourceFy) return res.status(404).json({ error: 'Source financial year not found' });

  const percentage = Number(req.query.percentage ?? 8);
  const carryForward = req.query.carry_forward === 'true';
  const targetLabel = String(req.query.target_label || getNextFinancialYearLabel(sourceFy.label));

  const lines = store.data.department_budgets.filter((b) => b.financial_year_id === sourceFy.id);
  
  let currentTotalAllocated = 0;
  let currentTotalApproved = 0;
  let currentTotalPending = 0;
  let currentTotalUnspent = 0;
  let projectedTotalAllocated = 0;

  const departmentBreakdown = store.data.departments.map((dept) => {
    const deptLines = lines.filter((b) => b.department_id === dept.id);
    const categoryRows = deptLines.map((line) => {
      const cat = store.data.budget_categories.find((c) => c.id === line.budget_category_id);
      const unspent = Math.max(0, line.allocated_amount - line.approved_amount);
      const growthComponent = Math.round(line.allocated_amount * (percentage / 100));
      const carryComponent = carryForward ? unspent : 0;
      const projectedAllocated = line.allocated_amount + growthComponent + carryComponent;

      currentTotalAllocated += line.allocated_amount;
      currentTotalApproved += line.approved_amount;
      currentTotalPending += line.pending_amount;
      currentTotalUnspent += unspent;
      projectedTotalAllocated += projectedAllocated;

      return {
        category_id: line.budget_category_id,
        category_name: cat?.name || 'Uncategorized',
        current_allocated: line.allocated_amount,
        current_approved: line.approved_amount,
        current_pending: line.pending_amount,
        current_unspent: unspent,
        growth_amount: growthComponent,
        carry_amount: carryComponent,
        projected_allocated: projectedAllocated,
        projected_diff: projectedAllocated - line.allocated_amount,
      };
    });

    const deptCurrentAlloc = categoryRows.reduce((s, r) => s + r.current_allocated, 0);
    const deptProjectedAlloc = categoryRows.reduce((s, r) => s + r.projected_allocated, 0);

    return {
      department_id: dept.id,
      department_name: dept.name,
      department_code: dept.code,
      current_allocated: deptCurrentAlloc,
      projected_allocated: deptProjectedAlloc,
      difference: deptProjectedAlloc - deptCurrentAlloc,
      categories: categoryRows,
    };
  });

  res.json({
    source_fy: sourceFy,
    target_label: targetLabel,
    percentage,
    carry_forward: carryForward,
    totals: {
      current_allocated: currentTotalAllocated,
      current_approved: currentTotalApproved,
      current_pending: currentTotalPending,
      current_unspent: currentTotalUnspent,
      projected_allocated: projectedTotalAllocated,
      projected_growth: projectedTotalAllocated - currentTotalAllocated,
      growth_pct: currentTotalAllocated > 0 ? Math.round(((projectedTotalAllocated - currentTotalAllocated) / currentTotalAllocated) * 100) : percentage,
    },
    departments: departmentBreakdown,
  });
});

/**
 * POST /api/budgets/rollover — Execute annual budget transition to next financial year
 */
budgetsRouter.post('/rollover', requireRole('director', 'finance', 'super_admin'), async (req: AuthedRequest, res) => {
  const { source_fy_id, target_label, percentage = 8, carry_forward = false, set_active = true } = req.body || {};
  const pct = Number(percentage) || 0;
  const carry = Boolean(carry_forward);

  const result = await store.transact((db) => {
    const sourceFy = db.financial_years.find((f) => f.id === source_fy_id) || db.financial_years.find((f) => f.is_active) || db.financial_years[0];
    if (!sourceFy) return { error: 404 as const, msg: 'Source financial year not found' };

    const label = target_label || getNextFinancialYearLabel(sourceFy.label);

    let targetFy = db.financial_years.find((f) => f.label.toLowerCase() === label.toLowerCase());
    if (!targetFy) {
      targetFy = {
        id: uuid(),
        label,
        is_active: false,
      };
      db.financial_years.push(targetFy);
    }

    if (set_active) {
      db.financial_years.forEach((f) => {
        f.is_active = f.id === targetFy!.id;
      });
    }

    const sourceLines = db.department_budgets.filter((b) => b.financial_year_id === sourceFy.id);
    let createdCount = 0;
    let updatedCount = 0;
    let totalNewAllocated = 0;

    sourceLines.forEach((sLine) => {
      const unspent = Math.max(0, sLine.allocated_amount - sLine.approved_amount);
      const growth = Math.round(sLine.allocated_amount * (pct / 100));
      const carryAmount = carry ? unspent : 0;
      const newAllocated = sLine.allocated_amount + growth + carryAmount;
      totalNewAllocated += newAllocated;

      const existing = db.department_budgets.find(
        (b) => b.department_id === sLine.department_id && b.financial_year_id === targetFy!.id && b.budget_category_id === sLine.budget_category_id
      );

      if (existing) {
        existing.allocated_amount = newAllocated;
        existing.approved_amount = 0;
        existing.pending_amount = 0;
        existing.revised_amount = 0;
        updatedCount++;
      } else {
        db.department_budgets.push({
          id: uuid(),
          department_id: sLine.department_id,
          financial_year_id: targetFy!.id,
          budget_category_id: sLine.budget_category_id,
          allocated_amount: newAllocated,
          approved_amount: 0,
          pending_amount: 0,
          revised_amount: 0,
        });
        createdCount++;
      }
    });

    if (db.budget_subcategories) {
      db.budget_subcategories.forEach((sub) => {
        const growth = Math.round(sub.allocated_amount * (pct / 100));
        sub.allocated_amount += growth;
        sub.approved_amount = 0;
        sub.pending_amount = 0;
      });
    }

    db.audit_logs.push({
      id: uuid(),
      entity_type: 'department_budget',
      entity_id: targetFy.id,
      department_id: 'ALL',
      old_amount: null,
      new_amount: totalNewAllocated,
      difference: totalNewAllocated,
      changed_by: req.user!.id,
      role: req.user!.role,
      reason: `Annual Institutional Budget Rollover: Transitioned to Academic/Financial Year ${targetFy.label} with ${pct}% increment${carry ? ' + unspent balance carried forward' : ''}.`,
      source: 'portal',
      approval_status: 'approved',
      created_at: new Date().toISOString(),
    });

    return {
      success: true,
      target_fy: targetFy,
      created_count: createdCount,
      updated_count: updatedCount,
      total_allocated: totalNewAllocated,
    };
  });

  if ('error' in result) return res.status(result.error).json({ error: result.msg });
  res.json(result);
});

/**
 * POST /api/budgets/switch-active-fy — Switch active financial year across portal
 */
budgetsRouter.post('/switch-active-fy', requireRole('director', 'finance', 'super_admin'), async (req: AuthedRequest, res) => {
  const { financial_year_id } = req.body || {};
  if (!financial_year_id) return res.status(400).json({ error: 'financial_year_id is required' });

  const result = await store.transact((db) => {
    const fy = db.financial_years.find((f) => f.id === financial_year_id);
    if (!fy) return { error: 404 as const, msg: 'Financial year not found' };
    db.financial_years.forEach((f) => {
      f.is_active = f.id === fy.id;
    });
    return { active_fy: fy };
  });

  if ('error' in result) return res.status(result.error).json({ error: result.msg });
  res.json(result);
});

/** GET /api/budgets/export/all — Admin-only: Export all departments master budget in original multi-sheet format */
budgetsRouter.get('/export/all', requireRole('super_admin'), async (req, res) => {
  const fy = String(req.query.fy || store.data.financial_years.find((f) => f.is_active)?.id);
  try {
    await exportMasterBudgetExcel(res, store.data, undefined, fy);
  } catch (error: any) {
    try {
      await exportBudgetReportExcel(res, store.data, undefined, fy);
    } catch (err: any) {
      res.status(400).json({ error: error.message || 'Failed to export master budget report' });
    }
  }
});

/** GET /api/budgets/export/:department?fy=... — Admin-only: Excel export in original multi-sheet format */
budgetsRouter.get('/export/:department', requireRole('super_admin'), async (req, res) => {
  const fy = String(req.query.fy || store.data.financial_years.find((f) => f.is_active)?.id);
  try {
    await exportMasterBudgetExcel(res, store.data, req.params.department, fy);
  } catch (error: any) {
    try {
      await exportBudgetReportExcel(res, store.data, req.params.department, fy);
    } catch (err: any) {
      res.status(400).json({ error: error.message || 'Failed to export budget workbook' });
    }
  }
});

/**
 * PUT /api/budgets/subcategory/:id — Admin-only: adjust subcategory allocation or name.
 * Requirement #10: Updates subcategory, parent category totals, records version history and audit log.
 */
budgetsRouter.put('/subcategory/:id', requireRole('super_admin'), async (req: AuthedRequest, res) => {
  const { allocated_amount, name } = req.body || {};
  const updated = await store.transact((db) => {
    if (!db.budget_subcategories) db.budget_subcategories = [];
    const sub = db.budget_subcategories.find((s) => s.id === req.params.id);
    if (!sub) throw new Error('not_found');

    const oldAlloc = sub.allocated_amount;
    const oldName = sub.name;

    if (typeof allocated_amount === 'number' && allocated_amount >= 0) sub.allocated_amount = allocated_amount;
    if (name && typeof name === 'string') sub.name = name.trim();

    // Recalculate parent category's allocated amount as sum of all subcategories FOR THIS DEPARTMENT
    const cat = db.budget_categories.find((c) => c.id === sub.budget_category_id);
    if (cat) {
      const sisterSubcats = db.budget_subcategories.filter((s) => s.budget_category_id === cat.id && (s.department_id === sub.department_id || !s.department_id));
      const newCatTotal = sisterSubcats.reduce((sum, s) => sum + (s.allocated_amount || 0), 0);
      const budgetLines = db.department_budgets.filter((b) => b.budget_category_id === cat.id && b.department_id === sub.department_id);
      budgetLines.forEach((b) => {
        b.allocated_amount = newCatTotal;
      });
    }

    // Version history
    db.budget_changes.push({
      id: uuid(),
      version: db.budget_changes.length + 1,
      financial_year_id: store.data.financial_years.find((f) => f.is_active)?.id || '',
      department_id: sub.department_id || 'CSE',
      project_id: null,
      changed_by: req.user!.id,
      action: 'Subcategory budget edited',
      previous_value: `₹${oldAlloc.toLocaleString('en-IN')}`,
      new_value: `₹${sub.allocated_amount.toLocaleString('en-IN')}`,
      description: `Updated '${sub.name}' allocation from ₹${oldAlloc.toLocaleString('en-IN')} to ₹${sub.allocated_amount.toLocaleString('en-IN')}`,
      approval_status: 'approved',
      created_at: new Date().toISOString(),
    });

    // Audit log
    db.audit_logs.push({
      id: uuid(),
      entity_type: 'department_budget',
      entity_id: sub.id,
      department_id: sub.department_id || 'CSE',
      old_amount: oldAlloc,
      new_amount: sub.allocated_amount,
      difference: sub.allocated_amount - oldAlloc,
      changed_by: req.user!.id,
      role: req.user!.role,
      reason: `Subcategory '${sub.name}' allocation changed from ₹${oldAlloc.toLocaleString('en-IN')} to ₹${sub.allocated_amount.toLocaleString('en-IN')}`,
      source: 'portal',
      approval_status: 'approved',
      created_at: new Date().toISOString(),
    });

    return sub;
  }).catch((e) => (e.message === 'not_found' ? null : Promise.reject(e)));

  if (!updated) return res.status(404).json({ error: 'Subcategory not found' });
  res.json(updated);
});

/**
 * GET /api/budgets/school/overview?fy=<financial_year_id>
 * School-wide aggregated budget overview: Total Allocated, Total Approved, Total Pending, Total Remaining
 * and all-department summary table for authorized senior officials (Director, Dean, Associate Dean, Finance, Super Admin).
 */
budgetsRouter.get('/school/overview', (req: AuthedRequest, res) => {
  const isSenior = ['super_admin', 'director', 'finance', 'finance_head', 'dean', 'associate_dean', 'deans_office'].includes(req.user!.role);
  if (!isSenior) {
    return res.status(403).json({ error: 'Forbidden: School-wide budget overview is restricted to senior institutional officials' });
  }

  let fyId = String(req.query.fy || store.data.financial_years.find((f) => f.is_active)?.id);
  const fyObj = store.data.financial_years.find((f) => f.id === fyId || f.label === fyId);
  if (fyObj) fyId = fyObj.id;

  const scope = String(req.query.scope || 'soet').toLowerCase();
  const allLines = store.data.department_budgets.filter((b) => b.financial_year_id === fyId);
  const catMap = new Map(store.data.budget_categories.map((c) => [c.id, c.name]));

  // Find school object if scope matches a school
  const matchedSchool = (store.data.schools || []).find(
    (s) => s.code.toLowerCase() === scope || s.id.toLowerCase() === scope
  );

  let validDepartments = store.data.departments.filter((d) => d.is_active);
  let scopeTitle = 'School of Engineering and Technology';
  let scopeCode = 'SoET';

  if (scope === 'campus') {
    scopeTitle = 'Campus Overview — Consolidated Budget';
    scopeCode = 'CAMPUS';
    // All active departments and centres
  } else if (scope === 'coe') {
    scopeTitle = 'Centres / Offices of Excellence';
    scopeCode = 'COE';
    validDepartments = validDepartments.filter((d) => d.category === 'coe' || d.code.startsWith('COE-'));
  } else if (matchedSchool) {
    scopeTitle = matchedSchool.name;
    scopeCode = matchedSchool.code;
    validDepartments = validDepartments.filter(
      (d) => d.school_id === matchedSchool.id || (!d.school_id && matchedSchool.code === 'SOET' && d.category === 'academic')
    );
  } else {
    // Default to SoET
    const soet = (store.data.schools || []).find((s) => s.code === 'SOET');
    validDepartments = validDepartments.filter(
      (d) => (soet && d.school_id === soet.id) || (!d.school_id && d.category === 'academic')
    );
  }

  // Pre-index budget lines by department_id for O(1) retrieval
  const linesByDept = new Map<string, typeof allLines>();
  for (const l of allLines) {
    let arr = linesByDept.get(l.department_id);
    if (!arr) {
      arr = [];
      linesByDept.set(l.department_id, arr);
    }
    arr.push(l);
  }

  // Pre-index budget subcategories by department_id and budget_category_id for O(1) retrieval
  const subcatsByDeptCat = new Map<string, any[]>();
  for (const s of (store.data.budget_subcategories || [])) {
    const key = `${s.department_id || ''}:${s.budget_category_id}`;
    let arr = subcatsByDeptCat.get(key);
    if (!arr) {
      arr = [];
      subcatsByDeptCat.set(key, arr);
    }
    arr.push(s);
  }

  const deptSummaries = validDepartments.map((dept) => {
    const deptLines = linesByDept.get(dept.id) || [];
    const allocated = deptLines.reduce((sum, l) => sum + (Number(l.allocated_amount) || 0), 0);
    const approved = deptLines.reduce((sum, l) => sum + (Number(l.approved_amount) || 0), 0);
    const pending = deptLines.reduce((sum, l) => sum + (Number(l.pending_amount) || 0), 0);
    const remaining = allocated - approved - pending;
    const utilizationPct = allocated > 0 ? Math.round((approved / allocated) * 10000) / 100 : (approved > 0 ? 100 : 0);

    const categories = deptLines.map((l) => {
      const key = `${dept.id}:${l.budget_category_id}`;
      const subcats = (subcatsByDeptCat.get(key) || []).map((s) => ({
        id: s.id,
        sl_no: s.sl_no,
        name: s.name,
        allocated_amount: Number(s.allocated_amount) || 0,
        approved_amount: Number(s.approved_amount) || 0,
        pending_amount: Number(s.pending_amount) || 0,
        remaining_amount: (Number(s.allocated_amount) || 0) - (Number(s.approved_amount) || 0) - (Number(s.pending_amount) || 0),
      }));
      return {
        category_id: l.budget_category_id,
        category_name: catMap.get(l.budget_category_id) || 'Category',
        allocated_amount: Number(l.allocated_amount) || 0,
        approved_amount: Number(l.approved_amount) || 0,
        pending_amount: Number(l.pending_amount) || 0,
        remaining_amount: (Number(l.allocated_amount) || 0) - (Number(l.approved_amount) || 0) - (Number(l.pending_amount) || 0),
        subcategories: subcats,
      };
    });

    return {
      department_id: dept.id,
      department_name: dept.name,
      department_code: dept.code,
      allocated_amount: allocated,
      approved_amount: approved,
      pending_amount: pending,
      reserved_amount: pending,
      remaining_amount: remaining,
      available_amount: remaining,
      utilization_pct: utilizationPct,
      is_deficit: remaining < 0,
      deficit_amount: remaining < 0 ? Math.abs(remaining) : 0,
      has_budget: deptLines.length > 0,
      categories,
    };
  });

  const totalAllocated = deptSummaries.reduce((sum, d) => sum + d.allocated_amount, 0);
  const totalApproved = deptSummaries.reduce((sum, d) => sum + d.approved_amount, 0);
  const totalPending = deptSummaries.reduce((sum, d) => sum + d.pending_amount, 0);
  const totalRemaining = totalAllocated - totalApproved - totalPending;
  const totalUtilPct = totalAllocated > 0 ? Math.round((totalApproved / totalAllocated) * 10000) / 100 : (totalApproved > 0 ? 100 : 0);

  res.json({
    financial_year: fyObj || { id: fyId, label: 'Current' },
    school: scopeTitle,
    school_code: scopeCode,
    scope,
    empty: deptSummaries.length === 0 || totalAllocated === 0,
    message: deptSummaries.length === 0 || totalAllocated === 0 ? 'No budget data configured for the selected school and year.' : null,
    totals: {
      allocated_amount: totalAllocated,
      approved_amount: totalApproved,
      pending_amount: totalPending,
      reserved_amount: totalPending,
      remaining_amount: totalRemaining,
      available_amount: totalRemaining,
      utilization_pct: totalUtilPct,
      is_deficit: totalRemaining < 0,
      deficit_amount: totalRemaining < 0 ? Math.abs(totalRemaining) : 0,
    },
    departments: deptSummaries,
  });
});

/**
 * GET /api/budgets/:department/summary?fy=<financial_year_id>
 * Master department budget view: allocated / approved / reserved / financial_remaining / available per category and subcategory.
 */
budgetsRouter.get('/:department/summary', (req: AuthedRequest, res) => {
  const deptParam = req.params.department;
  const dept = store.data.departments.find((d) => d.id === deptParam || d.code.toLowerCase() === deptParam.toLowerCase());
  const deptId = dept ? dept.id : deptParam;

  const isSenior = ['super_admin', 'director', 'finance', 'finance_head', 'dean', 'associate_dean', 'deans_office'].includes(req.user!.role);
  const userCentres = req.user!.authorized_centre_ids || [];
  const isAuthorized = req.user!.department_id === deptId || userCentres.includes(deptId);
  if (!isSenior && !isAuthorized) {
    return res.status(403).json({ error: 'Forbidden: You do not have permission to view budget data for this organizational unit' });
  }

  // School of Architecture isolation check (Requirement #12)
  if (dept && dept.school === 'SoA' && req.user!.role !== 'super_admin') {
    return res.status(403).json({ error: 'Forbidden: You do not have access to School of Architecture financial budgets' });
  }

  let fyId = String(req.query.fy || store.data.financial_years.find((f) => f.is_active)?.id);
  const fyObj = store.data.financial_years.find((f) => f.id === fyId || f.label === fyId);
  if (fyObj) fyId = fyObj.id;

  const lines = store.data.department_budgets.filter((b) => b.department_id === deptId && b.financial_year_id === fyId);
  const allSubcats = store.data.budget_subcategories || [];

  const out = lines.map((line) => {
    const cat = store.data.budget_categories.find((c) => c.id === line.budget_category_id);
    const lineAlloc = Number(line.allocated_amount) || 0;
    const lineAppr = Number(line.approved_amount) || 0;
    const linePend = Number(line.pending_amount) || 0;
    const avail = lineAlloc - lineAppr - linePend;
    const finRemaining = lineAlloc - lineAppr;
    const utilPct = lineAlloc > 0 ? Math.round((lineAppr / lineAlloc) * 10000) / 100 : (lineAppr > 0 ? 100 : 0);
    const isLineDeficit = avail < 0;

    const subcats = allSubcats
      .filter((s) => s.budget_category_id === line.budget_category_id && (s.department_id === deptId || (!s.department_id && deptId === 'b5643609-22d9-4b21-9ce0-2f6eb5b9d04e')))
      .map((s) => {
        const subAlloc = Number(s.allocated_amount) || 0;
        const subAppr = Number(s.approved_amount) || 0;
        const subPend = Number(s.pending_amount) || 0;
        const subAvail = subAlloc - subAppr - subPend;
        const subFinRem = subAlloc - subAppr;
        const subUtil = subAlloc > 0 ? Math.round((subAppr / subAlloc) * 10000) / 100 : (subAppr > 0 ? 100 : 0);
        const isSubDeficit = subAvail < 0;
        return {
          ...s,
          allocated_amount: subAlloc,
          approved_amount: subAppr,
          pending_amount: subPend,
          reserved_amount: subPend,
          financial_remaining: subFinRem,
          available_amount: subAvail,
          utilization_pct: subUtil,
          is_deficit: isSubDeficit,
          deficit_amount: isSubDeficit ? Math.abs(subAvail) : 0,
          status: isSubDeficit ? 'exceeded' : subUtil >= 100 ? 'exceeded' : subUtil >= 80 ? 'warning' : 'healthy',
        };
      })
      .sort(sortBySlNo);

    return {
      ...line,
      allocated_amount: lineAlloc,
      approved_amount: lineAppr,
      pending_amount: linePend,
      category_name: cat ? cat.name : 'General Category',
      reserved_amount: linePend,
      financial_remaining: finRemaining,
      available_amount: avail,
      utilization_pct: utilPct,
      is_deficit: isLineDeficit,
      deficit_amount: isLineDeficit ? Math.abs(avail) : 0,
      status: isLineDeficit ? 'exceeded' : utilPct >= 100 ? 'exceeded' : utilPct >= 80 ? 'warning' : 'healthy',
      subcategories: subcats,
    };
  });

  const totals = out.reduce(
    (acc, l) => ({
      allocated_amount: acc.allocated_amount + l.allocated_amount,
      approved_amount: acc.approved_amount + l.approved_amount,
      pending_amount: acc.pending_amount + l.pending_amount,
      reserved_amount: acc.reserved_amount + l.pending_amount,
      financial_remaining: acc.financial_remaining + l.financial_remaining,
      available_amount: acc.available_amount + l.available_amount,
    }),
    { allocated_amount: 0, approved_amount: 0, pending_amount: 0, reserved_amount: 0, financial_remaining: 0, available_amount: 0 }
  );

  const totalAlloc = totals.allocated_amount;
  const totalUtilPct = totalAlloc > 0 ? Math.round((totals.approved_amount / totalAlloc) * 10000) / 100 : (totals.approved_amount > 0 ? 100 : 0);
  const totalAvail = totals.allocated_amount - totals.approved_amount - totals.pending_amount;
  const totalFinRem = totals.allocated_amount - totals.approved_amount;

  res.json({
    lines: out,
    totals: {
      ...totals,
      financial_remaining: totalFinRem,
      available_amount: totalAvail,
      is_deficit: totalAvail < 0,
      deficit_amount: totalAvail < 0 ? Math.abs(totalAvail) : 0,
      utilization_pct: totalUtilPct,
    },
  });
});

/** GET /api/budgets/:department - raw budget lines (all financial years) */
budgetsRouter.get('/:department', (req: AuthedRequest, res) => {
  const deptParam = req.params.department;
  const dept = store.data.departments.find((d) => d.id === deptParam || d.code.toLowerCase() === deptParam.toLowerCase());
  const deptId = dept ? dept.id : deptParam;

  const isSenior = ['super_admin', 'director', 'finance', 'finance_head', 'dean', 'associate_dean', 'deans_office'].includes(req.user!.role);
  const userCentres = req.user!.authorized_centre_ids || [];
  const isAuthorized = req.user!.department_id === deptId || userCentres.includes(deptId);
  if (!isSenior && !isAuthorized) {
    return res.status(403).json({ error: 'Forbidden: You do not have permission to view budget data for this organizational unit' });
  }

  // School of Architecture isolation check (Requirement #12)
  if (dept && dept.school === 'SoA' && req.user!.role !== 'super_admin') {
    return res.status(403).json({ error: 'Forbidden: You do not have access to School of Architecture financial budgets' });
  }

  res.json(store.data.department_budgets.filter((b) => b.department_id === deptId));
});

/**
 * PUT /api/budgets/:id — Super Admin only: adjust a category budget line
 * Requirement #10: Updates database record, logs version history, preserves cell mapping.
 */
budgetsRouter.put('/:id', requireRole('super_admin'), async (req: AuthedRequest, res) => {
  const { allocated_amount, category_name } = req.body || {};
  if (allocated_amount !== undefined && (typeof allocated_amount !== 'number' || allocated_amount < 0)) {
    return res.status(400).json({ error: 'allocated_amount must be a non-negative number' });
  }

  const updated = await store.transact((db) => {
    let line = db.department_budgets.find((b) => b.id === req.params.id);
    if (!line) {
      const cat = db.budget_categories.find((c) => c.id === req.params.id);
      if (cat) {
        if (category_name && typeof category_name === 'string') cat.name = category_name.trim();
        line = db.department_budgets.find((b) => b.budget_category_id === cat.id);
      }
    }
    if (!line) throw new Error('not_found');

    const oldAlloc = line.allocated_amount;
    if (allocated_amount !== undefined) line.allocated_amount = allocated_amount;
    if (category_name && typeof category_name === 'string') {
      const cat = db.budget_categories.find((c) => c.id === line.budget_category_id);
      if (cat) cat.name = category_name.trim();
    }

    // Version history
    db.budget_changes.push({
      id: uuid(),
      version: db.budget_changes.length + 1,
      financial_year_id: line.financial_year_id,
      department_id: line.department_id,
      project_id: null,
      changed_by: req.user!.id,
      action: 'Category budget line adjusted',
      previous_value: `₹${oldAlloc.toLocaleString('en-IN')}`,
      new_value: `₹${line.allocated_amount.toLocaleString('en-IN')}`,
      description: `Adjusted category allocation from ₹${oldAlloc.toLocaleString('en-IN')} to ₹${line.allocated_amount.toLocaleString('en-IN')}`,
      approval_status: 'approved',
      created_at: new Date().toISOString(),
    });

    // Audit log
    db.audit_logs.push({
      id: uuid(),
      entity_type: 'department_budget',
      entity_id: line.id,
      department_id: line.department_id,
      old_amount: oldAlloc,
      new_amount: line.allocated_amount,
      difference: line.allocated_amount - oldAlloc,
      changed_by: req.user!.id,
      role: req.user!.role,
      reason: `Adjusted category allocation from ₹${oldAlloc.toLocaleString('en-IN')} to ₹${line.allocated_amount.toLocaleString('en-IN')}`,
      source: 'portal',
      approval_status: 'approved',
      created_at: new Date().toISOString(),
    });

    return line;
  }).catch((e) => (e.message === 'not_found' ? null : Promise.reject(e)));

  if (!updated) return res.status(404).json({ error: 'Budget line not found' });
  res.json(updated);
});
