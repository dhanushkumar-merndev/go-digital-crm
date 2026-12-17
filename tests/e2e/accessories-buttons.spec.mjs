// Accessories: every button the main flow (accessories-flow.spec.mjs) does not press, on screen.
//
//   npm run test:e2e:accessories:buttons                     headless
//   E2E_VISIBLE_BROWSER=true \
//   E2E_CHROMIUM_EXECUTABLE=~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome \
//   E2E_WINDOW_POSITION=1920,0 npm run test:e2e:accessories:buttons   watch it on the right monitor
//
// Local only: it signs in with the development role switcher on http://localhost:3200 and works the
// demo accessories data of "Go Digital Demo Motors (Test Only)" (scripts/sql/seed-demo-accessories.sql):
//   the Manager assigns a job and the Executive puts it back -> a job note -> the Manager declines an
//   item waiting for approval -> a fitted item asked back and the return approved -> an unfitted item
//   removed -> a job cancelled -> a quality check with an after photo -> a counter sale above the
//   limit declined, one approved then cancelled -> a supplier added and edited -> an order cancelled,
//   one placed and part received -> a catalogue item, a pack and a category -> what the Executive
//   cannot do -> a stock adjustment -> Settings saved -> a report file made -> Sales asks the desk
//   from Customer 360.
// At the end the run's own rows are deleted and the demo accessories data is rebuilt (unseed, seed).

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test, expect as baseExpect } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000, screenshot: 'only-on-failure' });

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3200';
const uploads = process.env.E2E_UPLOADS === 'true';
const pause = Number(process.env.E2E_STEP_PAUSE ?? (process.env.E2E_VISIBLE_BROWSER ? 1200 : 0));
const run = Date.now().toString(36).toUpperCase();
const org = 'Go Digital Demo Motors (Test Only)';
const walkInPhone = `97${String(10000000 + (Date.now() % 89999999)).slice(0, 8)}`;
const supplierName = `E2E Supplier ${run}`;
const itemName = `E2E Mirror cover ${run}`;
const partNumber = `E2E-${run}`;
const packName = `E2E Pack ${run}`;
const categoryName = `E2E Cat ${run}`;
// A 1x1 PNG for the quality check photo.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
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

/** Picks an option in the Select whose trigger has this accessible name. */
async function choose(page, scope, triggerName, option) {
  await scope.getByRole('combobox', { name: triggerName, exact: true }).click();
  await page.getByRole('option', { name: option }).first().click();
}

const jobId = (number) =>
  sql(`select to_json(j.id) from public.accessory_fitment_jobs j
       join public.organizations o on o.id = j.organization_id
       where o.name = '${org}' and j.job_number = '${number}';`);
const job = (number) =>
  sql(`select json_build_object('stage', app_private.accessory_job_view_stage(j),
         'assigned', (select email from public.profiles where id = j.assigned_user_id))
       from public.accessory_fitment_jobs j where j.id = '${jobId(number)}';`);
const item = (number, name) =>
  sql(`select json_build_object('status', i.status, 'approval', i.approval_status,
         'return_asked', i.return_requested_at is not null, 'returned', i.returned_at is not null)
       from public.booking_accessories i join public.accessories a on a.id = i.accessory_id
       where i.job_id = '${jobId(number)}' and a.name = '${name}';`);

async function openJob(page, role, number, tab) {
  await show(page, `/${role}/fitting-jobs?view=ALL&job=${jobId(number)}`);
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByText(number).first()).toBeVisible();
  if (tab) {
    await sheet
      .getByRole('tab', { name: new RegExp(`^${tab}`) })
      .first()
      .click();
    if (pause) await page.waitForTimeout(pause);
  }
  return sheet;
}

/** Presses a page button until its dialog is open (the first press can land before the page is ready). */
async function openDialog(page, button, dialogName) {
  const dialog = dialogName
    ? page.getByRole('dialog', { name: dialogName })
    : page.getByRole('dialog').last();
  await expect(async () => {
    if (!(await dialog.isVisible()))
      await page.getByRole('button', { name: button, exact: true }).first().click();
    await expect(dialog).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  return dialog;
}

/** Fills the one text box of a reason or note dialog and presses its button. */
async function answer(page, text, button) {
  const dialog = page.getByRole('dialog').last();
  const box = dialog.getByRole('textbox').first();
  await box.fill(text);
  const handle = await box.elementHandle();
  await dialog.getByRole('button', { name: button, exact: true }).click();
  // The box goes when its dialog closes; the sheet underneath stays.
  await handle.waitForElementState('hidden', { timeout: 30_000 });
}

async function itemAction(page, sheet, name, action) {
  await sheet
    .getByRole('button', { name: `Actions for ${name}` })
    .first()
    .click();
  await page.getByRole('menuitem', { name: action }).click();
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

test.describe('Accessories: every other button', () => {
  test.describe.configure({ mode: 'serial', timeout: 600_000 });
  const state = { startedAt: null, jobs: {} };

  test.beforeAll(() => {
    // The seed numbers jobs as it goes, so each job is found by what it is.
    const picked = sql(`
      with jobs as (
        select j.id, j.job_number, app_private.accessory_job_view_stage(j) as stage,
          (select email from public.profiles where id = j.assigned_user_id) as assigned,
          (select email from public.profiles where id = b.assigned_user_id) as consultant
        from public.accessory_fitment_jobs j
        join public.organizations o on o.id = j.organization_id
        join public.bookings b on b.id = j.booking_id
        where o.name = '${org}')
      select json_build_object(
        'assign', (select job_number from jobs where assigned is null and stage in ('WAITING', 'READY')
                   and exists (select 1 from public.booking_accessories i where i.job_id = jobs.id and i.source = 'QUOTATION')
                   order by job_number limit 1),
        'pending', (select job_number from jobs where exists (select 1 from public.booking_accessories i
                   where i.job_id = jobs.id and i.approval_status = 'PENDING') order by job_number limit 1),
        'remove', (select job_number from jobs where assigned is null and exists (select 1 from public.booking_accessories i
                   join public.accessories a on a.id = i.accessory_id where i.job_id = jobs.id and i.source = 'DESK'
                   and i.status = 'ORDERED' and a.name = 'Reverse parking camera') order by job_number limit 1),
        'other', (select job_number from jobs where assigned = '${emails['accessories-manager']}'
                   and stage in ('READY', 'FITTING') order by job_number limit 1),
        'qc', (select job_number from jobs where stage = 'QC' and assigned = '${emails['accessories-executive']}'
                   order by job_number limit 1),
        'ask', (select job_number from jobs where consultant = '${emails['sales-consultant']}'
                   and stage in ('WAITING', 'READY') order by job_number limit 1));`);
    if (!picked || Object.values(picked).some((value) => !value))
      throw new Error(
        `Run scripts/sql/seed-demo-accessories.sql first (${JSON.stringify(picked)})`,
      );
    Object.assign(state.jobs, picked);
    state.startedAt = sql(`select to_json(now());`);
  });

  test.afterAll(() => {
    if (!state.startedAt) return;
    sql(`
      begin;
      create temp table run_sales as select id from public.accessory_counter_sales where walk_in_phone = '${walkInPhone}';
      create temp table run_orders as
        select o.id from public.accessory_purchase_orders o
        left join public.accessory_suppliers s on s.id = o.supplier_id
        where o.note like 'E2E ${run}%' or s.name like 'E2E Supplier ${run}%';
      create temp table run_items as select id from public.accessories where part_number = '${partNumber}';
      create temp table run_jobs as select id from public.accessory_fitment_jobs where counter_sale_id in (select id from run_sales);
      delete from public.notifications where created_at >= '${state.startedAt}'
        and organization_id = (select id from public.organizations where name = '${org}');
      delete from public.report_exports where created_at >= '${state.startedAt}'
        and organization_id = (select id from public.organizations where name = '${org}');
      delete from public.accessory_stock_movements where created_at >= '${state.startedAt}'
        and (accessory_id in (select id from run_items)
          or counter_sale_line_id in (select id from public.accessory_counter_sale_lines where counter_sale_id in (select id from run_sales))
          or purchase_order_line_id in (select id from public.accessory_purchase_order_lines where purchase_order_id in (select id from run_orders)));
      delete from public.accessory_events where job_id in (select id from run_jobs)
        or counter_sale_id in (select id from run_sales) or purchase_order_id in (select id from run_orders);
      delete from public.booking_accessories where job_id in (select id from run_jobs);
      delete from public.accessory_fitment_jobs where id in (select id from run_jobs);
      delete from public.accessory_counter_sale_lines where counter_sale_id in (select id from run_sales);
      delete from public.accessory_counter_sales where id in (select id from run_sales);
      delete from public.accessory_purchase_order_lines where purchase_order_id in (select id from run_orders);
      delete from public.accessory_purchase_orders where id in (select id from run_orders);
      delete from public.accessory_suppliers where name like 'E2E Supplier ${run}%';
      delete from public.accessory_pack_items where pack_id in (select id from public.accessory_packs where name = '${packName}');
      delete from public.accessory_packs where name = '${packName}';
      delete from public.accessory_models where accessory_id in (select id from run_items);
      delete from public.accessory_branch_stock where accessory_id in (select id from run_items);
      delete from public.accessories where id in (select id from run_items);
      delete from public.accessory_categories where name = '${categoryName}';
      commit;`);
    // The demo data is put back exactly as the seed leaves it.
    for (const file of [
      'scripts/sql/unseed-demo-accessories.sql',
      'scripts/sql/seed-demo-accessories.sql',
    ]) {
      execFileSync(
        'docker',
        [
          'exec',
          '-i',
          'gdm-local-db-1',
          'psql',
          '-X',
          '-q',
          '-U',
          'postgres',
          '-v',
          'ON_ERROR_STOP=1',
        ],
        { input: readFileSync(file, 'utf8'), encoding: 'utf8' },
      );
    }
  });

  test('B1 The Manager assigns a job, the Executive puts it back, a note is added', async ({
    page,
  }) => {
    await signInAs(page, 'accessories-manager');
    let sheet = await openJob(page, 'accessories-manager', state.jobs.assign);
    await sheet.getByRole('button', { name: 'Assign', exact: true }).click();
    const assign = page.getByRole('dialog', { name: `Assign ${state.jobs.assign}` });
    await choose(page, assign, 'Accessories person', /^Demo Accessories Executive/);
    await assign.getByRole('button', { name: 'Assign', exact: true }).click();
    await expect.poll(() => job(state.jobs.assign).assigned).toBe(emails['accessories-executive']);

    await signInAs(page, 'accessories-executive');
    sheet = await openJob(page, 'accessories-executive', state.jobs.assign);
    await sheet.getByRole('button', { name: 'More job actions' }).click();
    await page.getByRole('menuitem', { name: 'Add note' }).click();
    await answer(page, `E2E ${run} customer wants it before Friday`, 'Add note');
    expect(
      sql(`select to_json(count(*)) from public.accessory_events
           where job_id = '${jobId(state.jobs.assign)}' and coalesce(note, '') || metadata::text like '%E2E ${run}%';`),
    ).toBeGreaterThan(0);
    await sheet.getByRole('button', { name: 'More job actions' }).click();
    await page.getByRole('menuitem', { name: 'Put back in the queue' }).click();
    await expect.poll(() => job(state.jobs.assign).assigned).toBeNull();
  });

  test('B2 The Manager declines an item, removes another and cancels a job', async ({ page }) => {
    await signInAs(page, 'accessories-manager');
    let sheet = await openJob(page, 'accessories-manager', state.jobs.pending, 'Items');
    await itemAction(page, sheet, 'Ceramic coating', 'Decline item…');
    await answer(page, 'Discount too high for this booking', 'Decline');
    await expect.poll(() => item(state.jobs.pending, 'Ceramic coating').approval).toBe('DECLINED');

    sheet = await openJob(page, 'accessories-manager', state.jobs.remove, 'Items');
    await itemAction(page, sheet, 'Reverse parking camera', 'Remove…');
    await answer(page, 'Customer changed their mind', 'Remove');
    await expect
      .poll(() => item(state.jobs.remove, 'Reverse parking camera').status)
      .toBe('CANCELLED');

    sheet = await openJob(page, 'accessories-manager', state.jobs.assign);
    await sheet.getByRole('button', { name: 'More job actions' }).click();
    await page.getByRole('menuitem', { name: 'Cancel job…' }).click();
    await answer(page, 'Booking put on hold by the customer', 'Cancel job');
    await expect.poll(() => job(state.jobs.assign).stage).toBe('CANCELLED');
  });

  test('B3 The Executive passes a quality check (with an after photo where uploads work)', async ({
    page,
  }) => {
    await signInAs(page, 'accessories-executive');
    const sheet = await openJob(page, 'accessories-executive', state.jobs.qc);
    await sheet.getByRole('button', { name: 'Quality check', exact: true }).click();
    const check = page.getByRole('dialog', { name: `Quality check ${state.jobs.qc}` });
    const oks = check.getByRole('button', { name: /: OK$/ });
    for (let index = 0; index < (await oks.count()); index += 1) await oks.nth(index).click();
    // The local dev bucket does not allow uploads from localhost (CORS), so the photo is opt-in here:
    // E2E_UPLOADS=true where the bucket accepts the browser's upload.
    if (uploads) {
      await check.locator('input[type="file"]').setInputFiles({
        name: `after-${run}.png`,
        mimeType: 'image/png',
        buffer: png,
      });
      await expect(check.getByRole('button', { name: `Remove after-${run}.png` })).toBeVisible();
    }
    await check.getByRole('button', { name: 'Pass', exact: true }).click();
    await expect(check).toBeHidden();
    await expect.poll(() => job(state.jobs.qc).stage).toBe('DONE');
    if (uploads) {
      expect(
        sql(`select to_json(count(*)) from public.object_files
             where resource_id = '${jobId(state.jobs.qc)}' and deleted_at is null;`),
      ).toBeGreaterThan(0);
      // The photo shows on the job.
      const done = await openJob(page, 'accessories-executive', state.jobs.qc, 'Photos');
      await expect(done.getByText('After fitting').first()).toBeVisible();
    }
  });

  test('B4 The Executive asks a fitted item back, the Manager approves the return', async ({
    page,
  }) => {
    // The job the Executive finished in B3; someone else's job is read only for them.
    const fitted = sql(`select to_json(a.name) from public.booking_accessories i
      join public.accessories a on a.id = i.accessory_id
      where i.job_id = '${jobId(state.jobs.qc)}' and i.status = 'FITTED' order by a.name limit 1;`);
    const stock = () =>
      sql(`select to_json(s.quantity) from public.accessory_branch_stock s
        join public.accessories a on a.id = s.accessory_id
        join public.accessory_fitment_jobs j on j.branch_id = s.branch_id
        where j.id = '${jobId(state.jobs.qc)}' and a.name = '${fitted}';`);
    const stockBefore = stock();
    await signInAs(page, 'accessories-executive');
    const other = await openJob(page, 'accessories-executive', state.jobs.other);
    await expect(other.getByText(/is working this job\. You can read it\./)).toBeVisible();
    await expect(
      other.getByRole('button', { name: /^(Start fitting|Mark fitted|Reserve parts)/ }),
    ).toHaveCount(0);

    let sheet = await openJob(page, 'accessories-executive', state.jobs.qc, 'Items');
    await itemAction(page, sheet, fitted, 'Ask to return…');
    await answer(page, 'Customer wants it removed and refunded', 'Ask to return');
    await expect.poll(() => item(state.jobs.qc, fitted).return_asked).toBe(true);

    await signInAs(page, 'accessories-manager');
    sheet = await openJob(page, 'accessories-manager', state.jobs.qc, 'Items');
    await itemAction(page, sheet, fitted, 'Approve return');
    await page
      .getByRole('dialog')
      .last()
      .getByRole('button', { name: 'Approve', exact: true })
      .click();
    await expect.poll(() => item(state.jobs.qc, fitted).returned).toBe(true);
    expect(stock() - stockBefore).toBe(1);
  });

  test('B5 Counter sales: one above the limit declined, one approved then cancelled', async ({
    page,
  }) => {
    await signInAs(page, 'accessories-executive');
    await show(page, '/accessories-executive/counter-sales');
    const dialog = await openDialog(page, 'New counter sale', 'New counter sale');
    await dialog.getByText('Walk-in, not a customer on file').click();
    await dialog.getByRole('textbox', { name: /^Name/ }).fill('E2E Walk-in two');
    await dialog.getByRole('textbox', { name: /^Mobile/ }).fill(walkInPhone);
    await dialog.getByRole('textbox', { name: 'Search items' }).fill('extinguisher');
    await dialog
      .getByRole('button', { name: /Fire extinguisher/ })
      .first()
      .click();
    await dialog.getByLabel('Price of Fire extinguisher').fill('1000');
    await choose(page, dialog, 'Payment mode', 'Cash');
    await dialog.getByRole('button', { name: 'Save and ask the Manager' }).click();
    await expect(dialog).toBeHidden();
    const pending = sql(`select json_build_object('id', id, 'status', status)
      from public.accessory_counter_sales where walk_in_phone = '${walkInPhone}';`);
    expect(pending.status).toBe('PENDING_APPROVAL');

    await signInAs(page, 'accessories-manager');
    await show(page, `/accessories-manager/counter-sales?view=PENDING&sale=${pending.id}`);
    let sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'Decline', exact: true }).click();
    await answer(page, 'Below our cost', 'Decline');
    await expect
      .poll(() =>
        sql(
          `select to_json(status) from public.accessory_counter_sales where id = '${pending.id}';`,
        ),
      )
      .not.toBe('PENDING_APPROVAL');

    const seeded = sql(`select to_json(s.id) from public.accessory_counter_sales s
      join public.organizations o on o.id = s.organization_id
      where o.name = '${org}' and s.status = 'PENDING_APPROVAL' order by s.created_at limit 1;`);
    expect(seeded).toBeTruthy();
    await show(page, `/accessories-manager/counter-sales?view=PENDING&sale=${seeded}`);
    sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'Approve discount' }).click();
    await page
      .getByRole('dialog')
      .last()
      .getByRole('button', { name: 'Approve', exact: true })
      .click();
    await expect
      .poll(() =>
        sql(`select to_json(status) from public.accessory_counter_sales where id = '${seeded}';`),
      )
      .toBe('COMPLETED');
    await sheet.getByRole('button', { name: 'Cancel sale…' }).click();
    await answer(page, 'Customer returned it unopened', 'Cancel sale');
    await expect
      .poll(() =>
        sql(`select to_json(status) from public.accessory_counter_sales where id = '${seeded}';`),
      )
      .toBe('CANCELLED');
  });

  test('B6 Suppliers and orders: added, edited, cancelled, placed and part received', async ({
    page,
  }) => {
    await signInAs(page, 'accessories-manager');
    await show(page, '/accessories-manager/stock?tab=suppliers');
    let dialog = await openDialog(page, 'Add supplier');
    await dialog.getByRole('textbox', { name: /^Name/ }).fill(supplierName);
    await dialog.getByRole('textbox', { name: /^GSTIN/ }).fill('29ABCDE1234F1Z5');
    await dialog.getByRole('textbox', { name: /^Contact person/ }).fill('Ramesh');
    await dialog.getByRole('textbox', { name: /^Phone/ }).fill('9876500011');
    await dialog.getByRole('button', { name: 'Save supplier' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('tr', { hasText: supplierName })).toBeVisible();
    await page
      .locator('tr', { hasText: supplierName })
      .getByRole('button', { name: 'Edit' })
      .click();
    dialog = page.getByRole('dialog').last();
    await dialog.getByRole('spinbutton', { name: /^Days to deliver/ }).fill('5');
    await dialog.getByRole('button', { name: 'Save supplier' }).click();
    await expect(dialog).toBeHidden();
    await expect
      .poll(() =>
        sql(
          `select to_json(lead_days) from public.accessory_suppliers where name = '${supplierName}';`,
        ),
      )
      .toBe(5);

    // The Executive drafts an order and cancels it.
    await signInAs(page, 'accessories-executive');
    await show(page, '/accessories-executive/stock?tab=orders');
    dialog = await openDialog(page, 'New supplier order', 'New supplier order');
    await choose(page, dialog, 'Supplier', new RegExp(`^${supplierName}`));
    await dialog.getByRole('textbox', { name: 'Search items' }).fill('First aid');
    await dialog
      .getByRole('button', { name: /First aid kit/ })
      .first()
      .click();
    await dialog.getByRole('spinbutton', { name: 'Quantity of First aid kit' }).fill('2');
    await dialog.getByRole('textbox', { name: /^Note/ }).fill(`E2E ${run} draft to cancel`);
    await dialog.getByRole('button', { name: /^Save draft/ }).click();
    await expect(dialog).toBeHidden();
    const draft = sql(
      `select to_json(id) from public.accessory_purchase_orders where note = 'E2E ${run} draft to cancel';`,
    );
    await show(page, `/accessories-executive/stock?tab=orders&order=${draft}`);
    let sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'Cancel order' }).click();
    await answer(page, 'Ordered by phone already', 'Cancel order');
    await expect
      .poll(() =>
        sql(`select to_json(status) from public.accessory_purchase_orders where id = '${draft}';`),
      )
      .toBe('CANCELLED');

    // The Manager places one straight away; it comes in part by part.
    await signInAs(page, 'accessories-manager');
    await show(page, '/accessories-manager/stock?tab=orders');
    dialog = await openDialog(page, 'New supplier order', 'New supplier order');
    await choose(page, dialog, 'Supplier', new RegExp(`^${supplierName}`));
    await dialog.getByRole('textbox', { name: 'Search items' }).fill('First aid');
    await dialog
      .getByRole('button', { name: /First aid kit/ })
      .first()
      .click();
    await dialog.getByRole('spinbutton', { name: 'Quantity of First aid kit' }).fill('3');
    await dialog.getByRole('textbox', { name: /^Note/ }).fill(`E2E ${run} part received`);
    await dialog.getByRole('button', { name: /^Save draft/ }).click();
    await expect(dialog).toBeHidden();
    const order = sql(
      `select to_json(id) from public.accessory_purchase_orders where note = 'E2E ${run} part received';`,
    );
    await show(page, `/accessories-manager/stock?tab=orders&order=${order}`);
    sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'Place with supplier' }).click();
    await expect
      .poll(() =>
        sql(`select to_json(status) from public.accessory_purchase_orders where id = '${order}';`),
      )
      .toBe('PLACED');
    await sheet.getByRole('button', { name: 'Receive goods' }).click();
    const receive = page.getByRole('dialog').filter({ hasText: 'Came in' });
    await receive.getByRole('spinbutton', { name: 'Received of First aid kit' }).fill('1');
    await receive.getByRole('button', { name: 'Receive', exact: true }).click();
    await expect
      .poll(() =>
        sql(`select to_json(status) from public.accessory_purchase_orders where id = '${order}';`),
      )
      .toBe('PARTLY_RECEIVED');
  });

  test('B7 Catalogue: an item, a pack and a category; the Executive only reads', async ({
    page,
  }) => {
    await signInAs(page, 'accessories-manager');
    await show(page, '/accessories-manager/catalogue?view=categories');
    await page.getByRole('textbox', { name: 'New category' }).fill(categoryName);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText(categoryName).first()).toBeVisible();

    await show(page, '/accessories-manager/catalogue?view=items');
    let dialog = await openDialog(page, 'Add item');
    await dialog.getByRole('textbox', { name: /^Name/ }).fill(itemName);
    await dialog.getByRole('textbox', { name: /^Part number/ }).fill(partNumber);
    await dialog.getByRole('combobox', { name: /^Category/ }).click();
    await page.getByRole('option', { name: categoryName }).click();
    await dialog.getByRole('spinbutton', { name: /^MRP/ }).fill('1500');
    await dialog.getByRole('spinbutton', { name: /^Our cost/ }).fill('900');
    await dialog.getByRole('textbox', { name: /^HSN/ }).fill('87089900');
    await dialog.getByText('Nexon', { exact: true }).click();
    await dialog.getByRole('button', { name: 'Save item' }).click();
    await expect(dialog).toBeHidden();
    const saved = sql(`select json_build_object('id', a.id, 'price', a.price, 'cost', a.cost_price,
        'fits', (select count(*) from public.accessory_models m where m.accessory_id = a.id))
      from public.accessories a where a.part_number = '${partNumber}';`);
    expect(saved).toMatchObject({ price: 1500, cost: 900, fits: 1 });

    await page.getByPlaceholder('Name or part number').fill(partNumber);
    await page.locator('tr', { hasText: itemName }).getByRole('button', { name: 'Edit' }).click();
    dialog = page.getByRole('dialog').last();
    await dialog.getByRole('spinbutton', { name: /^MRP/ }).fill('1650');
    await dialog.getByRole('button', { name: 'Save item' }).click();
    await expect(dialog).toBeHidden();
    await expect
      .poll(() =>
        sql(`select to_json(price) from public.accessories where part_number = '${partNumber}';`),
      )
      .toBe(1650);

    await show(page, '/accessories-manager/catalogue?view=packs');
    dialog = await openDialog(page, 'New pack');
    await choose(page, dialog, 'Model', 'Nexon');
    await dialog.getByRole('textbox', { name: /^Name/ }).fill(packName);
    await dialog.getByRole('spinbutton', { name: /^Pack price/ }).fill('2500');
    await dialog.getByRole('textbox', { name: 'Search items' }).fill('Mud flaps');
    await dialog
      .getByRole('button', { name: /Mud flaps/ })
      .first()
      .click();
    await dialog.getByRole('button', { name: 'Save pack' }).click();
    await expect(dialog).toBeHidden();
    await expect
      .poll(() =>
        sql(`select to_json(count(*)) from public.accessory_pack_items i
        join public.accessory_packs p on p.id = i.pack_id where p.name = '${packName}';`),
      )
      .toBe(1);

    await signInAs(page, 'accessories-executive');
    await show(page, '/accessories-executive/catalogue?view=items');
    await expect(page.getByText('Car care').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add item' })).toHaveCount(0);
    await show(page, '/accessories-executive/catalogue?view=packs');
    await expect(page.getByRole('button', { name: 'New pack' })).toHaveCount(0);
    await show(page, '/accessories-executive/stock?tab=stock');
    await expect(page.getByText('Units in stock').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'More actions' })).toHaveCount(0);
  });

  test('B8 The Manager adjusts stock, saves Settings and makes a report file', async ({ page }) => {
    await signInAs(page, 'accessories-manager');
    await show(page, '/accessories-manager/stock?tab=stock');
    const before = sql(`select to_json(sum(s.quantity)) from public.accessory_branch_stock s
      join public.accessories a on a.id = s.accessory_id
      join public.organizations o on o.id = a.organization_id
      where o.name = '${org}' and a.name = 'Tyre inflator';`);
    await page
      .locator('tr', { hasText: 'Tyre inflator' })
      .getByRole('button', { name: 'More actions' })
      .click();
    await page.getByRole('menuitem', { name: 'Adjust stock (count, damage)' }).click();
    const adjust = page.getByRole('dialog').last();
    await adjust.getByRole('textbox').first().fill('-1');
    await adjust.getByRole('textbox').nth(1).fill('One damaged in the store');
    await adjust.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(adjust).toBeHidden();
    await expect
      .poll(() =>
        sql(`select to_json(sum(s.quantity)) from public.accessory_branch_stock s
        join public.accessories a on a.id = s.accessory_id
        join public.organizations o on o.id = a.organization_id
        where o.name = '${org}' and a.name = 'Tyre inflator';`),
      )
      .toBe(before - 1);
    await show(page, '/accessories-manager/stock?tab=reorder');
    await expect(page.getByText(/reorder level/).first()).toBeVisible();
    await show(page, '/accessories-manager/stock?tab=movements');
    await expect(page.getByText('One damaged in the store').first()).toBeVisible();

    await show(page, '/accessories-manager/my-performance');
    await page.getByRole('spinbutton', { name: /^Executive discount limit/ }).fill('12');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await expect
      .poll(() =>
        sql(`select to_json(s.executive_discount_limit_pct) from public.accessories_settings s
        join public.organizations o on o.id = s.organization_id where o.name = '${org}';`),
      )
      .toBe(12);

    await show(page, '/accessories-manager/reports');
    await page.getByRole('button', { name: /^Accessory sales/ }).click();
    await expect
      .poll(
        () =>
          sql(`select to_json(status) from public.report_exports
          where report_key = 'ACCESSORY_SALES' and created_at >= '${state.startedAt}'
          order by created_at desc limit 1;`),
        { timeout: 90_000 },
      )
      .toMatch(/^(SUCCEEDED|COMPLETED|READY|DONE)$/);
  });

  test('B9 Sales sees the card in Customer 360 and asks the desk for an item', async ({ page }) => {
    const customer = sql(`select to_json(b.customer_id) from public.bookings b
      join public.accessory_fitment_jobs j on j.booking_id = b.id where j.id = '${jobId(state.jobs.ask)}';`);
    await signInAs(page, 'sales-consultant');
    await show(page, `/sales-consultant/customers/${customer}`);
    await page.getByRole('tab', { name: 'Operations', exact: true }).click();
    const ask = page.getByRole('button', { name: 'Ask the desk' }).first();
    await expect(ask).toBeVisible();
    await ask.click();
    await answer(page, `E2E ${run} please add mud flaps too`, 'Send');
    await expect
      .poll(() =>
        sql(`select to_json(count(*)) from public.accessory_events
        where job_id = '${jobId(state.jobs.ask)}' and coalesce(note, '') || metadata::text like '%E2E ${run}%';`),
      )
      .toBeGreaterThan(0);
  });
});
