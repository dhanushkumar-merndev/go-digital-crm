// A car loan through the Finance desk, on screen (docs/finance/TEST-PLAN.md).
//
//   npm run test:e2e:finance                           headless
//   E2E_VISIBLE_BROWSER=true E2E_SLOW_MO=400 \
//   E2E_CHROMIUM_EXECUTABLE=~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome \
//   E2E_WINDOW_POSITION=1920,0 npm run test:e2e:finance     watch it on the right monitor
//
// Local only: it signs in with the development role switcher on http://localhost:3200 and uses the
// demo organization "Go Digital Demo Motors (Test Only)". A booking marked "finance required" is
// made for the run (a copy of the Sales Consultant's latest Bengaluru Demo booking), which opens a
// finance case on its own. Screens are driven where a person decides (take the case, read each
// tab, the Sales Consultant's card); the form steps (loan figures, documents, lender decisions, DO,
// disbursement, payout) go through the same functions those forms call, as the same demo users,
// and each result is checked on screen. Everything the run made is removed at the end.

import { execFileSync } from 'node:child_process';
import { test, expect as baseExpect } from '@playwright/test';
import { purgeBookingsSql } from './booking-cleanup.mjs';

const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000 });

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3200';
const pause = Number(process.env.E2E_STEP_PAUSE ?? (process.env.E2E_VISIBLE_BROWSER ? 1500 : 0));
const run = Date.now().toString(36).toUpperCase();
const bookingNumber = `BK-E2EFIN-${run}`;
const sessions = {
  'sales-consultant': '00000000-0000-4000-8000-0000000fe201',
  'finance-executive': '00000000-0000-4000-8000-0000000fe202',
  finance: '00000000-0000-4000-8000-0000000fe203',
};
const emails = {
  'sales-consultant': 'sales-consultant@demo.go-digital.invalid',
  'finance-executive': 'finance-executive@demo.go-digital.invalid',
  finance: 'finance-manager@demo.go-digital.invalid',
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

const roleLabels = {
  finance: 'Finance Manager',
  'finance-executive': 'Finance Executive',
  'sales-consultant': 'Sales Consultant',
};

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

async function openCaseTab(page, role, tab) {
  await show(page, `/${role}/finance-cases?view=ALL&case=${state.caseId}`);
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByText(bookingNumber).first()).toBeVisible();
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
  await expect(sheet.getByText(`Finance · ${bookingNumber}`)).toBeVisible();
  return sheet;
}

/** Marks every missing document as seen in person (ids and versions read as the owner first). */
const documentsSeen = () =>
  (
    sql(`select coalesce(json_agg(json_build_object('id', id, 'version', version)), '[]')
         from public.finance_case_documents where finance_case_id = '${state.caseId}'
           and superseded_at is null and status = 'MISSING';`) ?? []
  )
    .map(
      (row) => `select public.set_finance_document('${row.id}', ${row.version}, 'SEEN_OFFLINE');`,
    )
    .join('\n');

/** The case's current version, read as the database owner (finance tables are read through RPCs). */
const caseVersion = () =>
  sql(`select to_json(version) from public.finance_cases where id = '${state.caseId}';`);
const state = { caseId: null, applications: {} };
const fill = (text) => text.replaceAll('%CASE%', state.caseId);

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

test.describe('Finance: a car loan from booking to payout', () => {
  test.describe.configure({ mode: 'serial', timeout: 600_000 });

  test.beforeAll(() => {
    // The Sales Consultant books a car with finance required; the case opens on its own.
    // (Inserted as the database owner with the Sales Consultant's claims, like the SQL flow test:
    // the app itself creates bookings through its booking function, not a direct insert.)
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
        '${bookingNumber}', 'CONFIRMED', 25000, 1200000, true, false, current_date + 5, b.variant_id, b.color
      from public.bookings b join public.branches branch_row on branch_row.id = b.branch_id
      where b.assigned_user_id = (select id from public.profiles where email = '${emails['sales-consultant']}')
        and branch_row.name = 'Bengaluru Demo Showroom' and b.deleted_at is null
      order by b.created_at desc limit 1;
      commit;`);
    const fixture = sql(`
      select json_build_object('case', c.id, 'status', c.status, 'assigned', c.assigned_user_id,
        'hdfc', (select id from public.finance_lenders where organization_id = c.organization_id and name = 'HDFC Bank'),
        'sbi', (select id from public.finance_lenders where organization_id = c.organization_id and name = 'SBI'))
      from public.finance_cases c join public.bookings b on b.id = c.booking_id
      where b.booking_number = '${bookingNumber}';`);
    if (!fixture?.case || !fixture.hdfc || !fixture.sbi)
      throw new Error('Booking, its finance case or the HDFC / SBI lenders are missing');
    state.caseId = fixture.case;
    state.lenders = { hdfc: fixture.hdfc, sbi: fixture.sbi };
  });

  test.afterAll(() => {
    // Remove what this run (and any earlier run that stopped half-way) made: every BK-E2EFIN booking,
    // its finance case and rows, payment, notifications, timeline and inventory request.
    sql(`
      begin;
      create temp table run_bookings as
        select id from public.bookings where booking_number like 'BK-E2EFIN-%';
      create temp table run_cases as
        select id from public.finance_cases where booking_id in (select id from run_bookings);
      update public.finance_cases set chosen_application_id = null, disbursement_payment_id = null, do_file_id = null
      where id in (select id from run_cases);
      delete from public.booking_payments where booking_id in (select id from run_bookings);
      delete from public.notifications where resource_id in (select id from run_cases)
        or dedupe_key like any (select 'finance:' || id || ':%' from run_cases);
      delete from public.activities where metadata ->> 'booking_id' in (select id::text from run_bookings);
      delete from public.finance_case_events where finance_case_id in (select id from run_cases);
      delete from public.finance_case_payouts where finance_case_id in (select id from run_cases);
      delete from public.finance_case_documents where finance_case_id in (select id from run_cases);
      delete from public.finance_applications where finance_case_id in (select id from run_cases);
      delete from public.inventory_request_events where request_id in (select id from public.inventory_requests
        where booking_id in (select id from run_bookings));
      delete from public.inventory_requests where booking_id in (select id from run_bookings);
      delete from public.finance_cases where id in (select id from run_cases);
      ${purgeBookingsSql('select id from run_bookings')}
      delete from auth.sessions where id in ('${sessions['sales-consultant']}', '${sessions['finance-executive']}', '${sessions.finance}');
      commit;`);
  });

  test('F1 the Sales Consultant sees finance waiting for documents', async ({ page }) => {
    await signInAs(page, 'sales-consultant');
    const card = await openBookingCard(page);
    await expect(card.getByText('Documents pending').first()).toBeVisible();
    await expect(card.getByText('Not cleared yet')).toBeVisible();
    await expect(card.getByRole('button', { name: 'Upload' }).first()).toBeVisible();
  });

  test('F2 the Finance Executive takes the case from Not taken', async ({ page }) => {
    await signInAs(page, 'finance-executive');
    await show(page, `/finance-executive/finance-cases?view=UNASSIGNED&q=${bookingNumber}`);
    const row = page.locator('tr', { hasText: bookingNumber }).first();
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: /^Actions for / }).click();
    await page.getByRole('menuitem', { name: 'Take this case' }).click();
    await expect
      .poll(() =>
        sql(
          `select to_json(assigned_user_id is not null) from public.finance_cases where id = '${state.caseId}';`,
        ),
      )
      .toBe(true);
    await show(page, `/finance-executive/finance-cases?view=MINE&q=${bookingNumber}`);
    await expect(page.locator('tr', { hasText: bookingNumber }).first()).toBeVisible();
  });

  test('F3 loan figures and documents', async ({ page }) => {
    as(
      'finance-executive',
      fill(`select public.update_finance_loan('%CASE%', ${caseVersion()},
         '{"loan_amount": 900000, "down_payment": 300000, "tenure_months": 60, "interest_rate": 9.5,
           "monthly_income": 85000, "existing_emi": 8000, "credit_score": 760, "employer_name": "Infosys"}');
       ${documentsSeen()}`),
    );
    await signInAs(page, 'finance-executive');
    const loan = await openCaseTab(page, 'finance-executive', 'Loan');
    await expect(loan.getByText(/18,9\d\d/).first()).toBeVisible();
    const documents = await openCaseTab(page, 'finance-executive', 'Documents');
    await expect(documents.getByText('PAN card').first()).toBeVisible();
    await expect(documents.getByText(/Seen in person|Verified/).first()).toBeVisible();
  });

  test('F4 two lenders, a query, one approval', async ({ page }) => {
    const hdfc = as(
      'finance-executive',
      fill(`select public.save_finance_application('%CASE%', null, null,
         '{"lender_id": "${state.lenders.hdfc}", "application_number": "HDFC-${run}"}');`),
    );
    const sbi = as(
      'finance-executive',
      fill(`select public.save_finance_application('%CASE%', null, null,
         '{"lender_id": "${state.lenders.sbi}", "application_number": "SBI-${run}"}');`),
    );
    state.applications = { hdfc: hdfc.application_id, sbi: sbi.application_id };
    as(
      'finance-executive',
      `select public.update_finance_application('${state.applications.hdfc}', 1, 'QUERY',
         '{"text": "Need 3 more months of bank statement"}');`,
    );
    await signInAs(page, 'finance-executive');
    let lenders = await openCaseTab(page, 'finance-executive', 'Lenders');
    await expect(lenders.getByText('HDFC Bank').first()).toBeVisible();
    await expect(lenders.getByText('SBI').first()).toBeVisible();
    await expect(lenders.getByText('Need 3 more months of bank statement').first()).toBeVisible();

    as(
      'finance-executive',
      `select public.update_finance_application('${state.applications.hdfc}', 2, 'QUERY_ANSWERED');
       select public.update_finance_application('${state.applications.hdfc}', 3, 'APPROVE',
         '{"sanctioned_amount": 880000, "interest_rate": 9.25, "tenure_months": 60, "processing_fee": 4999}');
       select public.update_finance_application('${state.applications.sbi}', 1, 'REJECT',
         '{"text": "Low credit history"}');`,
    );
    as(
      'finance-executive',
      fill(
        `select public.choose_finance_application('%CASE%', ${caseVersion()}, '${state.applications.hdfc}');`,
      ),
    );
    lenders = await openCaseTab(page, 'finance-executive', 'Lenders');
    await expect(lenders.getByText('Low credit history').first()).toBeVisible();
    await expect(lenders.getByText(/Approved/).first()).toBeVisible();
  });

  test('F5 DO received clears finance; disbursement pays the booking', async ({ page }) => {
    as(
      'finance-executive',
      fill(
        `select public.record_finance_do('%CASE%', ${caseVersion()}, 'DO-${run}', 880000, current_date, null, null);`,
      ),
    );
    await signInAs(page, 'sales-consultant');
    let card = await openBookingCard(page);
    await expect(card.getByText('Cleared for delivery')).toBeVisible();

    as(
      'finance-executive',
      fill(`select public.record_finance_disbursement('%CASE%', ${caseVersion()}, 880000, now(), 'UTR${run}',
         gen_random_uuid());`),
    );
    card = await openBookingCard(page);
    await expect(card.getByText(/Disbursed/).first()).toBeVisible();
    await expect(card.getByText('₹8,80,000').first()).toBeVisible();

    await signInAs(page, 'finance-executive');
    const money = await openCaseTab(page, 'finance-executive', 'DO & payout');
    await expect(money.getByText(`DO-${run}`).first()).toBeVisible();
    await expect(money.getByText(`UTR${run}`).first()).toBeVisible();
    await expect(money.getByText('Lender payout')).toHaveCount(0);
  });

  test('F6 the Finance Manager records the payout', async ({ page }) => {
    as(
      'finance',
      fill(
        `select public.record_finance_payout('%CASE%', 1.0, 8800, 8800, current_date, 'PO-${run}');`,
      ),
    );
    await signInAs(page, 'finance');
    const money = await openCaseTab(page, 'finance', 'DO & payout');
    await expect(money.getByText('Lender payout')).toBeVisible();
    await expect(money.getByText(`PO-${run}`).first()).toBeVisible();
    await show(page, `/finance/finance-cases?view=DISBURSED&q=${bookingNumber}`);
    await expect(page.locator('tr', { hasText: bookingNumber }).first()).toBeVisible();
  });
});
