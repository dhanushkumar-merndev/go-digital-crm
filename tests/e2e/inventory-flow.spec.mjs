// The car's journey through Inventory, on screen (docs/inventory/TEST-PLAN.md).
//
//   npm run test:e2e:inventory                         headless
//   E2E_VISIBLE_BROWSER=true E2E_SLOW_MO=400 \
//   E2E_CHROMIUM_EXECUTABLE=~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome \
//   E2E_WINDOW_POSITION=1920,0 npm run test:e2e:inventory   watch it on the right monitor
//
// Local only: it signs in with the development role switcher on http://localhost:3200 and uses
// the demo organization "Go Digital Demo Motors (Test Only)". Clicks drive the screens a person
// would use (intake, arrival check, the lists); the steps that belong to other desks (a Sales
// test-drive booking, the Delivery checklist and signature) are prepared through the same RPCs
// their screens call, then each result is shown on the Inventory screens. Everything the run
// creates is undone at the end (cars soft-deleted, the booking and its delivery put back).

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test, expect as baseExpect } from '@playwright/test';
import { deliverBooking } from '../../scripts/desk-flows.mjs';

const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000 });

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3200';
const apiURL = process.env.E2E_API_URL ?? 'http://localhost:56080';
const pause = Number(process.env.E2E_STEP_PAUSE ?? (process.env.E2E_VISIBLE_BROWSER ? 1500 : 0));
const run = Date.now().toString(36).toUpperCase();
// A VIN is 17 letters and digits without I, O or Q.
const vinFor = (tag) => `GD${tag}${run}`.replace(/[IOQ]/g, 'X').padEnd(17, '7').slice(0, 17);
const saleVin = vinFor('S');
const fleetVin = vinFor('F');
const fleetRegistration = `KA01GD${run.slice(-4)}`;
const suzukiVin = vinFor('M');
// A brand the demo dealership does not sell yet, asked for from Intake and approved by the admin.
const newVehicle = {
  brand: 'Maruti Suzuki',
  model: 'Swift',
  variant: 'ZXi Plus',
  color: 'Pearl Arctic White',
};

function envValue(file, key) {
  try {
    const match = readFileSync(new URL(file, import.meta.url), 'utf8').match(
      new RegExp(`^${key}=(.*)$`, 'm'),
    );
    return match?.[1]?.trim();
  } catch {
    return undefined;
  }
}
const anonKey = process.env.E2E_ANON_KEY ?? envValue('../../infra/compose/local.env', 'ANON_KEY');
const demoPassword = process.env.DEMO_TEST_PASSWORD ?? envValue('../../.env', 'DEMO_TEST_PASSWORD');

/** One SQL query against the local database, as JSON (fixtures and the final clean-up only). */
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
  // psql also prints command tags ("INSERT 0 1"); the answer is the last line that is JSON.
  for (const line of out.split('\n').reverse()) {
    try {
      return JSON.parse(line);
    } catch {
      // not JSON, keep looking
    }
  }
  return null;
}

const tokens = new Map();
async function tokenFor(role) {
  if (tokens.has(role)) return tokens.get(role);
  const response = await fetch(`${apiURL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: anonKey, 'content-type': 'application/json' },
    body: JSON.stringify({ email: `${role}@demo.go-digital.invalid`, password: demoPassword }),
  });
  const session = await response.json();
  if (!session.access_token) throw new Error(`Demo login failed for ${role}`);
  tokens.set(role, session.access_token);
  return session.access_token;
}

/** Calls an RPC as a demo user, exactly as that user's screen would. */
async function edge(role, name, body) {
  const response = await fetch(`${apiURL}/functions/v1/${name}`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      authorization: `Bearer ${await tokenFor(role)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const envelope = await response.json().catch(() => null);
  if (!envelope?.ok) throw new Error(`${name} as ${role}: ${JSON.stringify(envelope?.error)}`);
  return envelope.data;
}

async function rpc(role, name, body) {
  const response = await fetch(`${apiURL}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      authorization: `Bearer ${await tokenFor(role)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok)
    throw new Error(`${name} as ${role}: HTTP ${response.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

const roleLabels = {
  inventory: 'Inventory Manager',
  'inventory-executive': 'Inventory Executive',
  'sales-consultant': 'Sales Consultant',
  delivery: 'Delivery Manager',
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

async function show(page, path, search) {
  await page.goto(`${baseURL}${path}`, { waitUntil: 'domcontentloaded' });
  if (search) {
    const box = page.getByPlaceholder(/VIN|Registration|model/i).first();
    await box.fill(search);
  }
  if (pause) await page.waitForTimeout(pause);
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

test.describe('Inventory: the car journey', () => {
  test.describe.configure({ mode: 'serial', timeout: 600_000 });

  // A booking in the Demo showroom that is waiting for a car, with its delivery case.
  const fixture = sql(`
    select json_build_object(
      'org', organization_row.id,
      'branch', branch_row.id,
      'booking', booking_row.id, 'booking_number', booking_row.booking_number,
      'booking_status', booking_row.status, 'variant', booking_row.variant_id,
      'variant_label', model_row.name || ' ' || variant_row.name,
      'delivery', delivery_row.id, 'started_at', now(),
      -- The insurance and RTO cases as they were: Delivery needs the car insured and registered,
      -- so S5 does both and the clean-up puts them back.
      'insurance', (select to_jsonb(insurance_row) from public.insurance_cases insurance_row
                    where insurance_row.booking_id = booking_row.id and insurance_row.deleted_at is null),
      'rto', (select to_jsonb(rto_row) from public.rto_cases rto_row
              where rto_row.booking_id = booking_row.id and rto_row.deleted_at is null),
      'pdi', (select pdi_row.id from public.pdi_inspections pdi_row where pdi_row.delivery_id = delivery_row.id),
      'lead', (select lead_row.id from public.leads lead_row
               where lead_row.organization_id = organization_row.id and lead_row.branch_id = branch_row.id
                 and lead_row.assigned_user_id = (select id from public.profiles where email = 'sales-consultant@demo.go-digital.invalid')
                 and lead_row.deleted_at is null order by lead_row.created_at desc limit 1))
    from public.organizations organization_row
    join public.branches branch_row on branch_row.organization_id = organization_row.id
      and branch_row.name = 'Bengaluru Demo Showroom'
    join public.bookings booking_row on booking_row.branch_id = branch_row.id
      and booking_row.status = 'AWAITING_ALLOCATION' and booking_row.deleted_at is null
    join public.delivery_cases delivery_row on delivery_row.booking_id = booking_row.id
      and delivery_row.status = 'WAITING' and delivery_row.deleted_at is null
      -- The loan is a Finance desk gate this spec does not walk.
      and app_private.booking_finance_cleared(booking_row.id)
    join public.vehicle_variants variant_row on variant_row.id = booking_row.variant_id
    join public.vehicle_models model_row on model_row.id = variant_row.model_id
    where organization_row.name = 'Go Digital Demo Motors (Test Only)'
    order by booking_row.created_at
    limit 1;`);

  test.afterAll(() => {
    // Put the demo back: run's cars soft-deleted, the booking waiting again, its delivery planning.
    sql(`
      begin;
      update public.test_drive_appointments set status = 'CANCELLED', cancelled_at = now(),
        cancellation_reason = 'Inventory flow test clean-up', version = version + 1
      where stock_unit_id in (select id from public.stock_units where vin in ('${saleVin}', '${fleetVin}'))
        and status in ('SCHEDULED', 'ACTIVE');
      update public.test_drive_fleet_vehicles set retired_at = now(), retire_reason = 'Inventory flow test clean-up',
        retired_by = (select id from public.profiles where email = 'inventory-manager@demo.go-digital.invalid')
      where stock_unit_id in (select id from public.stock_units where vin = '${fleetVin}') and retired_at is null;
      update public.stock_allocations set status = 'RELEASED', released_at = now(),
        released_by = (select id from public.profiles where email = 'inventory-manager@demo.go-digital.invalid'),
        release_reason = 'Inventory flow test clean-up', version = version + 1
      where stock_unit_id in (select id from public.stock_units where vin = '${saleVin}') and status <> 'RELEASED';
      -- Releasing the car above already puts the booking back to waiting and reopens its request.
      update public.bookings set status = '${fixture.booking_status}', version = version + 1, updated_at = now()
      where id = '${fixture.booking}' and status <> '${fixture.booking_status}';
      update public.delivery_cases set status = 'WAITING', delivered_at = null, delivered_by = null,
        signature_file_id = null, ready_at = null, claimed_at = null, assigned_user_id = null,
        payment_override_at = null, payment_override_by = null, payment_override_reason = null,
        odometer_km = null, fuel_level = null, keys_handed = null, walkaround_done = false,
        app_setup_done = false, first_service_due = null, received_by_name = null,
        handed_documents = '{}', photo_file_ids = '{}', gate_pass_number = null,
        version = version + 1, updated_at = now()
      where id = '${fixture.delivery}';
      update public.delivery_checklist_items set completed = false, completed_at = null,
        completed_by = null, not_applicable = false, version = version + 1
      where delivery_id = '${fixture.delivery}';
      ${
        fixture.pdi
          ? ''
          : `delete from public.pdi_checklist_items where inspection_id in (select id from public.pdi_inspections where delivery_id = '${fixture.delivery}');
      delete from public.pdi_inspections where delivery_id = '${fixture.delivery}';`
      }
      update public.rto_cases case_row set status = saved.status, tr_number = saved.tr_number,
        tr_valid_until = saved.tr_valid_until, version = case_row.version + 1, updated_at = now()
      from jsonb_populate_record(null::public.rto_cases, $fixture$${JSON.stringify(fixture.rto ?? null)}$fixture$::jsonb) saved
      where case_row.id = saved.id;
      update public.insurance_cases case_row set status = saved.status, policy_number = saved.policy_number,
        policy_start = saved.policy_start, od_end = saved.od_end, tp_end = saved.tp_end,
        policy_end = saved.policy_end, issued_at = saved.issued_at, version = case_row.version + 1, updated_at = now()
      from jsonb_populate_record(null::public.insurance_cases, $fixture$${JSON.stringify(fixture.insurance ?? null)}$fixture$::jsonb) saved
      where case_row.id = saved.id;
      update public.object_files set deleted_at = now() where resource_id = '${fixture.delivery}'
        and created_at >= '${fixture.started_at}' and deleted_at is null;
      update public.stock_units set deleted_at = now(), deleted_by = (select id from public.profiles
          where email = 'inventory-manager@demo.go-digital.invalid'),
        deletion_reason = 'Inventory flow test clean-up', version = version + 1
      where vin in ('${saleVin}', '${fleetVin}') and deleted_at is null;
      update public.stock_units set deleted_at = now(), deleted_by = (select id from public.profiles
          where email = 'inventory-manager@demo.go-digital.invalid'),
        deletion_reason = 'Inventory flow test clean-up', version = version + 1
      where vin = '${suzukiVin}' and deleted_at is null;
      -- The test's new vehicle leaves the demo lists again (rows kept, switched off).
      update public.vehicle_variants set active = false where active and name = '${newVehicle.variant}'
        and model_id in (select id from public.vehicle_models where name = '${newVehicle.model}'
          and brand_id in (select id from public.vehicle_brands where name = '${newVehicle.brand}'
            and organization_id = '${fixture.org}'));
      update public.vehicle_models set active = false where active and name = '${newVehicle.model}'
        and brand_id in (select id from public.vehicle_brands where name = '${newVehicle.brand}'
          and organization_id = '${fixture.org}');
      update public.vehicle_brands set active = false where active and name = '${newVehicle.brand}'
        and organization_id = '${fixture.org}';
      update public.vehicle_colours set active = false where active and name = '${newVehicle.color}'
        and organization_id = '${fixture.org}';
      delete from auth.sessions where id = '00000000-0000-4000-8000-0000000e2e01';
      commit;
      select 'null';`);
  });

  test('S1 a car arrives: intake with cost and yard, then the arrival check', async ({ page }) => {
    await signInAs(page, 'inventory');
    await show(page, '/inventory/vehicle-inventory');
    await page.getByRole('button', { name: /Intake stock unit/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('combobox').first().click();
    await page.getByRole('option', { name: 'Bengaluru Demo Showroom' }).click();
    await dialog
      .getByPlaceholder('Brand, model or variant…')
      .fill(fixture.variant_label.split(' ').slice(-2).join(' '));
    await dialog.getByRole('combobox').nth(2).click();
    await page
      .getByRole('option')
      .filter({ hasText: fixture.variant_label.split(' ').at(-1) })
      .first()
      .click();
    await dialog.locator('input[name="vin"]').fill(saleVin);
    await dialog.locator('input[name="chassisNumber"]').fill(`CH${saleVin}`);
    await dialog.getByPlaceholder('e.g. 1085000').fill('1085000');
    await dialog.getByLabel('Yard location').fill('Yard B · Bay 12');
    await dialog.getByLabel('Key location').fill('Key cabinet 34');
    if (pause) await page.waitForTimeout(pause);
    await dialog.getByRole('button', { name: 'Intake unit' }).click();
    await expect(dialog).toBeHidden();

    await show(page, '/inventory/vehicle-inventory', saleVin);
    await expect(page.getByText(saleVin).first()).toBeVisible();
    await expect(page.getByText('Yard B · Bay 12').first()).toBeVisible();

    await show(page, '/inventory/vehicle-inventory?view=arrivals', saleVin);
    const row = page.getByRole('row').filter({ hasText: saleVin });
    await row.getByRole('button', { name: 'Check car' }).click();
    if (pause) await page.waitForTimeout(pause);
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /Save · all fine/ })
      .click();
    await page.getByRole('combobox', { name: 'Status' }).click();
    await page.getByRole('option', { name: /^Passed/ }).click();
    await expect(
      page.getByRole('row').filter({ hasText: saleVin }).getByText('Passed'),
    ).toBeVisible();
  });

  test('S2 a car joins the demo fleet and is assigned to a waiting test drive', async ({
    page,
  }) => {
    const created = await rpc('inventory-manager', 'create_stock_unit', {
      target_organization_id: fixture.org,
      target_branch_id: fixture.branch,
      target_variant_id: fixture.variant,
      target_vin: fleetVin,
      target_chassis_number: `CH${fleetVin}`,
      target_engine_number: null,
      target_color: 'Daytona Grey',
      target_status: 'AVAILABLE',
      target_received_at: new Date().toISOString(),
      target_request_id: randomUUID(),
    });
    await rpc('inventory-manager', 'move_stock_unit_to_fleet', {
      target_stock_unit_id: created.stock_unit_id,
      target_registration_number: fleetRegistration,
      target_reason: 'New demo car for the showroom',
    });
    await signInAs(page, 'inventory');
    await show(page, '/inventory/test-drive-fleet', fleetRegistration);
    await expect(page.getByText(fleetRegistration).first()).toBeVisible();

    // Sales books a drive and lets Inventory pick the car.
    const tomorrow = new Date(Date.now() + 26 * 3600_000);
    tomorrow.setMinutes(0, 0, 0);
    await rpc('sales-consultant', 'create_test_drive', {
      target_lead_id: fixture.lead,
      target_stock_unit_id: null,
      target_scheduled_at: tomorrow.toISOString(),
      target_expected_duration_minutes: 30,
      target_vehicle_registration: null,
      target_start_location: { label: 'Showroom' },
      target_destination: { label: 'Customer home' },
      target_request_id: randomUUID(),
      target_variant_id: fixture.variant,
    });
    const request =
      sql(`select json_build_object('id', id, 'version', version) from public.inventory_requests
      where kind = 'TEST_DRIVE_CAR' and status = 'PENDING' and organization_id = '${fixture.org}'
      order by created_at desc limit 1;`);
    await show(page, '/inventory/stock-allocation?kind=TEST_DRIVE_CAR');
    await rpc('inventory-manager', 'assign_fleet_car', {
      target_request_id: request.id,
      expected_version: request.version,
      target_stock_unit_id: created.stock_unit_id,
    });
    await show(page, '/inventory/test-drive-fleet', fleetRegistration);
    await expect(page.getByText(fleetRegistration).first()).toBeVisible();
  });

  test('S3 the booking gets the car: allocated, with booking price and margin', async ({
    page,
  }) => {
    const unit = sql(
      `select json_build_object('id', id, 'version', version) from public.stock_units where vin = '${saleVin}';`,
    );
    await rpc('inventory-manager', 'allocate_stock_unit', {
      target_stock_unit_id: unit.id,
      expected_stock_version: unit.version,
      target_booking_id: fixture.booking,
      target_allocation_status: 'ALLOCATED',
      target_existing_allocation_id: null,
      expected_allocation_version: null,
      target_request_id: randomUUID(),
    });
    await signInAs(page, 'inventory');
    await show(page, '/inventory/vehicle-inventory?status=allocated', saleVin);
    const row = page.getByRole('row').filter({ hasText: saleVin });
    await expect(row.getByText(fixture.booking_number)).toBeVisible();
    await row.getByRole('button', { name: 'Open' }).click();
    const detail = page.getByRole('dialog');
    await expect(detail.getByText('Purchase cost', { exact: true })).toBeVisible();
    await expect(detail.getByText('Booking price', { exact: true })).toBeVisible();
    if (pause) await page.waitForTimeout(pause);
  });

  test('S5 the Delivery desk hands it over and it leaves In stock', async ({ page }) => {
    // Insured and with a temporary registration (the Insurance and RTO desks' work), then the
    // Delivery desk through its own functions: PDI, preparation, ready, the signed handover.
    sql(`
      update public.insurance_cases set status = 'POLICY_ISSUED', policy_number = 'QA-INV-POL-${run}',
        policy_start = current_date, od_end = (current_date + interval '1 year')::date - 1,
        tp_end = (current_date + interval '3 years')::date - 1, issued_at = now(),
        version = version + 1, updated_at = now()
      where booking_id = '${fixture.booking}' and status not in ('POLICY_ISSUED', 'OWN_POLICY');
      update public.rto_cases set status = 'TEMPORARY', tr_number = 'QA-TR-${run}',
        tr_valid_until = current_date + 30, version = version + 1, updated_at = now()
      where booking_id = '${fixture.booking}' and status not in ('TEMPORARY', 'REGISTERED', 'COMPLETED');
      select 'null';`);
    await deliverBooking({
      rpc: (_token, name, body) => rpc('delivery-manager', name, body),
      edge: (_token, name, body) => edge('delivery-manager', name, body),
      token: null,
      bookingId: fixture.booking,
      overridePaymentReason: 'Inventory flow test: balance cleared by the manager',
    });
    await signInAs(page, 'inventory');
    await show(page, '/inventory/vehicle-inventory?status=in-stock', saleVin);
    await expect(page.getByText(/No (stock|vehicles|cars)/i).first()).toBeVisible();
    await show(page, '/inventory/vehicle-inventory?status=delivered', saleVin);
    await expect(page.getByText(saleVin).first()).toBeVisible();
    await show(page, '/inventory/stock-allocation?view=history', saleVin);
    await expect(
      page.getByRole('row').filter({ hasText: saleVin }).getByText('Delivered'),
    ).toBeVisible();
  });

  test('S7 a new brand arrives: request the vehicle, the admin approves, then take it in', async ({
    page,
  }) => {
    await signInAs(page, 'inventory');
    await show(page, '/inventory/vehicle-inventory');
    await page.getByRole('button', { name: /Intake stock unit/ }).click();
    const intake = page.getByRole('dialog', { name: 'Intake stock unit' });
    await intake.getByRole('button', { name: 'Request a new vehicle' }).click();
    const request = page.getByRole('dialog', { name: 'Request a new vehicle' });
    await request.getByPlaceholder('e.g. Maruti Suzuki').fill(newVehicle.brand);
    await request.getByPlaceholder('e.g. Swift').fill(newVehicle.model);
    await request.getByPlaceholder('e.g. ZXi Plus').fill(newVehicle.variant);
    await request.getByPlaceholder('e.g. Pearl Arctic White').fill(newVehicle.color);
    await request
      .getByPlaceholder(/New colour launched/)
      .fill('Showroom starts selling Maruti Suzuki');
    if (pause) await page.waitForTimeout(pause);
    await request.getByRole('button', { name: 'Send request' }).click();
    await expect(request).toBeHidden();
    if (pause) await page.waitForTimeout(pause);

    // The Client Admin approves it under CRM Configuration → Requests (done here through the
    // same function that screen calls, so the admin's authenticator is not reset).
    sql(`
      insert into auth.sessions (id, user_id, created_at, updated_at, aal)
      select '00000000-0000-4000-8000-0000000e2e01', id, now(), now(), 'aal2'::auth.aal_level
      from public.profiles where email = 'client-admin@demo.go-digital.invalid'
      on conflict (id) do nothing;
      begin;
      select set_config('request.jwt.claims', json_build_object('sub', profile_row.id, 'role', 'authenticated',
        'aal', 'aal2', 'session_id', '00000000-0000-4000-8000-0000000e2e01')::text, true)
      from public.profiles profile_row where profile_row.email = 'client-admin@demo.go-digital.invalid';
      set local role authenticated;
      select public.decide_master_data_request(request_row.id, request_row.version, 'APPROVE')
      from public.master_data_requests request_row
      where request_row.kind = 'VEHICLE' and request_row.status = 'PENDING'
        and request_row.requested ->> 'brand' = '${newVehicle.brand}'
      order by request_row.created_at desc limit 1;
      commit;
      select 'null';`);

    // Back in Intake, the new variant and colour are in the lists now.
    await intake.getByRole('combobox').first().click();
    await page.getByRole('option', { name: 'Bengaluru Demo Showroom' }).click();
    await intake.getByPlaceholder('Brand, model or variant…').fill(newVehicle.variant);
    await intake.getByRole('combobox').nth(2).click();
    await page.getByRole('option').filter({ hasText: newVehicle.variant }).first().click();
    await intake.locator('input[name="vin"]').fill(suzukiVin);
    await intake.locator('input[name="chassisNumber"]').fill(`CH${suzukiVin}`);
    await intake.getByRole('combobox', { name: 'Vehicle colour' }).click();
    await page.getByPlaceholder('Search colours…').fill('Pearl');
    await page.getByRole('option', { name: newVehicle.color }).click();
    await intake.getByPlaceholder('e.g. 1085000').fill('645000');
    await intake.getByLabel('Yard location').fill('Yard A · Bay 3');
    if (pause) await page.waitForTimeout(pause);
    await intake.getByRole('button', { name: 'Intake unit' }).click();
    await expect(intake).toBeHidden();

    await show(page, '/inventory/vehicle-inventory', suzukiVin);
    const row = page.getByRole('row').filter({ hasText: suzukiVin });
    await expect(row.getByText(newVehicle.model)).toBeVisible();
    await expect(row.getByText(newVehicle.color)).toBeVisible();
    await show(page, '/inventory/vehicle-inventory?view=models', 'Swift');
    await expect(page.getByText(`${newVehicle.brand} ${newVehicle.model}`).first()).toBeVisible();
  });

  test('S6 every model and its counts', async ({ page }) => {
    await signInAs(page, 'inventory');
    await show(page, '/inventory/vehicle-inventory?view=models');
    await expect(page.getByText('Bookings waiting').first()).toBeVisible();
    await show(page, '/inventory/vehicle-inventory?view=count');
    await expect(page.getByText(/On the list/).first()).toBeVisible();
  });
});
