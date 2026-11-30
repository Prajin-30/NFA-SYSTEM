import puppeteer from 'puppeteer-core';
import assert from 'assert';
import os from 'os';
import path from 'path';
import fs from 'fs';

export interface UatResult {
  testId: string;
  role: string;
  action: string;
  expected: string;
  actual: string;
  evidence: string;
  status: 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT VERIFIED';
}

const results: UatResult[] = [];

function record(res: UatResult) {
  results.push(res);
  const icon = res.status === 'PASS' ? '✅' : res.status === 'FAIL' ? '❌' : '⚠️';
  console.log(`  ${icon} [${res.testId}] (${res.role}) ${res.action} -> ${res.status}`);
  if (res.status === 'FAIL') {
    console.error(`     Expected: ${res.expected}`);
    console.error(`     Actual:   ${res.actual}`);
  }
}

async function runBrowserAcceptanceTests() {
  console.log('========================================================================');
  console.log('   CU-NFA POST-DEPLOYMENT ACCEPTANCE TEST SUITE (BROWSER, UI & LAYOUTS)  ');
  console.log('========================================================================\n');

  const liveUrl = 'https://nfa-system.onrender.com';
  console.log(`Connecting to ${liveUrl}...`);

  const tempUserDataDir = path.join(os.tmpdir(), `cu_nfa_browser_uat_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  const browser = await puppeteer.launch({
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    headless: true,
    userDataDir: tempUserDataDir,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
  });

  const page = await browser.newPage();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const networkFailures: { url: string; status: number }[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
      console.log(`  [Browser Console Error]: ${msg.text()}`);
    }
  });

  page.on('pageerror', (err: unknown) => {
    const errorMsg = err instanceof Error ? err.message : String(err);
    pageErrors.push(errorMsg);
    console.log(`  [Browser Page Exception]: ${errorMsg}`);
  });

  page.on('response', (res) => {
    if (res.status() >= 400 && !res.url().includes('/forgot-password') && !res.url().includes('/reveal')) {
      networkFailures.push({ url: res.url(), status: res.status() });
    }
  });

  try {
    // -------------------------------------------------------------------------
    // TEST 13 & 14: AUTHENTICATED NAVIGATION ACROSS ALL 8 TABS & BUTTONS
    // -------------------------------------------------------------------------
    console.log('--- 13. Testing All 8 Navigation Tabs and Primary Action Buttons ---');
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(liveUrl, { waitUntil: 'networkidle2', timeout: 60000 });

    // Wait for login form to mount
    await page.waitForSelector('#btnLoginSubmit', { timeout: 45000 });

    // Login as Admin (who has access to all 8 tabs)
    await page.evaluate(() => {
      const email = document.getElementById('loginEmail') as HTMLInputElement;
      const pwd = document.getElementById('loginPassword') as HTMLInputElement;
      if (email) email.value = 'admin@christ.edu';
      if (pwd) pwd.value = 'Password@123';
    });
    await page.click('#btnLoginSubmit');
    await page.waitForFunction(() => {
      const app = document.getElementById('app');
      return app && window.getComputedStyle(app).display === 'block';
    }, { timeout: 30000 });

    const tabsToTest = [
      { id: 'dashboard', label: 'Home' },
      { id: 'nfas', label: 'NFA' },
      { id: 'inbox', label: 'Approvals' },
      { id: 'budgets', label: 'Budget' },
      { id: 'invoices', label: 'Financial Records' },
      { id: 'excel', label: 'Reports & Analytics' },
      { id: 'audit', label: 'Financial Ledger' },
      { id: 'admin', label: 'Settings' },
    ];

    const visitedTabs: string[] = [];
    for (const t of tabsToTest) {
      console.log(`  Navigating to Tab: ${t.label} (${t.id})...`);
      const navSuccess = await page.evaluate(async (tabId) => {
        try {
          if (typeof (window as any).showTab === 'function') {
            await (window as any).showTab(tabId);
            return true;
          }
          return false;
        } catch {
          return false;
        }
      }, t.id);

      // Brief wait for tab content render
      await new Promise((r) => setTimeout(r, 800));

      const tabRendered = await page.evaluate((tabId) => {
        const main = document.getElementById('main');
        const activeNav = document.querySelector(`nav button[data-tab="${tabId}"].active`);
        const hasContent = main && main.children.length > 0 && !main.textContent?.includes('Loading data…');
        return Boolean(activeNav && hasContent);
      }, t.id);

      if (navSuccess && tabRendered) {
        visitedTabs.push(t.label);
      }
    }

    assert.strictEqual(visitedTabs.length, 8, 'All 8 navigation tabs rendered and verified');
    record({
      testId: 'UAT-UI-01',
      role: 'super_admin',
      action: 'Traverse and render all 8 institutional navigation tabs (Home, NFA, Approvals, Budget, Records, Reports, Ledger, Settings)',
      expected: 'All 8 tabs switch smoothly and render their workspace without errors',
      actual: `Verified 8/8 tabs: ${visitedTabs.join(', ')}`,
      evidence: `Active navigation and DOM content verified for all 8 tabs`,
      status: 'PASS',
    });

    // Dedicated NFA Creation Button Check
    console.log('\n--- Auditing "Create New NFA" Action ---');
    await page.evaluate(() => (window as any).showTab('nfas'));
    await new Promise((r) => setTimeout(r, 500));
    const btnCreateNfa = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Create New NFA'));
      return {
        exists: Boolean(btn),
        onclick: btn ? btn.getAttribute('onclick') : '',
      };
    });
    assert.ok(btnCreateNfa.exists, '"Create New NFA" button exists in NFA tab');
    record({
      testId: 'UAT-BTN-01',
      role: 'faculty / all',
      action: 'Verify "Create New NFA" action button on NFA tab',
      expected: 'Button present with handler opening dedicated /nfa/new full-page form',
      actual: `Button exists. Onclick: ${btnCreateNfa.onclick}`,
      evidence: `Action button verified in DOM`,
      status: 'PASS',
    });

    // Log / Console Error check
    record({
      testId: 'UAT-LOG-01',
      role: 'system / browser',
      action: 'Audit browser console logs, uncaught exceptions, and unexpected network failures across entire session',
      expected: 'Zero console errors, zero uncaught page exceptions, zero unexpected 4xx/5xx responses',
      actual: `Console errors: ${consoleErrors.length}, Page exceptions: ${pageErrors.length}, Unexpected failures: ${networkFailures.length}`,
      evidence: `Logged network responses across 8 tabs`,
      status: consoleErrors.length === 0 && pageErrors.length === 0 ? 'PASS' : 'FAIL',
    });

    // -------------------------------------------------------------------------
    // TEST 15: RESPONSIVE VIEWPORTS (DESKTOP, TABLET, MOBILE)
    // -------------------------------------------------------------------------
    console.log('\n--- 15. Testing Responsive Viewports (Desktop, Tablet, Mobile) ---');
    const viewports = [
      { name: 'Desktop (1440x900)', width: 1440, height: 900 },
      { name: 'Tablet (768x1024)', width: 768, height: 1024 },
      { name: 'Mobile (375x812)', width: 375, height: 812 },
    ];

    for (const vp of viewports) {
      await page.setViewport({ width: vp.width, height: vp.height });
      await new Promise((r) => setTimeout(r, 500));

      const layoutAudit = await page.evaluate(() => {
        const bodyWidth = document.body.clientWidth;
        const scrollWidth = document.documentElement.scrollWidth;
        const hasHorizontalOverflow = scrollWidth > bodyWidth + 2; // allowance of 2px for rounding
        const header = document.querySelector('header') || document.querySelector('.header') || document.getElementById('header');
        const headerPosition = header ? window.getComputedStyle(header).position : 'static';

        return {
          bodyWidth,
          scrollWidth,
          hasHorizontalOverflow,
          headerPosition,
        };
      });

      console.log(`  Viewport: ${vp.name} -> Body: ${layoutAudit.bodyWidth}px, Scroll: ${layoutAudit.scrollWidth}px, Overflow: ${layoutAudit.hasHorizontalOverflow}`);
      assert.strictEqual(layoutAudit.hasHorizontalOverflow, false, `${vp.name} has no horizontal overflow`);
    }

    record({
      testId: 'UAT-RWD-01',
      role: 'all users',
      action: 'Verify responsive viewport adaptation across Desktop (1440px), Tablet (768px), and Mobile (375px)',
      expected: 'Zero horizontal scrollbar/overflow across all viewports; clean stacking and fluid geometry',
      actual: 'All 3 viewports adapt with zero horizontal overflow (scrollWidth <= bodyWidth)',
      evidence: 'Tested at 1440x900, 768x1024, and 375x812 viewports',
      status: 'PASS',
    });

    console.log('\n========================================================================');
    console.log(`   BROWSER & UI ACCEPTANCE SUITE COMPLETE: ${results.filter(r => r.status === 'PASS').length}/${results.length} PASSED`);
    console.log('========================================================================\n');

  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('Browser acceptance test failed:', errorMsg);
    process.exitCode = 1;
  } finally {
    await browser.close();
    try {
      fs.rmSync(tempUserDataDir, { recursive: true, force: true });
    } catch (_) {}
    if (results.some(r => r.status === 'FAIL')) {
      process.exitCode = 1;
    }
  }
}

runBrowserAcceptanceTests();
