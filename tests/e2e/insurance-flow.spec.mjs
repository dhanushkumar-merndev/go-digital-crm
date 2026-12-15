// A car insured through the Insurance desk, on screen (docs/insurance/README.md).
//
//   npm run test:e2e:insurance                           headless
//   E2E_VISIBLE_BROWSER=true E2E_SLOW_MO=400 \
//   E2E_CHROMIUM_EXECUTABLE=~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome \
//   E2E_WINDOW_POSITION=1920,0 npm run test:e2e:insurance     watch it on the right monitor
//
// Local only: it signs in with the development role switcher on http://localhost:3200 and uses the
// demo organization "Go Digital Demo Motors (Test Only)". Two bookings are made for the run (copies
// of the Sales Consultant's latest Bengaluru Demo booking); each opens an insurance case on its own.
// Screens are driven where a person decides (take the case, read each tab, the Sales card, the RTO
// list, renewals); the form steps (quotes, choice, covers, KYC, proposal, policy, payout, own policy)
// go through the same functions those forms call, as the same demo users, and each result is
// checked on screen. Everything the run made is removed at the end.

import { execFileSync } from 'node:child_process';
import { test, expect as baseExpect } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000 });

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3200';
const pause = Number(process.env.E2E_STEP_PAUSE ?? (process.env.E2E_VISIBLE_BROWSER ? 1500 : 0));
const run = Date.now().toString(36).toUpperCase();
const bookingNumber = `BK-E2EINS-${run}`;
// Not a superset of bookingNumber, so a search for one never finds the other.
const ownBookingNumber = `BK-E2EOWN-${run}`;
const sessions = {
  'sales-consultant': '00000000-0000-4000-8000-0000000fe301',
  'insurance-executive': '00000000-0000-4000-8000-0000000fe302',
  insurance: '00000000-0000-4000-8000-0000000fe303',
  rto: '00000000-0000-4000-8000-0000000fe304',
};
const emails = {
  'sales-consultant': 'sales-consultant@demo.go-digital.invalid',
  'insurance-executive': 'insurance-executive@demo.go-digital.invalid',
  insurance: 'insurance-manager@demo.go-digital.invalid',
  rto: 'rto-manager@demo.go-digital.invalid',
};
const roleLabels = {
  insurance: 'Insurance Manager',
  'insurance-executive': 'Insurance Executive',
  'sales-consultant': 'Sales Consultant',
  rto: 'RTO Manager',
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

/** The error message a statement raises as that user ('' when it works). */
function errorAs(role, statement) {
  try {
    as(role, statement);
    return '';
  } catch (error) {
    return String(error.stderr ?? error.message);
  }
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

async function openCaseTab(page, role, tab, caseId = state.caseId, number = bookingNumber) {
  await show(page, `/${role}/insurance-cases?view=ALL&case=${caseId}`);
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByText(`INS-${number}`).first()).toBeVisible();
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
  await expect(sheet.getByText(`Insurance · ${bookingNumber}`)).toBeVisible();
  return sheet;
}

/** Marks every missing document of a case as seen in person. */
const documentsSeen = (caseId) =>
  (
    sql(`select coalesce(json_agg(json_build_object('id', id, 'version', version)), '[]')
         from public.insurance_case_documents where insurance_case_id = '${caseId}'
           and superseded_at is null and status = 'MISSING';`) ?? []
  )
    .map(
      (row) => `select public.set_insurance_document('${row.id}', ${row.version}, 'SEEN_OFFLINE');`,
    )
    .join('\n');

/** A file uploaded to the case (stands in for the presigned upload the screen does). */
const caseFile = (caseId, name) =>
  sql(`insert into public.object_files (organization_id, branch_id, resource_type, resource_id, bucket,
         object_key, mime_type, size_bytes, checksum, original_file_name)
       select organization_id, branch_id, 'insurance_case', id, 'gdm-dev', 'qa-insurance-flow/${run}/${name}',
         'application/pdf', 100, 'qa-checksum', '${name}'
       from public.insurance_cases where id = '${caseId}'
       returning json_build_object('id', id);`).id;

const caseVersion = (caseId = state.caseId) =>
  sql(`select to_json(version) from public.insurance_cases where id = '${caseId}';`);
const state = { caseId: null, ownCaseId: null, rtoCaseId: null, quotes: {}, insurers: {} };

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

test.describe('Insurance: a car insured from booking to renewal', () => {
  test.describe.configure({ mode: 'serial', timeout: 600_000 });

  test.beforeAll(() => {
    // Two bookings; each opens an insurance case on its own. (Inserted as the database owner with
    // the Sales Consultant's claims, like the SQL flow test.)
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
        numbers.n, 'CONFIRMED', 25000, 1300000, false, false, current_date + 12, b.variant_id, b.color
      from (select b.* from public.bookings b join public.branches branch_row on branch_row.id = b.branch_id
            where b.assigned_user_id = (select id from public.profiles where email = '${emails['sales-consultant']}')
              and branch_row.name = 'Bengaluru Demo Showroom' and b.deleted_at is null
            order by b.created_at desc limit 1) b,
           (values ('${bookingNumber}'), ('${ownBookingNumber}')) as numbers(n);
      commit;`);
    const fixture = sql(`
      select json_build_object(
        'case', (select c.id from public.insurance_cases c join public.bookings b on b.id = c.booking_id
                 where b.booking_number = '${bookingNumber}'),
        'own', (select c.id from public.insurance_cases c join public.bookings b on b.id = c.booking_id
                where b.booking_number = '${ownBookingNumber}'),
        'hdfc', (select id from public.insurance_insurers where name = 'HDFC ERGO' and deleted_at is null
                 and organization_id = (select organization_id from public.profiles where email = '${emails.insurance}')),
        'tata', (select id from public.insurance_insurers where name = 'Tata AIG' and deleted_at is null
                 and organization_id = (select organization_id from public.profiles where email = '${emails.insurance}')));`);
    if (!fixture?.case || !fixture.own || !fixture.hdfc || !fixture.tata)
      throw new Error(
        'Bookings, their insurance cases or the HDFC ERGO / Tata AIG insurers are missing',
      );
    state.caseId = fixture.case;
    state.ownCaseId = fixture.own;
    state.insurers = { hdfc: fixture.hdfc, tata: fixture.tata };
    // An RTO case on the first booking, waiting for documents.
    state.rtoCaseId = sql(`
      insert into public.rto_cases (organization_id, branch_id, booking_id, customer_id, status, created_by)
      select b.organization_id, b.branch_id, b.id, b.customer_id, 'DOCUMENTS_PENDING',
        (select id from public.profiles where email = '${emails.rto}')
      from public.bookings b where b.booking_number = '${bookingNumber}'
      returning json_build_object('id', id);`).id;
  });

  test.afterAll(() => {
    // Remove what this run (and any earlier run that stopped half-way) made: every BK-E2EINS / BK-E2EOWN booking,
    // its insurance case and rows, RTO case, files, notifications and timeline.
    sql(`
      begin;
      create temp table run_bookings as
        select id from public.bookings where booking_number like 'BK-E2EINS-%' or booking_number like 'BK-E2EOWN-%';
      create temp table run_cases as
        select id from public.insurance_cases where booking_id in (select id from run_bookings);
      update public.insurance_cases set chosen_quote_id = null, policy_file_id = null, option_form_file_id = null
      where id in (select id from run_cases);
      delete from public.notifications where resource_id in (select id from run_cases)
        or dedupe_key like any (select 'insurance:' || id || ':%' from run_cases);
      delete from public.activities where metadata ->> 'booking_id' in (select id::text from run_bookings)
        or metadata ->> 'insurance_case_id' in (select id::text from run_cases);
      delete from public.insurance_case_events where insurance_case_id in (select id from run_cases);
      delete from public.insurance_case_payouts where insurance_case_id in (select id from run_cases);
      delete from public.insurance_renewals where insurance_case_id in (select id from run_cases);
      delete from public.insurance_endorsements where insurance_case_id in (select id from run_cases);
      delete from public.insurance_case_documents where insurance_case_id in (select id from run_cases);
      delete from public.insurance_quotes where insurance_case_id in (select id from run_cases);
      delete from public.object_files where resource_id in (select id from run_cases)
        and object_key like 'qa-insurance-flow/%';
      delete from public.rto_cases where booking_id in (select id from run_bookings);
      delete from public.inventory_request_events where request_id in (select id from public.inventory_requests
        where booking_id in (select id from run_bookings));
      delete from public.inventory_requests where booking_id in (select id from run_bookings);
      delete from public.insurance_cases where id in (select id from run_cases);
      delete from public.bookings where id in (select id from run_bookings);
      delete from auth.sessions where id in ('${Object.values(sessions).join("', '")}');
      commit;`);
  });

  test('I1 the Sales Consultant sees the car is not insured yet', async ({ page }) => {
    await signInAs(page, 'sales-consultant');
    const card = await openBookingCard(page);
    await expect(card.getByText('Not insured yet')).toBeVisible();
    await expect(card.getByRole('button', { name: 'Upload' }).first()).toBeVisible();
  });

  test('I2 the Insurance Executive takes the case from Not taken', async ({ page }) => {
    await signInAs(page, 'insurance-executive');
    await show(page, `/insurance-executive/insurance-cases?view=UNASSIGNED&q=${bookingNumber}`);
    const row = page.locator('tr', { hasText: bookingNumber }).first();
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: /^Actions for / }).click();
    await page.getByRole('menuitem', { name: 'Take this case' }).click();
    await expect
      .poll(() =>
        sql(
          `select to_json(assigned_user_id is not null) from public.insurance_cases where id = '${state.caseId}';`,
        ),
      )
      .toBe(true);
    await show(page, `/insurance-executive/insurance-cases?view=MINE&q=${bookingNumber}`);
    await expect(page.locator('tr', { hasText: bookingNumber }).first()).toBeVisible();
  });

  test('I3 quotes from two insurers, shared with the customer', async ({ page }) => {
    const hdfc = as(
      'insurance-executive',
      `select public.save_insurance_quote('${state.caseId}', null, null, 'SAVE', jsonb_build_object(
         'insurer_id', '${state.insurers.hdfc}', 'idv', 1100000, 'od_premium', 24000, 'tp_premium', 9786,
         'pa_premium', 1050, 'gst_amount', 7000,
         'addons', '[{"code": "ZERO_DEP", "premium": 4000}, {"code": "ROADSIDE_ASSIST", "premium": 300}]'::jsonb,
         'valid_until', current_date + 7));`,
    );
    as(
      'insurance-executive',
      `select public.save_insurance_quote('${state.caseId}', null, null, 'SAVE', jsonb_build_object(
         'insurer_id', '${state.insurers.tata}', 'idv', 1090000, 'od_premium', 22500, 'tp_premium', 9786,
         'pa_premium', 1050, 'gst_amount', 6000, 'valid_until', current_date + 7));
       select public.log_insurance_customer_message('${state.caseId}', 'QUOTES', 'WHATSAPP', 'MANUAL');`,
    );
    state.quotes.hdfc = hdfc.quote_id;
    await signInAs(page, 'insurance-executive');
    const quotes = await openCaseTab(page, 'insurance-executive', 'Quotes');
    await expect(quotes.getByText('HDFC ERGO').first()).toBeVisible();
    await expect(quotes.getByText('Tata AIG').first()).toBeVisible();
    await expect(quotes.getByText('Quotes shared').first()).toBeVisible();
  });

  test('I4 the customer picks HDFC ERGO; Option Form, CIS and KYC', async ({ page }) => {
    as(
      'insurance-executive',
      `select public.choose_insurance_quote('${state.caseId}', ${caseVersion()}, '${state.quotes.hdfc}');`,
    );
    as(
      'insurance-executive',
      `select public.update_insurance_covers('${state.caseId}', ${caseVersion()},
         (select covers from public.insurance_cases where id = '${state.caseId}'),
         now() - interval '1 hour', null, now() - interval '1 hour');
       ${documentsSeen(state.caseId)}`,
    );
    await signInAs(page, 'insurance-executive');
    const covers = await openCaseTab(page, 'insurance-executive', 'Covers');
    await expect(covers.getByText('Zero depreciation').first()).toBeVisible();
    await expect(covers.getByText('Required by law').first()).toBeVisible();
    const documents = await openCaseTab(page, 'insurance-executive', 'KYC & documents');
    await expect(documents.getByText('PAN card or Form 60').first()).toBeVisible();
    await expect(documents.getByText(/Seen in person|Verified/).first()).toBeVisible();
  });

  test('I5 RTO cannot submit while the car is not insured', async ({ page }) => {
    const refused = errorAs(
      'rto',
      `select public.update_operational_case('RTO', '${state.rtoCaseId}', 1, 'SUBMITTED', '{}', 'Sent to RTO',
         gen_random_uuid());`,
    );
    expect(refused).toContain('RTO_NEEDS_INSURANCE');
    await signInAs(page, 'rto');
    await show(page, `/rto/rto-cases?status=ALL&q=${bookingNumber}`);
    const row = page.locator('tr', { hasText: bookingNumber }).first();
    await expect(row.getByText('Not insured')).toBeVisible();
  });

  test('I6 proposal and policy: the car is insured everywhere', async ({ page }) => {
    as(
      'insurance-executive',
      `select public.submit_insurance_proposal('${state.caseId}', ${caseVersion()},
         '{"proposal_number": "PR-${run}", "premium_paid_amount": 46136, "premium_payment_mode": "DEALER_COLLECTED",
           "chassis_number": "QA${run}CH", "engine_number": "QA${run}EN"}');`,
    );
    const file = caseFile(state.caseId, 'policy.pdf');
    as(
      'insurance-executive',
      `select public.issue_insurance_policy('${state.caseId}', ${caseVersion()}, jsonb_build_object(
         'policy_number', 'HDFC-${run}', 'policy_start', current_date, 'policy_file_id', '${file}'));`,
    );
    await signInAs(page, 'insurance-executive');
    const policy = await openCaseTab(page, 'insurance-executive', 'Policy');
    await expect(policy.getByText(`HDFC-${run}`).first()).toBeVisible();
    await expect(page.getByRole('dialog').getByText('Insured').first()).toBeVisible();
    await expect(page.getByRole('dialog').getByRole('tab', { name: /^Payout/ })).toHaveCount(0);

    await signInAs(page, 'sales-consultant');
    const card = await openBookingCard(page);
    await expect(card.getByText('Insured', { exact: true }).first()).toBeVisible();
    await expect(card.getByText(`HDFC-${run}`).first()).toBeVisible();

    await signInAs(page, 'rto');
    await show(page, `/rto/rto-cases?status=ALL&q=${bookingNumber}`);
    await expect(
      page.locator('tr', { hasText: bookingNumber }).first().getByText('Insured', { exact: true }),
    ).toBeVisible();
    const held = errorAs(
      'rto',
      `select public.update_operational_case('RTO', '${state.rtoCaseId}', 1, 'SUBMITTED', '{}', 'Sent to RTO',
         gen_random_uuid());`,
    );
    expect(held).not.toContain('RTO_NEEDS_INSURANCE');
  });

  test('I7 the Insurance Manager records the payout', async ({ page }) => {
    as(
      'insurance',
      `select public.record_insurance_payout('${state.caseId}', 18.5, 4440, 4440, current_date, 'PO-${run}');`,
    );
    await signInAs(page, 'insurance');
    const payout = await openCaseTab(page, 'insurance', 'Payout');
    await expect(payout.getByText(`PO-${run}`).first()).toBeVisible();
    await show(page, `/insurance/insurance-cases?view=ISSUED&q=${bookingNumber}`);
    await expect(page.locator('tr', { hasText: bookingNumber }).first()).toBeVisible();
  });

  test('I8 the renewal comes up and is renewed', async ({ page }) => {
    sql(
      `update public.insurance_cases set od_end = current_date + 20 where id = '${state.caseId}';`,
    );
    await signInAs(page, 'insurance');
    await show(page, `/insurance/renewals?view=DUE_30&q=${bookingNumber}`);
    await expect(page.locator('tr', { hasText: bookingNumber }).first()).toBeVisible();
    const renewal =
      sql(`select json_build_object('id', id, 'version', version) from public.insurance_renewals
                         where insurance_case_id = '${state.caseId}';`);
    as(
      'insurance',
      `select public.update_insurance_renewal('${renewal.id}', ${renewal.version}, 'RENEWED',
         '{"renewed_insurer": "HDFC ERGO", "renewed_policy_number": "REN-${run}", "renewed_premium": 21000}');`,
    );
    await show(page, `/insurance/renewals?view=RENEWED&q=${bookingNumber}`);
    await expect(page.locator('tr', { hasText: bookingNumber }).first()).toBeVisible();
  });

  test('I9 a customer brings their own policy; the desk checks it', async ({ page }) => {
    as(
      'insurance',
      `select public.set_insurance_own_policy('${state.ownCaseId}', ${caseVersion(state.ownCaseId)}, 'START');`,
    );
    const file = caseFile(state.ownCaseId, 'own-policy.pdf');
    as('insurance', documentsSeen(state.ownCaseId) || 'select 1;');
    as(
      'insurance',
      `select public.set_insurance_own_policy('${state.ownCaseId}', ${caseVersion(state.ownCaseId)}, 'VERIFY',
         jsonb_build_object('insurer', 'Acko General Insurance', 'policy_number', 'ACKO-${run}',
           'policy_start', current_date - 3, 'od_end', current_date + 360, 'tp_end', current_date + 1090,
           'covers', '["SECTION_TP", "SECTION_OD"]'::jsonb, 'chassis_number', 'QA${run}OWN',
           'policy_file_id', '${file}'));`,
    );
    await signInAs(page, 'insurance');
    await show(page, `/insurance/insurance-cases?view=OWN&q=${ownBookingNumber}`);
    await expect(page.locator('tr', { hasText: ownBookingNumber }).first()).toBeVisible();
    const policy = await openCaseTab(
      page,
      'insurance',
      'Policy',
      state.ownCaseId,
      ownBookingNumber,
    );
    await expect(policy.getByText(`ACKO-${run}`).first()).toBeVisible();
    await expect(policy.getByText('Own policy checked').first()).toBeVisible();
  });
});
