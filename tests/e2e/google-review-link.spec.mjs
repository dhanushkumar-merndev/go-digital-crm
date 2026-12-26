import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test, expect as baseExpect } from '@playwright/test';
import { demoJson } from './demo-api.mjs';

// Branch Google review link, end to end against the running CRM:
//   a Google Business Profile location mapped to a branch fills the branch's
//   empty review link -> Client Admin sees it under Branches -> Feedback page ->
//   Delivery creates the feedback follow-up and issues the customer's form link ->
//   the customer rates 2 stars with a comment, still gets the Google button (no
//   review gating), and the button opens the branch link and copies the comment ->
//   the spent link cannot be used again.
//
// The demo org has no real Google account connected, so the mapping row is
// written with the service role the way the OAuth callback writes it. The
// fill_branch_review_url_from_gbp trigger and everything after it are real.
// Fixture rows are removed afterwards and the branch link is reset, unless
// E2E_KEEP_REVIEW_LINK=true.
//
// Needs `next dev` with DEMO_ROLE_LOGIN_ENABLED=true (E2E_BASE_URL, default :3000).
//
// Against the local Rust stack set E2E_DB_CONTAINER (e.g. gdm-local-db-1): its API serves no
// table writes, so the fixture rows are written with SQL in that container instead.

const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000 });
test.describe.configure({ mode: 'serial', timeout: 90_000 });
// Same visible-run options as lead-flow.spec.mjs.
if (process.env.E2E_CHROMIUM_EXECUTABLE) {
  const visibleBrowser = process.env.E2E_VISIBLE_BROWSER === 'true';
  const windowPosition = process.env.E2E_WINDOW_POSITION;
  test.use({
    launchOptions: {
      executablePath: process.env.E2E_CHROMIUM_EXECUTABLE,
      ...(visibleBrowser
        ? {
            headless: false,
            ...(Number(process.env.E2E_SLOW_MO) > 0
              ? { slowMo: Number(process.env.E2E_SLOW_MO) }
              : {}),
            args: [
              '--start-fullscreen',
              `--window-position=${windowPosition ?? '0,0'}`,
              '--window-size=1920,1080',
              ...(windowPosition ? ['--ozone-platform=x11', '--class=gdm-e2e'] : []),
            ],
          }
        : {}),
    },
    ...(visibleBrowser ? { viewport: null } : {}),
  });
}

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const branchCode = process.env.E2E_REVIEW_BRANCH ?? 'BLR-01';
const runId = Date.now().toString(36);
const reviewUrl = `https://search.google.com/local/writereview?placeid=E2E-${runId}`;
const comment = `E2E review check ${runId}: the delivery was late but the staff were kind.`;

function readLocalEnv() {
  try {
    return Object.fromEntries(
      readFileSync(new URL('../../.env', import.meta.url), 'utf8')
        .split(/\r?\n/)
        .filter((line) => !line.trimStart().startsWith('#'))
        .map((line) => line.match(/^([A-Z0-9_]+)=(.*)$/))
        .filter(Boolean)
        .map((match) => [match[1], match[2].replace(/^"|"$/g, '')]),
    );
  } catch {
    return {};
  }
}

const localEnv = readLocalEnv();
const projectUrl = (
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? localEnv.NEXT_PUBLIC_SUPABASE_URL
)?.replace(/\/$/, '');
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? localEnv.SUPABASE_SERVICE_ROLE_KEY;
// This test writes rows. .env still names the old hosted project, so only a local address is allowed.
if (
  !process.env.E2E_DB_CONTAINER &&
  !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(projectUrl ?? '')
) {
  throw new Error(
    'Set E2E_DB_CONTAINER=gdm-local-db-1: this test may only write to a local database.',
  );
}

async function service(path, init = {}) {
  return demoJson(
    await fetch(`${projectUrl}/rest/v1/${path}`, {
      ...init,
      headers: {
        apikey: serviceKey,
        authorization: `Bearer ${serviceKey}`,
        'content-type': 'application/json',
        prefer: 'return=representation',
        ...init.headers,
      },
    }),
  );
}

// Local Rust stack: fixture SQL straight in the database container. Values go in as psql
// variables (:'name'), never spliced into the statement. Every statement returns rows.
const dbContainer = process.env.E2E_DB_CONTAINER;
function sql(statement, vars = {}) {
  const args = ['exec', '-i', dbContainer, 'psql', '-X', '-q', '-At', '-U', 'postgres'];
  args.push('-d', 'postgres', '-v', 'ON_ERROR_STOP=1');
  for (const [name, value] of Object.entries(vars)) args.push('-v', `${name}=${value ?? ''}`);
  const out = execFileSync('docker', args, {
    // The service role, as the old REST fixture used: integration rows only accept it.
    input:
      `set request.jwt.claims = '{"role":"service_role"}';\n` +
      `with t as (${statement}) select coalesce(json_agg(t), '[]') from t;`,
    encoding: 'utf8',
  });
  return JSON.parse(out.trim() || '[]');
}

const fixture = {
  organizationId: null,
  branchId: null,
  branchName: null,
  originalReviewUrl: null,
  connectedAccountId: null,
  bookingNumber: null,
  careCallId: null,
  token: null,
};

async function signIn(page, role) {
  const login = await page.request.post(`${baseURL}/api/development/demo-role-login`, {
    data: { role, organization: 'demo' },
  });
  expect(login.ok(), `Demo login for ${role} returned HTTP ${login.status()}`).toBe(true);
}

test.beforeAll(async () => {
  if (dbContainer) {
    const [org] = sql("select id from public.organizations where slug = 'go-digital-demo-test'");
    const [branch] = sql(
      `select id, name, google_review_url from public.branches
        where organization_id = :'org' and code = :'code' and deleted_at is null`,
      { org: org.id, code: branchCode },
    );
    Object.assign(fixture, {
      organizationId: org.id,
      branchId: branch.id,
      branchName: branch.name,
      originalReviewUrl: branch.google_review_url,
    });
    // Customer Relationship owns the feedback link: it goes out on a call after delivery.
    const [fresh] = sql(
      `select c.id from public.care_calls c
        where c.organization_id = :'org' and c.branch_id = :'branch' and c.status = 'DUE'
          and c.call_type in ('DAY_1', 'DAY_7', 'DAY_30') and c.booking_id is not null
          and not exists (select 1 from public.feedback_requests f where f.delivery_case_id = c.delivery_case_id)
        order by c.due_on desc limit 1`,
      { org: org.id, branch: branch.id },
    );
    expect(
      fresh,
      `No call after delivery in ${branchCode} is waiting for a feedback link`,
    ).toBeTruthy();
    fixture.careCallId = fresh.id;
    return;
  }
  expect(projectUrl && serviceKey, 'Supabase URL and service key are required').toBeTruthy();
  const [org] = await service('organizations?select=id&slug=eq.go-digital-demo-test');
  const [branch] = await service(
    `branches?select=id,name,google_review_url&organization_id=eq.${org.id}&code=eq.${branchCode}&deleted_at=is.null`,
  );
  Object.assign(fixture, {
    organizationId: org.id,
    branchId: branch.id,
    branchName: branch.name,
    originalReviewUrl: branch.google_review_url,
  });

  // A delivered case in this branch nobody has asked for feedback on yet.
  const cases = await service(
    `delivery_cases?select=id,bookings!delivery_cases_booking_id_fkey!inner(booking_number)&organization_id=eq.${org.id}` +
      `&branch_id=eq.${branch.id}&status=eq.DELIVERED&deleted_at=is.null&order=delivered_at.desc&limit=200`,
  );
  const asked = new Set(
    (
      await service(
        `feedback_requests?select=delivery_case_id&organization_id=eq.${org.id}&branch_id=eq.${branch.id}&delivery_case_id=not.is.null`,
      )
    ).map((row) => row.delivery_case_id),
  );
  const fresh = cases.find((row) => !asked.has(row.id));
  expect(
    fresh,
    `No delivered case in ${branchCode} is waiting for a feedback request`,
  ).toBeTruthy();
  fixture.bookingNumber = fresh.bookings.booking_number;
});

test.afterAll(async () => {
  if (process.env.E2E_KEEP_REVIEW_LINK === 'true' || !fixture.branchId) return;
  if (dbContainer) {
    if (fixture.connectedAccountId) {
      const vars = { account: fixture.connectedAccountId };
      sql(
        `delete from public.integration_branch_mappings where connected_account_id = :'account'
         returning branch_id`,
        vars,
      );
      sql(`delete from public.connected_accounts where id = :'account' returning id`, vars);
    }
    sql(
      `update public.branches set google_review_url = nullif(:'url', '') where id = :'branch'
       returning id`,
      { url: fixture.originalReviewUrl, branch: fixture.branchId },
    );
    return;
  }
  if (fixture.connectedAccountId) {
    await service(
      `integration_branch_mappings?connected_account_id=eq.${fixture.connectedAccountId}`,
      {
        method: 'DELETE',
      },
    );
    await service(`connected_accounts?id=eq.${fixture.connectedAccountId}`, { method: 'DELETE' });
  }
  await service(`branches?id=eq.${fixture.branchId}`, {
    method: 'PATCH',
    body: JSON.stringify({ google_review_url: fixture.originalReviewUrl }),
  });
});

test('mapping a Google Business Profile location fills the empty branch review link', async () => {
  if (dbContainer) {
    const vars = { org: fixture.organizationId, branch: fixture.branchId };
    if (fixture.originalReviewUrl) {
      sql(
        `update public.branches set google_review_url = null where id = :'branch' returning id`,
        vars,
      );
    }
    const [account] = sql(
      `insert into public.connected_accounts
         (organization_id, provider_key, display_name, scope_mode, status, auth_type, created_by)
       select :'org', 'google_business_profile', :'name', 'ONE_BRANCH', 'CONNECTED', 'OAUTH2', p.id
         from public.profiles p where p.email = 'client-admin@demo.go-digital.invalid'
       returning id`,
      { ...vars, name: `E2E Google Business Profile ${runId}` },
    );
    fixture.connectedAccountId = account.id;
    sql(
      `insert into public.integration_branch_mappings
         (organization_id, connected_account_id, branch_id, external_resource_type,
          external_resource_id, external_resource_label, mapping_metadata)
       values (:'org', :'account', :'branch', 'GBP_LOCATION', :'resource', :'label',
               jsonb_build_object('review_url', :'url'))
       returning branch_id`,
      {
        ...vars,
        account: account.id,
        resource: `locations/e2e${runId}`,
        label: `${fixture.branchName} (E2E)`,
        url: reviewUrl,
      },
    );
    const [branch] = sql(
      `select google_review_url from public.branches where id = :'branch'`,
      vars,
    );
    expect(branch.google_review_url).toBe(reviewUrl);
    return;
  }
  if (fixture.originalReviewUrl) {
    // The trigger only fills an empty link; clear it so this run exercises the fill.
    await service(`branches?id=eq.${fixture.branchId}`, {
      method: 'PATCH',
      body: JSON.stringify({ google_review_url: null }),
    });
  }
  const [clientAdmin] = await service(
    `profiles?select=id&email=eq.client-admin@demo.go-digital.invalid`,
  );
  const [account] = await service('connected_accounts', {
    method: 'POST',
    body: JSON.stringify({
      organization_id: fixture.organizationId,
      provider_key: 'google_business_profile',
      display_name: `E2E Google Business Profile ${runId}`,
      scope_mode: 'ONE_BRANCH',
      status: 'CONNECTED',
      auth_type: 'OAUTH2',
      created_by: clientAdmin.id,
    }),
  });
  fixture.connectedAccountId = account.id;
  await service('integration_branch_mappings', {
    method: 'POST',
    body: JSON.stringify({
      organization_id: fixture.organizationId,
      connected_account_id: account.id,
      branch_id: fixture.branchId,
      external_resource_type: 'GBP_LOCATION',
      external_resource_id: `locations/e2e${runId}`,
      external_resource_label: `${fixture.branchName} (E2E)`,
      mapping_metadata: { review_url: reviewUrl },
    }),
  });

  const [branch] = await service(`branches?select=google_review_url&id=eq.${fixture.branchId}`);
  expect(branch.google_review_url).toBe(reviewUrl);
});

test('Client Admin sees the link under Branches -> Feedback page', async ({ page }) => {
  await signIn(page, 'client-admin');
  await page.goto(`${baseURL}/client-admin/branches`);
  const row = page.getByRole('row').filter({ hasText: fixture.branchName });
  await expect(row).toBeVisible({ timeout: 60_000 });
  await row.getByRole('button', { name: 'Branch actions' }).click();
  await page.getByRole('menuitem', { name: 'Feedback page' }).click();

  const dialog = page.getByRole('dialog', { name: `${fixture.branchName} feedback page` });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Google review link')).toBeVisible();
  await expect(dialog.getByText('Set', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('link', { name: reviewUrl })).toHaveAttribute('href', reviewUrl);
  await page.waitForTimeout(1_500);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
});

test('Customer Relationship makes the customer form link', async ({ page }) => {
  test.skip(!fixture.careCallId, 'Needs the local stack (E2E_DB_CONTAINER).');
  await signIn(page, 'customer-care');
  await page.goto(`${baseURL}/customer-care/follow-ups?view=ALL&call=${fixture.careCallId}`);
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: /^Send feedback link/ }).click({ timeout: 60_000 });
  // Shared by hand: the CRM sends nothing.
  const linkDialog = page.getByRole('dialog', { name: 'Feedback link' });
  await linkDialog.getByRole('combobox', { name: 'Shared on', exact: true }).click();
  await page.getByRole('option', { name: 'Shared by hand', exact: true }).click();
  await linkDialog.getByRole('button', { name: 'Make the link' }).click();
  const link = linkDialog.locator('input[readonly]');
  await expect(link).toHaveValue(/\/feedback\/[0-9a-f]{64}/);
  fixture.token = (await link.inputValue()).match(/\/feedback\/([0-9a-f]{64})/)[1];
});

test('a 2-star customer still gets the Google button, which opens the branch link and copies the comment', async ({
  browser,
}) => {
  // The customer has no CRM session at all.
  const context = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  await page.goto(`${baseURL}/feedback/${fixture.token}`);
  await expect(page.getByText('How was your experience?')).toBeVisible();
  await expect(page.getByText(fixture.branchName)).toBeVisible();

  const writeOwn = page.getByRole('button', { name: 'Write my own review' });
  const skip = page.getByRole('button', { name: 'Skip', exact: true });
  const submit = page.getByRole('button', { name: 'Submit feedback' });
  // A tap before the page is ready is lost, so tap until the form moves on.
  await expect(async () => {
    await page.getByRole('button', { name: '2 stars' }).click({ timeout: 3_000 });
    // Three stars or fewer do not move on by themselves; the customer presses Next.
    const next = page.getByRole('button', { name: 'Next', exact: true });
    await expect(skip.or(submit).or(next).first()).toBeVisible({ timeout: 4_000 });
    if (await next.isVisible()) await next.click();
    await expect(skip.or(submit)).toBeVisible({ timeout: 6_000 });
  }).toPass({ timeout: 40_000 });
  if (await skip.isVisible()) {
    // The branch has review keywords, so the customer walks the five steps. No chips and no
    // words of their own on step 3 keeps the AI drafts out of it (no credit spent): the
    // customer writes the review on the last step instead.
    await skip.click();
    await writeOwn.click();
    await page.getByLabel('Your review').fill(comment);
    await page.getByRole('button', { name: 'Send feedback' }).click();
  } else {
    await page.getByLabel('Anything you would like to tell us?').fill(comment);
    await page.getByRole('button', { name: 'Submit feedback' }).click();
  }

  await expect(page.getByText('Thank you for your feedback')).toBeVisible();
  await expect(page.getByText(/We are sorry we let you down/)).toBeVisible();
  const google = page.getByRole('link', { name: 'Share your experience on Google' });
  await expect(google).toHaveAttribute('href', reviewUrl);
  await page.waitForTimeout(1_500);

  // The address the new tab asks for is what matters; Google itself may be blocked in a local run.
  const opened = context.waitForEvent(
    'request',
    (request) => request.isNavigationRequest() && request.url().startsWith(reviewUrl),
  );
  const popupPromise = context.waitForEvent('page');
  await google.click();
  const popup = await popupPromise;
  await opened;
  await expect(
    page.getByText('Comment copied. On Google, tap the review box and paste it.'),
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(comment);
  await page.waitForTimeout(2_000);
  await popup.close();

  // Single use: submitting spends the link, so reopening it no longer shows the form.
  await page.reload();
  await expect(page.getByText('This link is no longer active')).toBeVisible();
  await expect(page.getByText('How was your experience?')).toHaveCount(0);
  await context.close();
});
