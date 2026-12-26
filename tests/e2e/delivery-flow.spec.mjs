// A car handed over through the Delivery desk, on screen (docs/delivery/README.md).
//
//   npm run test:e2e:delivery                            headless
//   E2E_VISIBLE_BROWSER=true E2E_SLOW_MO=300 \
//   E2E_CHROMIUM_EXECUTABLE=~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome \
//   E2E_WINDOW_POSITION=1920,0 npm run test:e2e:delivery      watch it on the right monitor
//
// Local only: it signs in with the development role switcher on http://localhost:3200 and uses the
// demo organization "Go Digital Demo Motors (Test Only)". One booking is made for the run (a copy of
// the Sales Consultant's latest Bengaluru Demo booking); it opens its delivery case on its own. The
// car is allocated, insured and given a temporary registration by stand-ins (those desks have their
// own flows). Taking the case, the PDI with a defect, preparation and papers, the manager's payment
// override, Ready and the slot are done on screen. The handover photo and signature are stand-in
// files (the screen's upload goes to object storage), and the handover goes through the function
// its form calls, as the same Delivery Executive; the result is checked on screen. Everything the
// run made is removed at the end.

import { execFileSync } from 'node:child_process';
import { test, expect as baseExpect } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000 });

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3200';
const pause = Number(process.env.E2E_STEP_PAUSE ?? (process.env.E2E_VISIBLE_BROWSER ? 1500 : 0));
const run = Date.now().toString(36).toUpperCase();
const bookingNumber = `BK-E2EDLV-${run}`;
const sessions = {
  'sales-consultant': '00000000-0000-4000-8000-0000000fd401',
  'delivery-executive': '00000000-0000-4000-8000-0000000fd402',
  delivery: '00000000-0000-4000-8000-0000000fd403',
};
const emails = {
  'sales-consultant': 'sales-consultant@demo.go-digital.invalid',
  'delivery-executive': 'delivery-executive@demo.go-digital.invalid',
  delivery: 'delivery-manager@demo.go-digital.invalid',
};
const roleLabels = {
  'sales-consultant': 'Sales Consultant',
  'delivery-executive': 'Delivery Executive',
  delivery: 'Delivery Manager',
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

/** Runs statements as a demo user (their session claims, the app's role), the way their screen does. */
function as(role, statements) {
  return sql(`
    insert into auth.sessions (id, user_id, created_at, updated_at, aal)
    select '${sessions[role]}', id, now(), now(), 'aal2'::auth.aal_level
    from public.profiles where email = '${emails[role]}'
    on conflict (id) do nothing;
    begin;
    select set_config('request.jwt.claims', json_build_object('sub', id, 'role', 'authenticated',
      'aal', 'aal2', 'session_id', '${sessions[role]}')::text, true)
    from public.profiles where email = '${emails[role]}';
    set local role authenticated;
    ${statements}
    commit;`);
}

async function signInAs(page, role) {
  await page.goto(`${baseURL}/login`, { waitUntil: 'domcontentloaded' });
  const choice = page.getByRole('button', { name: new RegExp(`^${roleLabels[role]}\\b`) }).first();
  // Signed in already, /login moves on to the dashboard; a click before the page is live is lost,
  // so open the switcher until the role list shows.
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

const state = { caseId: null, bookingId: null, unitId: null, caseNumber: null };
const caseRow = () =>
  sql(`select json_build_object('version', version, 'status', status, 'gate_pass', gate_pass_number)
       from public.delivery_cases where id = '${state.caseId}';`);

/** The readiness lines still red, by key (empty once the car can go). */
const blocked = () =>
  sql(`select coalesce(json_agg(line ->> 'key'), '[]'::json)
       from public.delivery_cases c,
            jsonb_array_elements(app_private.delivery_readiness(c) -> 'lines') line
       where c.id = '${state.caseId}' and not (line ->> 'ok')::boolean;`);

async function openCase(page, role, tab) {
  await show(page, `/${role}/upcoming-deliveries?view=ALL&case=${state.caseId}`);
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByText(bookingNumber).first()).toBeVisible();
  if (tab) {
    await sheet
      .getByRole('tab', { name: new RegExp(`^${tab}`) })
      .first()
      .click();
    if (pause) await page.waitForTimeout(pause);
  }
  return sheet;
}

/** Picks an option in the Select whose trigger has this accessible name. */
async function choose(page, scope, triggerName, option) {
  await scope.getByRole('combobox', { name: triggerName, exact: true }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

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

test.describe('Delivery: a car from booking to gate pass', () => {
  test.describe.configure({ mode: 'serial', timeout: 600_000 });

  test.beforeAll(() => {
    sql(`
      insert into auth.sessions (id, user_id, created_at, updated_at, aal)
      select '${sessions['sales-consultant']}', id, now(), now(), 'aal2'::auth.aal_level
      from public.profiles where email = '${emails['sales-consultant']}'
      on conflict (id) do nothing;
      begin;
      select set_config('request.jwt.claims', json_build_object('sub', id, 'role', 'authenticated',
        'aal', 'aal2', 'session_id', '${sessions['sales-consultant']}')::text, true)
      from public.profiles where email = '${emails['sales-consultant']}';
      insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, assigned_user_id,
        booking_number, status, booking_amount, total_value, finance_required, exchange_required,
        expected_delivery_date, variant_id, color)
      select b.organization_id, b.branch_id, b.team_id, b.customer_id, b.lead_id, b.assigned_user_id,
        '${bookingNumber}', 'CONFIRMED', 25000, 1300000, false, false, current_date + 6, b.variant_id, b.color
      from public.bookings b join public.branches branch_row on branch_row.id = b.branch_id
      where b.assigned_user_id = (select id from public.profiles where email = '${emails['sales-consultant']}')
        and branch_row.name = 'Bengaluru Demo Showroom' and b.deleted_at is null and b.variant_id is not null
      order by b.created_at desc limit 1;
      commit;`);
    const fixture = sql(`
      select json_build_object('booking', b.id, 'case', c.id)
      from public.bookings b join public.delivery_cases c on c.booking_id = b.id
      where b.booking_number = '${bookingNumber}';`);
    if (!fixture?.case) throw new Error('The booking did not open a delivery case');
    state.bookingId = fixture.booking;
    state.caseId = fixture.case;
    // Stand-ins for the Inventory, Insurance and RTO desks: a free car allocated, the policy issued,
    // a temporary registration.
    const car = sql(`
      insert into public.stock_allocations (organization_id, branch_id, stock_unit_id, booking_id,
        allocation_method, status, allocated_at)
      select b.organization_id, b.branch_id, u.id, b.id, 'MANUAL', 'ALLOCATED', now()
      from public.bookings b
      join lateral (select u.id from public.stock_units u
                    where u.branch_id = b.branch_id and u.status = 'AVAILABLE' and u.deleted_at is null
                      and u.chassis_number is not null and u.vin not like 'DEMTD%'
                      and not exists (select 1 from public.stock_allocations a where a.stock_unit_id = u.id
                        and a.status in ('ACTIVE', 'PENDING', 'SUGGESTED', 'RESERVED', 'ALLOCATED', 'ON_HOLD'))
                      and not exists (select 1 from public.test_drive_appointments t where t.stock_unit_id = u.id
                        and t.status in ('SCHEDULED', 'ACTIVE'))
                    order by u.created_at limit 1) u on true
      where b.id = '${state.bookingId}';
      update public.stock_units set status = 'ALLOCATED'
      where id = (select stock_unit_id from public.stock_allocations where booking_id = '${state.bookingId}');
      update public.bookings set status = 'ALLOCATED' where id = '${state.bookingId}' and status = 'CONFIRMED';
      update public.insurance_cases set status = 'POLICY_ISSUED', policy_number = 'QA-POL-${run}',
        policy_start = current_date, issued_at = now()
      where booking_id = '${state.bookingId}';
      update public.rto_cases set status = 'TEMPORARY', tr_number = 'QA-TR-${run}',
        tr_valid_until = current_date + 30
      where booking_id = '${state.bookingId}';
      select json_build_object('unit', (select stock_unit_id from public.stock_allocations
                                        where booking_id = '${state.bookingId}'),
        'status', (select status from public.delivery_cases where id = '${state.caseId}'));`);
    if (!car?.unit || car.status !== 'PREPARING') throw new Error('The car was not allocated');
    state.unitId = car.unit;
  });

  test.afterAll(() => {
    if (!state.bookingId) return;
    sql(`
      begin;
      create temp table run_bookings as
        select id from public.bookings where booking_number like 'BK-E2EDLV-%';
      create temp table run_cases as
        select id from public.delivery_cases where booking_id in (select id from run_bookings);
      delete from public.notifications where resource_id in (select id from run_cases)
        or resource_id in (select id from run_bookings)
        or dedupe_key like any (select 'delivery:' || id || ':%' from run_cases);
      delete from public.activities where metadata ->> 'booking_id' in (select id::text from run_bookings)
        or metadata ->> 'delivery_case_id' in (select id::text from run_cases);
      -- Delivered cars get Customer Relationship follow-up calls; a call may have opened a case.
      create temp table run_care_calls as
        select id from public.care_calls where delivery_case_id in (select id from run_cases);
      create temp table run_care_cases as
        select id from public.customer_care_cases where source_call_id in (select id from run_care_calls);
      delete from public.notifications where resource_id in (select id from run_care_calls)
        or resource_id in (select id from run_care_cases);
      update public.care_calls set case_id = null, feedback_request_id = null
      where id in (select id from run_care_calls);
      update public.customer_care_cases set escalation_id = null, source_call_id = null
      where id in (select id from run_care_cases);
      delete from public.escalations where customer_case_id in (select id from run_care_cases);
      delete from public.customer_care_events where call_id in (select id from run_care_calls)
        or case_id in (select id from run_care_cases);
      delete from public.complaints where customer_case_id in (select id from run_care_cases);
      delete from public.customer_care_cases where id in (select id from run_care_cases);
      delete from public.care_calls where id in (select id from run_care_calls);
      delete from public.feedback_requests where delivery_case_id in (select id from run_cases);
      delete from public.delivery_case_events where delivery_case_id in (select id from run_cases);
      delete from public.delivery_slots where delivery_case_id in (select id from run_cases);
      delete from public.delivery_checklist_items where delivery_id in (select id from run_cases);
      delete from public.pdi_inspections where delivery_id in (select id from run_cases);
      update public.delivery_cases set photo_file_ids = '{}', signature_file_id = null
      where id in (select id from run_cases);
      delete from public.object_files where resource_id in (select id from run_cases);
      delete from public.delivery_cases where id in (select id from run_cases);
      create temp table run_rto as select id from public.rto_cases where booking_id in (select id from run_bookings);
      delete from public.rto_case_events where rto_case_id in (select id from run_rto);
      delete from public.rto_case_payments where rto_case_id in (select id from run_rto);
      delete from public.rto_case_documents where rto_case_id in (select id from run_rto);
      delete from public.rto_cases where id in (select id from run_rto);
      create temp table run_insurance as
        select id from public.insurance_cases where booking_id in (select id from run_bookings);
      delete from public.insurance_case_events where insurance_case_id in (select id from run_insurance);
      delete from public.insurance_renewals where insurance_case_id in (select id from run_insurance);
      delete from public.insurance_case_documents where insurance_case_id in (select id from run_insurance);
      delete from public.insurance_quotes where insurance_case_id in (select id from run_insurance);
      delete from public.insurance_cases where id in (select id from run_insurance);
      create temp table run_finance as
        select id from public.finance_cases where booking_id in (select id from run_bookings);
      delete from public.finance_case_events where finance_case_id in (select id from run_finance);
      delete from public.finance_case_documents where finance_case_id in (select id from run_finance);
      delete from public.finance_cases where id in (select id from run_finance);
      update public.stock_units set status = 'AVAILABLE'
      where id in (select stock_unit_id from public.stock_allocations where booking_id in (select id from run_bookings));
      delete from public.stock_movements where stock_unit_id in (select stock_unit_id from public.stock_allocations
        where booking_id in (select id from run_bookings)) and moved_at > now() - interval '1 day';
      delete from public.stock_allocations where booking_id in (select id from run_bookings);
      delete from public.inventory_request_events where request_id in (select id from public.inventory_requests
        where booking_id in (select id from run_bookings));
      delete from public.inventory_requests where booking_id in (select id from run_bookings);
      delete from public.booking_status_history where booking_id in (select id from run_bookings);
      delete from public.bookings where id in (select id from run_bookings);
      delete from auth.sessions where id in ('${Object.values(sessions).join("', '")}');
      commit;`);
  });

  test('D1 the Delivery Executive sees it on the dashboard and takes it', async ({ page }) => {
    await signInAs(page, 'delivery-executive');
    await show(page, '/delivery-executive/dashboard');
    await expect(page.getByText('Needs action now').first()).toBeVisible();
    await show(page, `/delivery-executive/upcoming-deliveries?view=UNASSIGNED&q=${bookingNumber}`);
    const row = page.locator('tr', { hasText: bookingNumber }).first();
    await expect(row).toBeVisible();
    // The other desks are cleared; the car still waits on the money, the PDI and preparation.
    await expect(row.getByText('Payment', { exact: true })).toBeVisible();
    await row.click();
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'Take this delivery' }).click();
    await expect(sheet.getByRole('button', { name: 'Take this delivery' })).toBeHidden();
    await expect.poll(() => caseRow().version).toBeGreaterThan(1);
  });

  test('D2 the PDI finds a defect, it is fixed and the technician passes it', async ({ page }) => {
    await signInAs(page, 'delivery-executive');
    let sheet = await openCase(page, 'delivery-executive', 'PDI');
    await sheet.getByRole('button', { name: 'Start PDI' }).click();
    await expect(sheet.getByText('Not checked').first()).toBeVisible();
    const points = await sheet
      .locator('li')
      .filter({ has: page.getByRole('combobox') })
      .count();
    expect(points).toBe(21);
    await choose(page, sheet, 'Paint finish & clear coat inspection', 'Defect');
    await sheet
      .getByPlaceholder('What is wrong (e.g. scratch on rear bumper)')
      .fill('Scuff on the rear bumper');
    await sheet.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(sheet.getByText('1 defect open')).toBeVisible();

    sheet = await openCase(page, 'delivery-executive', 'PDI');
    const triggers = sheet.getByRole('combobox');
    const names = await triggers.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('aria-label')),
    );
    for (const name of names) {
      if (!name) continue;
      await choose(page, sheet, name, name.startsWith('Paint finish') ? 'Fixed' : 'OK');
    }
    await sheet
      .getByPlaceholder('What was wrong and how it was fixed')
      .fill('Scuff polished out by the body shop');
    await sheet.getByPlaceholder('e.g. Suresh (workshop)').fill('Ravi Kumar (Workshop)');
    await sheet.getByRole('button', { name: 'Pass PDI' }).click();
    await expect(sheet.getByText(/Checked by Ravi Kumar \(Workshop\)/)).toBeVisible();
  });

  test('D3 preparation and papers are ticked', async ({ page }) => {
    await signInAs(page, 'delivery-executive');
    const sheet = await openCase(page, 'delivery-executive', 'Preparation');
    await expect(sheet.getByText('Car moved to the delivery yard')).toBeVisible();
    const tick = sheet.getByRole('button', { name: 'Tick all required' });
    await expect(tick).toHaveCount(2);
    await tick.first().click();
    await expect(tick).toHaveCount(1);
    await tick.first().click();
    await expect(tick).toHaveCount(0);
    await expect.poll(blocked).toEqual(['PAYMENT']);
  });

  test('D4 the money is due: the manager lets it through, the executive marks it ready', async ({
    page,
  }) => {
    await signInAs(page, 'delivery-executive');
    let sheet = await openCase(page, 'delivery-executive', 'Overview');
    await expect(sheet.getByRole('button', { name: 'Mark ready' })).toBeDisabled();
    await expect(sheet.getByRole('button', { name: /Allow without full payment/ })).toHaveCount(0);
    expect(blocked()).toEqual(['PAYMENT']);

    await signInAs(page, 'delivery');
    sheet = await openCase(page, 'delivery', 'Overview');
    await sheet.getByRole('button', { name: /Allow without full payment/ }).click();
    const allow = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('button', { name: 'Allow delivery' }) });
    await allow.getByRole('textbox').first().fill('Corporate order: the company pays on invoice');
    await allow.getByRole('button', { name: 'Allow delivery' }).click();
    await expect(page.getByText('Payment allowed by manager').first()).toBeVisible();

    expect(blocked()).toEqual([]);
    await signInAs(page, 'delivery-executive');
    sheet = await openCase(page, 'delivery-executive', 'Overview');
    await sheet.getByRole('button', { name: 'Mark ready' }).click();
    await expect.poll(() => caseRow().status).toBe('READY');
    await expect(sheet.getByRole('button', { name: 'Take back from ready' })).toBeVisible();
  });

  test('D5 a slot is booked in a free bay and the customer is told', async ({ page }) => {
    await signInAs(page, 'delivery-executive');
    const sheet = await openCase(page, 'delivery-executive', 'Slot');
    await sheet.getByRole('button', { name: 'Book a slot' }).click();
    const picker = page.getByRole('dialog').filter({ hasText: 'Pick a free slot' });
    // Tomorrow, so no slot is in the past.
    const tomorrow = new Date(Date.now() + 86_400_000).toLocaleDateString('en-CA', {
      timeZone: 'Asia/Kolkata',
    });
    await picker.getByRole('button', { name: 'Slot date' }).click();
    const day = page.getByRole('button', { name: tomorrow, exact: true });
    await expect(page.getByRole('button', { name: 'Next month' })).toBeVisible();
    // The picker opens on the promised month. Go back to this month, then forward if tomorrow is in
    // the next one.
    const previous = page.getByRole('button', { name: 'Previous month' });
    while ((await day.count()) === 0 && (await previous.isEnabled())) await previous.click();
    if ((await day.count()) === 0) await page.getByRole('button', { name: 'Next month' }).click();
    await day.click();
    await picker
      .locator('button:not([disabled])', { hasText: /^\d\d:\d\d$/ })
      .first()
      .click();
    await picker.getByRole('button', { name: 'Book this slot' }).click();
    await expect(sheet.getByText('Not yet')).toBeVisible();
    await sheet.getByRole('button', { name: 'Customer told' }).click();
    const told = page.getByRole('dialog').filter({ hasText: 'Customer told the delivery slot' });
    await choose(page, told, 'Told by', 'Phone call');
    await told.getByRole('button', { name: 'Record' }).click();
    await expect(told).toBeHidden();
    await expect(sheet.getByText(/· Phone call/)).toBeVisible();

    await show(page, '/delivery-executive/delivery-planner?view=week');
    await expect(page.getByText(bookingNumber, { exact: false }).first()).toBeVisible();
  });

  test('D6 the car is handed over with a gate pass; Sales sees it', async ({ page }) => {
    // Stand-in files for the delivery photo and the signed acknowledgement.
    sql(`
      insert into public.object_files (organization_id, branch_id, resource_type, resource_id, bucket, object_key,
        mime_type, size_bytes, checksum, uploaded_by)
      select c.organization_id, c.branch_id, 'delivery_case', c.id, 'gdm-dev', 'qa-delivery-e2e/${run}-' || name,
        'image/png', 68, 'qa', (select id from public.profiles where email = '${emails['delivery-executive']}')
      from public.delivery_cases c, (values ('photo.png'), ('signature.png')) as f(name)
      where c.id = '${state.caseId}';`);
    const files =
      sql(`select json_object_agg(split_part(object_key, '-', -1), id) from public.object_files
      where object_key like 'qa-delivery-e2e/${run}-%';`);
    as(
      'delivery-executive',
      `select public.complete_delivery_handover('${state.caseId}', ${caseRow().version},
        jsonb_build_object('odometer_km', 12, 'fuel_level', 'HALF', 'keys_handed', 2,
          'walkaround_done', true, 'app_setup_done', true, 'received_by_name', 'Customer',
          'handed_documents', jsonb_build_array('INVOICE', 'INSURANCE_POLICY', 'RC_OR_TR', 'WARRANTY_BOOK'),
          'photo_file_ids', jsonb_build_array('${files['photo.png']}'),
          'signature_file_id', '${files['signature.png']}'));`,
    );
    const done = caseRow();
    expect(done.status).toBe('DELIVERED');
    expect(done.gate_pass).toMatch(/^GP-/);

    await signInAs(page, 'delivery-executive');
    const sheet = await openCase(page, 'delivery-executive', 'Handover');
    await expect(sheet.getByText(done.gate_pass).first()).toBeVisible();
    await show(page, `/delivery-executive/upcoming-deliveries?view=DELIVERED&q=${bookingNumber}`);
    await expect(
      page.locator('tr', { hasText: bookingNumber }).getByText(done.gate_pass),
    ).toBeVisible();

    await signInAs(page, 'sales-consultant');
    await show(page, `/sales-consultant/bookings?q=${bookingNumber}`);
    const row = page.locator('tr', { hasText: bookingNumber }).first();
    await row.getByRole('button', { name: 'Booking payments' }).click();
    const card = page.getByRole('dialog');
    await expect(card.getByText(`Delivery · ${bookingNumber}`)).toBeVisible();
    await expect(card.getByText(new RegExp(`gate pass ${done.gate_pass}`))).toBeVisible();

    // Customer 360 → Operations shows the same card.
    const customerId = sql(
      `select to_json(customer_id) from public.bookings where id = '${state.bookingId}';`,
    );
    await show(page, `/sales-consultant/customers/${customerId}`);
    await page.getByRole('tab', { name: 'Operations' }).click();
    await expect(page.getByText(`Delivery · ${bookingNumber}`)).toBeVisible();
    await expect(page.getByText(new RegExp(`gate pass ${done.gate_pass}`)).first()).toBeVisible();
  });

  test('D7 the manager has each person, the reports and the bays; the executive only views bays', async ({
    page,
  }) => {
    await signInAs(page, 'delivery');
    await show(page, '/delivery/my-performance');
    await expect(page.getByText('Each person').first()).toBeVisible();
    await show(page, '/delivery/reports');
    await expect(page.getByText('Payment overrides').first()).toBeVisible();
    await show(page, '/delivery/delivery-planner?view=bays');
    await expect(page.getByRole('button', { name: 'Add bay' }).first()).toBeVisible();

    await signInAs(page, 'delivery-executive');
    await show(page, '/delivery-executive/delivery-planner?view=bays');
    await expect(page.getByText('Only the Delivery Manager changes these.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add bay' })).toHaveCount(0);
    await show(page, '/delivery-executive/reports');
    await expect(page.getByText('Payment overrides')).toHaveCount(0);
  });
});
