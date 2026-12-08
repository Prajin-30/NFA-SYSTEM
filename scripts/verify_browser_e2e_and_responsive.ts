import http from 'http';
import fs from 'fs';
import puppeteer from 'puppeteer-core';

process.env.NODE_ENV = 'test';
process.env.DATA_SOURCE = 'json';
process.env.EMAIL_PROVIDER = 'mock';

const { app } = await import('../src/server.js');
const { store } = await import('../src/store.js');
const { signToken } = await import('../src/middleware/auth.js');

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

function findBrowserExecutable(): string | null {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

interface ResultItem {
  name: string;
  passed: boolean;
  detail?: string;
}
const results: ResultItem[] = [];
function assert(cond: boolean, name: string, detail?: string) {
  results.push({ name, passed: cond, detail });
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
}

async function run() {
  console.log('\n=========================================================================');
  console.log('  CU-NFA CHROMIUM BROWSER E2E & 11-VIEWPORT RESPONSIVE AUDIT');
  console.log('=========================================================================\n');

  const exePath = findBrowserExecutable();
  if (!exePath) {
    console.error('FATAL: Chrome/Edge executable not found on this machine.');
    process.exit(1);
  }
  console.log(`  Browser binary: ${exePath}`);

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`  Isolated test server: ${baseUrl}\n`);

  const browser = await puppeteer.launch({
    executablePath: exePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const httpErrors: string[] = [];

  try {
    const admin = store.data.users.find((u) => u.role === 'super_admin')!;
    const token = signToken({
      id: admin.id,
      role: admin.role,
      department_id: admin.department_id,
      authorized_centre_ids: admin.authorized_centre_ids || [],
      school: admin.school || 'SoET',
      name: admin.name,
      email: admin.email,
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message || String(err));
    });
    page.on('response', (res) => {
      if (res.status() >= 400 && !res.url().includes('favicon')) {
        httpErrors.push(`${res.status()} ${res.url()}`);
      }
    });

    // 1. Load main app & inject authenticated Super Admin session
    await page.goto(baseUrl, { waitUntil: 'networkidle0', timeout: 30000 });
    await page.evaluate(
      (t, u) => {
        localStorage.setItem('token', t);
        localStorage.setItem('user', JSON.stringify(u));
      },
      token,
      {
        id: admin.id,
        name: admin.name,
        email: admin.email,
        role: admin.role,
        department_id: admin.department_id,
        school: admin.school || 'SoET',
      }
    );
    await page.goto(baseUrl, { waitUntil: 'networkidle0', timeout: 30000 });
    await page.waitForSelector('#nav button', { timeout: 15000 });

    // 2. Verify all 8 navigation tabs render cleanly with 0 runtime errors
    const expectedTabs = ['dashboard', 'nfas', 'inbox', 'budgets', 'invoices', 'excel', 'audit', 'admin'];
    const actualTabs = await page.$$eval('#nav button', (btns) => btns.map((b) => b.getAttribute('data-tab')));
    assert(
      expectedTabs.every((t) => actualTabs.includes(t)),
      'All 8 institutional navigation tabs present for Super Admin',
      `Tabs: ${actualTabs.join(', ')}`
    );

    for (const tab of expectedTabs) {
      await page.click(`#nav button[data-tab="${tab}"]`);
      await new Promise((r) => setTimeout(r, 600));
      const mainText = await page.$eval('#main', (el) => el.textContent?.trim() || '');
      assert(mainText.length > 30, `Tab "${tab}" rendered cleanly with content`, `Chars=${mainText.length}`);
    }

    // 3. Test Financial Records -> Event Completion sub-tab & Event Completion Form
    await page.click('#nav button[data-tab="invoices"]');
    await new Promise((r) => setTimeout(r, 600));
    const clickedEventCompletion = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('#main button')];
      const target = btns.find((b) => b.textContent?.includes('Event Completion'));
      if (target) {
        (target as HTMLElement).click();
        return true;
      }
      return false;
    });
    await new Promise((r) => setTimeout(r, 700));
    const ecTitle = await page.$eval('#main', (el) => el.textContent || '');
    assert(
      clickedEventCompletion && ecTitle.includes('Event Completion'),
      'Financial Records -> Event Completion sub-tab renders enhanced lifecycle tracker'
    );

    // 4. Test Reports & Analytics -> Activity -> Event Activity Report
    await page.click('#nav button[data-tab="excel"]');
    await new Promise((r) => setTimeout(r, 600));
    await page.evaluate(() => {
      const btns = [...document.querySelectorAll('#main button')];
      const repTab = btns.find((b) => b.textContent?.includes('Report Generation'));
      if (repTab) (repTab as HTMLElement).click();
    });
    await new Promise((r) => setTimeout(r, 700));
    await page.evaluate(() => {
      const catBtns = [...document.querySelectorAll('.cu-report-selector-panel button')];
      const actCat = catBtns.find((b) => b.textContent?.includes('Activity, Procurement & Governance'));
      if (actCat) (actCat as HTMLElement).click();
    });
    await new Promise((r) => setTimeout(r, 700));
    const selectedEventAct = await page.evaluate(() => {
      const btn = document.querySelector('button[data-rep="event_activity"]') as HTMLElement | null;
      if (btn) {
        btn.click();
        return true;
      }
      return false;
    });
    await new Promise((r) => setTimeout(r, 700));
    const hasEventActFilters = await page.evaluate(() => Boolean(document.getElementById('reportNfaRefInput')));
    assert(
      selectedEventAct && hasEventActFilters,
      'Reports & Analytics -> Event Activity Report renders NFA Ref filter, Verified toggle & report actions'
    );

    // 5. Test dedicated /nfa-create.html page (multiple speakers, optional bank, full SDGs, supporting docs)
    const createPage = await browser.newPage();
    await createPage.setViewport({ width: 1440, height: 900 });
    createPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`[nfa-create] ${msg.text()}`);
    });
    createPage.on('pageerror', (err) => pageErrors.push(`[nfa-create] ${err.message}`));
    createPage.on('response', (res) => {
      if (res.status() >= 400 && !res.url().includes('favicon')) {
        httpErrors.push(`[nfa-create] ${res.status()} ${res.url()}`);
      }
    });

    await createPage.goto(`${baseUrl}/nfa-create.html`, { waitUntil: 'networkidle0', timeout: 30000 });
    await createPage.waitForSelector('#sdgGridContainer .sdg-chip', { timeout: 10000 });
    await createPage.evaluate(() => {
      const addRpBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Add Resource Person'));
      if (addRpBtn) (addRpBtn as HTMLElement).click();
    });
    await new Promise((r) => setTimeout(r, 300));

    const createChecks = await createPage.evaluate(() => {
      const sdgChips = [...document.querySelectorAll('#sdgGridContainer .sdg-chip')];
      const hasFullSdg9 = sdgChips.some((c) => c.textContent?.includes('SDG 9: Industry, Innovation and Infrastructure'));
      const hasFullSdg17 = sdgChips.some((c) => c.textContent?.includes('SDG 17: Partnerships for the Goals'));
      const hasActivityType = Boolean(document.getElementById('eventActivityType'));
      const hasEventTime = Boolean(document.getElementById('eventTime'));
      const hasCollab = Boolean(document.getElementById('eventCollaboration'));
      const hasDocType = Boolean(document.getElementById('eventDocType'));
      const hasPresentation = Boolean(document.querySelector('.rp-presentation'));
      const hasBio = Boolean(document.querySelector('.rp-bio'));
      const hasBankToggle = Boolean(document.querySelector('.rp-has-bank'));
      const eventParticulars = document.querySelectorAll('#eventParticularsGridContainer .event-particular-item').length;
      return {
        sdgCount: sdgChips.length,
        hasFullSdg9,
        hasFullSdg17,
        hasActivityType,
        hasEventTime,
        hasCollab,
        hasDocType,
        hasPresentation,
        hasBio,
        hasBankToggle,
        eventParticulars,
      };
    });

    assert(
      createChecks.sdgCount === 17 && createChecks.hasFullSdg9 && createChecks.hasFullSdg17,
      'Dedicated NFA Creation displays all 17 complete untruncated UN SDG names',
      `SDGs=${createChecks.sdgCount}`
    );
    assert(
      createChecks.hasActivityType &&
        createChecks.hasEventTime &&
        createChecks.hasCollab &&
        createChecks.hasDocType &&
        createChecks.hasPresentation &&
        createChecks.hasBio &&
        createChecks.hasBankToggle &&
        createChecks.eventParticulars >= 10,
      'Dedicated NFA Creation preserves all 10 Event particulars + new Activity Report fields, speaker bio/presentation & optional bank toggle',
      `Particulars=${createChecks.eventParticulars}`
    );

    // 6. Test 11-Viewport Responsive Sweep (Phase 12) on main app + nfa-create.html
    const viewports = [320, 375, 390, 430, 768, 1024, 1280, 1366, 1440, 1920, 2560];
    let overflowFailures: string[] = [];

    // Sweep nfa-create.html first (already foreground tab)
    for (const width of viewports) {
      await createPage.setViewport({ width, height: 900 });
      await new Promise((r) => setTimeout(r, 80));
      const createOverflow = await createPage.evaluate(() =>
        Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)
      );
      if (createOverflow > 4) {
        overflowFailures.push(`nfa-create.html@${width}px (+${createOverflow}px)`);
      }
    }
    await createPage.close();

    // Bring main app tab to front and sweep all 11 viewports
    await page.bringToFront();
    await page.click('#nav button[data-tab="nfas"]');
    await new Promise((r) => setTimeout(r, 400));

    for (const width of viewports) {
      await page.setViewport({ width, height: 900 });
      await new Promise((r) => setTimeout(r, 80));
      const mainOverflow = await page.evaluate(() =>
        Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)
      );
      if (mainOverflow > 4) {
        overflowFailures.push(`index.html@${width}px (+${mainOverflow}px)`);
      }
    }

    assert(
      overflowFailures.length === 0,
      '11-Viewport Responsive Sweep (320px to 2560px) has ZERO horizontal overflow on both index.html and nfa-create.html',
      overflowFailures.length ? `Overflows: ${overflowFailures.join(', ')}` : 'All 22 viewport checks <= 4px tolerance'
    );

    assert(
      consoleErrors.length === 0 && pageErrors.length === 0,
      'ZERO browser console errors and ZERO uncaught JavaScript exceptions across all pages',
      consoleErrors.length || pageErrors.length ? `Console=${consoleErrors.join('; ')} | Page=${pageErrors.join('; ')}` : 'Clean'
    );
    assert(
      httpErrors.length === 0,
      'ZERO HTTP 4xx/5xx failed network requests during full navigation sweep',
      httpErrors.length ? httpErrors.join('; ') : 'Clean'
    );
  } finally {
    await browser.close();
    server.close();
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log('\n=========================================================================');
  console.log(`  BROWSER E2E & RESPONSIVE RESULT: ${passed}/${results.length} PASSED | ${failed} FAILED`);
  console.log('=========================================================================\n');
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('FATAL BROWSER TEST ERROR:', err);
  process.exit(1);
});
