// An old car taken in through the Exchange desk, on screen (docs/exchange/README.md).
//
//   npm run test:e2e:exchange                            headless
//   E2E_VISIBLE_BROWSER=true E2E_SLOW_MO=300 \
//   E2E_CHROMIUM_EXECUTABLE=~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome \
//   E2E_WINDOW_POSITION=1920,0 npm run test:e2e:exchange      watch it on the right monitor
//
// Local only: it signs in with the development role switcher on http://localhost:3200 and uses the
// demo organization "Go Digital Demo Motors (Test Only)". It works one open enquiry of the Sales
// Consultant in the Bengaluru Demo Showroom that has no booking and no exchange yet:
//   Sales asks for a valuation from My Leads -> the Exchange Executive takes it, books and records
//   the inspection (the car is on a loan) and prices it above the Manager's limit -> the Exchange
//   Manager approves at a lower price -> the Executive offers it -> Sales records the customer
//   accepted -> the quotation picks the agreed value up -> the booking takes the case over (a
//   stand-in booking, Sales has its own flow) -> Delivery expects the old car -> the Executive takes
//   the car in with the papers and the loan payoff, and the agreed price less the payoff is credited
//   to the booking -> the RC transfer is filed and done (the new RC is a stand-in file, the screen's
//   upload goes to object storage) -> Completed.
// Everything the run made is removed at the end and the enquiry's requirements are put back.

import { execFileSync } from 'node:child_process';
import { test, expect as baseExpect } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000 });

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3200';
const pause = Number(process.env.E2E_STEP_PAUSE ?? (process.env.E2E_VISIBLE_BROWSER ? 1500 : 0));
const run = Date.now().toString(36).toUpperCase();
const bookingNumber = `BK-E2EEXC-${run}`;
const registration = `KA 05 EZ ${String(1000 + (Date.now() % 9000))}`;
const sessions = {
  'sales-consultant': '00000000-0000-4000-8000-0000000fe401',
  'exchange-executive': '00000000-0000-4000-8000-0000000fe402',
  exchange: '00000000-0000-4000-8000-0000000fe403',
};
const emails = {
  'sales-consultant': 'sales-consultant@demo.go-digital.invalid',
  'exchange-executive': 'exchange-executive@demo.go-digital.invalid',
  exchange: 'exchange-manager@demo.go-digital.invalid',
  delivery: 'delivery-manager@demo.go-digital.invalid',
};
const roleLabels = {
  'sales-consultant': 'Sales Consultant',
  'exchange-executive': 'Used Car / Exchange Executive',
  exchange: 'Used Car / Exchange Manager',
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

const state = { leadId: null, customerId: null, phone: null, caseId: null, bookingId: null };
const caseRow = () =>
  sql(`select json_build_object('version', version, 'status', status, 'number', case_number,
         'approval', offer_approval, 'proposed', proposed_value, 'offered', offered_value,
         'agreed', accepted_value, 'credit', credit_amount, 'booking', booking_id,
         'assigned', (select email from public.profiles where id = assigned_user_id))
       from public.exchange_cases where id = '${state.caseId}';`);

async function openCase(page, role, tab) {
  await show(page, `/${role}/exchange-requests?view=ALL&case=${state.caseId}`);
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByText(caseRow().number).first()).toBeVisible();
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

test.describe('Exchange: an old car from the enquiry to the RC in our name', () => {
  test.describe.configure({ mode: 'serial', timeout: 600_000 });

  test.beforeAll(() => {
    const lead = sql(`
      select json_build_object('lead', l.id, 'customer', l.customer_id, 'phone', l.phone,
        'requirements', (select to_jsonb(r) from public.lead_requirements r where r.lead_id = l.id))
      from public.leads l
      join public.branches branch_row on branch_row.id = l.branch_id
      where l.assigned_user_id = (select id from public.profiles where email = '${emails['sales-consultant']}')
        and branch_row.name = 'Bengaluru Demo Showroom' and l.customer_id is not null and l.phone is not null
        and l.lifecycle_status not in ('Lost') and l.deleted_at is null
        and not exists (select 1 from public.bookings b where b.lead_id = l.id)
        and not exists (select 1 from public.exchange_cases c where c.lead_id = l.id)
        and (select count(*) from public.leads same where same.phone = l.phone and same.deleted_at is null) = 1
      order by l.updated_at desc limit 1;`);
    if (!lead?.lead) throw new Error('No open enquiry without a booking or exchange to work');
    state.leadId = lead.lead;
    state.customerId = lead.customer;
    state.phone = lead.phone;
    state.requirements = lead.requirements;
  });

  test.afterAll(() => {
    if (!state.leadId) return;
    const restore = state.requirements
      ? `update public.lead_requirements r set exchange_required = snapshot.exchange_required,
           expected_exchange_value = snapshot.expected_exchange_value,
           exchange_vehicle_id = snapshot.exchange_vehicle_id, version = snapshot.version
         from jsonb_populate_record(null::public.lead_requirements, '${JSON.stringify(state.requirements).replaceAll("'", "''")}'::jsonb) snapshot
         where r.lead_id = '${state.leadId}';`
      : `delete from public.lead_requirements where lead_id = '${state.leadId}';`;
    sql(`
      begin;
      create temp table run_bookings as
        select id from public.bookings where booking_number like 'BK-E2EEXC-%';
      create temp table run_cases as
        select id, vehicle_id from public.exchange_cases
        where lead_id = '${state.leadId}' or booking_id in (select id from run_bookings);
      delete from public.notifications where resource_id in (select id from run_cases)
        or resource_id in (select id from run_bookings);
      delete from public.activities where metadata ->> 'exchange_case_id' in (select id::text from run_cases)
        or metadata ->> 'booking_id' in (select id::text from run_bookings);
      update public.exchange_cases set credit_payment_id = null, new_rc_file_id = null, photo_file_ids = '{}'
      where id in (select id from run_cases);
      delete from public.booking_payments where booking_id in (select id from run_bookings);
      delete from public.object_files where resource_id in (select id from run_cases);
      delete from public.exchange_case_events where exchange_case_id in (select id from run_cases);
      delete from public.exchange_inspection_items where exchange_case_id in (select id from run_cases);
      delete from public.exchange_paper_items where exchange_case_id in (select id from run_cases);
      delete from public.exchange_cases where id in (select id from run_cases);
      ${restore}
      delete from public.customer_vehicles where id in (select vehicle_id from run_cases)
        and not exists (select 1 from public.exchange_cases other where other.vehicle_id = customer_vehicles.id)
        and not exists (select 1 from public.lead_requirements r where r.exchange_vehicle_id = customer_vehicles.id);
      create temp table run_delivery as
        select id from public.delivery_cases where booking_id in (select id from run_bookings);
      delete from public.delivery_case_events where delivery_case_id in (select id from run_delivery);
      delete from public.delivery_checklist_items where delivery_id in (select id from run_delivery);
      delete from public.delivery_cases where id in (select id from run_delivery);
      create temp table run_rto as select id from public.rto_cases where booking_id in (select id from run_bookings);
      delete from public.rto_case_events where rto_case_id in (select id from run_rto);
      delete from public.rto_case_documents where rto_case_id in (select id from run_rto);
      delete from public.rto_cases where id in (select id from run_rto);
      create temp table run_insurance as
        select id from public.insurance_cases where booking_id in (select id from run_bookings);
      delete from public.insurance_case_events where insurance_case_id in (select id from run_insurance);
      delete from public.insurance_case_documents where insurance_case_id in (select id from run_insurance);
      delete from public.insurance_quotes where insurance_case_id in (select id from run_insurance);
      delete from public.insurance_cases where id in (select id from run_insurance);
      create temp table run_finance as
        select id from public.finance_cases where booking_id in (select id from run_bookings);
      delete from public.finance_case_events where finance_case_id in (select id from run_finance);
      delete from public.finance_case_documents where finance_case_id in (select id from run_finance);
      delete from public.finance_cases where id in (select id from run_finance);
      delete from public.inventory_request_events where request_id in (select id from public.inventory_requests
        where booking_id in (select id from run_bookings));
      delete from public.inventory_requests where booking_id in (select id from run_bookings);
      delete from public.booking_status_history where booking_id in (select id from run_bookings);
      delete from public.bookings where id in (select id from run_bookings);
      delete from auth.sessions where id in ('${Object.values(sessions).join("', '")}');
      commit;`);
  });

  test('X1 Sales asks for a valuation from My Leads', async ({ page }) => {
    await signInAs(page, 'sales-consultant');
    await show(page, '/sales-consultant/my-leads');
    await page.getByPlaceholder('Search by name or mobile…').fill(state.phone.slice(-10));
    const row = page.locator('tr', { hasText: state.phone.slice(-10) }).first();
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: 'More lead actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Ask for old-car valuation' }).click();
    const dialog = page.getByRole('dialog', { name: 'Ask for a valuation' });
    await dialog.getByLabel(/^Registration/).fill(registration);
    await dialog.getByLabel(/^Make/).fill('Hyundai');
    await dialog.getByLabel(/^Model/).fill('i20');
    await dialog.getByLabel(/^Variant/).fill('Asta');
    await dialog.getByLabel(/^Year/).fill('2019');
    await dialog.getByLabel(/^Kilometres/).fill('42000');
    await choose(page, dialog, 'Fuel', 'Petrol');
    await dialog.getByLabel(/^Expected price/).fill('560000');
    await dialog.getByRole('button', { name: 'Ask for valuation', exact: true }).click();
    await expect(dialog).toBeHidden();
    const created = sql(
      `select to_json(id) from public.exchange_cases where lead_id = '${state.leadId}';`,
    );
    expect(created).toBeTruthy();
    state.caseId = created;
    const row1 = caseRow();
    expect(row1.status).toBe('REQUESTED');
    expect(row1.booking).toBeNull();
    expect(row1.assigned).toBeNull();

    await show(page, '/sales-consultant/exchange');
    await expect(page.locator('tr', { hasText: row1.number }).first()).toBeVisible();
  });

  test('X2 the Executive takes it, books and records the inspection, prices it above the limit', async ({
    page,
  }) => {
    await signInAs(page, 'exchange-executive');
    await show(page, `/exchange-executive/exchange-requests?view=UNASSIGNED`);
    await expect(page.locator('tr', { hasText: caseRow().number }).first()).toBeVisible();
    let sheet = await openCase(page, 'exchange-executive');
    await sheet.getByRole('button', { name: 'Take this exchange', exact: true }).click();
    await expect(
      sheet.getByRole('button', { name: 'Take this exchange', exact: true }),
    ).toBeHidden();
    await expect.poll(() => caseRow().assigned).toBe(emails['exchange-executive']);

    sheet = await openCase(page, 'exchange-executive', 'Inspection');
    await sheet.getByRole('button', { name: 'Book inspection', exact: true }).click();
    const book = page.getByRole('dialog', { name: 'Book the inspection' });
    await book.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(book).toBeHidden();
    await expect.poll(() => caseRow().status).toBe('INSPECTION_SCHEDULED');

    sheet = await openCase(page, 'exchange-executive', 'Inspection');
    await sheet.getByRole('button', { name: 'Mark the rest Good', exact: true }).click();
    await choose(page, sheet, 'RC matches', 'Yes');
    await choose(page, sheet, 'Insurance', 'Comprehensive');
    await choose(page, sheet, 'Claims made', 'No');
    await choose(page, sheet, 'On loan', 'Yes');
    await sheet.getByLabel(/^Bank/).fill('HDFC Bank');
    await sheet.getByLabel(/^Loan outstanding/).fill('120000');
    await choose(page, sheet, 'Overall condition', 'Good');
    await sheet.getByRole('button', { name: 'Inspection done', exact: true }).click();
    await expect
      .poll(() =>
        sql(`select to_json(inspected_at is not null and hypothecated)
      from public.exchange_cases where id = '${state.caseId}';`),
      )
      .toBe(true);

    sheet = await openCase(page, 'exchange-executive', 'Price');
    await sheet.getByRole('button', { name: 'Propose price', exact: true }).click();
    const price = page.getByRole('dialog', { name: 'Price the old car' });
    await price.getByLabel(/^Market value/).fill('560000');
    await price.getByLabel(/^Refurbishment/).fill('20000');
    await price.getByLabel(/^Our price/).fill('520000');
    await price.getByRole('button', { name: 'Send for approval', exact: true }).click();
    await expect(price).toBeHidden();
    await expect.poll(() => caseRow().approval).toBe('PENDING');
    expect(caseRow().status).toBe('EVALUATED');
  });

  test('X3 the Manager approves at a lower price, the Executive offers it', async ({ page }) => {
    await signInAs(page, 'exchange');
    await show(page, '/exchange/exchange-requests?view=APPROVAL');
    await expect(page.locator('tr', { hasText: caseRow().number }).first()).toBeVisible();
    let sheet = await openCase(page, 'exchange', 'Price');
    await sheet.getByRole('button', { name: 'Approve', exact: true }).click();
    const approve = page.getByRole('dialog', { name: 'Approve the price' });
    await approve.getByLabel(/^Approved price/).fill('500000');
    await approve.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(approve).toBeHidden();
    await expect.poll(() => caseRow().approval).toBe('APPROVED');
    expect(Number(caseRow().proposed)).toBe(500000);

    await signInAs(page, 'exchange-executive');
    sheet = await openCase(page, 'exchange-executive', 'Price');
    await sheet.getByRole('button', { name: 'Make offer', exact: true }).click();
    const offer = page.getByRole('dialog', { name: 'Offer to the customer' });
    await offer.getByRole('button', { name: 'Save offer', exact: true }).click();
    await expect(offer).toBeHidden();
    await expect.poll(() => caseRow().status).toBe('OFFERED');
    expect(Number(caseRow().offered)).toBe(500000);
  });

  test('X4 Sales records the customer accepted; the quotation picks the value up', async ({
    page,
  }) => {
    await signInAs(page, 'sales-consultant');
    await show(page, '/sales-consultant/exchange');
    const row = page.locator('tr', { hasText: caseRow().number }).first();
    await row.getByRole('button', { name: 'Accepted', exact: true }).click();
    const answer = page.getByRole('dialog', { name: 'The customer accepted' });
    await answer.getByRole('button', { name: 'Accepted', exact: true }).click();
    await expect(answer).toBeHidden();
    await expect.poll(() => caseRow().status).toBe('ACCEPTED');
    expect(Number(caseRow().agreed)).toBe(500000);

    await show(page, `/sales-consultant/quotations?action=create&lead=${state.leadId}`);
    await expect(page.locator('#quotation-exchange')).toHaveValue('500000');
    await expect(page.getByText(/Agreed by the Exchange desk/)).toBeVisible();
  });

  test('X5 the booking takes the case; Delivery expects the old car', async ({ page }) => {
    const booked = sql(`
      insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, assigned_user_id,
        booking_number, status, booking_amount, total_value, finance_required, exchange_required,
        expected_delivery_date, variant_id, color)
      select l.organization_id, l.branch_id, l.team_id, l.customer_id, l.id, l.assigned_user_id,
        '${bookingNumber}', 'CONFIRMED', 25000, 1300000, false, false, current_date + 10,
        (select variant_id from public.bookings where variant_id is not null and organization_id = l.organization_id limit 1),
        'White'
      from public.leads l where l.id = '${state.leadId}'
      returning to_json(id);`);
    state.bookingId = booked;
    const row = caseRow();
    expect(row.booking).toBe(state.bookingId);
    expect(row.status).toBe('ACCEPTED');
    const pending =
      sql(`select to_json(app_private.delivery_payment_position(c) ->> 'exchange_pending')
      from public.delivery_cases c where c.booking_id = '${state.bookingId}';`);
    expect(Number(pending)).toBe(380000);

    await signInAs(page, 'sales-consultant');
    await show(page, `/sales-consultant/bookings?q=${bookingNumber}`);
    await page
      .locator('tr', { hasText: bookingNumber })
      .first()
      .getByRole('button', { name: 'Booking payments', exact: true })
      .click();
    const card = page.getByRole('dialog');
    await expect(card.getByText(new RegExp(`Exchange · ${row.number}`)).first()).toBeVisible();
  });

  test('X6 the Executive takes the car in with the papers and the loan payoff', async ({
    page,
  }) => {
    await signInAs(page, 'exchange-executive');
    let sheet = await openCase(page, 'exchange-executive', 'Pickup');
    // Every paper still open, ticked on screen.
    const open = sheet.getByRole('button', { name: 'Received', exact: true });
    await expect(open.first()).toBeVisible();
    for (let left = await open.count(); left > 0; left -= 1) {
      await open.first().click();
      await expect(open).toHaveCount(left - 1);
    }
    expect(
      sql(`select to_json(count(*)) from public.exchange_paper_items
           where exchange_case_id = '${state.caseId}' and not received and not not_applicable;`),
    ).toBe(0);
    sheet = await openCase(page, 'exchange-executive', 'Pickup');
    await sheet.getByRole('button', { name: /^Car taken in/ }).click();
    const pickup = page.getByRole('dialog', { name: 'The old car is taken in' });
    await pickup.getByLabel(/^Kilometres now/).fill('42300');
    await pickup.getByRole('checkbox').first().check();
    await pickup.getByLabel(/^Paid to bank/).fill('120000');
    await pickup.getByLabel(/^Bank/).fill('HDFC Bank');
    await pickup.getByRole('button', { name: /^Taken in · credit/ }).click();
    await expect(pickup).toBeHidden();
    await expect.poll(() => caseRow().status).toBe('PICKED_UP');
    expect(Number(caseRow().credit)).toBe(380000);
    const credit = sql(`select json_build_object('amount', amount, 'mode', payment_mode)
      from public.booking_payments where booking_id = '${state.bookingId}' and payment_mode = 'EXCHANGE';`);
    expect(Number(credit.amount)).toBe(380000);
    const pending =
      sql(`select to_json(app_private.delivery_payment_position(c) ->> 'exchange_pending')
      from public.delivery_cases c where c.booking_id = '${state.bookingId}';`);
    expect(Number(pending)).toBe(0);
  });

  test('X7 the RC transfer is filed and done; the exchange is complete', async ({ page }) => {
    await signInAs(page, 'exchange-executive');
    let sheet = await openCase(page, 'exchange-executive', 'RC transfer');
    await sheet.getByLabel(/^RTO office/).fill('KA-05 Jayanagar');
    await sheet.getByRole('button', { name: 'Filed', exact: true }).click();
    await expect
      .poll(() =>
        sql(
          `select to_json(rc_transfer_submitted_on is not null) from public.exchange_cases where id = '${state.caseId}';`,
        ),
      )
      .toBe(true);
    // The new RC is a stand-in file: the screen's upload goes to object storage.
    sql(`
      insert into auth.sessions (id, user_id, created_at, updated_at, aal)
      select '${sessions['exchange-executive']}', id, now(), now(), 'aal2'::auth.aal_level
      from public.profiles where email = '${emails['exchange-executive']}'
      on conflict (id) do nothing;
      begin;
      select set_config('request.jwt.claims', json_build_object('sub', id, 'role', 'authenticated',
        'aal', 'aal2', 'session_id', '${sessions['exchange-executive']}')::text, true)
      from public.profiles where email = '${emails['exchange-executive']}';
      create temp table rc_file on commit drop as
      with file as (
        insert into public.object_files (organization_id, branch_id, resource_type, resource_id, bucket, object_key,
          mime_type, size_bytes, checksum, uploaded_by, original_file_name)
        select organization_id, branch_id, 'exchange_case', id, 'e2e', 'exchange/' || id || '/new-rc.pdf',
          'application/pdf', 1000, 'e2e', (select id from public.profiles where email = '${emails['exchange-executive']}'), 'new-rc.pdf'
        from public.exchange_cases where id = '${state.caseId}'
        returning id)
      select id from file;
      grant select on rc_file to authenticated;
      set local role authenticated;
      select public.record_exchange_rc_transfer('${state.caseId}', version, 'COMPLETE', current_date,
        null, (select id from rc_file), 'RC in our name')
      from public.exchange_cases where id = '${state.caseId}';
      commit;`);
    expect(caseRow().status).toBe('COMPLETED');
    sheet = await openCase(page, 'exchange-executive', 'Timeline');
    await expect(sheet.getByText(/Received: /).first()).toBeVisible();
    await show(page, `/exchange-executive/exchange-requests?view=COMPLETED`);
    await expect(page.locator('tr', { hasText: caseRow().number }).first()).toBeVisible();
  });

  test('X8 the Manager has each person, the approvals report and the settings', async ({
    page,
  }) => {
    await signInAs(page, 'exchange');
    await show(page, '/exchange/my-performance');
    await expect(page.getByText('Each person').first()).toBeVisible();
    await expect(page.getByText('Exchange settings').first()).toBeVisible();
    await show(page, '/exchange/reports');
    await expect(page.getByText('Price approvals').first()).toBeVisible();

    await signInAs(page, 'exchange-executive');
    await show(page, '/exchange-executive/my-performance');
    await expect(page.getByText('Each person')).toHaveCount(0);
  });
});
