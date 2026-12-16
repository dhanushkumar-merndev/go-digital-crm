// The Finance, Insurance, RTO and Delivery desk steps for a booking, through the same functions the desk screens
// call, as the desk's own demo user. Shared by the end-to-end flows that walk a booking to delivery
// (scripts/test-demo-business-flow.mjs, tests/e2e/lead-flow.spec.mjs); the desk screens themselves
// are covered by tests/e2e/finance-flow.spec.mjs and tests/e2e/insurance-flow.spec.mjs.
//
// `rpc(token, name, body)` calls /rest/v1/rpc and `edge(token, name, body)` calls /functions/v1 and
// returns the envelope's data; each caller passes its own.

import crypto from 'node:crypto';

/** Uploads a small file to a case's private storage through a signed URL; returns its file id. */
async function uploadFile({
  rpc,
  edge,
  token,
  branchId,
  resourceType,
  resourceId,
  name,
  mime,
  bytes,
}) {
  const context = await rpc(token, 'get_access_context', {});
  const presign = await edge(token, 'presign-upload', {
    organization_id: context.organization_id,
    branch_id: branchId,
    resource_type: resourceType,
    resource_id: resourceId,
    file_name: name,
    mime_type: mime,
    size_bytes: bytes.length,
    checksum_sha256: crypto.createHash('sha256').update(bytes).digest('base64'),
  });
  const put = await fetch(presign.upload_url, {
    method: 'PUT',
    headers: presign.required_headers,
    body: bytes,
  });
  if (!put.ok) throw new Error(`${name} upload ${put.status}`);
  const file = await edge(token, 'object-upload-finalize', {
    upload_intent_id: presign.upload_intent_id,
  });
  return file.object_file_id;
}

/**
 * Insures a booking: take the case, one quote, shared, chosen, Customer Option Form and CIS,
 * KYC seen in person, proposal with the premium, the policy with its copy. Returns the case id.
 */
export async function insureBooking({ rpc, edge, token, bookingId, marker }) {
  const [summary] = await rpc(token, 'get_booking_insurance', {
    target_booking_id: bookingId,
    target_customer_id: null,
  });
  if (!summary) throw new Error('the booking has no insurance case');
  if (summary.insured) return summary.id;
  const caseId = summary.id;
  const detail = () => rpc(token, 'get_insurance_case_detail', { target_case_id: caseId });
  let current = await detail();
  if (!current.assigned_user_id) {
    await rpc(token, 'update_insurance_case_work', {
      target_case_id: caseId,
      expected_version: current.version,
      target_action: 'TAKE',
    });
    current = await detail();
  }
  if (!current.chosen_quote_id) {
    const insurers = await rpc(token, 'get_insurance_insurers', { include_inactive: false });
    const insurer = insurers.rows[0];
    if (!insurer) throw new Error('no active insurer');
    const saved = await rpc(token, 'save_insurance_quote', {
      target_case_id: caseId,
      target_quote_id: null,
      expected_version: null,
      target_action: 'SAVE',
      target_quote: {
        insurer_id: insurer.id,
        idv: 1100000,
        od_premium: 24000,
        tp_premium: 9786,
        pa_premium: 1050,
        gst_amount: 6200,
        addons: [],
      },
    });
    await rpc(token, 'log_insurance_customer_message', {
      target_case_id: caseId,
      target_kind: 'QUOTES',
      target_channel: 'WHATSAPP',
      target_mode: 'MANUAL',
      target_note: marker,
    });
    current = await detail();
    await rpc(token, 'choose_insurance_quote', {
      target_case_id: caseId,
      expected_version: current.version,
      target_quote_id: saved.quote_id,
      target_covers: null,
    });
    current = await detail();
  }
  if (current.status === 'CUSTOMER_ACCEPTED') {
    const signedAt = new Date(Date.now() - 60_000).toISOString();
    await rpc(token, 'update_insurance_covers', {
      target_case_id: caseId,
      expected_version: current.version,
      target_covers: current.covers,
      target_option_form_at: signedAt,
      target_option_form_file_id: null,
      target_cis_given_at: signedAt,
    });
    current = await detail();
    for (const document of current.documents.filter((row) => row.status === 'MISSING')) {
      await rpc(token, 'set_insurance_document', {
        target_document_id: document.id,
        expected_version: document.version,
        target_action: 'SEEN_OFFLINE',
        target_object_file_id: null,
        target_reason: null,
      });
    }
    current = await detail();
    await rpc(token, 'submit_insurance_proposal', {
      target_case_id: caseId,
      expected_version: current.version,
      target_proposal: {
        proposal_number: `PR-${Date.now()}`,
        premium_paid_amount: current.premium.total,
        premium_payment_mode: 'DEALER_COLLECTED',
        chassis_number: current.car.allocated?.chassis_number ?? 'QA-FLOW-CHASSIS',
        engine_number: current.car.allocated?.engine_number ?? 'QA-FLOW-ENGINE',
      },
    });
    current = await detail();
  }
  const fileId = await uploadFile({
    rpc,
    edge,
    token,
    branchId: current.branch_id,
    resourceType: 'insurance_case',
    resourceId: caseId,
    name: 'policy.pdf',
    mime: 'application/pdf',
    bytes: Buffer.from('%PDF-1.4\n% QA policy copy\n', 'utf8'),
  });
  await rpc(token, 'issue_insurance_policy', {
    target_case_id: caseId,
    expected_version: current.version,
    target_policy: {
      policy_number: `POL-QA-${Date.now()}`,
      policy_start: new Date().toISOString().slice(0, 10),
      policy_file_id: fileId,
    },
  });
  return caseId;
}

/**
 * Registers a booking's car on the RTO desk: take the case, an office if none, every needed paper
 * seen in person, road tax paid, applied on Vahan, number allotted. Delivery needs this (or a
 * valid temporary registration) before the car is handed over. The car must be allocated and
 * insured first. Returns the case id.
 */
export async function registerBooking({ rpc, token, bookingId }) {
  const [summary] = await rpc(token, 'get_booking_rto', {
    target_booking_id: bookingId,
    target_customer_id: null,
  });
  if (!summary) throw new Error('the booking has no RTO case');
  if (summary.cleared) return summary.id;
  const caseId = summary.id;
  const detail = () => rpc(token, 'get_rto_case_detail', { target_case_id: caseId });
  let current = await detail();
  if (!current.assigned_user_id) {
    await rpc(token, 'update_rto_case_work', {
      target_case_id: caseId,
      expected_version: current.version,
      target_action: 'TAKE',
    });
    current = await detail();
  }
  if (current.status === 'DOCUMENTS' || current.status === 'QUERY_RAISED') {
    if (!current.office) {
      let office = current.offices[0];
      if (!office) {
        const stamp = String(Date.now()).slice(-2);
        await rpc(token, 'save_rto_office', {
          target_office_id: null,
          expected_version: null,
          target_office: {
            state_code: 'KA',
            code: `KA-${stamp}`,
            name: `QA flow office ${stamp}`,
            branch_ids: [current.branch_id],
          },
        });
        current = await detail();
        office = current.offices[0];
      }
      await rpc(token, 'update_rto_case_details', {
        target_case_id: caseId,
        expected_version: current.version,
        target_details: { rto_office_id: office.id },
      });
      current = await detail();
    }
    for (const document of current.documents.filter(
      (row) => row.required && (row.status === 'MISSING' || row.status === 'REJECTED'),
    )) {
      await rpc(token, 'set_rto_document', {
        target_document_id: document.id,
        expected_version: document.version,
        target_action: 'SEEN_OFFLINE',
        target_object_file_id: null,
        target_reason: null,
      });
    }
    current = await detail();
    for (const document of current.documents.filter((row) => row.status === 'RECEIVED')) {
      await rpc(token, 'set_rto_document', {
        target_document_id: document.id,
        expected_version: document.version,
        target_action: 'VERIFY',
        target_object_file_id: null,
        target_reason: null,
      });
    }
    current = await detail();
    if (!current.money.tax_paid_at) {
      await rpc(token, 'save_rto_payment', {
        target_case_id: caseId,
        expected_version: current.version,
        target_action: 'ADD',
        target_payment: {
          lines: [{ fee_code: 'ROAD_TAX', name: 'Road tax', amount: 150000 }],
          paid_on: new Date().toISOString().slice(0, 10),
          payment_mode: 'ONLINE',
          reference: `QA-CHALLAN-${Date.now()}`,
          receipt_file_id: '',
        },
      });
      current = await detail();
    }
    await rpc(token, 'rto_vahan_step', {
      target_case_id: caseId,
      expected_version: current.version,
      target_action: current.status === 'QUERY_RAISED' ? 'RESUBMIT' : 'SUBMIT',
      target_data: {
        application_number: `KA01${String(Date.now()).slice(-9)}`,
        submitted_on: new Date().toISOString().slice(0, 10),
      },
    });
    current = await detail();
  }
  if (current.status === 'SUBMITTED' || current.status === 'TEMPORARY') {
    const digits = String(Date.now());
    const letters = String.fromCharCode(65 + (Number(digits.slice(-6, -4)) % 26), 81);
    await rpc(token, 'rto_vahan_step', {
      target_case_id: caseId,
      expected_version: current.version,
      target_action: 'REGISTER',
      target_data: {
        registration_number: `KA01${letters}${digits.slice(-4)}`,
        registered_on: new Date().toISOString().slice(0, 10),
      },
    });
  }
  return caseId;
}

/**
 * Takes a booking's loan to disbursement: loan figures, documents seen in person, one lender,
 * approved and chosen, DO received, disbursed. Returns the case id.
 */
export async function financeBooking({ rpc, token, bookingId, amount = 900000 }) {
  const [summary] = await rpc(token, 'get_booking_finance', {
    target_booking_id: bookingId,
    target_customer_id: null,
  });
  if (!summary) throw new Error('the booking has no finance case');
  if (summary.status === 'DISBURSED') return summary.id;
  const caseId = summary.id;
  const detail = () => rpc(token, 'get_finance_case_detail', { target_case_id: caseId });
  let current = await detail();
  if (!current.assigned_user_id) {
    await rpc(token, 'update_finance_case_work', {
      target_case_id: caseId,
      expected_version: current.version,
      target_action: 'TAKE',
    });
    current = await detail();
  }
  if (current.status === 'DOCUMENTS_PENDING') {
    await rpc(token, 'update_finance_loan', {
      target_case_id: caseId,
      expected_version: current.version,
      target_loan: {
        loan_amount: amount,
        down_payment: 200000,
        tenure_months: 60,
        interest_rate: 9.5,
        monthly_income: 90000,
        existing_emi: 0,
        credit_score: 760,
      },
    });
    current = await detail();
    for (const document of current.documents.filter(
      (row) => row.required && row.status === 'MISSING',
    )) {
      await rpc(token, 'set_finance_document', {
        target_document_id: document.id,
        expected_version: document.version,
        target_action: 'SEEN_OFFLINE',
      });
    }
    const lenders = await rpc(token, 'get_finance_lenders', { include_inactive: false });
    const lender = lenders.rows[0];
    if (!lender) throw new Error('no active lender');
    const saved = await rpc(token, 'save_finance_application', {
      target_case_id: caseId,
      target_application_id: null,
      expected_version: null,
      target_application: { lender_id: lender.id, application_number: `QA-${Date.now()}` },
    });
    await rpc(token, 'update_finance_application', {
      target_application_id: saved.application_id,
      expected_version: 1,
      target_action: 'APPROVE',
      target_details: {
        sanctioned_amount: amount,
        interest_rate: 9.25,
        tenure_months: 60,
        processing_fee: 4999,
      },
    });
    current = await detail();
    await rpc(token, 'choose_finance_application', {
      target_case_id: caseId,
      expected_version: current.version,
      target_application_id: saved.application_id,
    });
    current = await detail();
  }
  if (current.status === 'APPROVED') {
    await rpc(token, 'record_finance_do', {
      target_case_id: caseId,
      expected_version: current.version,
      target_do_number: `DO-QA-${Date.now()}`,
      target_do_amount: amount,
      target_do_date: new Date().toISOString().slice(0, 10),
    });
    current = await detail();
  }
  if (current.status === 'DO_RECEIVED') {
    await rpc(token, 'record_finance_disbursement', {
      target_case_id: caseId,
      expected_version: current.version,
      target_amount: amount,
      target_disbursed_at: new Date().toISOString(),
      target_utr: `UTR${Date.now()}`,
      target_request_id: crypto.randomUUID(),
    });
  }
  return caseId;
}

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * Hands a booking's car over on the Delivery desk (docs/delivery/README.md): take the case, PDI
 * checked and passed by a named technician, preparation and documents ticked, marked ready, then
 * the handover with a delivery photo and the customer's signature. The car must be allocated,
 * the loan cleared, insured and registered first; the money must be paid, or the Delivery
 * Manager (`token`) overrides it when `overridePaymentReason` is given. Returns the case id.
 */
export async function deliverBooking({ rpc, edge, token, bookingId, overridePaymentReason }) {
  const [summary] = await rpc(token, 'get_booking_delivery', {
    target_booking_id: bookingId,
    target_customer_id: null,
  });
  if (!summary) throw new Error('the booking has no delivery case');
  if (summary.status === 'DELIVERED') return summary.id;
  const caseId = summary.id;
  const detail = () => rpc(token, 'get_delivery_case_detail', { target_case_id: caseId });
  let current = await detail();
  if (current.status === 'WAITING') throw new Error('no car is allocated to the booking yet');
  if (!current.assigned_user_id) {
    await rpc(token, 'update_delivery_case_work', {
      target_case_id: caseId,
      expected_version: current.version,
      target_action: 'TAKE',
    });
    current = await detail();
  }
  if (current.status === 'PREPARING') {
    if (current.pdi?.status !== 'PASSED') {
      if (!current.pdi) {
        await rpc(token, 'save_delivery_pdi', {
          target_case_id: caseId,
          expected_version: current.version,
          target_action: 'START',
        });
        current = await detail();
      }
      await rpc(token, 'save_delivery_pdi', {
        target_case_id: caseId,
        expected_version: current.version,
        target_action: 'PASS',
        target_items: current.pdi.items
          .filter((item) => item.status === 'PENDING' || item.status === 'FAILED')
          .map((item) =>
            item.status === 'FAILED'
              ? { id: item.id, status: 'RECTIFIED', defect_notes: item.defect_notes ?? 'Fixed' }
              : { id: item.id, status: 'PASSED' },
          ),
        target_technician: current.pdi.technician_name ?? 'QA technician',
      });
      current = await detail();
    }
    const open = current.checklist.filter((item) => !item.completed && !item.not_applicable);
    if (open.length) {
      await rpc(token, 'set_delivery_checklist', {
        target_case_id: caseId,
        expected_version: current.version,
        target_items: open.map((item) => ({ id: item.id, state: 'DONE' })),
      });
      current = await detail();
    }
    const unpaid = current.readiness.lines.find((line) => line.key === 'PAYMENT' && !line.ok);
    if (unpaid && overridePaymentReason) {
      await rpc(token, 'override_delivery_payment', {
        target_case_id: caseId,
        expected_version: current.version,
        target_reason: overridePaymentReason,
      });
      current = await detail();
    }
    const blocked = current.readiness.lines.filter((line) => !line.ok).map((line) => line.key);
    if (blocked.length) throw new Error(`delivery not ready: ${blocked.join(', ')}`);
    if (current.status === 'PREPARING') {
      await rpc(token, 'set_delivery_ready', {
        target_case_id: caseId,
        expected_version: current.version,
        target_ready: true,
      });
      current = await detail();
    }
  }
  if (current.status !== 'READY') throw new Error(`delivery is ${current.status}, not ready`);
  const upload = (name) =>
    uploadFile({
      rpc,
      edge,
      token,
      branchId: current.branch_id,
      resourceType: 'delivery_case',
      resourceId: caseId,
      name,
      mime: 'image/png',
      bytes: tinyPng,
    });
  const photo = await upload('delivery-photo.png');
  const signature = await upload('signature.png');
  await rpc(token, 'complete_delivery_handover', {
    target_case_id: caseId,
    expected_version: current.version,
    target_handover: {
      delivered_at: new Date().toISOString(),
      odometer_km: 12,
      fuel_level: 'HALF',
      keys_handed: 2,
      walkaround_done: true,
      app_setup_done: true,
      received_by_name: current.customer.name,
      handed_documents: ['INVOICE', 'INSURANCE_POLICY', 'RC_OR_TR', 'WARRANTY_BOOK'],
      photo_file_ids: [photo],
      signature_file_id: signature,
    },
  });
  return caseId;
}
