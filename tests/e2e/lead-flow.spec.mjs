import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { test, expect as baseExpect } from '@playwright/test';
import { createDemoSessionProvider, demoJson } from './demo-api.mjs';
import { isLeadFlowReadRpc } from '../../scripts/lead-flow-read-rpcs.mjs';
import { financeBooking, insureBooking } from '../../scripts/desk-flows.mjs';

// `next dev` compiles each route and its client chunks on first visit, which
// can take several seconds per page. Assertions wait long enough for that
// one-time compile instead of reporting it as a missing CRM record.
const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 45_000 });

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const runId = Date.now().toString(36);
const customerName = `Amal browser QA ${runId}`;
const edgeCustomerName = `Amal edge QA ${runId}`;
const followupCustomerName = `Amal follow-up QA ${runId}`;
const cancelledFollowupCustomerName = `Amal cancel follow-up QA ${runId}`;
const handoffCancellationCustomerName = `Amal transfer cancel QA ${runId}`;
const quickBookCustomerName = `Amal quick book QA ${runId}`;
const rowBookCustomerName = `Amal row book QA ${runId}`;
const leadBookCustomerName = `Amal lead book QA ${runId}`;
// Keep the requested Amal mobile on the primary end-to-end lead. Edge fixtures
// use distinct valid mobiles so repeated runs do not build one enormous phone
// group and distort the queue/search behavior being tested.
const edgePhoneSeed = Date.now() % 1_000_000_000;
const edgePhone = (offset) =>
  `+91 8${String((edgePhoneSeed + offset) % 1_000_000_000).padStart(9, '0')}`;
// A full local run owns one fresh lead from Telecaller creation through
// delivery. Supplying this variable remains useful for focused reruns against
// an existing lead, but must not be required for the complete suite.
const salesFlowLeadName = process.env.E2E_SALES_FLOW_LEAD ?? customerName;
// A delivered unit can never be allocated again, so a fixed demo VIN breaks
// every run after the first. The allocation step selects a currently AVAILABLE
// unit and records it here for the delivery step of the same serial run.
let allocationVin = process.env.E2E_ALLOCATION_VIN ?? null;

function readLocalEnv() {
  try {
    return Object.fromEntries(
      readFileSync(new URL('../../.env', import.meta.url), 'utf8')
        .split(/\r?\n/)
        .filter((line) => !line.trimStart().startsWith('#'))
        .map((line) => line.match(/^([A-Z0-9_]+)=(.*)$/))
        .filter(Boolean)
        .map((match) => [match[1], match[2]]),
    );
  } catch {
    return {};
  }
}

/** The local stack's anon key (infra/compose/local.env), the one `npm run dev:local` uses. */
function localAnonKey() {
  try {
    const line = readFileSync(new URL('../../infra/compose/local.env', import.meta.url), 'utf8')
      .split(/\r?\n/)
      .findLast((row) => row.startsWith('ANON_KEY='));
    return line?.slice('ANON_KEY='.length).replace(/^"(.*)"$/, '$1') || null;
  } catch {
    return null;
  }
}

const localEnv = readLocalEnv();
// The local crm-api by default (this branch is self-hosted); .env still names the old hosted
// project, which no longer has the CRM's functions. Override with SUPABASE_URL / ..._ANON_KEY.
const demoProjectUrl = (process.env.SUPABASE_URL ?? 'http://localhost:56080').replace(/\/$/, '');
const demoAnonKey =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
  (process.env.SUPABASE_URL ? localEnv.NEXT_PUBLIC_SUPABASE_ANON_KEY : localAnonKey());
const demoPassword = process.env.DEMO_TEST_PASSWORD ?? localEnv.DEMO_TEST_PASSWORD;

const demoSessionFor = createDemoSessionProvider({
  projectUrl: demoProjectUrl,
  anonKey: demoAnonKey,
  password: demoPassword,
});

async function demoRows(accessToken, table, query) {
  return demoJson(
    await fetch(`${demoProjectUrl}/rest/v1/${table}?${new URLSearchParams(query)}`, {
      headers: { apikey: demoAnonKey, authorization: `Bearer ${accessToken}` },
    }),
  );
}

async function demoRpc(accessToken, name, body) {
  return demoJson(
    await fetch(`${demoProjectUrl}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: {
        apikey: demoAnonKey,
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );
}

async function demoEdge(accessToken, name, body) {
  const envelope = await demoJson(
    await fetch(`${demoProjectUrl}/functions/v1/${name}`, {
      method: 'POST',
      headers: {
        apikey: demoAnonKey,
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );
  if (!envelope?.ok) throw new Error(`${name}: ${JSON.stringify(envelope?.error)}`);
  return envelope.data;
}

/** The newest booking of the flow's Sales lead. */
async function salesFlowBookingId(page) {
  const leadId = await salesLeadId(page, salesFlowLeadName);
  const [booking] = await demoRows(await demoSessionFor('sales_consultant'), 'bookings', {
    select: 'id',
    lead_id: `eq.${leadId}`,
    deleted_at: 'is.null',
    order: 'created_at.desc',
    limit: '1',
  });
  expect(booking?.id, 'The Sales lead must have a booking.').toBeTruthy();
  return booking.id;
}

async function prepareIsolatedTestDrive(page) {
  const token = await demoSessionFor('sales_consultant');
  const context = await demoRpc(token, 'get_workspace_bootstrap', {});
  const active = await demoRows(token, 'test_drives', {
    select: 'id,appointment_id,lead_id',
    assigned_user_id: `eq.${context.user_id}`,
    status: 'eq.ACTIVE',
    limit: '1',
  });
  if (active.length) {
    const [appointment] = await demoRows(token, 'test_drive_appointments', {
      select: 'vehicle_registration,start_location,destination',
      id: `eq.${active[0].appointment_id}`,
    });
    const [lead] = await demoRows(token, 'leads', {
      select: 'customer_name',
      id: `eq.${active[0].lead_id}`,
    });
    const seededFixture =
      /^KA 01 TD \d+$/.test(appointment?.vehicle_registration ?? '') &&
      appointment?.destination?.label === 'Customer home route' &&
      appointment?.start_location?.label === 'Showroom';
    const abandonedQa =
      /^Amal browser QA /.test(lead?.customer_name ?? '') &&
      /^KA QA /.test(appointment?.vehicle_registration ?? '');
    if (!seededFixture && !abandonedQa)
      throw new Error('An unrelated active drive requires a separate isolated test actor.');
    await page.goto(
      `${baseURL}/sales-consultant/test-drives?view=all&q=${encodeURIComponent(lead.customer_name)}`,
    );
    const activeRow = matchingRows(page, lead.customer_name)
      .filter({ has: page.getByText(statusText('ACTIVE')) })
      .first();
    await activeRow.getByRole('button', { name: 'Test-drive actions' }).click();
    await page.getByRole('menuitem', { name: 'Cancel test drive' }).click();
    const cancellation = page.getByRole('dialog', { name: 'Cancel active test drive' });
    await cancellation
      .getByLabel('Reason')
      .fill(
        'Isolated browser QA: end the seeded or abandoned QA drive before starting a fresh drive.',
      );
    await cancellation.getByRole('button', { name: 'Cancel active drive' }).click();
    await expect(cancellation).toBeHidden();
  }
  // Each run chooses a free consultant window, preserving schedule-conflict
  // guards and previous test history instead of repeatedly using the same slot.
  const start = Date.now() + 72 * 60 * 60_000;
  const appointments = await demoRows(token, 'test_drive_appointments', {
    select: 'scheduled_at,expected_duration_minutes',
    assigned_user_id: `eq.${context.user_id}`,
    status: 'in.(SCHEDULED,ACTIVE)',
    scheduled_at: `gte.${new Date(start - 3 * 60 * 60_000).toISOString()}`,
    order: 'scheduled_at.asc',
    limit: '100',
  });
  for (let n = 0; n < 96; n++) {
    const proposed = start + n * 60 * 60_000;
    if (
      !appointments.some(
        (a) =>
          Math.abs(Date.parse(a.scheduled_at) - proposed) <
          Math.max(120, a.expected_duration_minutes ?? 45) * 60_000,
      )
    )
      return dateTimeLocalInput(proposed);
  }
  throw new Error('No isolated consultant test-drive window is available.');
}

async function provisionFlowStock(leadId) {
  const [salesToken, inventoryToken] = await Promise.all([
    demoSessionFor('sales_consultant'),
    demoSessionFor('inventory_manager'),
  ]);
  const [lead] = await demoRows(salesToken, 'leads', {
    select: 'organization_id,branch_id',
    id: `eq.${leadId}`,
    deleted_at: 'is.null',
    limit: '1',
  });
  if (!lead?.organization_id || !lead?.branch_id) {
    throw new Error('The browser-flow lead is missing its organization or branch.');
  }
  const [template] = await demoRows(inventoryToken, 'stock_units', {
    select: 'variant_id',
    organization_id: `eq.${lead.organization_id}`,
    branch_id: `eq.${lead.branch_id}`,
    deleted_at: 'is.null',
    limit: '1',
  });
  if (!template?.variant_id) {
    throw new Error('No demo vehicle variant is available for browser-flow stock.');
  }

  const createStock = async (purpose) => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 14).toUpperCase();
    const vin = `E2E${suffix}`;
    const created = await demoRpc(inventoryToken, 'create_stock_unit', {
      target_organization_id: lead.organization_id,
      target_branch_id: lead.branch_id,
      target_variant_id: template.variant_id,
      target_vin: vin,
      target_chassis_number: `E2ECH${suffix}`,
      target_engine_number: null,
      target_color: purpose,
      target_status: 'AVAILABLE',
      target_received_at: new Date().toISOString(),
      target_request_id: randomUUID(),
    });
    return { ...created, vin };
  };

  const [testDriveStock, bookingStock] = await Promise.all([
    createStock('Daytona Grey'),
    createStock('Pristine White'),
  ]);
  allocationVin = bookingStock.vin;
  return testDriveStock;
}

// CI and ordinary local runs use Playwright's managed Chromium. This opt-in is
// only for a workstation whose managed browser download is still in progress.
if (process.env.E2E_CHROMIUM_EXECUTABLE) {
  const visibleBrowser = process.env.E2E_VISIBLE_BROWSER === 'true';
  // `x,y` of the display to open on, e.g. `1920,0` for a right-hand monitor.
  // Native Wayland Chromium ignores --window-position and the compositor opens
  // it wherever the cursor is, so a pinned position runs it through XWayland.
  const windowPosition = process.env.E2E_WINDOW_POSITION;
  test.use({
    launchOptions: {
      executablePath: process.env.E2E_CHROMIUM_EXECUTABLE,
      // Keeps an observed local run on one display at full usable size.
      // CI/headless runs do not opt into these desktop-window arguments.
      ...(visibleBrowser
        ? {
            headless: false,
            // Optional pause (ms) before every action so a watched run can be followed.
            ...(Number(process.env.E2E_SLOW_MO) > 0
              ? { slowMo: Number(process.env.E2E_SLOW_MO) }
              : {}),
            args: [
              '--start-fullscreen',
              `--window-position=${windowPosition ?? '0,0'}`,
              '--window-size=1920,1080',
              // A distinct WM_CLASS lets a local window-manager rule keep this
              // window from taking keyboard focus; Playwright drives input over
              // CDP, so the run never needs OS focus.
              ...(windowPosition ? ['--ozone-platform=x11', '--class=gdm-e2e'] : []),
            ],
          }
        : {}),
    },
    ...(visibleBrowser ? { viewport: null } : {}),
  });
}

// Follow-ups this suite schedules 24 hours ahead come due on a later run, and
// the reminder manager then opens a modal "Follow-up due now" over whatever
// page the test is on. A user dismisses it and carries on; so does the suite.
test.beforeEach(async ({ page }) => {
  const failedLeadReads = [];
  page.on('response', (response) => {
    if (!response.url().endsWith('/rpc/get_lead_workspace_page_v2') || response.ok()) return;
    failedLeadReads.push(response.json().catch(() => ({ code: 'UNREADABLE_ERROR' })));
  });
  // A dropped connection has no response at all; record why, so a failure
  // here names its cause instead of "without a retryable statement cancellation".
  page.on('requestfailed', (request) => {
    if (!request.url().endsWith('/rpc/get_lead_workspace_page_v2')) return;
    const reason = request.failure()?.errorText ?? 'unknown';
    console.log(`Lead-list read failed in transport: ${reason}`);
    // ERR_ABORTED is also every routine cancellation (navigation, a newer
    // search); it is logged but does not decide whether to retry.
    if (!reason.includes('ERR_ABORTED'))
      failedLeadReads.push(Promise.resolve({ code: `TRANSPORT:${reason}` }));
  });
  // A cancelled SELECT has no side effects. Exercise the existing user retry
  // once when the provider cancels a read; every other failure remains fatal.
  await page.addLocatorHandler(
    page.getByRole('heading', { name: 'Leads are not available yet', exact: true }),
    async () => {
      const failures = await Promise.all(failedLeadReads);
      if (!failures.length || failures.some((failure) => failure.code !== '57014')) {
        throw new Error(
          `Lead workspace failed without a retryable statement cancellation: ${
            failures.map((failure) => failure.code).join(', ') || 'no failed request recorded'
          }.`,
        );
      }
      console.log('Retrying one cancelled lead-list read through Try again.');
      await page.getByRole('button', { name: 'Try again', exact: true }).click();
    },
    { times: 1 },
  );
  // The page names a read that timed out in the browser (no response, so
  // nothing above records it) as transient itself. Retry that once as well.
  await page.addLocatorHandler(
    page.getByRole('heading', { name: 'Leads are taking longer than usual', exact: true }),
    async () => {
      console.log('Retrying one timed-out lead-list read through Try again.');
      await page.getByRole('button', { name: 'Try again', exact: true }).click();
    },
    { times: 1 },
  );
  await page.addLocatorHandler(
    page.getByRole('dialog', { name: 'Follow-up due now' }),
    async (reminder) => {
      await reminder.getByRole('button', { name: 'Dismiss' }).click();
    },
    // The next queued reminder can reuse this dialog immediately. Let the
    // action retry and invoke the handler again instead of waiting for a gap.
    { noWaitAfter: true },
  );
});

// Opt-in: `E2E_API_TIMINGS=<file>` appends one JSON line per Supabase RPC or
// Edge Function call the flow makes (name, status, milliseconds, test), so a
// run shows which APIs the real workflow waits on.
const apiTimingsFile = process.env.E2E_API_TIMINGS;
if (apiTimingsFile) {
  test.beforeEach(async ({ page }, testInfo) => {
    page.on('requestfinished', (request) => {
      const match = request.url().match(/\/(rest\/v1\/rpc|functions\/v1)\/([^?/]+)/);
      if (!match) return;
      const timing = request.timing();
      if (timing.responseEnd < 0) return;
      const api = match[2];
      // Read RPC bodies are kept so a load test can replay the exact queries
      // the pages sent; write bodies and auth headers are never recorded.
      const isRead = match[1] === 'rest/v1/rpc' && isLeadFlowReadRpc(api);
      const role = new URL(page.url()).pathname.split('/')[1] ?? '';
      request
        .response()
        .then(async (response) => {
          // Capture a stable server error code without recording error messages,
          // auth headers or response bodies containing customer data.
          const failure =
            response && !response.ok() ? await response.json().catch(() => null) : null;
          appendFileSync(
            apiTimingsFile,
            `${JSON.stringify({
              api,
              kind: match[1] === 'functions/v1' ? 'edge' : 'rpc',
              status: response?.status() ?? 0,
              ms: Math.round(timing.responseEnd),
              test: testInfo.title,
              role,
              ...(failure?.code ? { errorCode: failure.code } : {}),
              ...(isRead ? { body: request.postData() ?? '{}' } : {}),
            })}\n`,
          );
        })
        .catch(() => {});
    });
    // Aborted or failed calls never finish, and a page that falls back to an
    // error state often only says why in the console; record both.
    page.on('requestfailed', (request) => {
      const match = request.url().match(/\/(rest\/v1\/rpc|functions\/v1|auth\/v1)\/([^?/]+)/);
      if (!match) return;
      appendFileSync(
        apiTimingsFile,
        `${JSON.stringify({ api: match[2], failed: request.failure()?.errorText ?? 'unknown', test: testInfo.title })}\n`,
      );
    });
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      appendFileSync(
        apiTimingsFile,
        `${JSON.stringify({ console: message.text().slice(0, 500), test: testInfo.title })}\n`,
      );
    });
  });
}

async function gotoWithAbortRetry(page, url, options) {
  try {
    return await page.goto(url, options);
  } catch (error) {
    // Supabase role switching can finish an auth redirect at the same instant
    // the next test navigation starts. Chromium reports that superseded
    // navigation as ERR_ABORTED; retry it once, while surfacing every other
    // navigation failure unchanged.
    if (!(error instanceof Error) || !error.message.includes('net::ERR_ABORTED')) throw error;
    await page.waitForTimeout(250);
    return page.goto(url, options);
  }
}

async function signInAs(page, role) {
  await gotoWithAbortRetry(page, `${baseURL}/login`);
  await page.getByRole('button', { name: /Open development role switcher/ }).click();
  const roleLabels = {
    telecaller: 'Telecaller / BDC Executive',
    'sales-consultant': 'Sales Consultant',
    inventory: 'Inventory Manager',
    finance: 'Finance Manager',
    insurance: 'Insurance Manager',
    rto: 'RTO Manager',
    delivery: 'Delivery Manager',
  };
  await page.getByRole('button', { name: roleLabels[role] }).click();
  const dashboardUrl = new RegExp(`/${role}/dashboard`);
  try {
    await page.waitForURL(dashboardUrl, { timeout: 30_000 });
  } catch {
    // Development demo login replaces the session cookie, then the access gate
    // immediately queries Supabase. During a local rebuild that first query can
    // briefly fail even though the new session is valid; use the gate's own
    // retry rather than misreporting it as a CRM workflow failure.
    const retryAccess = page.getByRole('button', { name: 'Check again' });
    if (await retryAccess.isVisible().catch(() => false)) {
      await retryAccess.click();
    } else {
      // The demo login has already written its local session before the
      // redirect. A local Next dev navigation can occasionally stall at `/`
      // without rendering the access gate, so re-enter at the intended route.
      await page.goto(`${baseURL}/${role}/dashboard`, { waitUntil: 'domcontentloaded' });
    }
    await page.waitForURL(dashboardUrl, { timeout: 30_000 });
  }
}

async function searchForLead(page) {
  const search = await leadSearchField(page);
  await search.fill(customerName);
}

async function saveDraftQuotation(page) {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.url().includes('/rest/v1/rpc/save_quotation') &&
      response.request().method() === 'POST',
    { timeout: 30_000 },
  );
  const [response] = await Promise.all([
    responsePromise,
    page.getByRole('button', { name: 'Save Draft', exact: true }).first().click(),
  ]);
  expect(response.ok(), `Quotation save returned HTTP ${response.status()}`).toBe(true);
  const saved = await response.json();
  expect(saved.id, 'The server must confirm the saved quotation before navigation.').toBeTruthy();
  expect(saved.status).toBe('DRAFT');
  // The button becomes "Saving…" immediately; its old label disappearing is
  // not a persistence acknowledgement. The editor closes only on success.
  await expect(page.getByRole('heading', { name: 'Create Quotation', exact: true })).toBeHidden();
}

async function openManualLeadDialog(page) {
  await gotoWithAbortRetry(page, `${baseURL}/telecaller/my-leads`);
  await page.getByRole('button', { name: 'Add lead' }).click();
  return page.getByRole('dialog', { name: 'Add lead' });
}

// Interested model is required on a hand-entered lead; any catalogue model will do.
async function chooseInterestedModel(createDialog) {
  await createDialog.getByRole('combobox', { name: 'Interested model' }).click();
  const option = createDialog.page().getByRole('option').first();
  await expect(option).toBeVisible({ timeout: 30_000 });
  await option.click();
}

function dateTimeLocalInput(timestamp) {
  const date = new Date(timestamp);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function futureDateTimeInput(hours = 24) {
  return dateTimeLocalInput(Date.now() + hours * 60 * 60_000);
}

// StatusBadge shows an enum as a label ("READY" -> "Ready", "NO_SHOW" -> "No show"); match
// either form, so a test does not depend on how a status is cased.
function statusText(status) {
  const label = status.replaceAll('_', ' ');
  return new RegExp(`^(${escapeRegExp(status)}|${escapeRegExp(label)})$`, 'i');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchingRows(page, leadName) {
  return page.locator('tbody tr').filter({ hasText: leadName });
}

async function selectQuickView(page, label, status) {
  // Tabs use sentence case ("Transferred to sales") while stage badges keep "Transferred to Sales".
  await page
    .getByRole('tab', { name: new RegExp(`^${escapeRegExp(label)}\\s+\\d+$`, 'i') })
    .click();
  await expect
    .poll(() => {
      const actual = new URL(page.url()).searchParams.get('status');
      return status === 'all' ? actual === null || actual === 'all' : actual === status;
    })
    .toBe(true);
}

async function expectLeadInQuickView(page, leadName, label, status) {
  await selectQuickView(page, label, status);
  const search = await leadSearchField(page);
  await search.fill('');
  await search.fill(leadName);
  await expect(matchingRows(page, leadName)).toHaveCount(1, { timeout: 30_000 });
}

async function expectLeadOutsideQuickView(page, leadName, label, status) {
  await selectQuickView(page, label, status);
  const search = await leadSearchField(page);
  await search.fill('');
  await search.fill(leadName);
  await expect(matchingRows(page, leadName)).toHaveCount(0, { timeout: 30_000 });
}

// With a WhatsApp provider connected, the row control opens a channel menu and
// the click-to-chat link moves to its "WhatsApp on my phone" item. Without one,
// the control is that link itself.
async function whatsAppPhoneLink(page, control) {
  if ((await control.evaluate((element) => element.tagName)) !== 'BUTTON') return control;
  await control.click();
  return page.getByRole('menuitem', { name: 'WhatsApp on my phone' });
}

async function clickWhatsAppWithoutLeavingCrm(page, control) {
  const whatsapp = await whatsAppPhoneLink(page, control);
  // Preserve the real click so Radix closes the menu and the CRM records
  // contact. Preventing its default also prevents Radix's selection handler,
  // leaving the modal menu open over all subsequent workflow actions.
  const popupPromise = page.waitForEvent('popup');
  await whatsapp.click();
  const popup = await popupPromise;
  await popup.close();
}

async function createAndLinkQaCustomer(page, reason) {
  const dialog = page.getByRole('dialog', {
    name: /Create customer|Review possible customer match/,
  });
  await expect(dialog).toBeVisible();
  const separateCustomer = dialog.getByRole('radio', { name: /^Create a separate customer/ });
  const createCustomer = dialog.getByRole('button', { name: 'Create and link customer' });
  // Wait for the match lookup. A shared demo phone requires an explicit
  // decision; a unique phone proceeds directly to creating its customer.
  await expect(separateCustomer.or(createCustomer)).toBeVisible();
  if (await separateCustomer.isVisible()) {
    await separateCustomer.click();
    await dialog.getByLabel(/Decision reason/).fill(reason);
  }
  await expect(createCustomer).toBeEnabled();
  const submitDecision = async () => {
    const response = page.waitForResponse((result) =>
      result.url().endsWith('/rpc/resolve_lead_customer'),
    );
    await createCustomer.click();
    return response;
  };
  let decisionResponse = await submitDecision();
  if (!decisionResponse.ok()) {
    const failure = await decisionResponse.json();
    if (failure.code !== '57014') throw new Error(`Customer decision refused: ${failure.code}`);
    console.log('Retrying one cancelled customer decision through Create and link customer.');
    decisionResponse = await submitDecision();
  }
  expect(decisionResponse.ok(), `Customer decision HTTP ${decisionResponse.status()}`).toBe(true);
  await page.waitForURL(/\/telecaller\/customers\//);
  await expect(dialog).toBeHidden();
}

async function selectFlowSalesConsultant(page, handoff, roleKey = 'sales_consultant') {
  const token = await demoSessionFor(roleKey);
  const context = await demoRpc(token, 'get_workspace_bootstrap', {});
  const [consultant] = await demoRows(token, 'profiles', {
    select: 'full_name',
    id: `eq.${context.user_id}`,
    limit: '1',
  });
  expect(consultant?.full_name, 'The receiving demo consultant must have a profile.').toBeTruthy();
  await expect(handoff.getByText('Loading the team’s Sales Consultants…')).toBeHidden();
  const picker = handoff.getByRole('combobox', { name: 'Sales Consultant' });
  await expect(picker).toBeVisible();
  const retry = handoff.getByRole('button', { name: /^(Retry|Retry consultant list)$/ });
  if (await retry.isVisible()) await retry.click();
  await expect(picker).toBeEnabled();
  await picker.click();
  await page
    .getByRole('option', { name: new RegExp(`^${escapeRegExp(consultant.full_name)} ·`) })
    .click();
  return { userId: context.user_id, name: consultant.full_name };
}

async function leadSearchField(page) {
  const search = page.getByPlaceholder('Search by name or mobile…');
  // Two automatic read attempts plus the single confirmed-cancellation UI
  // retry can exceed the action's 30-second budget. Wait for the real list
  // before typing; persistent or non-retryable errors still fail the test.
  await expect(search).toBeVisible({ timeout: 90_000 });
  return search;
}

async function salesLeadId(page, leadName) {
  await page.goto(`${baseURL}/sales-consultant/my-leads?status=all`);
  await (await leadSearchField(page)).fill(leadName);
  const row = matchingRows(page, leadName).first();
  await expect(row).toContainText(leadName, { timeout: 30_000 });
  const href = await row
    .locator('a[href*="/sales-consultant/leads/"]')
    .first()
    .getAttribute('href');
  const leadId = href?.match(/\/sales-consultant\/leads\/([0-9a-f-]{36})(?:[?#]|$)/i)?.[1];
  expect(leadId, 'The Sales lead row must link to its lead detail record.').toBeTruthy();
  return leadId;
}

/** Telecaller creates, contacts, links and hands a fresh lead to Sales. */
async function handOverNewSalesLead(page, customerName, phone) {
  await signInAs(page, 'telecaller');
  const createDialog = await openManualLeadDialog(page);
  await createDialog.getByLabel('Customer name').fill(customerName);
  await createDialog.getByLabel('Phone').fill(phone);
  await chooseInterestedModel(createDialog);
  await createDialog.getByRole('button', { name: 'Create lead' }).click();
  await expect(createDialog).toBeHidden({ timeout: 25_000 });
  await (await leadSearchField(page)).fill(customerName);
  const row = matchingRows(page, customerName).first();
  await clickWhatsAppWithoutLeavingCrm(page, row.getByLabel(`WhatsApp ${customerName}`));
  await expect(row.getByText('Contacted', { exact: true })).toBeVisible({ timeout: 30_000 });
  await row.getByLabel(`Review possible customer match for ${customerName}`).click();
  await createAndLinkQaCustomer(
    page,
    'Different synthetic QA customer sharing the demo phone for a Sales booking path.',
  );
  await page.goto(`${baseURL}/telecaller/my-leads`);
  await (await leadSearchField(page)).fill(customerName);
  const linkedRow = matchingRows(page, customerName).first();
  await linkedRow.getByLabel(`Transfer ${customerName} to Sales`).click();
  const handoff = page.getByRole('dialog', { name: 'Transfer to Sales' });
  await handoff.getByLabel('Reason').fill('Customer ready to book on the spot.');
  await selectFlowSalesConsultant(page, handoff);
  const submitHandoff = async () => {
    const response = page.waitForResponse((result) =>
      result.url().endsWith('/rpc/transfer_lead_to_sales'),
    );
    await handoff.getByRole('button', { name: 'Transfer to Sales' }).click();
    return response;
  };
  let handoffResponse = await submitHandoff();
  if (!handoffResponse.ok()) {
    const failure = await handoffResponse.json();
    // A confirmed PostgreSQL cancellation rolls back the whole RPC. Retry the
    // user's submit once; never retry unknown outcomes or domain refusals.
    if (failure.code !== '57014') throw new Error(`Sales handoff refused: ${failure.code}`);
    console.log('Retrying one cancelled Sales handoff through Transfer to Sales.');
    handoffResponse = await submitHandoff();
  }
  expect(handoffResponse.ok(), `Sales handoff HTTP ${handoffResponse.status()}`).toBe(true);
  await expect(handoff).toBeHidden({ timeout: 25_000 });
}

/** Fills the quotation screen for a lead opened from `?action=create&lead=`. */
async function fillQuotationPricing(page, customerName, vehiclePrice) {
  const customer = page.getByRole('combobox', { name: 'Customer opportunity' });
  await expect(customer).toHaveText(customerName, { timeout: 35_000 });
  // A resolved customer establishes the branch. Wait for that branch's model
  // options before deciding between the dropdown and the manual fallback.
  await expect(page.getByRole('status', { name: 'Loading model options' })).toBeHidden();
  const manualModel = page.getByRole('textbox', { name: 'Enter model' });
  if (await manualModel.isVisible().catch(() => false)) {
    await manualModel.fill('Browser QA Sedan');
  } else {
    await page.getByRole('combobox').nth(1).click();
    const modelOption = page.getByRole('option').first();
    await expect(modelOption).toBeVisible({ timeout: 30_000 });
    await modelOption.click();
  }
  await page.locator('#quotation-vehicle').fill(String(vehiclePrice));
  await page
    .locator('#quotation-validity')
    .fill(new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString().slice(0, 10));
}

/**
 * A lead's handoff can leave an open follow-up, and advancing the lead asks for
 * it to be resolved first. Cancels it when asked; otherwise does nothing.
 */
async function resolveFollowupGuard(page, next) {
  const guard = page.getByRole('dialog', { name: 'Follow-up still pending' });
  await expect(next.or(guard)).toBeVisible({ timeout: 30_000 });
  if (!(await guard.isVisible())) return;
  await guard.getByRole('button', { name: 'Cancel follow-up' }).click();
  const cancel = page.getByRole('dialog', { name: 'Cancel follow-up' });
  await cancel.getByLabel('Cancellation reason').fill('Customer is booking now.');
  await cancel.getByRole('button', { name: 'Confirm cancellation' }).click();
  await expect(cancel).toBeHidden({ timeout: 25_000 });
  await expect(next).toBeVisible({ timeout: 30_000 });
}

async function confirmBookingDialog(page, customerName) {
  const booking = page.getByRole('dialog', { name: 'Create booking' });
  await expect(booking.locator('#booking-amount')).not.toHaveValue('');
  await booking
    .locator('#delivery-date')
    .fill(new Date(Date.now() + 40 * 24 * 60 * 60_000).toISOString().slice(0, 10));
  await booking.getByRole('button', { name: 'Create booking' }).click();
  await expect(booking).toBeHidden({ timeout: 25_000 });
  await page.goto(`${baseURL}/sales-consultant/bookings?q=${encodeURIComponent(customerName)}`);
  // Navigation mounts a fresh bookings query. Its automatic read retry can
  // outlast 25 seconds on the demo provider; never retry the successful write.
  await expect(
    matchingRows(page, customerName).first().getByText(statusText('CONFIRMED')),
  ).toBeVisible({ timeout: 90_000 });
}

async function createOperationalCase(page, role, route, caseName) {
  await signInAs(page, role);
  await page.goto(`${baseURL}/${role}/${route}?status=all`);
  await page.getByPlaceholder('Search this department').fill(salesFlowLeadName);
  let row = matchingRows(page, salesFlowLeadName).first();
  if (!(await row.isVisible().catch(() => false))) {
    await page.getByRole('button', { name: 'Create case' }).click();
    const dialog = page.getByRole('dialog', { name: `Create ${caseName} case` });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('combobox', { name: 'Booking' }).click();
    // SearchSelect renders its search box and list in a portal, outside the Dialog.
    await page
      .getByRole('textbox', { name: 'Booking number, customer or phone' })
      .fill(salesFlowLeadName);
    const option = page
      .getByRole('option', { name: new RegExp(escapeRegExp(salesFlowLeadName)) })
      .first();
    await expect(option).toBeVisible({ timeout: 25_000 });
    await option.click();
    await dialog.locator('#case-due-at').fill(futureDateTimeInput(96));
    await dialog.locator('#case-notes').fill(`Browser QA ${caseName.toLowerCase()} case.`);
    await dialog.getByRole('button', { name: 'Create case' }).click();
    await expect(dialog).toBeHidden({ timeout: 25_000 });
    row = matchingRows(page, salesFlowLeadName).first();
  }
  await expect(row).toContainText(salesFlowLeadName, { timeout: 25_000 });
  return openOperationalCase(page, caseName);
}

async function openOperationalCase(page, caseName) {
  const existingSheet = page.getByRole('dialog', { name: `${caseName} case` });
  if (await existingSheet.isVisible().catch(() => false)) {
    await expect(
      existingSheet.getByText(new RegExp(`^${escapeRegExp(caseName)} case$`, 'i')),
    ).toBeVisible({ timeout: 60_000 });
    await expect(existingSheet.getByText('Loading scoped case data.', { exact: true })).toBeHidden({
      timeout: 60_000,
    });
    return existingSheet;
  }
  const row = matchingRows(page, salesFlowLeadName).first();
  await expect(row).toContainText(salesFlowLeadName, { timeout: 25_000 });
  await row.getByRole('button').first().click();
  // Radix Sheet names differ slightly between browser engines; its modal role
  // is stable and the title is verified independently below.
  const sheet = page.locator('[role="dialog"]').last();
  await expect(sheet).toBeVisible({ timeout: 25_000 });
  await expect(sheet.getByText(new RegExp(`^${escapeRegExp(caseName)} case$`, 'i'))).toBeVisible({
    timeout: 60_000,
  });
  await expect(sheet.getByText('Loading scoped case data.', { exact: true })).toBeHidden({
    timeout: 60_000,
  });
  return sheet;
}

async function uploadCaseProof(page, sheet) {
  // Presign, object-store PUT and finalize are sequential. Under provider
  // latency the presign alone can take 20+ seconds, so each observer must span
  // the complete upload chain rather than expiring at the old 30-second mark.
  const uploadTimeout = 90_000;
  const upload = sheet.locator('input[type="file"]');
  await expect(upload).toBeAttached();
  const failedRequests = [];
  // A Tigris signed URL (any S3-compatible store) carries X-Amz-Signature.
  const isSignedUpload = (url) => new URL(url).searchParams.has('X-Amz-Signature');
  const onRequestFailed = (request) => {
    if (isSignedUpload(request.url()) || request.url().includes('/functions/v1/')) {
      failedRequests.push(
        `${new URL(request.url()).hostname}: ${request.failure()?.errorText}; headers=${Object.keys(request.headers()).sort().join(',')}`,
      );
    }
  };
  page.on('requestfailed', onRequestFailed);
  const presignResponse = page.waitForResponse(
    (response) => response.url().includes('/functions/v1/presign-upload'),
    { timeout: uploadTimeout },
  );
  const storageResponse = page.waitForResponse(
    (response) => isSignedUpload(response.url()) && response.request().method() === 'PUT',
    { timeout: uploadTimeout },
  );
  const finalizeResponse = page.waitForResponse(
    (response) => response.url().includes('/functions/v1/object-upload-finalize'),
    { timeout: uploadTimeout },
  );
  await upload.setInputFiles('public/logo.webp');
  const presigned = await presignResponse;
  expect(presigned.status(), 'The document service must issue a signed upload URL.').toBe(201);
  const presignBody = await presigned.json();
  const signedUrl = new URL(presignBody.data.upload_url);
  console.log(
    `Signed upload host: ${signedUrl.host}; headers=${signedUrl.searchParams.get('X-Amz-SignedHeaders')}`,
  );
  let uploaded;
  try {
    uploaded = await storageResponse;
  } catch (error) {
    console.log(`Signed upload request failures: ${failedRequests.join('; ') || 'none'}`);
    throw error;
  }
  if (!uploaded.ok()) {
    throw new Error(
      `Signed document upload failed with HTTP ${uploaded.status()}: ${(await uploaded.text()).slice(0, 500)}`,
    );
  }
  const finalized = await finalizeResponse;
  if (finalized.status() !== 201) {
    const body = await finalized.json().catch(() => null);
    throw new Error(
      `Document upload finalization failed with HTTP ${finalized.status()}: ${JSON.stringify(body)}`,
    );
  }
  try {
    await expect(sheet.getByRole('paragraph').filter({ hasText: 'logo.webp' }).first()).toBeVisible(
      { timeout: 30_000 },
    );
  } catch (error) {
    console.log(`Document upload request failures: ${failedRequests.join('; ') || 'none'}`);
    throw error;
  } finally {
    page.off('requestfailed', onRequestFailed);
  }
}

async function progressCase(sheet, nextStatus, patch = {}) {
  const statusPicker = sheet.getByRole('combobox').first();
  await statusPicker.click();
  const option = sheet
    .page()
    .getByRole('option', { name: statusText(nextStatus) })
    .last();
  await expect(option).toBeVisible({ timeout: 25_000 });
  await option.click();
  for (const [id, value] of Object.entries(patch)) {
    await sheet.locator(`#case-${id}`).fill(value);
  }
  await sheet.locator('#case-change-reason').fill(`Browser QA transition to ${nextStatus}.`);
  const update = sheet
    .page()
    .waitForResponse((response) => response.url().includes('/rpc/update_operational_case'), {
      timeout: 30_000,
    });
  await sheet.getByRole('button', { name: 'Save changes' }).click();
  const updateResponse = await update;
  if (!updateResponse.ok()) {
    throw new Error(
      `Operational case transition to ${nextStatus} failed: ${updateResponse.status()} ${JSON.stringify(await updateResponse.json())}`,
    );
  }
  // The picker shows the chosen value before anything is saved, so it is not
  // proof of persistence. A successful save refetches the case list and then
  // closes the sheet itself; wait for both so the next step reopens a fresh
  // record rather than being closed by that pending close mid-action.
  // A delivered case correctly leaves Upcoming Deliveries; the delivery test
  // confirms it on the Delivered page instead.
  if (nextStatus !== 'DELIVERED') await expectCaseRowStatus(sheet.page(), nextStatus);
  await expect(sheet.page().getByRole('dialog')).toHaveCount(0, { timeout: 30_000 });
}

async function expectCaseRowStatus(page, status) {
  await expect(
    page
      .locator('tbody tr')
      .filter({ hasText: salesFlowLeadName })
      .first()
      .locator('td')
      .filter({ hasText: statusText(status) }),
  ).toHaveCount(1, { timeout: 30_000 });
}

async function caseStatus(sheet) {
  const shown = (await sheet.getByRole('combobox').first().textContent())
    ?.trim()
    .replace(/^Keep\s+/, '');
  // Labels are sentence case ("Documents pending"); compare as Title Case.
  return shown && statusLabel(shown.toUpperCase().replaceAll(' ', '_'));
}

function statusLabel(status) {
  return status
    .toLowerCase()
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

async function transitionBooking(page, targetStatus) {
  await signInAs(page, 'sales-consultant');
  await page.goto(
    `${baseURL}/sales-consultant/bookings?q=${encodeURIComponent(salesFlowLeadName)}`,
  );
  const row = matchingRows(page, salesFlowLeadName).first();
  await expect(row).toContainText(salesFlowLeadName, { timeout: 25_000 });
  const label = statusLabel(targetStatus);
  if (
    (await row
      .getByText(statusText(targetStatus))
      .isVisible()
      .catch(() => false)) ||
    (targetStatus === 'READY_FOR_DELIVERY' &&
      (await row
        .getByText(statusText('DELIVERED'))
        .isVisible()
        .catch(() => false)))
  )
    return;
  await row.getByRole('button', { name: 'Booking actions' }).click();
  await page.getByRole('menuitem', { name: label }).click();
  const transition = page.getByRole('dialog', { name: label });
  await expect(transition).toBeVisible();
  const update = page.waitForResponse(
    (response) => response.url().includes('/rpc/transition_booking_status'),
    { timeout: 30_000 },
  );
  await transition.getByRole('button', { name: `Confirm ${label}` }).click();
  const updateResponse = await update;
  if (!updateResponse.ok()) {
    throw new Error(
      `Booking transition to ${targetStatus} failed: ${updateResponse.status()} ${JSON.stringify(await updateResponse.json())}`,
    );
  }
  await expect(transition).toBeHidden({ timeout: 25_000 });
  await expect(row.getByText(statusText(targetStatus))).toBeVisible({
    timeout: 25_000,
  });
}

async function transitionStockLifecycle(page, targetStatus) {
  expect(allocationVin, 'Run the allocation step first or set E2E_ALLOCATION_VIN.').toBeTruthy();
  await signInAs(page, 'inventory');
  await page.goto(`${baseURL}/inventory/vehicle-inventory?q=${encodeURIComponent(allocationVin)}`);
  const row = page.locator('tbody tr').filter({ hasText: allocationVin }).first();
  await expect(row).toContainText(allocationVin, { timeout: 25_000 });
  const targetLabelText = new RegExp(escapeRegExp(targetStatus.replaceAll('_', ' ')), 'i');
  const alreadyAtOrBeyondTarget =
    (await row
      .getByText(statusText(targetStatus))
      .isVisible()
      .catch(() => false)) ||
    (targetStatus === 'READY_FOR_DELIVERY' &&
      (await row
        .getByText(statusText('DELIVERED'))
        .isVisible()
        .catch(() => false)));
  if (alreadyAtOrBeyondTarget) return;
  await row.getByRole('button', { name: 'Open' }).click();
  const stock = page
    .locator('[role="dialog"]')
    .filter({ has: page.getByText('Stock unit detail', { exact: true }) })
    .last();
  await expect(stock.getByText('Stock unit detail', { exact: true })).toBeVisible({
    timeout: 25_000,
  });
  // The sheet title renders before the scoped stock-detail query. The lifecycle
  // form signals that the record has fully loaded and can be mutated.
  await expect(stock.getByText('Change lifecycle status', { exact: true })).toBeVisible({
    timeout: 25_000,
  });
  const reason = stock.locator('input[placeholder="Reason"]');
  const form = reason.locator('xpath=ancestor::form');
  await form.getByRole('combobox').click();
  const option = page.locator('[role="option"]').filter({ hasText: statusText(targetStatus) });
  if (targetStatus === 'READY_FOR_DELIVERY' && (await option.count()) === 0) {
    await page.keyboard.press('Escape');
    return;
  }
  await expect(option).toBeVisible({ timeout: 25_000 });
  await option.click();
  await reason.fill(`Browser QA vehicle transition to ${targetStatus}.`);
  const update = page.waitForResponse(
    (response) => response.url().includes('/rpc/set_stock_unit_status'),
    { timeout: 30_000 },
  );
  await form.getByRole('button', { name: 'Update' }).click();
  const updateResponse = await update;
  if (!updateResponse.ok()) {
    throw new Error(
      `Stock transition to ${targetStatus} failed: ${updateResponse.status()} ${JSON.stringify(await updateResponse.json())}`,
    );
  }
  await expect(
    stock.locator('.inline-flex').filter({ hasText: targetLabelText }).first(),
  ).toContainText(targetLabelText, { timeout: 25_000 });
}

async function completeDeliveryChecklist(sheet) {
  const checklist = sheet.locator('input[type="checkbox"]');
  const total = await checklist.count();
  expect(total, 'A delivery must have its generated completion checklist.').toBeGreaterThan(0);
  const page = sheet.page();
  // Ticks are a local draft: no request per item, one save for the whole sheet.
  const saves = [];
  const onRequest = (request) => {
    if (/\/rpc\/(save_delivery_checklist|set_delivery_checklist_item)/.test(request.url())) {
      saves.push(request.url());
    }
  };
  page.on('request', onRequest);
  try {
    const open = sheet.locator('input[type="checkbox"]:not(:checked)');
    while ((await open.count()) > 0) await open.first().click();
    await expect(sheet.locator('input[type="checkbox"]:checked')).toHaveCount(total);
    expect(saves, 'Ticking checklist items must not send requests.').toHaveLength(0);

    const save = sheet.getByRole('button', { name: /^Save checklist/ });
    if (await save.isEnabled()) {
      const response = page.waitForResponse(
        (candidate) => candidate.url().includes('/rpc/save_delivery_checklist'),
        { timeout: 30_000 },
      );
      await save.click();
      const saved = await response;
      if (!saved.ok()) {
        throw new Error(
          `Delivery checklist save failed: ${saved.status()} ${JSON.stringify(await saved.json())}`,
        );
      }
      await expect(save).toBeDisabled({ timeout: 25_000 });
      expect(saves.filter((url) => url.includes('save_delivery_checklist'))).toHaveLength(1);
      expect(saves.filter((url) => url.includes('set_delivery_checklist_item'))).toHaveLength(0);
    }
    await expect(sheet.locator('input[type="checkbox"]:checked')).toHaveCount(total, {
      timeout: 25_000,
    });
  } finally {
    page.off('request', onRequest);
  }
}

async function completeDeliveryPdi(page, sheet) {
  await sheet.getByRole('button', { name: 'Open PDI Sheet' }).click();
  const pdi = page.getByRole('dialog', { name: 'Pre-Delivery Inspection (PDI)' });
  await expect(pdi).toBeVisible({ timeout: 25_000 });
  await expect(pdi.getByText('Total Points', { exact: true })).toBeVisible({ timeout: 25_000 });
  if (
    await pdi
      .getByText(statusText('PASSED'))
      .isVisible()
      .catch(() => false)
  ) {
    await pdi.getByText('Close', { exact: true }).click();
    await expect(pdi).toBeHidden({ timeout: 25_000 });
    return;
  }
  // Pass clicks are a local draft; the only PDI write is the final certify.
  const pdiWrites = [];
  const onPdiRequest = (request) => {
    if (/\/rpc\/(update_pdi_item_result|save_pdi_inspection)/.test(request.url())) {
      pdiWrites.push(request.url());
    }
  };
  page.on('request', onPdiRequest);
  const passes = pdi.getByRole('button', { name: 'Pass', exact: true });
  const pointCount = await passes.count();
  expect(pointCount, 'The PDI must load its inspection points.').toBeGreaterThan(0);
  for (let index = 0; index < pointCount; index += 1) {
    const pass = passes.nth(index);
    if (!(await pass.getAttribute('class'))?.includes('bg-emerald-600')) {
      await pass.click();
      await expect(pass).toHaveClass(/bg-emerald-600/, { timeout: 25_000 });
    }
  }
  const notes = pdi.getByPlaceholder('Overall PDI notes (optional)...');
  await expect(notes).toBeVisible({ timeout: 25_000 });
  await notes.fill('Browser QA PDI completed without defects.');
  const certification = page.waitForResponse(
    (response) => response.url().includes('/rpc/save_pdi_inspection'),
    { timeout: 30_000 },
  );
  expect(pdiWrites, 'Marking PDI points must not call the server per click.').toHaveLength(0);
  await pdi.getByRole('button', { name: 'Sign & Certify PDI' }).click();
  const certificationResponse = await certification;
  if (!certificationResponse.ok()) {
    throw new Error(
      `PDI certification failed: ${certificationResponse.status()} ${JSON.stringify(await certificationResponse.json())}`,
    );
  }
  await expect(pdi).toBeHidden({ timeout: 25_000 });
  page.off('request', onPdiRequest);
  expect(pdiWrites, 'Certifying the PDI must be a single request.').toHaveLength(1);
}

async function selectDeliverySignature(page, sheet) {
  // The progress form has status, priority, then the delivery-only signature selector.
  const picker = sheet.getByRole('combobox').nth(2);
  await picker.click();
  const proof = page.getByRole('option', { name: 'logo.webp', exact: true }).last();
  await expect(proof).toBeVisible({ timeout: 25_000 });
  await proof.click();
}

test.describe('manual lead: Telecaller to Sales', () => {
  // Each step continues the lead created by the first test. A failure must stop
  // the chain: Playwright would otherwise restart the worker, generate a new
  // runId, and report every later step against a lead that was never created.
  test.describe.configure({ mode: 'serial', timeout: 240_000 });
  // A cold scoped-case query can take tens of seconds after each persisted
  // workflow transition. Finance/RTO legitimately reopen a case several
  // times, so the suite-level limit must cover that audited work rather than
  // terminating a valid department flow midway through it.

  test('creates Amal as a Manual lead, records contact, and hands the lead to Sales', async ({
    page,
  }) => {
    await signInAs(page, 'telecaller');
    const createDialog = await openManualLeadDialog(page);
    await expect(createDialog).toBeVisible();
    await createDialog.getByLabel('Customer name').fill(customerName);
    await createDialog.getByLabel('Phone').fill('+91 85939 39234');
    await chooseInterestedModel(createDialog);
    await createDialog.getByRole('button', { name: 'Create lead' }).click();
    await expect(createDialog).toBeHidden({ timeout: 25_000 });

    await searchForLead(page);
    const row = page.locator('tbody tr').filter({ hasText: customerName }).first();
    await expect(row.getByText('New', { exact: true })).toBeVisible();
    await expect(row).toContainText('Manual');

    // A Telecaller works one active queue at a time. Assert the actual tabs,
    // not merely the All search result: a fresh enquiry is only in New.
    await expectLeadInQuickView(page, customerName, 'New', 'new-today');
    await expectLeadOutsideQuickView(page, customerName, 'Contacted', 'contacted');
    await expectLeadOutsideQuickView(page, customerName, 'Follow-up', 'follow-up');
    await expectLeadOutsideQuickView(
      page,
      customerName,
      'Transferred to Sales',
      'transferred-to-sales',
    );
    await expectLeadOutsideQuickView(page, customerName, 'Lost', 'lost');
    await selectQuickView(page, 'All', 'all');
    // Quick-view changes issue independent server queries. Reapply the
    // page-local search before using row actions so this primary lead is read
    // from the refreshed All result rather than a stale tab response.
    await searchForLead(page);

    // Pending is time-derived (24 hours without contact), so it is asserted by
    // its absence on a just-created lead rather than faking time in production.
    await expect(row.getByText('Pending', { exact: true })).toHaveCount(0);

    // The call button must be available for this customer, but opening its
    // `tel:` choice hands control to the operating system, not the CRM.
    await expect(row.getByLabel(`Call ${customerName}`, { exact: true })).toBeVisible();
    // WhatsApp is an equally valid first-contact channel and updates the same
    // Contacted workflow. Suppress its external tab so the test stays in CRM.
    const whatsapp = await whatsAppPhoneLink(page, row.getByLabel(`WhatsApp ${customerName}`));
    await expect(whatsapp).toHaveAttribute('href', /wa\.me\/918593939234/);
    // The CRM handler records the contact, while the link opens WhatsApp in a
    // separate tab. Close that external tab immediately so observed browser
    // runs never leave a misleading ERR_FAILED page on the user's display.
    await clickWhatsAppWithoutLeavingCrm(page, whatsapp);
    // The contact RPC invalidates the server-paginated lead list. A request
    // already in flight can return the pre-contact row once, so wait for the
    // subsequent fresh result rather than treating that normal race as failure.
    await expect(row.getByText('Contacted', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expectLeadInQuickView(page, customerName, 'Contacted', 'contacted');
    await expectLeadOutsideQuickView(page, customerName, 'New', 'new-today');
    await expectLeadOutsideQuickView(page, customerName, 'Follow-up', 'follow-up');
    await expectLeadOutsideQuickView(
      page,
      customerName,
      'Transferred to Sales',
      'transferred-to-sales',
    );
    await expectLeadOutsideQuickView(page, customerName, 'Lost', 'lost');
    await selectQuickView(page, 'All', 'all');

    // A lead must explicitly link to a Customer before it can enter Sales.
    // This preserves the Customer-360 ownership model instead of handoffing an
    // anonymous enquiry.
    await row.getByLabel(`Review possible customer match for ${customerName}`).click();
    await createAndLinkQaCustomer(
      page,
      'Different synthetic QA customer sharing the demo test phone.',
    );

    await page.goto(`${baseURL}/telecaller/my-leads`);
    await searchForLead(page);
    const linkedRow = page.locator('tbody tr').filter({ hasText: customerName }).first();
    await expect(linkedRow.getByText('Contacted', { exact: true })).toBeVisible();
    await linkedRow.getByLabel(`Transfer ${customerName} to Sales`).click();
    const handoff = page.getByRole('dialog', { name: 'Transfer to Sales' });
    await handoff.getByLabel('Reason').fill('Qualified during browser QA');
    await selectFlowSalesConsultant(page, handoff);
    await handoff.getByRole('button', { name: 'Transfer to Sales' }).click();
    await expect(handoff).toBeHidden();
    await expect(linkedRow.getByText('Transferred to Sales', { exact: true })).toBeVisible();
    await expectLeadInQuickView(page, customerName, 'Transferred to Sales', 'transferred-to-sales');
    await expectLeadOutsideQuickView(page, customerName, 'New', 'new-today');
    await expectLeadOutsideQuickView(page, customerName, 'Contacted', 'contacted');
    await expectLeadOutsideQuickView(page, customerName, 'Follow-up', 'follow-up');
    await expectLeadOutsideQuickView(page, customerName, 'Lost', 'lost');

    await signInAs(page, 'sales-consultant');
    await page.goto(`${baseURL}/sales-consultant/my-leads?status=all`);
    await searchForLead(page);
    const salesRow = page.locator('tbody tr').filter({ hasText: customerName }).first();
    await expect(salesRow.getByText('Transferred to Sales', { exact: true })).toBeVisible();

    // The receiving consultant records their own first contact, then creates
    // an actionable follow-up from the same lead row.
    const salesWhatsapp = salesRow.getByLabel(`WhatsApp ${customerName}`);
    await clickWhatsAppWithoutLeavingCrm(page, salesWhatsapp);
    await expect(salesRow.getByText('Sales Contacted', { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await salesRow.getByLabel(`Schedule a follow-up for ${customerName}`).click();
    await page.getByRole('menuitem', { name: 'Customer Callback' }).click();
    const followup = page.getByRole('dialog', { name: 'Schedule follow-up' });
    await followup.locator('#followups-scheduled-at').fill(futureDateTimeInput());
    await followup.getByRole('button', { name: 'Save' }).click();
    await expect(followup).toBeHidden();
    await expect(salesRow.getByText('Follow-up', { exact: true })).toBeVisible({ timeout: 30_000 });
  });

  test('enforces Customer linking before Sales and prevents a Lost lead from handoff', async ({
    page,
  }) => {
    await signInAs(page, 'telecaller');
    const createDialog = await openManualLeadDialog(page);
    await expect(createDialog).toBeVisible();
    await createDialog.getByLabel('Customer name').fill(edgeCustomerName);
    await createDialog.getByLabel('Phone').fill(edgePhone(1));
    const createResponse = page.waitForResponse(
      (response) => response.url().includes('/rpc/create_lead'),
      { timeout: 30_000 },
    );
    await chooseInterestedModel(createDialog);
    await createDialog.getByRole('button', { name: 'Create lead' }).click();
    const response = await createResponse;
    if (!response.ok()) {
      throw new Error(`Manual lead creation failed: ${response.status()} ${await response.text()}`);
    }
    await expect(createDialog).toBeHidden({ timeout: 25_000 });

    const search = await leadSearchField(page);
    await search.fill(edgeCustomerName);
    const row = page.locator('tbody tr').filter({ hasText: edgeCustomerName }).first();
    const transfer = row.getByLabel(`Transfer ${edgeCustomerName} to Sales`);
    await expect(transfer).toBeDisabled();

    await row.getByLabel('More lead actions').click();
    await page.getByRole('menuitem', { name: 'Mark as lost' }).click();
    const lostDialog = page.getByRole('dialog', { name: 'Mark lead as Lost' });
    await lostDialog.getByLabel('Lost reason').fill('Customer is not proceeding');
    await lostDialog.getByLabel('Change reason').fill('Browser QA negative-path verification');
    await lostDialog.getByRole('button', { name: 'Mark as Lost' }).click();
    await expect(lostDialog).toBeHidden();
    await expect(row.getByText('Lost', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(transfer).toBeDisabled();

    // Lost is terminal: it must leave every active Telecaller queue, including
    // New even when the lead was never contacted.
    await expectLeadInQuickView(page, edgeCustomerName, 'Lost', 'lost');
    await expectLeadOutsideQuickView(page, edgeCustomerName, 'New', 'new-today');
    await expectLeadOutsideQuickView(page, edgeCustomerName, 'Contacted', 'contacted');
    await expectLeadOutsideQuickView(page, edgeCustomerName, 'Follow-up', 'follow-up');
    await expectLeadOutsideQuickView(
      page,
      edgeCustomerName,
      'Transferred to Sales',
      'transferred-to-sales',
    );
  });

  test('places an open Telecaller follow-up only in the Follow-up tab', async ({ page }) => {
    await signInAs(page, 'telecaller');
    const createDialog = await openManualLeadDialog(page);
    await createDialog.getByLabel('Customer name').fill(followupCustomerName);
    await createDialog.getByLabel('Phone').fill(edgePhone(2));
    await chooseInterestedModel(createDialog);
    await createDialog.getByRole('button', { name: 'Create lead' }).click();
    await expect(createDialog).toBeHidden({ timeout: 25_000 });

    const search = await leadSearchField(page);
    await search.fill(followupCustomerName);
    const row = matchingRows(page, followupCustomerName).first();
    await expect(row.getByText('New', { exact: true })).toBeVisible();
    await clickWhatsAppWithoutLeavingCrm(page, row.getByLabel(`WhatsApp ${followupCustomerName}`));
    await expect(row.getByText('Contacted', { exact: true })).toBeVisible({ timeout: 30_000 });

    const followupTrigger = row.getByLabel(`Schedule a follow-up for ${followupCustomerName}`);
    await expect(followupTrigger).toBeVisible();
    await followupTrigger.click();
    const callbackOption = page.getByRole('menuitem', { name: 'Customer Callback' });
    await expect(callbackOption).toBeVisible();
    await callbackOption.click();
    const followup = page.getByRole('dialog', { name: 'Schedule follow-up' });
    await expect(followup).toBeVisible();
    await followup.locator('#followups-scheduled-at').fill(futureDateTimeInput());
    await followup.getByRole('button', { name: 'Save' }).click();
    await expect(followup).toBeHidden({ timeout: 25_000 });

    await expectLeadInQuickView(page, followupCustomerName, 'Follow-up', 'follow-up');
    await expectLeadOutsideQuickView(page, followupCustomerName, 'New', 'new-today');
    await expectLeadOutsideQuickView(page, followupCustomerName, 'Contacted', 'contacted');
    await expectLeadOutsideQuickView(
      page,
      followupCustomerName,
      'Transferred to Sales',
      'transferred-to-sales',
    );
    await expectLeadOutsideQuickView(page, followupCustomerName, 'Lost', 'lost');
  });

  test('completes a follow-up with a different consultant for the same customer and phone', async ({
    page,
  }) => {
    const name = `Amal shared customer QA ${runId}`;
    await signInAs(page, 'telecaller');
    const create = await openManualLeadDialog(page);
    await create.getByLabel('Customer name').fill(name);
    await create.getByLabel('Phone').fill('+91 85939 39234');
    await chooseInterestedModel(create);
    await create.getByRole('button', { name: 'Create lead' }).click();
    await expect(create).toBeHidden();
    await (await leadSearchField(page)).fill(name);
    const row = matchingRows(page, name).first();
    await row.getByLabel(`Review possible customer match for ${name}`).click();
    const match = page.getByRole('dialog', { name: 'Review possible customer match' });
    await match.getByRole('radio').filter({ hasText: customerName }).click();
    await match
      .getByLabel(/Decision reason/)
      .fill('Another enquiry from the same QA customer; explicitly link to the existing UUID.');
    await Promise.all([
      page.waitForURL(/\/telecaller\/customers\//),
      match.getByRole('button', { name: `Link to ${customerName}`, exact: true }).click(),
    ]);
    await page.goto(`${baseURL}/telecaller/my-leads?status=all&q=${encodeURIComponent(name)}`);
    await row.getByLabel(`Schedule a follow-up for ${name}`).click();
    await page.getByRole('menuitem', { name: 'Customer Callback' }).click();
    const followup = page.getByRole('dialog', { name: 'Schedule follow-up' });
    await followup.locator('#followups-scheduled-at').fill(futureDateTimeInput());
    const saveFollowup = async () => {
      const response = page.waitForResponse((r) => r.url().includes('/rpc/create_followup'));
      await followup.getByRole('button', { name: 'Save' }).click();
      return response;
    };
    let createdResponse = await saveFollowup();
    if (!createdResponse.ok()) {
      const failure = await createdResponse.json();
      // SQL statement cancellation rolls back this write. A single explicit
      // retry uses the form's normal Save action; domain refusals still fail.
      if (failure.code !== '57014') throw new Error(`Follow-up creation refused: ${failure.code}`);
      createdResponse = await saveFollowup();
    }
    expect(createdResponse.ok(), await createdResponse.text()).toBe(true);
    await expect(followup).toBeHidden();

    // Exercise the pending-action entry point too: completion must not reopen
    // a stale handoff after the atomic transfer has already succeeded.
    await expect(row.getByLabel(`Transfer ${name} to Sales`)).toBeDisabled();
    await row.getByLabel(`Schedule a follow-up for ${name}`).click();
    await page.getByRole('menuitem', { name: 'Customer Callback' }).click();
    const pending = page.getByRole('dialog', { name: 'Follow-up still pending' });
    await pending.getByRole('button', { name: 'Complete follow-up' }).click();
    const complete = page.getByRole('dialog', { name: 'Complete follow-up' });
    await complete.getByRole('button', { name: /Transfer to Sales/ }).click();
    await expect(complete.getByText(/Recommended: Demo Sales Consultant$/)).toBeVisible();
    const selected = await selectFlowSalesConsultant(page, complete, 'sales_consultant_2');
    await complete
      .locator('#followup-completion-note')
      .fill('Customer requested another eligible consultant for this enquiry.');
    await page.screenshot({ path: test.info().outputPath('followup-consultant-choice.png') });
    const saved = page.waitForResponse((r) => r.url().includes('/rpc/complete_followup'));
    await complete.getByRole('button', { name: 'Complete follow-up', exact: true }).click();
    const response = await saved;
    expect(response.ok(), await response.text()).toBe(true);
    await expect(complete).toBeHidden();
    await expect(page.getByRole('dialog', { name: 'Transfer to Sales', exact: true })).toBeHidden();
    await expect(
      page.getByRole('dialog', { name: 'Schedule follow-up', exact: true }),
    ).toBeHidden();
    await expect(row.getByText('Transferred to Sales', { exact: true })).toBeVisible();

    // Each recipient verifies their own enquiry through real RLS. The demo
    // role switcher may use a separately configured Telecaller identity.
    const [primaryToken, recipientToken] = await Promise.all([
      demoSessionFor('sales_consultant'),
      demoSessionFor('sales_consultant_2'),
    ]);
    const [[original], [transferred], primary] = await Promise.all([
      demoRows(primaryToken, 'leads', {
        select: 'id,customer_id,assigned_user_id',
        customer_name: `eq.${customerName}`,
      }),
      demoRows(recipientToken, 'leads', {
        select: 'id,customer_id,assigned_user_id',
        customer_name: `eq.${name}`,
      }),
      demoRpc(primaryToken, 'get_workspace_bootstrap', {}),
    ]);
    expect(original).toBeTruthy();
    expect(transferred).toBeTruthy();
    expect(transferred.customer_id).toBe(original.customer_id);
    expect(transferred.id).not.toBe(original.id);
    expect(original.assigned_user_id).toBe(primary.user_id);
    expect(transferred.assigned_user_id).toBe(selected.userId);
    expect(
      await demoRows(recipientToken, 'leads', { select: 'id', id: `eq.${original.id}` }),
    ).toEqual([]);
    const history = await demoRpc(recipientToken, 'get_lead_phone_history', {
      target_lead_id: transferred.id,
    });
    expect(history.records.map((l) => l.id)).not.toContain(original.id);
  });

  test('blocks Sales handoff until a Telecaller cancels the open follow-up', async ({ page }) => {
    await signInAs(page, 'telecaller');
    const createDialog = await openManualLeadDialog(page);
    await createDialog.getByLabel('Customer name').fill(cancelledFollowupCustomerName);
    await createDialog.getByLabel('Phone').fill(edgePhone(3));
    const createResponse = page.waitForResponse(
      (response) => response.url().includes('/rpc/create_lead'),
      { timeout: 30_000 },
    );
    await chooseInterestedModel(createDialog);
    await createDialog.getByRole('button', { name: 'Create lead' }).click();
    const response = await createResponse;
    if (!response.ok()) {
      throw new Error(`Manual lead creation failed: ${response.status()} ${await response.text()}`);
    }
    await expect(createDialog).toBeHidden({ timeout: 25_000 });

    await (await leadSearchField(page)).fill(cancelledFollowupCustomerName);
    const row = matchingRows(page, cancelledFollowupCustomerName).first();
    await clickWhatsAppWithoutLeavingCrm(
      page,
      row.getByLabel(`WhatsApp ${cancelledFollowupCustomerName}`),
    );
    await expect(row.getByText('Contacted', { exact: true })).toBeVisible({ timeout: 30_000 });
    // Handoff requires a Customer link independently of follow-up state. Link
    // first so this test exercises the pending-follow-up guard rather than the
    // earlier Customer-ownership guard.
    await row
      .getByLabel(`Review possible customer match for ${cancelledFollowupCustomerName}`)
      .click();
    await createAndLinkQaCustomer(
      page,
      'Different synthetic QA customer sharing the demo phone for follow-up cancellation.',
    );
    await page.goto(`${baseURL}/telecaller/my-leads`);
    await (await leadSearchField(page)).fill(cancelledFollowupCustomerName);
    const linkedRow = matchingRows(page, cancelledFollowupCustomerName).first();
    await linkedRow.getByLabel(`Schedule a follow-up for ${cancelledFollowupCustomerName}`).click();
    await page.getByRole('menuitem', { name: 'Customer Callback' }).click();
    const schedule = page.getByRole('dialog', { name: 'Schedule follow-up' });
    await schedule.locator('#followups-scheduled-at').fill(futureDateTimeInput());
    await schedule.getByRole('button', { name: 'Save' }).click();
    await expect(schedule).toBeHidden({ timeout: 25_000 });
    await expectLeadInQuickView(page, cancelledFollowupCustomerName, 'Follow-up', 'follow-up');

    await selectQuickView(page, 'All', 'all');
    const allRow = matchingRows(page, cancelledFollowupCustomerName).first();
    await expect(
      allRow.getByLabel(`Transfer ${cancelledFollowupCustomerName} to Sales`),
    ).toBeDisabled();
    // Resolve the original work item in the Follow-ups workspace, where the
    // actual OPEN row and its optimistic version are authoritative.
    await Promise.all([
      page.waitForURL(/\/telecaller\/follow-ups\?status=all&focus=/),
      allRow.getByLabel(`Open follow-ups for ${cancelledFollowupCustomerName}`).click(),
    ]);
    await page
      .getByPlaceholder('Search customer, phone, lead or work ID…')
      .fill(cancelledFollowupCustomerName);
    const followupRow = matchingRows(page, cancelledFollowupCustomerName).first();
    await expect(followupRow).toContainText(cancelledFollowupCustomerName, { timeout: 25_000 });
    await followupRow.getByRole('button', { name: 'Cancel' }).click();
    const cancel = page.getByRole('dialog', { name: 'Cancel follow-up' });
    await cancel.locator('#cancel-work-note').fill('Customer requested a later call.');
    await cancel.getByRole('button', { name: 'Confirm cancellation' }).click();
    await expect(cancel).toBeHidden({ timeout: 25_000 });
    await page.goto(`${baseURL}/telecaller/my-leads`);
    await (await leadSearchField(page)).fill(cancelledFollowupCustomerName);
    await expectLeadInQuickView(page, cancelledFollowupCustomerName, 'Contacted', 'contacted');
    await expectLeadOutsideQuickView(page, cancelledFollowupCustomerName, 'Follow-up', 'follow-up');
  });

  test('keeps a dismissed handoff unchanged and lets its Telecaller reverse a confirmed transfer', async ({
    page,
  }) => {
    await signInAs(page, 'telecaller');
    const createDialog = await openManualLeadDialog(page);
    await createDialog.getByLabel('Customer name').fill(handoffCancellationCustomerName);
    await createDialog.getByLabel('Phone').fill(edgePhone(4));
    await chooseInterestedModel(createDialog);
    await createDialog.getByRole('button', { name: 'Create lead' }).click();
    await expect(createDialog).toBeHidden({ timeout: 25_000 });
    await (await leadSearchField(page)).fill(handoffCancellationCustomerName);
    const row = matchingRows(page, handoffCancellationCustomerName).first();
    await clickWhatsAppWithoutLeavingCrm(
      page,
      row.getByLabel(`WhatsApp ${handoffCancellationCustomerName}`),
    );
    await expect(row.getByText('Contacted', { exact: true })).toBeVisible({ timeout: 30_000 });
    await row
      .getByLabel(`Review possible customer match for ${handoffCancellationCustomerName}`)
      .click();
    await createAndLinkQaCustomer(
      page,
      'Different synthetic QA customer sharing the demo phone for transfer cancellation.',
    );
    await page.goto(`${baseURL}/telecaller/my-leads`);
    await (await leadSearchField(page)).fill(handoffCancellationCustomerName);
    const linkedRow = matchingRows(page, handoffCancellationCustomerName).first();
    await linkedRow.getByLabel(`Transfer ${handoffCancellationCustomerName} to Sales`).click();
    const handoff = page.getByRole('dialog', { name: 'Transfer to Sales' });
    await handoff.getByRole('button', { name: 'Cancel' }).click();
    await expect(handoff).toBeHidden();
    await expect(linkedRow.getByText('Contacted', { exact: true })).toBeVisible();

    await linkedRow.getByLabel(`Transfer ${handoffCancellationCustomerName} to Sales`).click();
    await handoff.getByLabel('Reason').fill('Qualified during Telecaller edge QA.');
    await selectFlowSalesConsultant(page, handoff);
    await handoff.getByRole('button', { name: 'Transfer to Sales' }).click();
    await expect(handoff).toBeHidden({ timeout: 25_000 });
    await expect(linkedRow.getByText('Transferred to Sales', { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await linkedRow
      .getByRole('button', {
        name: new RegExp(
          `^Cancel transfer(?: to .+)? for ${escapeRegExp(handoffCancellationCustomerName)}$`,
        ),
      })
      .click();
    const reverse = page.getByRole('dialog', { name: /^Cancel transfer to .+\?$/ });
    await reverse.getByRole('combobox', { name: 'Assign to' }).click();
    await page.getByRole('option', { name: /Return to me/ }).click();
    await reverse
      .getByRole('textbox', { name: /^Reason/ })
      .fill('Customer needs a Telecaller follow-up first.');
    await reverse.getByRole('button', { name: 'Cancel transfer' }).click();
    await expect(reverse).toBeHidden({ timeout: 25_000 });
    await expect(linkedRow.getByText('Contacted', { exact: true })).toBeVisible({
      timeout: 30_000,
    });
  });

  test('Sales Consultant contacts and schedules a follow-up for an existing Sales lead', async ({
    page,
  }) => {
    test.skip(!salesFlowLeadName, 'Set E2E_SALES_FLOW_LEAD to continue an existing Sales lead.');
    await signInAs(page, 'sales-consultant');
    await page.goto(`${baseURL}/sales-consultant/my-leads?status=all`);
    await (await leadSearchField(page)).fill(salesFlowLeadName);
    const row = page.locator('tbody tr').filter({ hasText: salesFlowLeadName }).first();
    // The chain's own lead already carries the handoff's Sales follow-up, so
    // its stage reads the derived "Follow-up" rather than the lifecycle value.
    await expect(row.getByText(/^(Transferred to Sales|Sales Contacted|Follow-up)$/)).toBeVisible();

    // The Sales-contact event was recorded in the earlier browser run for this
    // persisted lead. Keep the contact affordance visible and advance to the
    // follow-up action without opening another external WhatsApp tab.
    await expect(row.getByLabel(`WhatsApp ${salesFlowLeadName}`)).toBeVisible();

    await row.getByLabel(`Schedule a follow-up for ${salesFlowLeadName}`).click();
    await page.getByRole('menuitem', { name: 'Customer Callback' }).click();
    const followup = page.getByRole('dialog', { name: 'Schedule follow-up' });
    const pending = page.getByRole('dialog', { name: 'Follow-up still pending' });
    await expect(followup.or(pending)).toBeVisible({ timeout: 25_000 });

    if (await pending.isVisible()) {
      // A lead owes at most one open follow-up: scheduling another must first
      // resolve the handoff's, so the guard lists it and leaves it untouched on Close.
      await expect(pending).toContainText('Customer Callback');
      await expect(pending.getByRole('button', { name: 'Complete follow-up' })).toBeEnabled();
      await expect(pending.getByRole('button', { name: 'Cancel follow-up' })).toBeEnabled();
      await pending.getByRole('button', { name: 'Close' }).click();
      await expect(pending).toBeHidden();
      await expect(followup).toBeHidden();
    } else {
      await followup.locator('#followups-scheduled-at').fill(futureDateTimeInput());
      await followup.getByRole('button', { name: 'Save' }).click();
      await expect(followup).toBeHidden({ timeout: 25_000 });
    }
    await expect(row.getByText('Follow-up', { exact: true })).toBeVisible({ timeout: 30_000 });
  });

  test('Sales Consultant completes a follow-up by scheduling an appointment', async ({ page }) => {
    test.skip(!salesFlowLeadName, 'Set E2E_SALES_FLOW_LEAD to continue an existing Sales lead.');
    await signInAs(page, 'sales-consultant');
    await page.goto(
      `${baseURL}/sales-consultant/follow-ups?status=all&q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    const row = matchingRows(page, salesFlowLeadName).first();
    await expect(row).toContainText(salesFlowLeadName, { timeout: 30_000 });
    await row.getByRole('button', { name: 'Complete' }).click();

    const completeFollowup = page.getByRole('dialog', { name: 'Complete follow-up' });
    await expect(completeFollowup).toBeVisible();
    await completeFollowup.getByRole('button', { name: /Book an appointment/ }).click();
    await completeFollowup.getByRole('button', { name: 'Next: book appointment' }).click();

    const appointment = page.getByRole('dialog', { name: 'Schedule appointment' });
    await expect(appointment).toBeVisible();
    await appointment.locator('#appointments-scheduled-at').fill(futureDateTimeInput(48));
    await appointment
      .locator('#appointment-notes')
      .fill('Browser QA appointment after Sales follow-up.');
    await appointment.getByRole('button', { name: 'Save' }).click();
    await expect(appointment).toBeHidden({ timeout: 25_000 });
    await expect(completeFollowup).toBeHidden({ timeout: 25_000 });

    await page.goto(
      `${baseURL}/sales-consultant/appointments?q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    await expect(matchingRows(page, salesFlowLeadName).first()).toContainText(salesFlowLeadName, {
      timeout: 30_000,
    });
  });

  test('Sales Consultant schedules, completes, and finalizes a test drive', async ({ page }) => {
    test.skip(!salesFlowLeadName, 'Set E2E_SALES_FLOW_LEAD to continue an existing Sales lead.');
    await signInAs(page, 'sales-consultant');
    const leadId = await salesLeadId(page, salesFlowLeadName);
    const testDriveStock = await provisionFlowStock(leadId);
    const testDriveRegistration = `KA QA ${runId.toUpperCase()}`;
    const scheduledAt = await prepareIsolatedTestDrive(page);

    await page.goto(
      `${baseURL}/sales-consultant/test-drives?action=create&lead=${leadId}&q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    const leadPicker = page.getByRole('combobox', { name: 'Find assigned customer or lead' });
    // This lookup runs through the scoped option RPC and can be slower than a
    // normal list query on a cold local Supabase connection. It must resolve
    // before a stock vehicle can be selected; do not race it with the generic
    // Playwright expectation timeout.
    await expect(leadPicker).toBeEnabled({ timeout: 35_000 });
    // During the route change the old and new form can both be mounted for a moment, so
    // wait until one of them shows the customer's mobile rather than demanding exactly one.
    await expect
      .poll(
        async () =>
          (
            await page
              .getByPlaceholder('Filled from customer record')
              .evaluateAll((inputs) => inputs.map((input) => input.value))
          ).some((value) => /\d(?:\D*\d){9}/.test(value)),
        { timeout: 35_000 },
      )
      .toBe(true);

    const vehiclePicker = page.getByRole('combobox', { name: 'Available test-drive vehicle' });
    await expect(vehiclePicker).toBeEnabled({ timeout: 30_000 });
    await expect(vehiclePicker.locator('svg.animate-spin')).toHaveCount(0, { timeout: 30_000 });
    await vehiclePicker.click();
    await page.getByPlaceholder('Search model, variant, VIN or chassis').fill(testDriveStock.vin);
    const vehicleOption = page.getByRole('option').filter({ hasText: testDriveStock.vin });
    await expect(vehicleOption).toBeVisible({ timeout: 30_000 });
    await vehicleOption.click();
    await page.locator('#test-drive-registration-number').fill(testDriveRegistration);
    await page.locator('input[type="datetime-local"]').fill(scheduledAt);
    await page.getByPlaceholder('Showroom entrance').fill('Browser QA showroom');
    await page.getByPlaceholder('Planned destination').fill('Browser QA destination');
    // Navigating away before the save returns aborts it in the browser; wait
    // for the write so the list below reads the drive rather than racing it.
    const created = page.waitForResponse(
      (response) => response.url().includes('/rpc/create_test_drive'),
      { timeout: 30_000 },
    );
    await page.getByRole('button', { name: 'Save test drive' }).click();
    const createdResponse = await created;
    if (!createdResponse.ok()) {
      throw new Error(
        `Test drive creation failed: ${createdResponse.status()} ${await createdResponse.text()}`,
      );
    }

    await page.goto(
      `${baseURL}/sales-consultant/test-drives?view=all&q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    let driveRow = matchingRows(page, salesFlowLeadName)
      .filter({ hasText: testDriveRegistration })
      .filter({ has: page.getByText(statusText('READY')) })
      .first();
    await expect(driveRow.getByText(statusText('READY'))).toBeVisible({ timeout: 25_000 });
    const currentDriveAtStatus = (status) =>
      matchingRows(page, salesFlowLeadName)
        .filter({ hasText: testDriveRegistration })
        .filter({ has: page.getByText(statusText(status)) })
        .first();

    await driveRow.getByRole('button', { name: 'Test-drive actions' }).click();
    await page.getByRole('menuitem', { name: 'Start test drive' }).click();
    const start = page.getByRole('dialog', { name: 'Start test drive' });
    await start.locator('#test-drive-start-latitude').fill('12.9716');
    await start.locator('#test-drive-start-longitude').fill('77.5946');
    await start.locator('#test-drive-start-odometer').fill('1000');
    await start.getByRole('button', { name: 'Start test drive' }).click();
    await expect(start).toBeHidden({ timeout: 25_000 });

    driveRow = currentDriveAtStatus('ACTIVE');
    await expect(driveRow.getByText(statusText('ACTIVE'))).toBeVisible({ timeout: 25_000 });
    await driveRow.getByRole('button', { name: 'Test-drive actions' }).click();
    await page.getByRole('menuitem', { name: 'Complete test drive' }).click();
    const complete = page.getByRole('dialog', { name: 'Complete test drive' });
    await complete.locator('#test-drive-end-latitude').fill('12.9750');
    await complete.locator('#test-drive-end-longitude').fill('77.5990');
    await complete.locator('#test-drive-end-odometer').fill('1002');
    await complete.getByRole('button', { name: 'Complete test drive' }).click();
    await expect(complete).toBeHidden({ timeout: 25_000 });

    driveRow = currentDriveAtStatus('COMPLETED');
    await expect(driveRow.getByText(statusText('COMPLETED'))).toBeVisible({ timeout: 25_000 });
    await driveRow.getByRole('button', { name: 'Test-drive actions' }).click();
    await page.getByRole('menuitem', { name: 'Finalize route summary' }).click();
    const finalize = page.getByRole('dialog', { name: 'Finalize route summary' });
    await finalize.getByRole('button', { name: 'Finalize route' }).click();
    await expect(finalize).toBeHidden({ timeout: 25_000 });
  });

  test('Sales Consultant creates a quotation from the Sales lead', async ({ page }) => {
    test.skip(!salesFlowLeadName, 'Set E2E_SALES_FLOW_LEAD to continue an existing Sales lead.');
    await signInAs(page, 'sales-consultant');
    const leadId = await salesLeadId(page, salesFlowLeadName);
    await page.goto(`${baseURL}/sales-consultant/quotations?action=create&lead=${leadId}`);

    const customer = page.getByRole('combobox', { name: 'Customer opportunity' });
    await expect(customer).toHaveText(salesFlowLeadName, { timeout: 35_000 });
    await expect(page.getByRole('status', { name: 'Loading model options' })).toBeHidden();
    // Quotations support both a manual model (when stock is unavailable) and
    // stock-backed Model/Variant/Colour selectors. Exercise whichever branch
    // the current branch inventory exposes.
    const manualModel = page.getByRole('textbox', { name: 'Enter model' });
    if (await manualModel.isVisible().catch(() => false)) {
      await manualModel.fill('Browser QA Sedan');
    } else {
      const modelPicker = page.getByRole('combobox').nth(1);
      await modelPicker.click();
      const modelOption = page.getByRole('option').first();
      await expect(modelOption).toBeVisible({ timeout: 30_000 });
      await modelOption.click();
    }
    await page.locator('#quotation-vehicle').fill('1500000');
    await page
      .locator('#quotation-validity')
      .fill(new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString().slice(0, 10));
    await saveDraftQuotation(page);
    await page.goto(
      `${baseURL}/sales-consultant/quotations?q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    await expect(matchingRows(page, salesFlowLeadName).first()).toContainText(salesFlowLeadName, {
      timeout: 25_000,
    });
  });

  test('Sales Consultant accepts the quotation and creates a finance booking', async ({ page }) => {
    test.skip(!salesFlowLeadName, 'Set E2E_SALES_FLOW_LEAD to continue an existing Sales lead.');
    await signInAs(page, 'sales-consultant');
    await page.goto(
      `${baseURL}/sales-consultant/quotations?status=draft&q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    let quotationRow = matchingRows(page, salesFlowLeadName).first();
    await expect(quotationRow.getByText(statusText('DRAFT'))).toBeVisible({ timeout: 25_000 });
    await quotationRow.getByRole('button', { name: 'Quotation actions' }).click();
    await page.getByRole('menuitem', { name: 'Mark sent' }).click();
    let transition = page.getByRole('dialog', { name: 'Sent' });
    await transition.getByRole('button', { name: 'Confirm Sent' }).click();
    await expect(transition).toBeHidden({ timeout: 25_000 });

    await page.goto(
      `${baseURL}/sales-consultant/quotations?status=sent&q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    quotationRow = matchingRows(page, salesFlowLeadName).first();
    await expect(quotationRow.getByText(statusText('SENT'))).toBeVisible({ timeout: 25_000 });
    await quotationRow.getByRole('button', { name: 'Quotation actions' }).click();
    await page.getByRole('menuitem', { name: 'Mark accepted' }).click();
    transition = page.getByRole('dialog', { name: 'Accepted' });
    await transition.getByRole('button', { name: 'Confirm Accepted' }).click();
    await expect(transition).toBeHidden({ timeout: 25_000 });

    await page.goto(`${baseURL}/sales-consultant/bookings?action=create`);
    const booking = page.getByRole('dialog', { name: 'Create booking' });
    const quotationPicker = booking.getByRole('combobox', { name: 'Accepted quotation' });
    await quotationPicker.click();
    const quotationSearch = page.getByRole('textbox', {
      name: 'Search quotation, customer or phone',
    });
    await quotationSearch.fill(salesFlowLeadName);
    // SearchSelect renders its popover in a portal, outside the Dialog node.
    const acceptedOption = page.getByRole('option').first();
    await expect(acceptedOption).toBeVisible({ timeout: 25_000 });
    await acceptedOption.click();
    await booking.locator('#booking-amount').fill('150000');
    await booking
      .locator('#delivery-date')
      .fill(new Date(Date.now() + 45 * 24 * 60 * 60_000).toISOString().slice(0, 10));
    await booking.getByRole('button', { name: 'Finance not required' }).click();
    await booking.getByRole('button', { name: 'Create booking' }).click();
    await expect(booking).toBeHidden({ timeout: 25_000 });

    await page.goto(
      `${baseURL}/sales-consultant/bookings?q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    await expect(
      matchingRows(page, salesFlowLeadName).first().getByText(statusText('CONFIRMED')),
    ).toBeVisible({
      timeout: 25_000,
    });
  });

  // Finance (2026-12-14) and Insurance (2026-12-15) work on their own desks: the booking opened
  // their cases, and the desk steps run through the same functions the desk screens call
  // (scripts/desk-flows.mjs). The desk screens have their own specs (finance-flow, insurance-flow).
  test('Finance desk takes the loan to disbursement', async ({ page }) => {
    test.skip(!salesFlowLeadName, 'Set E2E_SALES_FLOW_LEAD to continue an existing Sales lead.');
    const bookingId = await salesFlowBookingId(page);
    await financeBooking({
      rpc: demoRpc,
      token: await demoSessionFor('finance_manager'),
      bookingId,
    });
    await signInAs(page, 'finance');
    await page.goto(
      `${baseURL}/finance/finance-cases?view=DISBURSED&q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    await expect(matchingRows(page, salesFlowLeadName).first()).toBeVisible({ timeout: 25_000 });
  });

  test('Insurance desk issues the policy', async ({ page }) => {
    test.skip(!salesFlowLeadName, 'Set E2E_SALES_FLOW_LEAD to continue an existing Sales lead.');
    const bookingId = await salesFlowBookingId(page);
    await insureBooking({
      rpc: demoRpc,
      edge: demoEdge,
      token: await demoSessionFor('insurance_manager'),
      bookingId,
      marker: 'lead-flow e2e',
    });
    await signInAs(page, 'insurance');
    await page.goto(
      `${baseURL}/insurance/insurance-cases?view=ISSUED&q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    await expect(matchingRows(page, salesFlowLeadName).first()).toBeVisible({ timeout: 25_000 });
  });

  test('RTO Manager completes registration with the required proof', async ({ page }) => {
    test.skip(!salesFlowLeadName, 'Set E2E_SALES_FLOW_LEAD to continue an existing Sales lead.');
    let rto = await createOperationalCase(page, 'rto', 'rto-cases', 'RTO');
    let status = await caseStatus(rto);
    if (status === 'New') {
      await progressCase(rto, 'DOCUMENTS_PENDING');
      status = 'Documents Pending';
      rto = await openOperationalCase(page, 'RTO');
    }
    if (status === 'Documents Pending') {
      await uploadCaseProof(page, rto);
      await progressCase(rto, 'SUBMITTED', { submitted_at: futureDateTimeInput(1) });
      status = 'Submitted';
      rto = await openOperationalCase(page, 'RTO');
    }
    if (status === 'Submitted') {
      await progressCase(rto, 'IN_PROCESS', { submitted_at: futureDateTimeInput(1) });
      status = 'In Process';
      rto = await openOperationalCase(page, 'RTO');
    }
    if (status === 'In Process') {
      await progressCase(rto, 'REGISTERED', {
        registration_number: 'KA01QA2026',
        submitted_at: futureDateTimeInput(1),
        completed_at: futureDateTimeInput(2),
      });
    }
    await expectCaseRowStatus(page, 'REGISTERED');
  });

  test('Sales and Inventory allocate a VIN to the confirmed booking', async ({ page }) => {
    test.skip(!salesFlowLeadName, 'Set E2E_SALES_FLOW_LEAD to continue an existing Sales lead.');
    await signInAs(page, 'sales-consultant');
    await page.goto(
      `${baseURL}/sales-consultant/bookings?q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    let bookingRow = matchingRows(page, salesFlowLeadName).first();
    await expect(bookingRow).toContainText(salesFlowLeadName, { timeout: 25_000 });
    if (
      await bookingRow
        .getByText(statusText('CONFIRMED'))
        .isVisible()
        .catch(() => false)
    ) {
      await bookingRow.getByRole('button', { name: 'Booking actions' }).click();
      await page.getByRole('menuitem', { name: 'Awaiting Allocation' }).click();
      const transition = page.getByRole('dialog', { name: 'Awaiting Allocation' });
      await transition.getByRole('button', { name: 'Confirm Awaiting Allocation' }).click();
      await expect(transition).toBeHidden({ timeout: 25_000 });
    }

    await signInAs(page, 'inventory');
    // Candidates come from the page's own RPC response rather than the rendered
    // rows, so the attempt order is the server's and every listed unit is tried.
    // Observe navigation and its list response together, so a slow first
    // mount cannot leave a rejected response promise unhandled.
    const [, listResponse] = await Promise.all([
      page.goto(`${baseURL}/inventory/vehicle-inventory?status=available`),
      page.waitForResponse(
        (response) => response.url().includes('/rpc/get_stock_unit_page') && response.ok(),
        { timeout: 60_000 },
      ),
    ]);
    const listed = await listResponse.json();
    const availableRows = page
      .locator('tbody tr')
      .filter({ has: page.getByText(statusText('AVAILABLE')) });
    await expect(availableRows.first()).toBeVisible({ timeout: 25_000 });
    const candidateVins = allocationVin
      ? [allocationVin]
      : listed.records.filter((unit) => unit.status === 'AVAILABLE').map((unit) => unit.vin);
    const refusedVins = [];
    expect(candidateVins.length, 'Inventory must list an AVAILABLE unit.').toBeGreaterThan(0);

    // An AVAILABLE unit that still has a scheduled or active test drive is
    // protected from sale. The CRM must refuse it with an explanation, and the
    // desk then allocates the next free unit instead.
    let stock;
    for (const vin of candidateVins) {
      await page
        .getByPlaceholder('Search VIN, chassis, engine, model, variant or colour…')
        .fill(vin);
      const row = availableRows.filter({ hasText: vin }).first();
      await expect(row).toContainText(vin, { timeout: 25_000 });
      await row.getByRole('button', { name: 'Open' }).click();
      stock = page.locator('[role="dialog"]').last();
      await expect(stock.getByText('Stock unit detail', { exact: true })).toBeVisible({
        timeout: 25_000,
      });
      const allocationSearch = stock.getByPlaceholder('Search booking or customer…');
      await allocationSearch.fill(salesFlowLeadName);
      const allocationForm = allocationSearch.locator('xpath=ancestor::form');
      await allocationForm.getByRole('combobox').first().click();
      const bookingOption = page
        .locator('[role="option"]')
        .filter({ hasText: salesFlowLeadName })
        .first();
      await expect(bookingOption).toBeVisible({ timeout: 25_000 });
      await bookingOption.click();
      const allocationResponse = page.waitForResponse(
        (response) => response.url().includes('/rpc/allocate_stock_unit'),
        { timeout: 30_000 },
      );
      await allocationForm.getByRole('button', { name: 'Allocate stock' }).click();
      const allocationResult = await allocationResponse;
      if (allocationResult.ok()) {
        allocationVin = vin;
        break;
      }
      const failure = await allocationResult.json();
      if (failure?.message !== 'TEST_DRIVE_PREVENTS_STOCK_ALLOCATION') {
        throw new Error(`Inventory allocation failed: ${JSON.stringify(failure)}`);
      }
      refusedVins.push(vin);
      await expect(
        stock.getByText(/has a scheduled or active test drive/, { exact: false }),
      ).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
    expect(
      allocationVin,
      `An AVAILABLE unit free of test drives must be allocatable. Listed: ${candidateVins.join(', ')}. Refused: ${refusedVins.join(', ')}.`,
    ).toBeTruthy();
    await expect(stock.getByText(statusText('ALLOCATED'))).toBeVisible({ timeout: 25_000 });

    await signInAs(page, 'sales-consultant');
    await page.goto(
      `${baseURL}/sales-consultant/bookings?q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    bookingRow = matchingRows(page, salesFlowLeadName).first();
    await expect(bookingRow.getByText(statusText('AWAITING_ALLOCATION'))).toBeVisible({
      timeout: 25_000,
    });
    await bookingRow.getByRole('button', { name: 'Booking actions' }).click();
    await page.getByRole('menuitem', { name: 'Allocated' }).click();
    const allocated = page.getByRole('dialog', { name: 'Allocated' });
    await allocated.getByRole('button', { name: 'Confirm Allocated' }).click();
    await expect(allocated).toBeHidden({ timeout: 25_000 });
  });

  test('Delivery Manager completes PDI, checklist, signed delivery, and booking completion', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    test.skip(!salesFlowLeadName, 'Set E2E_SALES_FLOW_LEAD to continue an existing Sales lead.');

    // The allocated stock unit must be released to the delivery desk before the
    // booking can be marked ready. These are separate audited workflows.
    await transitionStockLifecycle(page, 'READY_FOR_DELIVERY');
    await transitionBooking(page, 'READY_FOR_DELIVERY');

    let delivery = await createOperationalCase(page, 'delivery', 'upcoming-deliveries', 'Delivery');
    let status = await caseStatus(delivery);
    if (status === 'Planning') {
      await completeDeliveryPdi(page, delivery);
      await completeDeliveryChecklist(delivery);
      delivery = await openOperationalCase(page, 'Delivery');
      // The checklist save moves a Planning case to Checklist Pending; the sheet can
      // first show the cached pre-save status, so wait for the refetched one.
      await expect(delivery.getByRole('combobox').first()).not.toContainText('Planning', {
        timeout: 30_000,
      });
      status = await caseStatus(delivery);
    }
    if (status === 'Checklist Pending') {
      await completeDeliveryPdi(page, delivery);
      await completeDeliveryChecklist(delivery);
      delivery = await openOperationalCase(page, 'Delivery');
      status = await caseStatus(delivery);
    }
    if (status === 'Checklist Pending') {
      await progressCase(delivery, 'READY');
      delivery = await openOperationalCase(page, 'Delivery');
      status = 'Ready';
    }
    if (status === 'Ready') {
      const scheduledAt = futureDateTimeInput(48);
      await progressCase(delivery, 'SCHEDULED', { scheduled_at: scheduledAt });
      delivery = await openOperationalCase(page, 'Delivery');
      status = 'Scheduled';
    }
    if (status === 'Delivered') {
      await transitionStockLifecycle(page, 'DELIVERED');
      await transitionBooking(page, 'DELIVERED');
      return;
    }
    await expect(delivery.getByRole('combobox').first()).toContainText('Scheduled');

    // Vehicle delivery is a stock lifecycle action, not an implicit side effect
    // of case completion; proving both prevents a booking from outpacing stock.
    await transitionStockLifecycle(page, 'DELIVERED');
    await signInAs(page, 'delivery');
    await page.goto(
      `${baseURL}/delivery/upcoming-deliveries?q=${encodeURIComponent(salesFlowLeadName)}`,
    );
    delivery = await openOperationalCase(page, 'Delivery');
    if (
      !(await delivery
        .getByRole('paragraph')
        .filter({ hasText: 'logo.webp' })
        .first()
        .isVisible()
        .catch(() => false))
    ) {
      await uploadCaseProof(page, delivery);
    }
    const scheduledAt = await delivery.locator('#case-scheduled_at').inputValue();
    await selectDeliverySignature(page, delivery);
    await progressCase(delivery, 'DELIVERED', {
      scheduled_at: scheduledAt,
      delivered_at: futureDateTimeInput(72),
    });
    await page.goto(`${baseURL}/delivery/delivered?q=${encodeURIComponent(salesFlowLeadName)}`);
    await expectCaseRowStatus(page, 'DELIVERED');

    await transitionBooking(page, 'DELIVERED');
  });

  test('Sales Consultant books a contacted lead directly, with no test drive', async ({ page }) => {
    await handOverNewSalesLead(page, quickBookCustomerName, edgePhone(5));

    // Sales Consultant: Create booking from the lead row. With no quotation
    // yet, the dialog offers Price and book instead of an empty picker.
    await signInAs(page, 'sales-consultant');
    await page.goto(`${baseURL}/sales-consultant/my-leads?status=all`);
    await (await leadSearchField(page)).fill(quickBookCustomerName);
    const salesRow = matchingRows(page, quickBookCustomerName).first();
    await expect(salesRow).toContainText(quickBookCustomerName, { timeout: 30_000 });
    await salesRow.getByRole('button', { name: 'More lead actions' }).click();
    await page.getByRole('menuitem', { name: 'Create booking' }).click();
    const booking = page.getByRole('dialog', { name: 'Create booking' });
    await resolveFollowupGuard(page, booking);
    await booking.getByRole('button', { name: 'Price and book' }).click();

    await fillQuotationPricing(page, quickBookCustomerName, 1_200_000);
    await page.getByRole('button', { name: 'Book now' }).click();
    await expect(page.getByRole('dialog', { name: 'Create booking' })).toContainText(
      quickBookCustomerName,
    );
    await confirmBookingDialog(page, quickBookCustomerName);
  });

  test('Sales Consultant books a sent quotation from the quotation list', async ({ page }) => {
    await handOverNewSalesLead(page, rowBookCustomerName, edgePhone(6));
    await signInAs(page, 'sales-consultant');
    const leadId = await salesLeadId(page, rowBookCustomerName);
    await page.goto(`${baseURL}/sales-consultant/quotations?action=create&lead=${leadId}`);
    await fillQuotationPricing(page, rowBookCustomerName, 900_000);
    await saveDraftQuotation(page);

    // The All view keeps the row in place so its refresh after Mark sent shows.
    await page.goto(
      `${baseURL}/sales-consultant/quotations?status=all&q=${encodeURIComponent(rowBookCustomerName)}`,
    );
    const row = matchingRows(page, rowBookCustomerName).first();
    await expect(row.getByText(statusText('DRAFT'))).toBeVisible({ timeout: 25_000 });
    await row.getByRole('button', { name: 'Quotation actions' }).click();
    await page.getByRole('menuitem', { name: 'Mark sent' }).click();
    const sent = page.getByRole('dialog', { name: 'Sent' });
    await sent.getByRole('button', { name: 'Confirm Sent' }).click();
    await expect(sent).toBeHidden({ timeout: 25_000 });
    await expect(row.getByText(statusText('SENT'))).toBeVisible({ timeout: 25_000 });

    await row.getByRole('button', { name: 'Quotation actions' }).click();
    await page.getByRole('menuitem', { name: 'Book now' }).click();
    await expect(page.getByRole('dialog', { name: 'Create booking' })).toContainText(
      rowBookCustomerName,
    );
    await confirmBookingDialog(page, rowBookCustomerName);
  });

  test('Sales Consultant books a lead from its existing draft quotation', async ({ page }) => {
    await handOverNewSalesLead(page, leadBookCustomerName, edgePhone(7));
    await signInAs(page, 'sales-consultant');
    const leadId = await salesLeadId(page, leadBookCustomerName);
    await page.goto(`${baseURL}/sales-consultant/quotations?action=create&lead=${leadId}`);
    await fillQuotationPricing(page, leadBookCustomerName, 1_100_000);
    // Exercise the pending state so a fast local RPC cannot hide a premature
    // navigation regression. This delays only this test's quotation request.
    await page.route('**/rest/v1/rpc/save_quotation', async (route) => {
      await expect(
        page.getByRole('button', { name: 'Saving…', exact: true }).first(),
      ).toBeDisabled();
      await expect(
        page.getByRole('heading', { name: 'Create Quotation', exact: true }),
      ).toBeVisible();
      await new Promise((resolve) => setTimeout(resolve, 750));
      await route.continue();
    });
    await saveDraftQuotation(page);

    await page.goto(`${baseURL}/sales-consultant/my-leads?status=all`);
    await (await leadSearchField(page)).fill(leadBookCustomerName);
    const salesRow = matchingRows(page, leadBookCustomerName).first();
    await expect(salesRow).toContainText(leadBookCustomerName, { timeout: 30_000 });
    await salesRow.getByRole('button', { name: 'More lead actions' }).click();
    await page.getByRole('menuitem', { name: 'Create booking' }).click();
    const booking = page.getByRole('dialog', { name: 'Create booking' });
    await resolveFollowupGuard(page, booking);
    await booking.getByRole('combobox', { name: 'Quotation' }).click();
    const draftOption = page.getByRole('option', { name: /· Draft/ }).first();
    await expect(draftOption).toBeVisible({ timeout: 25_000 });
    await draftOption.click();
    await confirmBookingDialog(page, leadBookCustomerName);
  });
});
