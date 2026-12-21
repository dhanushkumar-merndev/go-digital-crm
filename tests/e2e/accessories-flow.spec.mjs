// Accessories from the quotation to the car, on screen (docs/accessories/README.md).
//
//   npm run test:e2e:accessories                            headless
//   E2E_VISIBLE_BROWSER=true E2E_SLOW_MO=300 \
//   E2E_CHROMIUM_EXECUTABLE=~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome \
//   E2E_WINDOW_POSITION=1920,0 npm run test:e2e:accessories     watch it on the right monitor
//
// Local only: it signs in with the development role switcher on http://localhost:3200 and uses the
// demo organization "Go Digital Demo Motors (Test Only)" with the demo accessories data
// (scripts/sql/seed-demo-accessories.sql). It works one open Nexon, Harrier or Punch enquiry of the
// Sales Consultant in the Bengaluru Demo Showroom with no booking:
//   Sales picks the Essential pack on the quotation -> the booking (a stand-in, Sales has its own
//   flow) opens a fitting job with the pack's items -> the Accessories Executive takes it and
//   reserves parts, one is short -> the Executive drafts a supplier order and sends it, the
//   Accessories Manager places it, the Executive receives it and the job is ready -> start fitting,
//   mark fitted, a failed quality check, fitted again, the check passes and Delivery's gate is clear
//   -> an item added after booking above the Executive's limit, approved by the Manager, raises what
//   the customer pays -> a counter sale with fitting -> the Manager's Each person and Settings.
// Everything the run made is removed at the end and branch stock is put back.

import { execFileSync } from 'node:child_process';
import { test, expect as baseExpect } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000 });

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3200';
const pause = Number(process.env.E2E_STEP_PAUSE ?? (process.env.E2E_VISIBLE_BROWSER ? 1500 : 0));
const run = Date.now().toString(36).toUpperCase();
const bookingNumber = `BK-E2EACC-${run}`;
const walkInPhone = `98${String(10000000 + (Date.now() % 89999999)).slice(0, 8)}`;
const shortItem = 'Chrome door visors';
const emails = {
  'sales-consultant': 'sales-consultant@demo.go-digital.invalid',
  'accessories-executive': 'accessories-executive@demo.go-digital.invalid',
  'accessories-manager': 'accessories-manager@demo.go-digital.invalid',
};
const roleLabels = {
  'sales-consultant': 'Sales Consultant',
  'accessories-executive': 'Accessories Executive',
  'accessories-manager': 'Accessories Manager',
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

const state = {
  leadId: null,
  model: null,
  quotationId: null,
  bookingId: null,
  jobId: null,
  orderId: null,
  saleId: null,
  stock: null,
};
const jobRow = () =>
  sql(`select json_build_object('number', j.job_number, 'stage', app_private.accessory_job_view_stage(j),
         'blockers', app_private.accessory_job_blockers(j), 'qc_fails', j.qc_fail_count,
         'assigned', (select email from public.profiles where id = j.assigned_user_id),
         'gate', app_private.accessory_delivery_gate(j.booking_id) ->> 'ok')
       from public.accessory_fitment_jobs j where j.id = '${state.jobId}';`);

async function openJob(page, role, tab) {
  await show(page, `/${role}/fitting-jobs?view=ALL&job=${state.jobId}`);
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByText(jobRow().number).first()).toBeVisible();
  if (tab) {
    await sheet
      .getByRole('tab', { name: new RegExp(`^${tab}`) })
      .first()
      .click();
    if (pause) await page.waitForTimeout(pause);
  }
  return sheet;
}

async function openOrder(page, role) {
  await show(page, `/${role}/stock?tab=orders&order=${state.orderId}`);
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByText('Supplier order').first()).toBeVisible();
  return sheet;
}

/** Picks an option in the Select whose trigger has this accessible name. */
async function choose(page, scope, triggerName, option) {
  await scope.getByRole('combobox', { name: triggerName, exact: true }).click();
  await page.getByRole('option', { name: option }).first().click();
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

test.describe('Accessories: from the quotation to the car', () => {
  test.describe.configure({ mode: 'serial', timeout: 600_000 });

  test.beforeAll(() => {
    const lead = sql(`
      select json_build_object('lead', l.id, 'model', l.interested_model)
      from public.leads l
      join public.branches branch_row on branch_row.id = l.branch_id
      where l.assigned_user_id = (select id from public.profiles where email = '${emails['sales-consultant']}')
        and branch_row.name = 'Bengaluru Demo Showroom' and l.customer_id is not null
        and l.lifecycle_status not in ('Lost') and l.deleted_at is null
        and l.interested_model in ('Nexon', 'Harrier', 'Punch')
        and not exists (select 1 from public.bookings b where b.lead_id = l.id)
        and not exists (select 1 from public.exchange_cases c where c.lead_id = l.id
                        and c.status not in ('CANCELLED', 'REJECTED'))
      order by l.updated_at desc limit 1;`);
    if (!lead?.lead) throw new Error('No open Nexon, Harrier or Punch enquiry without a booking');
    if (!sql(`select to_json(count(*)) from public.accessory_packs where name like '% Essential';`))
      throw new Error('Run scripts/sql/seed-demo-accessories.sql first');
    state.leadId = lead.lead;
    state.model = lead.model;
    // Branch stock as it is now, put back after the run; the visors are made short.
    state.stock = sql(`
      select json_agg(json_build_object('accessory_id', s.accessory_id, 'branch_id', s.branch_id,
        'quantity', s.quantity, 'reorder_level', s.reorder_level))
      from public.accessory_branch_stock s
      join public.organizations o on o.id = s.organization_id
      where o.name = 'Go Digital Demo Motors (Test Only)';`);
    sql(`update public.accessory_branch_stock s set quantity = 0
         from public.accessories a, public.branches b
         where a.id = s.accessory_id and a.name = '${shortItem}' and b.id = s.branch_id
           and b.name = 'Bengaluru Demo Showroom' and a.organization_id = b.organization_id
           and b.organization_id = (select id from public.organizations where name = 'Go Digital Demo Motors (Test Only)');`);
  });

  test.afterAll(() => {
    if (!state.leadId) return;
    sql(`
      begin;
      create temp table run_bookings as
        select id from public.bookings where booking_number like 'BK-E2EACC-%';
      create temp table run_quotes as
        select id from public.quotations where id = ${state.quotationId ? `'${state.quotationId}'` : 'null'}
        union select quotation_id from public.bookings where id in (select id from run_bookings) and quotation_id is not null;
      create temp table run_sales as
        select id from public.accessory_counter_sales where walk_in_phone = '${walkInPhone}';
      create temp table run_orders as
        select id from public.accessory_purchase_orders where note like 'E2E ${run}%';
      create temp table run_jobs as
        select id from public.accessory_fitment_jobs
        where booking_id in (select id from run_bookings) or counter_sale_id in (select id from run_sales);
      create temp table run_items as
        select id from public.booking_accessories where booking_id in (select id from run_bookings);
      delete from public.notifications where resource_id in (select id from run_jobs)
        or resource_id in (select id from run_orders) or resource_id in (select id from run_sales)
        or resource_id in (select id from run_bookings);
      delete from public.accessory_stock_movements where booking_accessory_id in (select id from run_items)
        or counter_sale_line_id in (select id from public.accessory_counter_sale_lines where counter_sale_id in (select id from run_sales))
        or purchase_order_line_id in (select id from public.accessory_purchase_order_lines where purchase_order_id in (select id from run_orders));
      delete from public.accessory_events where job_id in (select id from run_jobs)
        or counter_sale_id in (select id from run_sales) or purchase_order_id in (select id from run_orders);
      delete from public.object_files where resource_id in (select id from run_jobs);
      delete from public.booking_accessories where id in (select id from run_items);
      delete from public.accessory_fitment_jobs where id in (select id from run_jobs);
      delete from public.accessory_counter_sale_lines where counter_sale_id in (select id from run_sales);
      delete from public.accessory_counter_sales where id in (select id from run_sales);
      delete from public.accessory_purchase_order_lines where purchase_order_id in (select id from run_orders);
      delete from public.accessory_purchase_orders where id in (select id from run_orders);
      delete from public.stock_allocations where booking_id in (select id from run_bookings);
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
      delete from public.quotation_items where quotation_id in (select id from run_quotes);
      delete from public.quotation_versions where quotation_id in (select id from run_quotes);
      delete from public.quotations where id in (select id from run_quotes);
      update public.accessory_branch_stock s
      set quantity = snapshot_row.quantity, reorder_level = snapshot_row.reorder_level
      from json_to_recordset('${JSON.stringify(state.stock ?? [])}') as snapshot_row(accessory_id uuid,
        branch_id uuid, quantity integer, reorder_level integer)
      where s.accessory_id = snapshot_row.accessory_id and s.branch_id = snapshot_row.branch_id;
      commit;`);
  });

  test('A1 Sales picks the Essential pack on the quotation', async ({ page }) => {
    await signInAs(page, 'sales-consultant');
    await show(page, `/sales-consultant/quotations?action=create&lead=${state.leadId}`);
    await page.getByRole('button', { name: 'Choose', exact: true }).click();
    const picker = page.getByRole('dialog', { name: 'Accessories' });
    const pack = picker.locator('div', { hasText: `${state.model} Essential` }).filter({
      has: page.getByRole('button', { name: 'Add pack' }),
    });
    await pack.last().getByRole('button', { name: 'Add pack' }).click();
    await picker.getByRole('button', { name: /^Use 1 ·/ }).click();
    await expect(picker).toBeHidden();
    await expect(page.getByText(`${state.model} Essential`).first()).toBeVisible();
    const vehiclePrice = page.locator('#quotation-vehicle');
    await vehiclePrice.fill('1000000');
    await expect(vehiclePrice).toHaveValue('1000000');
    await expect(page.getByRole('button', { name: 'Save Draft' }).first()).toBeEnabled();
    await page.getByRole('button', { name: 'Save Draft' }).first().click();
    await expect
      .poll(() =>
        sql(`select to_json(q.id) from public.quotations q
             join public.quotation_items i on i.quotation_id = q.id and i.accessory_pack_id is not null
             where q.lead_id = '${state.leadId}' order by q.created_at desc limit 1;`),
      )
      .toBeTruthy();
    state.quotationId = sql(`select to_json(id) from public.quotations
      where lead_id = '${state.leadId}' order by created_at desc limit 1;`);
  });

  test('A2 Booking opens the fitting job; the Executive takes it and reserves parts', async ({
    page,
  }) => {
    // Stand-in booking from the quotation, with a car allocated (Sales and Inventory have their own flows).
    state.bookingId = sql(`
      insert into public.bookings (organization_id, branch_id, team_id, customer_id, lead_id, quotation_id,
        assigned_user_id, booking_number, status, booking_amount, total_value, finance_required, exchange_required,
        expected_delivery_date, variant_id, color)
      select l.organization_id, l.branch_id, l.team_id, l.customer_id, l.id, '${state.quotationId}',
        l.assigned_user_id, '${bookingNumber}', 'CONFIRMED', 25000, 1013990, false, false, current_date + 10,
        (select variant_id from public.bookings where variant_id is not null and organization_id = l.organization_id limit 1),
        'White'
      from public.leads l where l.id = '${state.leadId}'
      returning to_json(id);`);
    sql(`insert into public.stock_allocations (organization_id, branch_id, stock_unit_id, booking_id,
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
         where b.id = '${state.bookingId}';`);
    state.jobId = sql(
      `select to_json(id) from public.accessory_fitment_jobs where booking_id = '${state.bookingId}';`,
    );
    expect(state.jobId).toBeTruthy();
    expect(
      sql(`select to_json(count(*)) from public.booking_accessories
           where booking_id = '${state.bookingId}' and source = 'QUOTATION' and pack_id is not null;`),
    ).toBe(6);

    await signInAs(page, 'accessories-executive');
    await show(page, '/accessories-executive/fitting-jobs?view=UNTAKEN');
    await expect(page.locator('tr', { hasText: jobRow().number }).first()).toBeVisible();
    const sheet = await openJob(page, 'accessories-executive');
    await sheet.getByRole('button', { name: 'Take this job' }).click();
    await expect.poll(() => jobRow().assigned).toBe(emails['accessories-executive']);
    await sheet.getByRole('button', { name: /^Reserve parts/ }).click();
    await expect.poll(() => jobRow().blockers).toEqual(['PARTS']);
    expect(jobRow().stage).toBe('WAITING');
  });

  test('A3 A supplier order: drafted, placed by the Manager, received', async ({ page }) => {
    await signInAs(page, 'accessories-executive');
    await show(page, '/accessories-executive/stock?tab=orders');
    const dialog = page.getByRole('dialog', { name: 'New supplier order' });
    // next dev compiles the page on first visit; a click before it is interactive does nothing.
    await expect(async () => {
      if (!(await dialog.isVisible())) {
        await page.getByRole('button', { name: 'New supplier order' }).click();
      }
      await expect(dialog).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 30_000 });
    await choose(page, dialog, 'Supplier', /^Autofurnish Bengaluru/);
    await dialog.getByRole('textbox', { name: 'Search items' }).fill('visor');
    await dialog
      .getByRole('button', { name: new RegExp(shortItem) })
      .first()
      .click();
    await dialog.getByRole('spinbutton', { name: `Quantity of ${shortItem}` }).fill('4');
    await dialog.getByRole('textbox', { name: /^Note/ }).fill(`E2E ${run} for the fitting job`);
    await dialog.getByRole('button', { name: /^Save draft/ }).click();
    await expect(dialog).toBeHidden();
    state.orderId = sql(
      `select to_json(id) from public.accessory_purchase_orders where note like 'E2E ${run}%';`,
    );
    expect(state.orderId).toBeTruthy();
    let sheet = await openOrder(page, 'accessories-executive');
    await sheet.getByRole('button', { name: 'Send to the Manager' }).click();
    await expect
      .poll(() =>
        sql(
          `select to_json(status) from public.accessory_purchase_orders where id = '${state.orderId}';`,
        ),
      )
      .toBe('SUBMITTED');

    await signInAs(page, 'accessories-manager');
    sheet = await openOrder(page, 'accessories-manager');
    await sheet.getByRole('button', { name: 'Place with supplier' }).click();
    await expect
      .poll(() =>
        sql(
          `select to_json(status) from public.accessory_purchase_orders where id = '${state.orderId}';`,
        ),
      )
      .toBe('PLACED');

    await signInAs(page, 'accessories-executive');
    sheet = await openOrder(page, 'accessories-executive');
    await sheet.getByRole('button', { name: 'Receive goods' }).click();
    const receive = page.getByRole('dialog').filter({ hasText: 'Came in' });
    await receive.getByRole('spinbutton', { name: `Received of ${shortItem}` }).fill('4');
    await receive.getByRole('button', { name: 'Receive', exact: true }).click();
    await expect
      .poll(() =>
        sql(
          `select to_json(status) from public.accessory_purchase_orders where id = '${state.orderId}';`,
        ),
      )
      .toBe('RECEIVED');
    await expect.poll(() => jobRow().stage).toBe('READY');
  });

  test('A4 Fitting, a failed check, fitted again, passed: Delivery is clear', async ({ page }) => {
    await signInAs(page, 'accessories-executive');
    let sheet = await openJob(page, 'accessories-executive');
    await sheet.getByRole('button', { name: 'Start fitting', exact: true }).click();
    const start = page.getByRole('dialog', { name: /^Start fitting/ });
    await start.getByLabel(/^Fitter/).fill('Ravi (fitter)');
    await start.getByRole('button', { name: 'Start fitting', exact: true }).click();
    await expect.poll(() => jobRow().stage).toBe('FITTING');

    sheet = await openJob(page, 'accessories-executive');
    await sheet.getByRole('button', { name: 'Mark fitted', exact: true }).click();
    await page
      .getByRole('dialog')
      .last()
      .getByRole('button', { name: /^Mark \d+ fitted|^Send to quality check/ })
      .click();
    await expect.poll(() => jobRow().stage).toBe('QC');

    const runCheck = async (failSecond) => {
      sheet = await openJob(page, 'accessories-executive');
      await sheet.getByRole('button', { name: 'Quality check', exact: true }).click();
      const qc = page.getByRole('dialog', { name: /^Quality check/ });
      const oks = qc.getByRole('button', { name: /: OK$/ });
      const count = await oks.count();
      for (let index = 0; index < count; index += 1) {
        if (failSecond && index === 1) {
          await qc
            .getByRole('button', { name: /: Not OK$/ })
            .nth(1)
            .click();
        } else {
          await oks.nth(index).click();
        }
      }
      if (failSecond) {
        await qc.getByRole('textbox').first().fill('Visor tape lifting at the corner');
        await qc.getByRole('button', { name: 'Fail and send back' }).click();
      } else {
        await qc.getByRole('button', { name: 'Pass', exact: true }).click();
      }
      await expect(qc).toBeHidden();
    };
    await runCheck(true);
    await expect.poll(() => jobRow().stage).toBe('FITTING');
    expect(jobRow().qc_fails).toBe(1);

    sheet = await openJob(page, 'accessories-executive');
    await sheet.getByRole('button', { name: /^(Mark fitted|Send to quality check)$/ }).click();
    await page
      .getByRole('dialog')
      .last()
      .getByRole('button', { name: /^Mark \d+ fitted|^Send to quality check/ })
      .click();
    await expect.poll(() => jobRow().stage).toBe('QC');
    await runCheck(false);
    await expect.poll(() => jobRow().stage).toBe('DONE');
    expect(jobRow().gate).toBe('true');
  });

  test('A5 An item added after booking above the limit: the Manager approves, the customer pays more', async ({
    page,
  }) => {
    const before = sql(
      `select to_json(app_private.booking_accessory_addons('${state.bookingId}'));`,
    );
    await signInAs(page, 'accessories-executive');
    const sheet = await openJob(page, 'accessories-executive', 'Items');
    await sheet.getByRole('button', { name: 'Add item' }).first().click();
    const add = page.getByRole('dialog', { name: /^Add to AF-/ });
    await add.getByLabel(/^Search the catalogue/).fill('Ceramic');
    await add
      .getByRole('button', { name: /Ceramic coating/ })
      .first()
      .click();
    await add.getByLabel(/^Price each/).fill('9990');
    await add.getByRole('button', { name: 'Add and ask the Manager' }).click();
    await expect(add).toBeHidden();
    const itemId = sql(`select to_json(i.id) from public.booking_accessories i
      join public.accessories a on a.id = i.accessory_id
      where i.booking_id = '${state.bookingId}' and a.name = 'Ceramic coating' and i.approval_status = 'PENDING';`);
    expect(itemId).toBeTruthy();

    await signInAs(page, 'accessories-manager');
    const managerSheet = await openJob(page, 'accessories-manager', 'Items');
    await managerSheet.getByRole('button', { name: 'Actions for Ceramic coating' }).click();
    await page.getByRole('menuitem', { name: 'Approve discount' }).click();
    await page
      .getByRole('dialog')
      .last()
      .getByRole('button', { name: 'Approve', exact: true })
      .click();
    await expect
      .poll(() =>
        sql(
          `select to_json(approval_status) from public.booking_accessories where id = '${itemId}';`,
        ),
      )
      .toBe('APPROVED');
    const after = sql(
      `select to_json(app_private.booking_accessory_addons('${state.bookingId}'));`,
    );
    expect(Number(after) - Number(before)).toBe(9990);
  });

  test('A6 A counter sale with fitting', async ({ page }) => {
    await signInAs(page, 'accessories-executive');
    await show(page, '/accessories-executive/counter-sales');
    await page.getByRole('button', { name: 'New counter sale' }).click();
    const dialog = page.getByRole('dialog', { name: 'New counter sale' });
    await dialog.getByText('Walk-in, not a customer on file').click();
    await dialog.getByRole('textbox', { name: /^Name/ }).fill('E2E Walk-in');
    await dialog.getByRole('textbox', { name: /^Mobile/ }).fill(walkInPhone);
    await dialog.getByRole('textbox', { name: 'Search items' }).fill('parking');
    await dialog
      .getByRole('button', { name: /Reverse parking camera/ })
      .first()
      .click();
    await choose(page, dialog, 'Payment mode', 'UPI');
    await dialog.getByText('Fit it on the car').click();
    await dialog.getByRole('button', { name: /^Sell for/ }).click();
    await expect(dialog).toBeHidden();
    const sale = sql(`select json_build_object('id', s.id, 'status', s.status,
        'job', (select id from public.accessory_fitment_jobs where counter_sale_id = s.id))
      from public.accessory_counter_sales s where s.walk_in_phone = '${walkInPhone}';`);
    expect(sale.status).toBe('COMPLETED');
    expect(sale.job).toBeTruthy();
    state.saleId = sale.id;
  });

  test("A7 The Manager's Each person and Settings", async ({ page }) => {
    await signInAs(page, 'accessories-manager');
    await show(page, '/accessories-manager/my-performance');
    await expect(page.getByText('Each person').first()).toBeVisible();
    await expect(page.getByText('Executive discount limit (%)').first()).toBeVisible();
    await show(page, '/accessories-manager/dashboard');
    await expect(page.getByText('Team load').first()).toBeVisible();
  });
});
