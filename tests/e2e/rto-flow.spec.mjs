// A car registered through the RTO desk, on screen (docs/rto/README.md).
//
//   npm run test:e2e:rto                                 headless
//   E2E_VISIBLE_BROWSER=true E2E_SLOW_MO=400 \
//   E2E_CHROMIUM_EXECUTABLE=~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome \
//   E2E_WINDOW_POSITION=1920,0 npm run test:e2e:rto           watch it on the right monitor
//
// Local only: it signs in with the development role switcher on http://localhost:3200 and uses the
// demo organization "Go Digital Demo Motors (Test Only)". One booking is made for the run (a copy of
// the Sales Consultant's latest Bengaluru Demo booking); it opens its RTO case on its own. The car is
// allocated and insured by stand-ins (those desks have their own flows). Applying on Vahan and the
// number are typed into the case sheet; papers, fees, the query and the plate/RC steps go through
// the same functions their forms call, as the same demo users, and each result is checked on screen.
// Everything the run made is removed at the end.

import { execFileSync } from 'node:child_process';
import { test, expect as baseExpect } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000 });

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3200';
const pause = Number(process.env.E2E_STEP_PAUSE ?? (process.env.E2E_VISIBLE_BROWSER ? 1500 : 0));
const run = Date.now().toString(36).toUpperCase();
const bookingNumber = `BK-E2ERTO-${run}`;
const caseNumber = `RTO-${bookingNumber}`;
const digits = String(Date.now()).slice(-4);
const registration = `KA01ZE${digits}`;
// How screens write it, as on a plate.
const plateNumber = `KA 01 ZE ${digits}`;
const sessions = {
  'sales-consultant': '00000000-0000-4000-8000-0000000fe401',
  'rto-executive': '00000000-0000-4000-8000-0000000fe402',
  rto: '00000000-0000-4000-8000-0000000fe403',
  delivery: '00000000-0000-4000-8000-0000000fe404',
};
const emails = {
  'sales-consultant': 'sales-consultant@demo.go-digital.invalid',
  'rto-executive': 'rto-executive@demo.go-digital.invalid',
  rto: 'rto-manager@demo.go-digital.invalid',
  delivery: 'delivery-manager@demo.go-digital.invalid',
};
const roleLabels = {
  'sales-consultant': 'Sales Consultant',
  'rto-executive': 'RTO Executive',
  rto: 'RTO Manager',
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
  await page.getByRole('button', { name: /Open development role switcher/ }).click();
  await page
    .getByRole('button', { name: new RegExp(`^${roleLabels[role]}\\b`) })
    .first()
    .click();
  await page.waitForURL(new RegExp(`/${role}/`), { timeout: 60_000 });
}

async function show(page, path) {
  await page.goto(`${baseURL}${path}`, { waitUntil: 'domcontentloaded' });
  if (pause) await page.waitForTimeout(pause);
}

const state = { caseId: null, bookingId: null };
const caseVersion = () =>
  sql(`select to_json(version) from public.rto_cases where id = '${state.caseId}';`);

async function openCaseTab(page, role, tab) {
  await show(page, `/${role}/rto-cases?view=ALL&case=${state.caseId}`);
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByText(caseNumber).first()).toBeVisible();
  await sheet
    .getByRole('tab', { name: new RegExp(`^${tab}`) })
    .first()
    .click();
  if (pause) await page.waitForTimeout(pause);
  return sheet;
}

async function openBookingCard(page) {
  await show(page, `/sales-consultant/bookings?q=${bookingNumber}`);
  const row = page.locator('tr', { hasText: bookingNumber }).first();
  await row.getByRole('button', { name: 'Booking payments' }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByText(`RTO · ${bookingNumber}`)).toBeVisible();
  return sheet;
}

/** Fills a step dialog's fields by label and presses its submit button. */
async function step(page, button, fields, submit) {
  await page.getByRole('dialog').getByRole('button', { name: button, exact: true }).first().click();
  const dialog = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: submit }) });
  for (const [label, value] of Object.entries(fields)) {
    await dialog.getByLabel(label).first().fill(value);
  }
  if (pause) await page.waitForTimeout(pause);
  await dialog.getByRole('button', { name: submit }).click();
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

test.describe('RTO: a car registered from booking to RC hand-over', () => {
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
        '${bookingNumber}', 'CONFIRMED', 25000, 1300000, false, false, current_date + 12, b.variant_id, b.color
      from public.bookings b join public.branches branch_row on branch_row.id = b.branch_id
      where b.assigned_user_id = (select id from public.profiles where email = '${emails['sales-consultant']}')
        and branch_row.name = 'Bengaluru Demo Showroom' and b.deleted_at is null
      order by b.created_at desc limit 1;
      commit;`);
    const fixture = sql(`
      select json_build_object('booking', b.id, 'case', c.id)
      from public.bookings b join public.rto_cases c on c.booking_id = b.id
      where b.booking_number = '${bookingNumber}';`);
    if (!fixture?.case) throw new Error('The booking did not open an RTO case');
    state.bookingId = fixture.booking;
    state.caseId = fixture.case;
    // Stand-ins for the Inventory and Insurance desks: a free car allocated, the policy issued.
    sql(`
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
      update public.insurance_cases set status = 'POLICY_ISSUED', policy_number = 'QA-POL-${run}',
        policy_start = current_date
      where booking_id = '${state.bookingId}';
      select json_build_object('ok', true);`);
  });

  test.afterAll(() => {
    sql(`
      begin;
      create temp table run_bookings as
        select id from public.bookings where booking_number like 'BK-E2ERTO-%';
      create temp table run_cases as
        select id from public.rto_cases where booking_id in (select id from run_bookings);
      delete from public.notifications where resource_id in (select id from run_cases)
        or dedupe_key like any (select 'rto:' || id || ':%' from run_cases);
      delete from public.activities where metadata ->> 'booking_id' in (select id::text from run_bookings)
        or metadata ->> 'rto_case_id' in (select id::text from run_cases);
      delete from public.rto_case_events where rto_case_id in (select id from run_cases);
      delete from public.rto_case_payments where rto_case_id in (select id from run_cases);
      delete from public.rto_case_documents where rto_case_id in (select id from run_cases);
      delete from public.rto_cases where id in (select id from run_cases);
      create temp table run_insurance as
        select id from public.insurance_cases where booking_id in (select id from run_bookings);
      delete from public.insurance_case_events where insurance_case_id in (select id from run_insurance);
      delete from public.insurance_renewals where insurance_case_id in (select id from run_insurance);
      delete from public.insurance_case_documents where insurance_case_id in (select id from run_insurance);
      delete from public.insurance_quotes where insurance_case_id in (select id from run_insurance);
      delete from public.insurance_cases where id in (select id from run_insurance);
      create temp table run_deliveries as
        select id from public.delivery_cases where booking_id in (select id from run_bookings);
      delete from public.delivery_case_events where delivery_case_id in (select id from run_deliveries);
      delete from public.delivery_slots where delivery_case_id in (select id from run_deliveries);
      delete from public.delivery_checklist_items where delivery_id in (select id from run_deliveries);
      delete from public.delivery_cases where id in (select id from run_deliveries);
      delete from public.stock_allocations where booking_id in (select id from run_bookings);
      delete from public.inventory_request_events where request_id in (select id from public.inventory_requests
        where booking_id in (select id from run_bookings));
      delete from public.inventory_requests where booking_id in (select id from run_bookings);
      delete from public.booking_status_history where booking_id in (select id from run_bookings);
      delete from public.bookings where id in (select id from run_bookings);
      delete from auth.sessions where id in ('${Object.values(sessions).join("', '")}');
      commit;`);
  });

  test('R1 the Sales Consultant sees the RTO card with papers to collect', async ({ page }) => {
    await signInAs(page, 'sales-consultant');
    const card = await openBookingCard(page);
    await expect(card.getByText(/still needed/).first()).toBeVisible();
    await expect(card.getByRole('button', { name: 'Upload' }).first()).toBeVisible();
  });

  test('R2 the RTO Executive takes the case from Not taken', async ({ page }) => {
    await signInAs(page, 'rto-executive');
    await show(page, `/rto-executive/rto-cases?view=UNASSIGNED&q=${bookingNumber}`);
    const row = page.locator('tr', { hasText: caseNumber }).first();
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: `Actions for ${caseNumber}` }).click();
    await page.getByRole('menuitem', { name: 'Take this case' }).click();
    await expect
      .poll(() =>
        sql(
          `select to_json(assigned_user_id is not null) from public.rto_cases where id = '${state.caseId}';`,
        ),
      )
      .toBe(true);
    await show(page, `/rto-executive/rto-cases?view=MINE&q=${bookingNumber}`);
    await expect(page.locator('tr', { hasText: caseNumber }).first()).toBeVisible();
  });

  test('R3 papers verified and road tax paid: ready for Vahan', async ({ page }) => {
    const documents =
      sql(`select coalesce(json_agg(json_build_object('id', id, 'version', version)), '[]')
           from public.rto_case_documents where rto_case_id = '${state.caseId}'
             and superseded_at is null and required and status in ('MISSING', 'REJECTED');`) ?? [];
    as(
      'rto-executive',
      documents
        .map(
          (row) =>
            `select public.set_rto_document('${row.id}', ${row.version}, 'SEEN_OFFLINE', null, null);`,
        )
        .join('\n') || 'select 1;',
    );
    const received =
      sql(`select coalesce(json_agg(json_build_object('id', id, 'version', version)), '[]')
           from public.rto_case_documents where rto_case_id = '${state.caseId}'
             and superseded_at is null and status = 'RECEIVED';`) ?? [];
    as(
      'rto-executive',
      received
        .map(
          (row) =>
            `select public.set_rto_document('${row.id}', ${row.version}, 'VERIFY', null, null);`,
        )
        .join('\n') || 'select 1;',
    );
    if (
      !sql(
        `select to_json(rto_office_id is not null) from public.rto_cases where id = '${state.caseId}';`,
      )
    ) {
      as(
        'rto-executive',
        `select public.update_rto_case_details('${state.caseId}', ${caseVersion()}, jsonb_build_object(
           'rto_office_id', (select o.id from public.rto_offices o join public.rto_cases c on c.branch_id = any(o.branch_ids)
                             where c.id = '${state.caseId}' and o.deleted_at is null limit 1)));`,
      );
    }
    as(
      'rto-executive',
      `select public.save_rto_payment('${state.caseId}', ${caseVersion()}, 'ADD', jsonb_build_object(
         'lines', '[{"fee_code": "ROAD_TAX", "name": "Road tax", "amount": 168000},
                    {"fee_code": "REGISTRATION", "name": "Registration fee", "amount": 600}]'::jsonb,
         'paid_on', current_date, 'payment_mode', 'ONLINE', 'reference', 'QA-CHALLAN-${run}',
         'receipt_file_id', ''));`,
    );
    await signInAs(page, 'rto-executive');
    await show(page, `/rto-executive/rto-cases?view=READY&q=${bookingNumber}`);
    await expect(page.locator('tr', { hasText: caseNumber }).first()).toBeVisible();
    const fees = await openCaseTab(page, 'rto-executive', 'Tax & fees');
    await expect(fees.getByText(`QA-CHALLAN-${run}`).first()).toBeVisible();
    await expect(fees.getByText('Collected vs paid')).toHaveCount(0);
  });

  test('R4 the executive applies on Vahan from the case sheet', async ({ page }) => {
    await signInAs(page, 'rto-executive');
    const vahan = await openCaseTab(page, 'rto-executive', 'Vahan');
    await expect(vahan.getByText('Before it can go on Vahan').first()).toBeVisible();
    await step(
      page,
      'Apply on Vahan',
      { 'Application number': `KA01QA${digits}77` },
      'Mark applied',
    );
    await expect
      .poll(() => sql(`select to_json(status) from public.rto_cases where id = '${state.caseId}';`))
      .toBe('SUBMITTED');
    await show(page, `/rto-executive/rto-cases?view=VAHAN&q=${bookingNumber}`);
    await expect(page.locator('tr', { hasText: caseNumber }).first()).toBeVisible();
  });

  test('R5 the RTO raises a query; it is answered and resubmitted', async ({ page }) => {
    as(
      'rto-executive',
      `select public.rto_vahan_step('${state.caseId}', ${caseVersion()}, 'QUERY',
         '{"reason": "Form 21 stamp not clear"}');`,
    );
    await signInAs(page, 'rto-executive');
    await show(page, `/rto-executive/rto-cases?view=QUERY&q=${bookingNumber}`);
    await expect(page.locator('tr', { hasText: caseNumber }).first()).toBeVisible();
    expect(sql(`select to_json(app_private.booking_rto_cleared('${state.bookingId}'));`)).toBe(
      false,
    );
    as(
      'rto-executive',
      `select public.rto_vahan_step('${state.caseId}', ${caseVersion()}, 'RESUBMIT',
         '{"note": "Fresh Form 21 uploaded"}');`,
    );
    await signInAs(page, 'delivery');
    await show(page, `/delivery/upcoming-deliveries?view=ALL&q=${bookingNumber}`);
    await expect(
      page.locator('tr', { hasText: bookingNumber }).first().getByText('Number', { exact: true }),
    ).toBeVisible();
  });

  test('R6 the number is allotted: Delivery and Sales see it', async ({ page }) => {
    await signInAs(page, 'rto-executive');
    await openCaseTab(page, 'rto-executive', 'Vahan');
    await step(page, 'Number allotted', { 'Registration number': registration }, 'Save number');
    await expect(page.getByRole('dialog').getByText('Cleared for delivery').first()).toBeVisible();
    expect(sql(`select to_json(app_private.booking_rto_cleared('${state.bookingId}'));`)).toBe(
      true,
    );

    await signInAs(page, 'delivery');
    await show(page, `/delivery/upcoming-deliveries?view=ALL&q=${bookingNumber}`);
    await expect(
      page.locator('tr', { hasText: bookingNumber }).first().getByText(plateNumber),
    ).toBeVisible();

    await signInAs(page, 'sales-consultant');
    const card = await openBookingCard(page);
    // The card spaces the number the way it is written on a plate: KA 01 ZE 1234.
    await expect(card.getByText(plateNumber).first()).toBeVisible();
  });

  test('R7 plate fitted, fitment uploaded, RC handed: completed', async ({ page }) => {
    await signInAs(page, 'rto-executive');
    await show(page, `/rto-executive/plates-rc?view=PLATE_ORDER&q=${registration}`);
    await expect(page.getByText(plateNumber).first()).toBeVisible();
    for (const [action, data] of [
      ['PLATE_FITTED', '{}'],
      ['FITMENT_UPLOADED', '{}'],
      ['RC_RECEIVED', '{}'],
      ['RC_HANDED', '{"handed_to": "Customer"}'],
    ]) {
      as(
        'rto-executive',
        `select public.update_rto_plate_rc(array['${state.caseId}']::uuid[], '${action}', '${data}', ${caseVersion()});`,
      );
    }
    await show(page, `/rto-executive/rto-cases?view=COMPLETED&q=${bookingNumber}`);
    await expect(page.locator('tr', { hasText: caseNumber }).first()).toBeVisible();
    const plate = await openCaseTab(page, 'rto-executive', 'Plate & RC');
    await expect(plate.getByText('Handed over').first()).toBeVisible();
  });

  test('R8 the RTO Manager sees collected vs paid', async ({ page }) => {
    await signInAs(page, 'rto');
    const fees = await openCaseTab(page, 'rto', 'Tax & fees');
    await expect(fees.getByText('Collected vs paid').first()).toBeVisible();
  });
});
