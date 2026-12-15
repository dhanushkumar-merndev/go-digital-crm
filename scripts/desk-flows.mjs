// The Finance and Insurance desk steps for a booking, through the same functions the desk screens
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
