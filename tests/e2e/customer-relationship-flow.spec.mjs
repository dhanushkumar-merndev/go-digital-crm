// The Customer Relationship desk on screen (docs/customer-relationship/README.md).
//
//   npm run test:e2e:care                                headless
//   E2E_VISIBLE_BROWSER=true E2E_SLOW_MO=300 \
//   E2E_CHROMIUM_EXECUTABLE=~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome \
//   E2E_WINDOW_POSITION=1920,0 npm run test:e2e:care          watch it on the right monitor
//
// Local only: it signs in with the development role switcher on http://localhost:3200 and uses the
// demo organization "Go Digital Demo Motors (Test Only)". A car waiting in the Bengaluru Demo
// Showroom is marked delivered (a stand-in for the Delivery desk, which has its own flow):
//   its day 1, 7 and 30 calls appear -> the Executive takes the day 30 call, shares the feedback
//   link by hand, records a low score and the complaint goes to Finance -> the Finance Manager
//   replies from the notification link and marks it done -> the Executive resolves it with the
//   customer's confirmation and closes it -> a birthday call is made -> a complaint left past twice
//   its deadline reaches the Sales Manager's Escalations -> the Manager's Each person, Settings and
//   team report.
// Everything the run made is removed at the end and the delivery and booking are put back.

import { execFileSync } from 'node:child_process';
import { test, expect as baseExpect } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000 });

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3200';
const pause = Number(process.env.E2E_STEP_PAUSE ?? (process.env.E2E_VISIBLE_BROWSER ? 1500 : 0));
const roleLabels = {
  'customer-care': 'Customer Relationship Manager',
  'customer-relationship-executive': 'Customer Relationship Executive',
  finance: 'Finance Manager',
  'showroom-manager': 'Sales Manager',
};

/** One SQL script against the local database; returns the last line that is JSON. */
function sql(query) {
  const out = execFileSync(
    'docker',
    [
      'exec',
      '-i',
      'gdm-local-db-1',
      'psql',
      '-X',
      '-U',
      'postgres',
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    { input: query, encoding: 'utf8' },
  ).trim();
  for (const line of out.split('\n').reverse()) {
    try {
      return JSON.parse(line);
    } catch {
      // not JSON, keep looking
    }
  }
  return null;
}

async function signInAs(page, role) {
  await page.goto(`${baseURL}/login`, { waitUntil: 'domcontentloaded' });
  const choice = page.getByRole('button', { name: new RegExp(`^${roleLabels[role]}\\b`) }).first();
  await expect(async () => {
    if (!(await choice.isVisible())) {
      await page.getByRole('button', { name: /Open development role switcher/ }).click();
    }
    await choice.click({ timeout: 3_000 });
  }).toPass({ timeout: 60_000 });
  await page.waitForURL(new RegExp(`/${role}/`), { timeout: 60_000 });
}

async function show(page, path) {
  await page.goto(`${baseURL}${path}`, { waitUntil: 'domcontentloaded' });
  if (pause) await page.waitForTimeout(pause);
}

/** Picks an option in the Select whose trigger has this accessible name. */
async function choose(page, scope, triggerName, option) {
  await scope.getByRole('combobox', { name: triggerName, exact: true }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

const state = {
  delivery: null,
  booking: null,
  customer: null,
  snapshot: null,
  calls: {},
  complaint: null,
};
const callRow = (id) =>
  sql(`select json_build_object('status', status, 'score', score, 'case', case_id, 'number', call_number,
         'feedback', feedback_request_id, 'assigned', (select email from public.profiles where id = assigned_user_id))
       from public.care_calls where id = '${id}';`);
const caseRow = (id) =>
  sql(`select json_build_object('status', status, 'number', case_number, 'department', department,
         'done', department_done_at is not null, 'confirmed', customer_confirmed, 'escalation', escalation_id)
       from public.customer_care_cases where id = '${id}';`);

if (process.env.E2E_CHROMIUM_EXECUTABLE) {
  const visible = process.env.E2E_VISIBLE_BROWSER === 'true';
  const position = process.env.E2E_WINDOW_POSITION;
  test.use({
    launchOptions: {
      executablePath: process.env.E2E_CHROMIUM_EXECUTABLE,
      ...(visible
        ? {
            headless: false,
            ...(Number(process.env.E2E_SLOW_MO) > 0
              ? { slowMo: Number(process.env.E2E_SLOW_MO) }
              : {}),
            args: [
              '--start-fullscreen',
              `--window-position=${position ?? '0,0'}`,
              '--window-size=1920,1080',
              ...(position ? ['--ozone-platform=x11', '--class=gdm-e2e'] : []),
            ],
          }
        : {}),
    },
    viewport: visible ? null : { width: 1600, height: 1000 },
  });
}

test.describe('Customer Relationship: after delivery, a complaint to Finance and back', () => {
  test.describe.configure({ mode: 'serial', timeout: 600_000 });

  test.beforeAll(() => {
    const car = sql(`
      select json_build_object('delivery', d.id, 'booking', d.booking_id, 'customer', d.customer_id,
        'snapshot', json_build_object('delivery', to_jsonb(d), 'booking', (select to_jsonb(b) from public.bookings b where b.id = d.booking_id)))
      from public.delivery_cases d
      join public.branches branch_row on branch_row.id = d.branch_id
      join public.customers c on c.id = d.customer_id
      where branch_row.name = 'Bengaluru Demo Showroom' and d.status = 'READY' and d.deleted_at is null
        and exists (select 1 from public.stock_allocations a join public.stock_units u on u.id = a.stock_unit_id
                    where a.booking_id = d.booking_id and a.status = 'ALLOCATED' and u.status = 'READY_FOR_DELIVERY')
        and d.booking_id is not null and c.primary_phone is not null
        and not exists (select 1 from public.care_calls call_row where call_row.delivery_case_id = d.id)
        and not exists (select 1 from public.feedback_requests f where f.delivery_case_id = d.id)
      order by d.updated_at desc limit 1;`);
    if (!car?.delivery) throw new Error('No car ready for delivery to work with');
    // The delivery must have its car allocated: Delivery's trigger moves that car on.
    Object.assign(state, car);
    sql(
      `update public.delivery_cases set status = 'DELIVERED', delivered_at = now() where id = '${state.delivery}';`,
    );
    const calls = sql(
      `select json_object_agg(call_type, id) from public.care_calls where delivery_case_id = '${state.delivery}';`,
    );
    state.calls = calls ?? {};
  });

  test.afterAll(() => {
    if (!state.delivery) return;
    const snapshot = JSON.stringify(state.snapshot).replaceAll("'", "''");
    sql(`
      begin;
      create temp table run_calls as
        select id from public.care_calls where delivery_case_id = '${state.delivery}' or id = any(array[${
          state.birthday ? `'${state.birthday}'` : 'null'
        }]::uuid[]);
      create temp table run_cases as
        select id from public.customer_care_cases where source_call_id in (select id from run_calls);
      create temp table run_escalations as
        select id from public.escalations where customer_case_id in (select id from run_cases);
      create temp table run_feedback as
        select id from public.feedback_requests where delivery_case_id = '${state.delivery}';
      delete from public.notifications where resource_id in (select id from run_calls)
        or resource_id in (select id from run_cases) or resource_id = '${state.delivery}';
      delete from public.activities where customer_id = '${state.customer}' and activity_type like 'CUSTOMER_CARE_%'
        and occurred_at > now() - interval '1 day';
      update public.care_calls set case_id = null, feedback_request_id = null where id in (select id from run_calls);
      update public.customer_care_cases set escalation_id = null, source_call_id = null where id in (select id from run_cases);
      delete from public.escalations where id in (select id from run_escalations);
      delete from public.customer_care_events where case_id in (select id from run_cases) or call_id in (select id from run_calls);
      delete from public.complaints where customer_case_id in (select id from run_cases);
      delete from public.customer_care_cases case_row where case_row.id in (select id from run_cases)
        and not exists (select 1 from public.customer_care_events event_row
                        where event_row.event = 'demo_seed' and event_row.case_id = case_row.id);
      delete from public.care_calls where id in (select id from run_calls);
      delete from public.feedback_requests where id in (select id from run_feedback);
      -- Marking it delivered moved the allocated car and the booking on (Delivery's own trigger).
      update public.stock_units stock_row set status = 'READY_FOR_DELIVERY', version = stock_row.version - 1
      from public.stock_allocations allocation_row
      where allocation_row.booking_id = '${state.booking}' and allocation_row.status = 'ALLOCATED'
        and stock_row.id = allocation_row.stock_unit_id and stock_row.status = 'DELIVERED';
      delete from public.stock_movements movement_row
      using public.stock_allocations allocation_row
      where allocation_row.booking_id = '${state.booking}' and movement_row.stock_unit_id = allocation_row.stock_unit_id
        and movement_row.moved_at > now() - interval '1 day' and movement_row.reason like 'Vehicle handed over by Delivery%';
      delete from public.booking_status_history where booking_id = '${state.booking}' and to_status = 'DELIVERED'
        and created_at > now() - interval '1 day';
      update public.delivery_cases d set status = snap.status, delivered_at = snap.delivered_at, version = snap.version,
        updated_at = snap.updated_at
      from jsonb_populate_record(null::public.delivery_cases, '${snapshot}'::jsonb -> 'delivery') snap
      where d.id = snap.id;
      update public.bookings b set status = snap.status, version = snap.version, updated_at = snap.updated_at
      from jsonb_populate_record(null::public.bookings, '${snapshot}'::jsonb -> 'booking') snap
      where b.id = snap.id;
      commit;`);
  });

  test('C1 a delivered car gets its three calls; the day 30 call is not satisfied', async ({
    page,
  }) => {
    expect(Object.keys(state.calls).sort()).toEqual(['DAY_1', 'DAY_30', 'DAY_7']);
    const callId = state.calls.DAY_30;
    await signInAs(page, 'customer-relationship-executive');
    await show(page, '/customer-relationship-executive/follow-ups?view=DAY_30');
    await expect(page.locator('tr', { hasText: callRow(callId).number }).first()).toBeVisible();
    await show(page, `/customer-relationship-executive/follow-ups?view=ALL&call=${callId}`);
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'Take this call' }).click();
    await expect
      .poll(() => callRow(callId).assigned)
      .toBe('customer-relationship-executive@demo.go-digital.invalid');

    // The feedback link is made and recorded as shared by hand; the CRM sends nothing.
    await sheet.getByRole('button', { name: /^Send feedback link/ }).click();
    const linkDialog = page.getByRole('dialog', { name: 'Feedback link' });
    await choose(page, linkDialog, 'Shared on', 'Shared by hand');
    await linkDialog.getByRole('button', { name: 'Make the link' }).click();
    await expect(linkDialog.locator('input[readonly]')).toHaveValue(/\/feedback\//);
    await linkDialog.getByRole('button', { name: 'Done' }).click();
    await expect.poll(() => callRow(callId).feedback).not.toBeNull();

    await choose(page, sheet, 'Call outcome', 'Spoke to the customer');
    const questions = sheet.locator('ol > li');
    const total = await questions.count();
    for (let index = 0; index < total; index += 1) {
      const question = questions.nth(index);
      if (await question.getByRole('button', { name: 'Yes', exact: true }).count()) {
        await question.getByRole('button', { name: 'Yes', exact: true }).click();
      } else if (await question.getByRole('button', { name: '4', exact: true }).count()) {
        await question.getByRole('button', { name: '4', exact: true }).click();
      } else {
        await question.locator('textarea, input').first().fill('Loan closure papers not received');
      }
    }
    await sheet.getByRole('button', { name: '5', exact: true }).last().click();
    await expect(sheet.getByText('Complaint (opens on save)')).toBeVisible();
    await choose(page, sheet, 'Department', 'Finance');
    await sheet
      .getByPlaceholder(/RC not received yet/)
      .fill('Loan closure papers not received a month after delivery.');
    await sheet.getByRole('button', { name: 'Save call' }).click();
    await expect.poll(() => callRow(callId).status).toBe('DONE');
    state.complaint = callRow(callId).case;
    expect(state.complaint).toBeTruthy();
    expect(caseRow(state.complaint).status).toBe('IN_PROGRESS');
  });

  test('C2 the complaint goes to Finance', async ({ page }) => {
    await signInAs(page, 'customer-relationship-executive');
    await show(
      page,
      `/customer-relationship-executive/customer-cases?view=ALL&case=${state.complaint}`,
    );
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByText(caseRow(state.complaint).number).first()).toBeVisible();
    await sheet.getByRole('button', { name: 'Send to department' }).first().click();
    const send = page.getByRole('dialog', { name: 'Send to the department' });
    await choose(page, send, 'Department', 'Finance');
    await send.getByRole('textbox').fill('Please send the loan closure papers to the customer.');
    await send.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => caseRow(state.complaint).status).toBe('WITH_DEPARTMENT');
  });

  test('C3 the Finance Manager replies from the notification link', async ({ page }) => {
    await signInAs(page, 'finance');
    await show(page, `/finance/dashboard?complaint=${state.complaint}`);
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByText(caseRow(state.complaint).number).first()).toBeVisible();
    await sheet.getByRole('tab', { name: /^Department/ }).click();
    await expect(sheet.getByText('Your reply')).toBeVisible();
    await sheet
      .getByPlaceholder(/What was done or what will be done/)
      .fill('Papers couriered today, AWB 556677.');
    await sheet.getByRole('button', { name: 'Send reply' }).click();
    await expect.poll(() => caseRow(state.complaint).status).toBe('IN_PROGRESS');
    expect(caseRow(state.complaint).done).toBe(true);
    await expect(sheet.getByRole('button', { name: 'Resolve', exact: true })).toHaveCount(0);
  });

  test('C4 the Executive resolves it with the customer and closes it', async ({ page }) => {
    await signInAs(page, 'customer-relationship-executive');
    await show(
      page,
      `/customer-relationship-executive/customer-cases?view=ALL&case=${state.complaint}`,
    );
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'Resolve', exact: true }).click();
    const resolve = page.getByRole('dialog', { name: 'Resolve with the customer' });
    await resolve
      .getByPlaceholder(/RC delivered on/)
      .fill('Customer received the papers and is happy.');
    await resolve.getByRole('checkbox').click();
    await choose(page, resolve, 'Root cause', 'Delay by a department');
    await resolve
      .getByPlaceholder(/RTO desk now shares/)
      .fill('Finance sends loan closure papers within 7 days of delivery.');
    await resolve.getByRole('button', { name: 'Resolve', exact: true }).click();
    await expect.poll(() => caseRow(state.complaint).status).toBe('RESOLVED');
    await page
      .getByRole('dialog')
      .getByRole('tab', { name: /^Overview/ })
      .click();
    await expect(page.getByRole('dialog').getByText('Delay by a department').first()).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Close case' }).click();
    await expect.poll(() => caseRow(state.complaint).status).toBe('CLOSED');
    await show(
      page,
      `/customer-relationship-executive/customer-cases?view=ALL&case=${state.complaint}`,
    );
    await page
      .getByRole('dialog')
      .getByRole('tab', { name: /^Timeline/ })
      .click();
    await expect(page.getByRole('dialog').getByText('Department acted').first()).toBeVisible();
  });

  test('C5 a birthday call', async ({ page }) => {
    state.birthday = sql(`
      insert into public.care_calls (organization_id, branch_id, customer_id, booking_id, delivery_case_id, call_type,
        occasion_key, due_on, reason)
      select organization_id, branch_id, customer_id, booking_id, id, 'BIRTHDAY', 'BIRTHDAY:e2e:' || id, current_date,
        'Birthday on ' || to_char(current_date, 'DD Mon')
      from public.delivery_cases where id = '${state.delivery}'
      returning to_json(id);`);
    await signInAs(page, 'customer-relationship-executive');
    await show(page, '/customer-relationship-executive/follow-ups?view=OCCASIONS');
    await expect(
      page.locator('tr', { hasText: callRow(state.birthday).number }).first(),
    ).toBeVisible();
    await show(page, `/customer-relationship-executive/follow-ups?view=ALL&call=${state.birthday}`);
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'Take this call' }).click();
    await choose(page, sheet, 'Call outcome', 'Spoke to the customer');
    const questions = sheet.locator('ol > li');
    for (let index = 0; index < (await questions.count()); index += 1) {
      const yes = questions.nth(index).getByRole('button', { name: 'Yes', exact: true });
      if (await yes.count()) await yes.click();
    }
    await sheet.getByRole('button', { name: 'Save call' }).click();
    await expect.poll(() => callRow(state.birthday).status).toBe('DONE');
  });

  test('C6 a complaint past twice its deadline reaches the Sales Manager', async ({ page }) => {
    state.escalated = sql(`
      insert into public.customer_care_cases (organization_id, branch_id, customer_id, booking_id, case_type, priority,
        status, subject, description, category, channel, sla_due_at, created_at, source_call_id, created_by)
      select organization_id, branch_id, customer_id, booking_id, 'COMPLAINT', 'NORMAL', 'NEW',
        'E2E RC not received', 'Customer has not received the RC.', 'Registration / RC', 'CALL',
        now() - interval '3 days', now() - interval '5 days', '${state.calls.DAY_7}',
        (select id from public.profiles where email = 'customer-relationship-executive@demo.go-digital.invalid')
      from public.delivery_cases where id = '${state.delivery}'
      returning to_json(id);`);
    sql(`select public.run_customer_care_deadlines();`);
    expect(caseRow(state.escalated).escalation).toBeTruthy();
    await signInAs(page, 'showroom-manager');
    await show(page, '/showroom-manager/escalations');
    await expect(page.getByText(caseRow(state.escalated).number).first()).toBeVisible();
  });

  test('C7 the Manager has each person, the settings and the team report', async ({ page }) => {
    await signInAs(page, 'customer-care');
    await show(page, '/customer-care/my-performance');
    await expect(page.getByText('Each person').first()).toBeVisible();
    await expect(page.getByText('Customer Relationship settings').first()).toBeVisible();
    await show(page, '/customer-care/reports');
    await expect(page.getByText('Team').first()).toBeVisible();
    await show(page, '/customer-care/dashboard');
    await expect(page.getByText('Needs action now').first()).toBeVisible();
    await expect(page.getByText('NPS this month').first()).toBeVisible();
    await expect(page.getByText('Why complaints happen').first()).toBeVisible();
    await expect(page.getByText('Net Promoter Score').first()).toBeVisible();

    await signInAs(page, 'customer-relationship-executive');
    await show(page, '/customer-relationship-executive/my-performance');
    await expect(page.getByText('Calls made').first()).toBeVisible();
    await expect(page.getByText('Each person')).toHaveCount(0);
  });
});
