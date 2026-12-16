/*
 * Executes a representative, authenticated business flow against the isolated
 * `go-digital-demo-test` tenant. It intentionally creates audit-marked demo
 * records and never uses a production tenant or prints credentials/customer data.
 *
 * Run: pnpm test:demo:flow
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { financeBooking, insureBooking, registerBooking } from './desk-flows.mjs';

const DEMO_DOMAIN = 'demo.go-digital.invalid';
const MARKER = 'Automated isolated-demo workflow verification';

function readEnv() {
  const values = new Map();
  for (const line of fs.readFileSync(path.resolve('.env'), 'utf8').split(/\r?\n/)) {
    if (line.trimStart().startsWith('#')) continue;
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) values.set(match[1], match[2]);
  }
  return values;
}

/** The local stack's anon key (infra/compose/local.env), the one `npm run dev:local` uses. */
function localAnonKey() {
  try {
    const line = fs
      .readFileSync(path.resolve('infra/compose/local.env'), 'utf8')
      .split(/\r?\n/)
      .findLast((row) => row.startsWith('ANON_KEY='));
    return line?.slice('ANON_KEY='.length).replace(/^"(.*)"$/, '$1') || null;
  } catch {
    return null;
  }
}

const env = readEnv();
// The local crm-api by default (this branch is self-hosted); .env still names the old hosted
// project, which no longer has the CRM's functions. Override with SUPABASE_URL / ..._ANON_KEY.
const projectUrl = (process.env.SUPABASE_URL ?? 'http://localhost:56080').replace(/\/$/, '');
const anonKey =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
  (process.env.SUPABASE_URL ? env.get('NEXT_PUBLIC_SUPABASE_ANON_KEY') : localAnonKey());
const demoPassword = process.env.DEMO_TEST_PASSWORD ?? env.get('DEMO_TEST_PASSWORD');
if (!projectUrl || !anonKey || !demoPassword) {
  throw new Error(
    'SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY and DEMO_TEST_PASSWORD are required.',
  );
}

async function json(response) {
  const body = await response.text();
  const payload = body ? JSON.parse(body) : null;
  if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(payload)}`);
  return payload;
}

async function sessionFor(roleKey) {
  const email = `${roleKey.replaceAll('_', '-')}@${DEMO_DOMAIN}`;
  const session = await json(
    await fetch(`${projectUrl}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: anonKey, 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: demoPassword }),
    }),
  );
  return session.access_token;
}

async function rpc(accessToken, name, body) {
  return json(
    await fetch(`${projectUrl}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );
}

async function edge(accessToken, name, body) {
  const envelope = await json(
    await fetch(`${projectUrl}/functions/v1/${name}`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );
  if (!envelope?.ok) throw new Error(`${name}: ${JSON.stringify(envelope?.error)}`);
  return envelope.data;
}

/** Calls an RPC that must fail and returns the database error message. */
async function rpcError(accessToken, name, body) {
  try {
    await rpc(accessToken, name, body);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error(`${name} succeeded but was expected to fail`);
}

async function rows(accessToken, table, query) {
  return json(
    await fetch(`${projectUrl}/rest/v1/${table}?${new URLSearchParams(query)}`, {
      headers: { apikey: anonKey, authorization: `Bearer ${accessToken}` },
    }),
  );
}

function requestId() {
  return crypto.randomUUID();
}

function dateAfter(days) {
  const value = new Date();
  value.setUTCDate(value.getUTCDate() + days);
  return value;
}

async function stage(name, action) {
  await action();
  console.log(`passed: ${name}`);
}

async function main() {
  const salesToken = await sessionFor('sales_consultant');
  const inventoryToken = await sessionFor('inventory_manager');
  const financeToken = await sessionFor('finance_manager');
  const insuranceToken = await sessionFor('insurance_manager');
  const rtoToken = await sessionFor('rto_manager');
  const exchangeToken = await sessionFor('exchange_manager');
  const deliveryToken = await sessionFor('delivery_manager');

  const salesContext = await rpc(salesToken, 'get_workspace_bootstrap', {});
  if (!salesContext.user_id || !salesContext.organization_id)
    throw new Error('sales access context missing');

  // A Lost lead is rejected by `create_test_drive` further down, so the flow
  // has to start from a lead every stage will accept.
  const [lead] = await rows(salesToken, 'leads', {
    select: 'id,customer_id,branch_id,team_id,assigned_user_id,updated_at',
    organization_id: `eq.${salesContext.organization_id}`,
    assigned_user_id: `eq.${salesContext.user_id}`,
    customer_id: 'not.is.null',
    deleted_at: 'is.null',
    lifecycle_status: 'neq.Lost',
    order: 'updated_at.desc',
    limit: '1',
  });
  if (!lead) throw new Error('no customer-linked Sales Consultant demo lead is available');
  const testDriveScheduledAt = new Date(
    Date.now() + 10 * 86_400_000 + crypto.randomInt(1, 10_000) * 60_000,
  ).toISOString();

  await stage('sales follow-up', async () => {
    await rpc(salesToken, 'create_followup', {
      target_lead_id: lead.id,
      target_customer_id: lead.customer_id,
      target_branch_id: lead.branch_id,
      target_team_id: lead.team_id,
      target_assigned_user_id: salesContext.user_id,
      followup_reason: MARKER,
      followup_due_at: dateAfter(2).toISOString(),
      followup_priority: 'NORMAL',
      target_request_id: requestId(),
    });
  });

  // Test drives are their own module with their own tables and RPCs, exercised
  // below; `create_appointment` stopped accepting the type in 202608260001.
  let createdAppointment;
  await stage('sales showroom-visit appointment', async () => {
    createdAppointment = await rpc(salesToken, 'create_appointment', {
      target_lead_id: lead.id,
      target_customer_id: lead.customer_id,
      target_branch_id: lead.branch_id,
      target_team_id: lead.team_id,
      target_assigned_user_id: salesContext.user_id,
      target_appointment_type: 'Showroom Visit',
      target_scheduled_at: testDriveScheduledAt,
      target_notes: MARKER,
      target_request_id: requestId(),
    });
  });

  await stage('appointment type filter', async () => {
    const result = await rpc(salesToken, 'get_appointment_workspace_page', {
      target_search: '',
      target_status: 'all',
      target_appointment_type: 'Showroom Visit',
      target_branch_id: null,
      target_team_id: null,
      target_owner_id: null,
      target_page: 1,
      target_page_size: 25,
      target_sort: 'scheduled:desc',
      target_timezone: 'Asia/Kolkata',
    });
    if (!result.records?.some((record) => record.id === createdAppointment?.id))
      throw new Error('appointment type filter did not return the created appointment');
  });

  await stage('appointment selected-day agenda', async () => {
    const scheduledDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(testDriveScheduledAt));
    const result = await rpc(salesToken, 'get_appointment_calendar', {
      target_month: `${scheduledDate.slice(0, 7)}-01`,
      target_day: scheduledDate,
      target_search: '',
      target_status: 'all',
      target_appointment_type: 'all',
      target_branch_id: null,
      target_team_id: null,
      target_owner_id: null,
      target_timezone: 'Asia/Kolkata',
    });
    if (!result.days?.[0]?.items?.some((record) => record.id === createdAppointment?.id))
      throw new Error('selected-day agenda did not return the created appointment');
  });

  const [stockTemplate] = await rows(inventoryToken, 'stock_units', {
    select: 'variant_id',
    organization_id: `eq.${salesContext.organization_id}`,
    branch_id: `eq.${lead.branch_id}`,
    deleted_at: 'is.null',
    limit: '1',
  });
  if (!stockTemplate?.variant_id) throw new Error('no demo vehicle variant is available');

  const createFlowStock = async (label) => {
    const suffix = crypto.randomBytes(7).toString('hex').toUpperCase();
    return rpc(inventoryToken, 'create_stock_unit', {
      target_organization_id: salesContext.organization_id,
      target_branch_id: lead.branch_id,
      target_variant_id: stockTemplate.variant_id,
      target_vin: `TST${suffix}`,
      target_chassis_number: `TSTCH${suffix}`,
      target_engine_number: null,
      target_color: label,
      target_status: 'AVAILABLE',
      target_received_at: new Date().toISOString(),
      target_request_id: requestId(),
    });
  };
  const driveStock = await createFlowStock('Daytona Grey');
  const allocationStock = await createFlowStock('Pristine White');
  const stockUnitId = driveStock.stock_unit_id;

  const vehicleOptions = await rpc(salesToken, 'get_test_drive_vehicle_options', {
    target_branch_id: lead.branch_id,
    target_search: '',
    target_limit: 25,
  });
  if (!vehicleOptions.some((vehicle) => vehicle.stock_unit_id === stockUnitId)) {
    throw new Error('test-drive picker did not expose newly available stock');
  }

  let createdTestDrive;
  await stage('sales test-drive creation', async () => {
    createdTestDrive = await rpc(salesToken, 'create_test_drive', {
      target_lead_id: lead.id,
      target_stock_unit_id: stockUnitId,
      target_scheduled_at: testDriveScheduledAt,
      target_expected_duration_minutes: 30,
      target_vehicle_registration: 'DEMO-TEST-DRIVE',
      target_start_location: { label: 'Demo showroom' },
      target_destination: { label: 'Demo route' },
      target_request_id: requestId(),
    });
  });

  await stage('sales test-drive list refresh', async () => {
    const result = await rpc(salesToken, 'get_test_drive_workspace_page', {
      target_view: 'UPCOMING',
      target_search: '',
      target_model: '',
      target_from_date: null,
      target_to_date: null,
      target_page: 1,
      target_page_size: 25,
      target_sort: 'scheduled:desc',
      target_timezone: 'Asia/Kolkata',
    });
    if (!result.records?.some((record) => record.id === createdTestDrive?.id))
      throw new Error('test-drive list did not return the newly saved test drive');
  });

  const quotation = await rpc(salesToken, 'save_quotation', {
    target_quotation_id: null,
    expected_version: null,
    target_lead_id: lead.id,
    target_items: [
      {
        item_type: 'VEHICLE',
        description: 'Demo vehicle quotation',
        quantity: 1,
        unit_price: 1000000,
        adjustment: 0,
      },
    ],
    target_request_id: requestId(),
  });
  console.log('passed: sales quotation draft');

  const sentQuotation = await rpc(salesToken, 'transition_quotation_status', {
    target_quotation_id: quotation.id,
    expected_version: quotation.version,
    target_status: 'SENT',
    change_reason: MARKER,
    target_request_id: requestId(),
  });
  console.log('passed: sales quotation sent');

  const acceptedQuotation = await rpc(salesToken, 'transition_quotation_status', {
    target_quotation_id: quotation.id,
    expected_version: sentQuotation.version,
    target_status: 'ACCEPTED',
    change_reason: MARKER,
    target_request_id: requestId(),
  });
  console.log('passed: sales quotation accepted');

  const booking = await rpc(salesToken, 'create_booking_from_quotation', {
    target_quotation_id: quotation.id,
    expected_quotation_version: acceptedQuotation.version,
    target_booking_amount: 100000,
    target_finance_required: true,
    target_exchange_required: true,
    target_expected_delivery_date: dateAfter(14).toISOString().slice(0, 10),
    target_request_id: requestId(),
  });
  console.log('passed: sales booking created');

  const allocationVehicleOptions = await rpc(salesToken, 'get_test_drive_vehicle_options', {
    target_branch_id: lead.branch_id,
    target_search: '',
    target_limit: 25,
  });
  if (allocationVehicleOptions.some((vehicle) => vehicle.stock_unit_id === stockUnitId)) {
    throw new Error('test-drive picker still exposes already scheduled stock');
  }

  await stage('inventory allocation', async () => {
    await rpc(inventoryToken, 'allocate_stock_unit', {
      target_stock_unit_id: allocationStock.stock_unit_id,
      expected_stock_version: allocationStock.version,
      target_booking_id: booking.id,
      target_allocation_status: 'ALLOCATED',
      target_existing_allocation_id: null,
      expected_allocation_version: null,
      target_request_id: requestId(),
    });
  });

  // Finance (2026-12-14) and Insurance (2026-12-15) have their own desks: the booking opens their
  // cases by itself, and the old operations desk refuses them.
  await stage('finance and insurance cases opened by the booking', async () => {
    const finance = await rpc(salesToken, 'get_booking_finance', {
      target_booking_id: booking.id,
      target_customer_id: null,
    });
    const insurance = await rpc(salesToken, 'get_booking_insurance', {
      target_booking_id: booking.id,
      target_customer_id: null,
    });
    if (finance.length !== 1) throw new Error('finance case was not opened by the booking');
    if (insurance.length !== 1) throw new Error('insurance case was not opened by the booking');
    if (insurance[0].insured) throw new Error('a new booking cannot be insured yet');
  });

  const departmentActors = [
    ['RTO', rtoToken],
    ['EXCHANGE', exchangeToken],
    ['DELIVERY', deliveryToken],
  ];
  const createdCases = {};
  for (const [department, accessToken] of departmentActors) {
    await stage(`${department.toLowerCase()} case creation`, async () => {
      createdCases[department] = await rpc(accessToken, 'create_operational_case', {
        target_department: department,
        target_booking_id: booking.id,
        target_vehicle_id: null,
        target_assigned_user_id: null,
        target_priority: 'NORMAL',
        target_due_at: dateAfter(7).toISOString(),
        target_notes: MARKER,
        target_request_id: requestId(),
      });
    });
  }

  // --- Payment: recorded against the booking; more than the balance is refused -------
  await stage('booking payment', async () => {
    const payment = await rpc(salesToken, 'record_booking_payment', {
      target_booking_id: booking.id,
      target_amount: 50000,
      target_payment_mode: 'UPI',
      target_reference: `UPI-${requestId().slice(0, 8)}`,
      target_received_at: new Date().toISOString(),
      target_notes: MARKER,
      target_request_id: requestId(),
    });
    if (!payment) throw new Error('payment was not recorded');
    const tooMuch = await rpcError(salesToken, 'record_booking_payment', {
      target_booking_id: booking.id,
      target_amount: 999999999,
      target_payment_mode: 'CASH',
      target_reference: null,
      target_received_at: new Date().toISOString(),
      target_notes: null,
      target_request_id: requestId(),
    });
    if (!tooMuch.includes('PAYMENT_EXCEEDS_BALANCE')) throw new Error(tooMuch);
  });

  // --- Accessories: the Accessories team adds a part to the booking and fits it -------
  const accessoriesToken = await sessionFor('accessories_executive');
  await stage('accessories fitment', async () => {
    const accessory = await rpc(accessoriesToken, 'upsert_accessory', {
      target_id: null,
      target_name: `Floor mats ${requestId().slice(0, 6)}`,
      target_part_number: `FM-${requestId().slice(0, 6)}`,
      target_category: 'INTERIOR',
      target_price: 2500,
      target_stock: 10,
      target_oem: true,
      target_active: true,
    });
    const line = await rpc(accessoriesToken, 'add_booking_accessory', {
      target_booking_id: booking.id,
      target_accessory_id: accessory.id,
      target_quantity: 1,
      target_unit_price: null,
    });
    await rpc(accessoriesToken, 'set_booking_accessory_status', {
      target_booking_accessory_id: line.id,
      target_status: 'FITTED',
    });
  });

  // --- PDI, checklist, signed handover, feedback and the review request --------------
  const deliveryCase = createdCases.DELIVERY;
  await stage('pdi certified', async () => {
    const inspection = await rpc(deliveryToken, 'get_or_create_pdi_inspection', {
      target_delivery_id: deliveryCase.id,
    });
    const blocked = await rpcError(deliveryToken, 'complete_pdi_inspection', {
      target_inspection_id: inspection.inspection.id,
      target_notes: null,
    });
    if (!blocked.includes('PDI_CHECKLIST_INCOMPLETE')) throw new Error(blocked);
    // An issue is found on the first point: recorded, and sign-off refuses it.
    const [defect, ...rest] = inspection.items;
    await rpc(deliveryToken, 'save_pdi_inspection', {
      target_inspection_id: inspection.inspection.id,
      target_items: [
        { id: defect.id, status: 'FAILED', notes: `Scratch on rear bumper (${MARKER})` },
        ...rest.map((item) => ({ id: item.id, status: 'PASSED' })),
      ],
      target_notes: null,
      target_complete: false,
    });
    const withDefect = await rpc(deliveryToken, 'get_or_create_pdi_inspection', {
      target_delivery_id: deliveryCase.id,
    });
    const recorded = withDefect.items.find((item) => item.id === defect.id);
    if (recorded?.status !== 'FAILED' || !recorded.defect_notes?.includes('Scratch'))
      throw new Error(`PDI issue not recorded: ${JSON.stringify(recorded)}`);
    const refused = await rpcError(deliveryToken, 'save_pdi_inspection', {
      target_inspection_id: inspection.inspection.id,
      target_items: [],
      target_notes: MARKER,
      target_complete: true,
    });
    if (!refused.includes('PDI_UNRESOLVED_DEFECTS_REMAIN')) throw new Error(refused);
    // Rectified, then the final approval goes through.
    await rpc(deliveryToken, 'save_pdi_inspection', {
      target_inspection_id: inspection.inspection.id,
      target_items: [{ id: defect.id, status: 'RECTIFIED', notes: `Polished out (${MARKER})` }],
      target_notes: MARKER,
      target_complete: true,
    });
    const certified = await rpc(deliveryToken, 'get_or_create_pdi_inspection', {
      target_delivery_id: deliveryCase.id,
    });
    if (certified.inspection.status !== 'PASSED')
      throw new Error(`PDI not certified: ${certified.inspection.status}`);
  });

  // The car must be insured before it is handed over: quote, customer's choice, Option Form, KYC,
  // proposal and the policy, through the Insurance desk.
  await stage('finance loan disbursed', async () => {
    await financeBooking({ rpc, token: financeToken, bookingId: booking.id });
    const [after] = await rpc(salesToken, 'get_booking_finance', {
      target_booking_id: booking.id,
      target_customer_id: null,
    });
    if (!after.finance_cleared) throw new Error('finance is not cleared after disbursement');
  });

  await stage('insurance policy issued', async () => {
    await insureBooking({
      rpc,
      edge,
      token: insuranceToken,
      bookingId: booking.id,
      marker: MARKER,
    });
    const [after] = await rpc(salesToken, 'get_booking_insurance', {
      target_booking_id: booking.id,
      target_customer_id: null,
    });
    if (!after.insured) throw new Error('the booking is not insured after the policy');
  });

  await stage('RTO number allotted', async () => {
    await registerBooking({ rpc, token: rtoToken, bookingId: booking.id });
    const [after] = await rpc(salesToken, 'get_booking_rto', {
      target_booking_id: booking.id,
      target_customer_id: null,
    });
    if (!after?.cleared) throw new Error('the booking is not cleared by RTO after the number');
  });

  await stage('delivery handover', async () => {
    const caseDetail = () =>
      rpc(deliveryToken, 'get_operational_case_detail', {
        target_department: 'DELIVERY',
        target_case_id: deliveryCase.id,
      });
    let detail = await caseDetail();
    if (detail.checklist.length === 0) throw new Error('delivery checklist was not created');
    await rpc(deliveryToken, 'save_delivery_checklist', {
      target_delivery_id: deliveryCase.id,
      target_items: detail.checklist.map((item) => ({
        id: item.id,
        expected_version: item.version,
        completed: true,
      })),
      target_request_id: requestId(),
    });
    const scheduledAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const move = async (status, patch = {}) => {
      detail = await caseDetail();
      await rpc(deliveryToken, 'update_operational_case', {
        target_department: 'DELIVERY',
        target_case_id: deliveryCase.id,
        expected_version: detail.version,
        target_status: status,
        target_patch: patch,
        target_reason: `Delivery ${status.toLowerCase()} (${MARKER})`,
        target_request_id: requestId(),
      });
    };
    await move('CHECKLIST_PENDING');
    await move('READY');
    await move('SCHEDULED', { scheduled_at: scheduledAt });
    detail = await caseDetail();
    const noEvidence = await rpcError(deliveryToken, 'update_operational_case', {
      target_department: 'DELIVERY',
      target_case_id: deliveryCase.id,
      expected_version: detail.version,
      target_status: 'DELIVERED',
      target_patch: { scheduled_at: scheduledAt, delivered_at: new Date().toISOString() },
      target_reason: `Delivery delivered (${MARKER})`,
      target_request_id: requestId(),
    });
    if (!noEvidence.includes('DELIVERY_EVIDENCE_REQUIRED')) throw new Error(noEvidence);

    // The customer's signature goes to private object storage through a signed URL.
    const context = await rpc(deliveryToken, 'get_access_context', {});
    const signature = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const presign = await edge(deliveryToken, 'presign-upload', {
      organization_id: context.organization_id,
      branch_id: lead.branch_id,
      resource_type: 'delivery_case',
      resource_id: deliveryCase.id,
      file_name: 'signature.png',
      mime_type: 'image/png',
      size_bytes: signature.length,
      checksum_sha256: crypto.createHash('sha256').update(signature).digest('base64'),
    });
    const put = await fetch(presign.upload_url, {
      method: 'PUT',
      headers: presign.required_headers,
      body: signature,
    });
    if (!put.ok) throw new Error(`signature upload ${put.status}`);
    const file = await edge(deliveryToken, 'object-upload-finalize', {
      upload_intent_id: presign.upload_intent_id,
    });
    await move('DELIVERED', {
      scheduled_at: scheduledAt,
      delivered_at: new Date().toISOString(),
      signature_file_id: file.object_file_id,
    });
  });

  await stage('delivery feedback request', async () => {
    const feedback = await rpc(deliveryToken, 'trigger_delivery_feedback_request', {
      target_delivery_id: deliveryCase.id,
      target_channel: 'WHATSAPP',
    });
    if (!feedback.feedback_id) throw new Error('feedback request missing');
  });

  await stage('google review request', async () => {
    const review = await rpc(salesToken, 'create_lead_review_request', {
      target_lead_id: lead.id,
      target_customer_id: null,
      target_channel: 'LINK',
    });
    if (!review) throw new Error('review request missing');
  });

  // --- GPS test drive: start anchor, end anchor, then the simplified route -----------
  await stage('gps test drive', async () => {
    const started = Date.now() - 40 * 60 * 1000;
    const at = (minutes) => new Date(started + minutes * 60 * 1000).toISOString();
    const anchor = (kind, minutes, version, odometer) =>
      edge(salesToken, 'test-drive-anchor', {
        test_drive_id: createdTestDrive.id,
        kind,
        latitude: 12.9716 + minutes / 1000,
        longitude: 77.5946 + minutes / 1000,
        recorded_at: at(minutes),
        odometer,
        expected_version: version,
        request_id: requestId(),
      });
    const afterStart = await anchor('start', 0, createdTestDrive.version, 1200);
    const afterEnd = await anchor('end', 25, afterStart.test_drive.version, 1212);
    const points = Array.from({ length: 6 }, (_, index) => ({
      sequenceNo: index + 1,
      latitude: 12.9716 + index / 1000,
      longitude: 77.5946 + index / 1000,
      recordedAt: at(index * 5),
    }));
    const finalized = await edge(salesToken, 'test-drive-complete', {
      test_drive_id: createdTestDrive.id,
      points,
      expected_version: afterEnd.test_drive.version,
      request_id: requestId(),
    });
    if (!finalized.test_drive) throw new Error('route was not finalized');
  });

  console.log(
    JSON.stringify({
      passed: 'lead-to-booking-to-operations',
      demo_tenant: 'go-digital-demo-test',
    }),
  );
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.replaceAll(demoPassword, '[redacted]'));
  process.exitCode = 1;
});
