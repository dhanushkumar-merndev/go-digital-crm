import { test, expect as baseExpect } from '@playwright/test';

// Every role's sidebar, end to end against the running CRM:
//   sign in as the role -> open every collapsible sidebar group -> visit every
//   sidebar page and require a rendered page heading with no "unavailable" or
//   not-found state -> click every tab on the tabbed pages and require the URL
//   to carry it -> open each retired page URL and require the redirect to its tab.
//
// Read-only: it never submits a form. Pages are visited one at a time so the
// shared demo project is not flooded while another suite runs.
//
// Needs `next dev` with DEMO_ROLE_LOGIN_ENABLED=true (E2E_BASE_URL, default :3000).
// E2E_ROLES=finance,gm-sales limits the run to some roles.
// E2E_LOGIN_BASE_URL=<dev server> signs in there and audits E2E_BASE_URL (e.g. `next start`).
// E2E_AUDIT_DIR=<dir> also saves a full-page screenshot of every page and tab and a
// <dir>/<role>/manifest.json with each page's Supabase calls, their durations and
// its KPI tile count, for the manual UI and latency audit.
// Every page is also held to the enforced Content-Security-Policy: a blocked script, style,
// frame or connection, or an uncaught page error, fails the role.

import fs from 'node:fs';
import path from 'node:path';

const expect = baseExpect.configure({ timeout: 45_000 });
test.use({
  actionTimeout: 30_000,
  navigationTimeout: 60_000,
  viewport: { width: 1440, height: 900 },
});
// One role failing must not hide the others; --workers=1 keeps the visits sequential.
if (process.env.E2E_CHROMIUM_EXECUTABLE) {
  const visibleBrowser = process.env.E2E_VISIBLE_BROWSER === 'true';
  test.use({
    launchOptions: {
      executablePath: process.env.E2E_CHROMIUM_EXECUTABLE,
      ...(visibleBrowser
        ? {
            headless: false,
            ...(Number(process.env.E2E_SLOW_MO) > 0
              ? { slowMo: Number(process.env.E2E_SLOW_MO) }
              : {}),
          }
        : {}),
    },
  });
}

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
// A production build (`next start`) has no demo login, so sign in through a dev
// server on another port: localhost cookies are shared across ports.
const loginBaseURL = process.env.E2E_LOGIN_BASE_URL ?? baseURL;
const allRoles = [
  'telecaller',
  'sales-consultant',
  'team-manager',
  'showroom-manager',
  'gm-sales',
  'client-admin',
  'system-administrator',
  'business-owner',
  'super-admin',
  'inventory',
  'inventory-executive',
  'accessories-manager',
  'accessories-executive',
  'finance',
  'finance-executive',
  'insurance',
  'insurance-executive',
  'rto',
  'rto-executive',
  'exchange',
  'exchange-executive',
  'delivery',
  'delivery-executive',
  'customer-care',
  'customer-relationship-executive',
  'digital-marketing',
  'digital-marketing-executive',
];
const roles = process.env.E2E_ROLES
  ? allRoles.filter((role) => process.env.E2E_ROLES.split(',').includes(role))
  : allRoles;

// Retired sidebar pages and the tab each one now opens.
const retiredPages = {
  'digital-marketing': {
    'social-posts': '/digital-marketing/content-planner',
    campaigns: '/digital-marketing/ads',
    performance: '/digital-marketing/ads',
    'ai-content-image': '/digital-marketing/ai-studio',
  },
  'accessories-executive': {
    'stock-check': '/accessories-executive/stock?tab=stock',
  },
  'gm-sales': {
    'showroom-comparison': '/gm-sales/sales-performance?view=showroom-comparison',
    'consultant-ranking': '/gm-sales/sales-performance?view=consultant-ranking',
    'model-performance': '/gm-sales/sales-performance?view=model-performance',
  },
  finance: {
    'pending-documents': '/finance/finance-cases?view=DOCUMENTS',
    applications: '/finance/finance-cases?view=WITH_LENDER',
    disbursement: '/finance/finance-cases?view=APPROVED',
  },
  delivery: {
    'pending-checklist': '/delivery/upcoming-deliveries?view=PREPARING',
    'ready-for-delivery': '/delivery/upcoming-deliveries?view=READY',
    delivered: '/delivery/upcoming-deliveries?view=DELIVERED',
    'delivery-photos': '/delivery/upcoming-deliveries?view=DELIVERED',
  },
};

// Tabbed pages: [path, query parameter the tabs write].
const tabbedPages = {
  'gm-sales': [['/gm-sales/sales-performance', 'view']],
  finance: [['/finance/finance-cases', 'view']],
  exchange: [['/exchange/exchange-requests', 'view']],
  delivery: [['/delivery/upcoming-deliveries', 'view']],
};

const brokenStates = [
  'Live workspace unavailable',
  'This page could not be found',
  'is unavailable',
  'are not available yet',
  'is not available yet',
];

const auditDir = process.env.E2E_AUDIT_DIR;

// Content-Security-Policy violations and uncaught errors, each tagged with the page URL.
function trackPageProblems(page) {
  const problems = [];
  const where = () => {
    const url = new URL(page.url());
    return `${url.pathname}${url.search}`;
  };
  page.on('console', (message) => {
    const text = message.text();
    if (/Content Security Policy|Refused to (load|execute|connect|frame|apply)/i.test(text))
      problems.push(`${where()}: ${text.split('\n')[0]}`);
  });
  page.on('pageerror', (error) => problems.push(`${where()}: ${error.message.split('\n')[0]}`));
  return problems;
}

// Supabase calls finished since the last reset, as { name, status, ms }.
function trackSupabaseCalls(page) {
  let calls = [];
  page.on('requestfinished', async (request) => {
    const url = new URL(request.url());
    const match = url.pathname.match(/\/(?:rest\/v1\/rpc|rest\/v1|functions\/v1)\/([^/]+)/);
    if (!match) return;
    const timing = request.timing();
    const response = await request.response().catch(() => null);
    calls.push({
      name: url.pathname.includes('/functions/v1/') ? `edge:${match[1]}` : match[1],
      status: response?.status() ?? 0,
      ms: Math.round(timing.responseEnd),
    });
  });
  return {
    reset: () => {
      calls = [];
    },
    take: () => calls,
  };
}

function auditName(href) {
  const url = new URL(href, baseURL);
  const slug = url.pathname.split('/').slice(2).join('-') || 'root';
  const query = [...url.searchParams.values()].join('-');
  return query ? `${slug}--${query}` : slug;
}

async function auditPage(page, role, name, calls, startedAt, manifest) {
  if (!auditDir) return;
  // Measured before the full-page screenshot, which takes seconds on a long page.
  const settledMs = Date.now() - startedAt;
  const dir = path.join(auditDir, role);
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
  const taken = calls.take();
  manifest.push({
    page: name,
    url: new URL(page.url()).pathname + new URL(page.url()).search,
    settledMs,
    kpiTiles: await page.locator('main [data-kpi]').count(),
    supabaseCalls: taken.length,
    slowestMs: Math.max(0, ...taken.map((call) => call.ms)),
    calls: taken,
  });
}

async function signInAs(page, role) {
  const response = await page.request.post(`${loginBaseURL}/api/development/demo-role-login`, {
    data: { role, organization: 'demo' },
  });
  expect(response.ok(), `demo login for ${role}: ${response.status()}`).toBeTruthy();
}

async function expandSidebar(page) {
  const sidebar = page.locator('aside');
  for (;;) {
    const closed = sidebar.locator('nav button[aria-expanded="false"]');
    if ((await closed.count()) === 0) return;
    await closed.first().click();
  }
}

async function sidebarHrefs(page, role) {
  await expandSidebar(page);
  const hrefs = await page
    .locator('aside nav a')
    .evaluateAll((links) => links.map((link) => link.getAttribute('href')));
  return [...new Set(hrefs.filter((href) => href?.startsWith(`/${role}/`)))];
}

async function expectRenderedPage(page, href) {
  await page.goto(`${baseURL}${href}`, { waitUntil: 'domcontentloaded' });
  // The Inbox nests a <main> for its message pane; the shell's is the outer one.
  const main = page.locator('main').first();
  // Most pages carry an h1; workspaces like the Inbox title their panes instead.
  await expect(main.getByRole('heading').first(), `${href} renders a heading`).toBeVisible();
  // Let the first data read settle into a rendered table/card or an error state.
  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
  const text = await main.innerText();
  const broken = brokenStates.find((marker) => text.includes(marker));
  return broken ? `${href}: "${broken}"` : null;
}

for (const role of roles) {
  test(`${role}: every sidebar page renders`, async ({ page }) => {
    test.setTimeout(15 * 60_000);
    const pageProblems = trackPageProblems(page);
    await signInAs(page, role);
    await page.goto(`${baseURL}/${role}/dashboard`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('aside nav a').first()).toBeVisible();
    // Let the landing load finish, or its in-flight calls are counted against
    // the first audited page (the same dashboard).
    if (auditDir)
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
    const hrefs = await sidebarHrefs(page, role);
    expect(hrefs.length, `${role} has sidebar pages`).toBeGreaterThan(1);

    const failures = [];
    const calls = trackSupabaseCalls(page);
    const manifest = [];
    for (const href of hrefs) {
      calls.reset();
      const startedAt = Date.now();
      const failure = await expectRenderedPage(page, href).catch(
        (error) => `${href}: ${String(error.message ?? error).split('\n')[0]}`,
      );
      if (failure) failures.push(failure);
      await auditPage(page, role, auditName(href), calls, startedAt, manifest);
    }

    for (const [path, parameter] of tabbedPages[role] ?? []) {
      await page.goto(`${baseURL}${path}`, { waitUntil: 'domcontentloaded' });
      const tabs = page.locator('main [role="tablist"]').first().getByRole('tab');
      await expect(tabs.first()).toBeVisible();
      const count = await tabs.count();
      expect(count, `${path} has tabs`).toBeGreaterThan(1);
      for (let index = count - 1; index >= 0; index -= 1) {
        calls.reset();
        const startedAt = Date.now();
        await tabs.nth(index).click();
        // aria-selected is set by both the Radix tabs and UnderlineTabs (which has no data-state).
        await expect(tabs.nth(index)).toHaveAttribute('aria-selected', 'true');
        if (auditDir) {
          await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
          await auditPage(page, role, auditName(page.url()), calls, startedAt, manifest);
        }
        // The first tab is the page default and is omitted from the URL.
        if (index > 0)
          await expect
            .poll(() => new URL(page.url()).searchParams.get(parameter), {
              message: `${path} tab ${index} writes ?${parameter}=`,
            })
            .not.toBeNull();
      }
      // Back to a tab from a shared link.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(tabs.first()).toBeVisible();
    }

    for (const [slug, target] of Object.entries(retiredPages[role] ?? {})) {
      await page.goto(`${baseURL}/${role}/${slug}`, { waitUntil: 'domcontentloaded' });
      await expect
        .poll(() => {
          const url = new URL(page.url());
          return `${url.pathname}${url.search}`;
        })
        .toBe(target);
    }

    if (auditDir)
      fs.writeFileSync(
        path.join(auditDir, role, 'manifest.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
      );

    expect(failures, `${role} pages in a broken state`).toEqual([]);
    expect([...new Set(pageProblems)], `${role} CSP violations or page errors`).toEqual([]);
  });
}
