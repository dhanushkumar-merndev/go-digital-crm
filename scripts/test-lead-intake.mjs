/*
 * Lead intake from every door, against the local stack only (http://localhost:56080 and the
 * gdm-local-db-1 container). Run: npm run test:lead-intake
 *
 *   A. Website Lead API: a key made by the Client Admin, a lead in, the same lead again (no
 *      second lead), a wrong key, a bad payload, round robin across the Telecallers, a revoked key.
 *   B. CSV import by a Telecaller: rows land in My Leads; a repeated request is not imported twice.
 *   C. The Team Manager reassigns a lead; the change is in the assignment history.
 *   D. A lead marked Lost is refused for Sales, then reopened.
 *   E. A company lead: registered to a company with a lease, offered for the next lead on the
 *      same mobile, and back to an individual without losing the company.
 *   F. Facebook and Instagram form leads through the step every provider uses (the form itself
 *      comes from Meta, which is not called here): a repeat delivery is not a second lead, and a
 *      returning customer whose mobile arrives as 91XXXXXXXXXX stays with their Telecaller.
 *
 * Nothing here talks to a provider. Every lead, customer and key it makes is removed at the end
 * (audit rows stay, as they always do).
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

const api = (process.env.LOCAL_API_URL ?? 'http://localhost:56080').replace(/\/$/, '');
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(api)) {
  throw new Error('This test runs against the local stack only.');
}
const envValue = (file, key) =>
  fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .findLast((line) => line.startsWith(`${key}=`))
    ?.slice(key.length + 1)
    .replace(/^"(.*)"$/, '$1');
const anonKey = envValue('infra/compose/local.env', 'ANON_KEY');
const password = process.env.DEMO_TEST_PASSWORD ?? envValue('.env', 'DEMO_TEST_PASSWORD');
if (!anonKey || !password)
  throw new Error('ANON_KEY (local.env) and DEMO_TEST_PASSWORD are needed.');

const run = `LI${Date.now().toString(36).toUpperCase()}`;
const org = 'Go Digital Demo Motors (Test Only)';
const websiteConnection = '88a3dc25-8748-4fe7-85d3-ea186d3d61aa';
let phoneSeed = Number(String(Date.now()).slice(-8));
const nextPhone = () => `+91 7${String((phoneSeed += 7919) % 1_000_000_000).padStart(9, '0')}`;

let failures = 0;
function check(condition, label, detail) {
  if (condition) console.log(`ok  ${label}`);
  else {
    failures += 1;
    console.log(`NOT OK  ${label}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`);
  }
}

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
      // not JSON
    }
  }
  return null;
}

const tokens = new Map();
async function token(role) {
  if (tokens.has(role)) return tokens.get(role);
  const response = await fetch(`${api}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: anonKey, 'content-type': 'application/json' },
    body: JSON.stringify({ email: `${role}@demo.go-digital.invalid`, password }),
  });
  const body = await response.json();
  if (!body.access_token) throw new Error(`Sign-in failed for ${role}: HTTP ${response.status}`);
  tokens.set(role, body.access_token);
  return body.access_token;
}

async function call(path, { role, body, headers = {} }) {
  const response = await fetch(`${api}${path}`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      'content-type': 'application/json',
      ...(role ? { authorization: `Bearer ${await token(role)}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: response.status, json };
}
const rpc = (role, name, body) => call(`/rest/v1/rpc/${name}`, { role, body });
const fn = (role, name, body, headers) => call(`/functions/v1/${name}`, { role, body, headers });
const errorCode = (result) =>
  result.json?.error?.code ?? result.json?.message ?? result.json?.code ?? `HTTP ${result.status}`;

const leadRow = (id) =>
  sql(`select json_build_object('id', l.id, 'source', l.source, 'branch', b.code,
         'lifecycle', l.lifecycle_status, 'owner', p.email, 'customer', l.customer_id,
         'buyer_type', l.buyer_type, 'updated_at', l.updated_at, 'lost_reason', l.lost_reason)
       from public.leads l join public.branches b on b.id = l.branch_id
       left join public.profiles p on p.id = l.assigned_user_id where l.id = '${id}';`);
const ownerRole = (lead) => lead.owner?.split('@')[0];

const made = { leads: new Set(), keys: new Set(), imports: new Set() };

async function websiteApi() {
  console.log('\n# A. Website Lead API');
  const organizationId = sql(`select to_json(id) from public.organizations where name = '${org}';`);
  // Issuing a key is a Client Admin action behind the authenticator (MFA): a password-only
  // sign-in is refused. The key itself is then stored the way that function stores it.
  const unverified = await fn('client-admin', 'integration-website-api-key', {
    organization_id: organizationId,
    connection_id: websiteConnection,
    name: `Intake test ${run}`,
  });
  check(
    unverified.status === 403,
    'a Client Admin without the authenticator step cannot issue a key',
    unverified.status,
  );
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const prefix = Array.from(
    crypto.randomBytes(10),
    (byte) => alphabet[byte % alphabet.length],
  ).join('');
  const apiKey = `gdm_live_${prefix}_${crypto.randomBytes(32).toString('base64url')}`;
  const keyId =
    sql(`insert into public.lead_api_keys (organization_id, connected_account_id, name, key_prefix, key_hash, created_by)
    select '${organizationId}', '${websiteConnection}', 'Intake test ${run}', '${prefix}',
      '${crypto.createHash('sha256').update(apiKey).digest('base64url')}', p.id
    from public.profiles p where p.email = 'client-admin@demo.go-digital.invalid' returning to_json(id);`);
  made.keys.add(keyId);
  const send = (body, key = apiKey) =>
    fn(null, 'lead-api', body, { authorization: `Bearer ${key}` });
  const lead = (index) => ({
    customer_name: `Intake Web ${run} ${index}`,
    phone: nextPhone(),
    email: `intake-${run.toLowerCase()}-${index}@example.invalid`,
    interested_model: 'Nexon',
    branch_code: 'BLR-01',
    campaign: `Intake ${run}`,
    external_lead_id: `${run}-${index}`,
    requirements: { purchase_timeline: 'Within 1 month', finance_required: true },
  });

  const first = lead(1);
  const created = await send(first);
  const leadId = created.json?.data?.lead_id;
  check([200, 201].includes(created.status) && leadId, 'a website lead is accepted', created.json);
  if (!leadId) return;
  made.leads.add(leadId);
  const row = leadRow(leadId);
  check(
    row.source === 'Website' && row.branch === 'BLR-01',
    'it is a Website lead in the chosen showroom',
    row,
  );
  check(row.lifecycle === 'New', 'it starts as New', row.lifecycle);
  check(Boolean(row.owner), 'it is given to someone straight away', row);

  const again = await send(first);
  check(
    again.json?.data?.lead_id === leadId,
    'the same external id again gives the same lead, not a second one',
    again.json,
  );

  const wrong = await send(lead(9), `${apiKey.slice(0, -4)}xxxx`);
  check(wrong.status === 403 || wrong.status === 401, 'a wrong key is refused', wrong.status);
  const bad = await send({ customer_name: `Intake ${run}` });
  check(bad.status === 422, 'a lead without a phone is refused', bad.status);

  // Round robin: the next leads for the same team go to different Telecallers in turn.
  const owners = [row.owner];
  for (let index = 2; index <= 4; index += 1) {
    const next = await send(lead(index));
    const id = next.json?.data?.lead_id;
    if (id) {
      made.leads.add(id);
      owners.push(leadRow(id).owner);
    }
  }
  const distinct = new Set(owners.filter(Boolean));
  check(
    owners.length === 4 && distinct.size >= 2,
    'four leads are shared out by round robin, not all to one person',
    owners,
  );
  const methods = sql(`select json_agg(distinct h.method) from public.lead_assignment_history h
    where h.lead_id in (${[...made.leads].map((id) => `'${id}'`).join(',')});`);
  check(
    Array.isArray(methods) && methods.some((method) => /ROUND/i.test(method)),
    'the history records them as round robin',
    methods,
  );

  sql(`update public.lead_api_keys set revoked_at = now() where id = '${keyId}';`);
  const afterRevoke = await send(lead(5));
  check(afterRevoke.status === 403, 'a revoked key is refused', afterRevoke.status);
  return leadId;
}

async function csvImport() {
  console.log('\n# B. CSV import');
  const branch =
    sql(`select to_json(b.id) from public.branches b join public.organizations o on o.id = b.organization_id
    where o.name = '${org}' and b.code = 'BLR-01';`);
  const organization = sql(`select to_json(id) from public.organizations where name = '${org}';`);
  const rows = [1, 2, 3].map((index) => ({
    customer_name: `Intake CSV ${run} ${index}`,
    phone: nextPhone(),
    email: '',
    source: index === 3 ? 'Justdial' : 'Manual',
    source_detail: '',
    campaign: `CSV ${run}`,
    interested_model: 'Punch',
  }));
  const requestId = crypto.randomUUID();
  const body = {
    organization_id: organization,
    branch_id: branch,
    file_name: `intake-${run}.csv`,
    request_id: requestId,
    rows,
  };
  const queued = await fn('telecaller-bdc', 'lead-bulk-import', body);
  const importId = queued.json?.data?.id ?? queued.json?.data?.import_id;
  check(
    [200, 202].includes(queued.status) && importId,
    'a Telecaller uploads three rows',
    queued.json,
  );
  if (!importId) return;
  made.imports.add(importId);
  let state = null;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    state = (await rpc('telecaller-bdc', 'get_lead_bulk_import', { target_import_id: importId }))
      .json;
    if (/COMPLETED/.test(state?.status ?? '')) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  check(/COMPLETED/.test(state?.status ?? ''), 'the import finishes', state?.status);
  const leads =
    sql(`select json_agg(json_build_object('id', l.id, 'owner', p.email, 'source', l.source))
    from public.leads l left join public.profiles p on p.id = l.assigned_user_id
    where l.campaign = 'CSV ${run}';`) ?? [];
  for (const row of leads) made.leads.add(row.id);
  check(leads.length === 3, 'all three rows became leads', leads.length);
  check(
    leads.every((row) => row.owner === 'telecaller-bdc@demo.go-digital.invalid'),
    'they are in the importing Telecaller’s My Leads',
    leads,
  );
  check(
    leads.some((row) => row.source === 'Justdial'),
    'each row keeps its own source',
    leads.map((row) => row.source),
  );
  const repeat = await fn('telecaller-bdc', 'lead-bulk-import', body);
  const repeatedLeads = sql(
    `select to_json(count(*)) from public.leads where campaign = 'CSV ${run}';`,
  );
  check(
    [200, 202].includes(repeat.status) && repeatedLeads === leads.length,
    'sending the same file again imports nothing twice',
    { status: repeat.status, repeatedLeads },
  );
}

async function reassign(leadId) {
  console.log('\n# C. Team Manager reassigns');
  const before = leadRow(leadId);
  const candidates =
    (
      await rpc('team-manager', 'get_lead_assignment_candidates', {
        target_lead_id: leadId,
        target_search: '',
      })
    ).json ?? [];
  const target = candidates.find(
    (candidate) =>
      candidate.id &&
      candidate.full_name &&
      candidate.id !==
        sql(`select to_json(assigned_user_id) from public.leads where id = '${leadId}';`),
  );
  check(Boolean(target), 'the Team Manager sees who else can take it', candidates.length);
  if (!target) return;
  const reason = `Intake ${run}: balancing the queue`;
  const moved = await rpc('team-manager', 'assign_lead', {
    target_lead_id: leadId,
    target_user_id: target.id,
    assignment_kind: 'FRESH',
    assignment_reason: reason,
  });
  check(moved.status === 200, 'the Team Manager reassigns it', moved.json);
  const after = leadRow(leadId);
  check(after.owner !== before.owner, 'it has a new owner', {
    before: before.owner,
    after: after.owner,
  });
  const history =
    sql(`select json_build_object('method', method, 'reason', reason, 'by', (select email from public.profiles where id = assigned_by))
    from public.lead_assignment_history where lead_id = '${leadId}' order by created_at desc limit 1;`);
  check(
    history?.reason === reason &&
      history?.by === 'team-manager@demo.go-digital.invalid' &&
      history?.method === 'MANUAL_ASSIGNMENT',
    'the history says who moved it, why, and that it was the manager’s choice',
    history,
  );
  check(
    after.owner === sql(`select to_json(email) from public.profiles where id = '${target.id}';`),
    'it went to the person the manager picked, not the next in rotation',
    after.owner,
  );
  const stranger = await rpc('sales-consultant', 'assign_lead', {
    target_lead_id: leadId,
    target_user_id: target.id,
    assignment_kind: 'FRESH',
    assignment_reason: 'not mine',
  });
  check(stranger.status >= 400, 'a Sales Consultant cannot reassign it', stranger.status);
}

async function lostAndReopen(leadId) {
  console.log('\n# D. Lost and reopened');
  const owner = ownerRole(leadRow(leadId));
  const patch = async (lifecycle, extra = {}) =>
    rpc(owner, 'update_lead', {
      target_lead_id: leadId,
      expected_updated_at: leadRow(leadId).updated_at,
      lead_patch: { lifecycle_status: lifecycle, ...extra },
      change_reason: `Intake ${run}`,
    });
  const contacted = await rpc(owner, 'record_telecaller_lead_contact', {
    target_lead_id: leadId,
    contact_channel: 'CALL',
  });
  check(contacted.status === 200, 'the owner records the first call', contacted.json);
  const noReason = await patch('Lost');
  check(noReason.status >= 400, 'Lost needs a reason', noReason.status);
  const lost = await patch('Lost', { lost_reason: 'Bought elsewhere' });
  check(
    lost.status === 200 && leadRow(leadId).lifecycle === 'Lost',
    'the lead is marked Lost with its reason',
    lost.json,
  );
  const transfer = await rpc(owner, 'transfer_lead_to_sales', {
    target_lead_id: leadId,
    target_user_id: sql(
      `select to_json(id) from public.profiles where email = 'sales-consultant@demo.go-digital.invalid';`,
    ),
    transfer_reason: 'should be refused',
  });
  check(transfer.status >= 400, 'a Lost lead cannot go to Sales', errorCode(transfer));
  const reopened = await patch('Contacted');
  check(
    reopened.status === 200 && leadRow(leadId).lifecycle === 'Contacted',
    'it is reopened as Contacted',
    reopened.json,
  );
  const journey = sql(
    `select json_agg(to_status order by created_at) from public.lead_stage_history where lead_id = '${leadId}';`,
  );
  check(
    Array.isArray(journey) && journey.includes('Lost') && journey.at(-1) === 'Contacted',
    'stage history shows Lost then reopened',
    journey,
  );
}

async function companyLead(leadId) {
  console.log('\n# E. Company lead');
  const owner = ownerRole(leadRow(leadId));
  const company = {
    company_name: `Intake Fleet ${run} Pvt Ltd`,
    company_type: 'Private Limited',
    gstin: '29ABCDE1234F1Z5',
    contact_person: 'Fleet Manager',
    funding_mode: 'LEASE',
    lease_type: 'OPERATING',
    lessor_name: 'Orix Leasing',
    lease_tenure_months: 36,
  };
  const set = await rpc(owner, 'set_lead_buyer_type', {
    target_lead_id: leadId,
    target_buyer_type: 'COMPANY',
    expected_version: null,
    target_company: company,
    target_request_id: crypto.randomUUID(),
  });
  check(
    set.status === 200 && leadRow(leadId).buyer_type === 'COMPANY',
    'the lead is registered to a company on a lease',
    set.json,
  );
  const stored =
    sql(`select json_build_object('name', company_name, 'funding', funding_mode, 'lessor', lessor_name, 'tenure', lease_tenure_months, 'version', version)
    from public.lead_company_profiles where lead_id = '${leadId}';`);
  check(
    stored?.funding === 'LEASE' && stored?.lessor === 'Orix Leasing' && stored?.tenure === 36,
    'the lease details are kept',
    stored,
  );

  const noLessor = await rpc(owner, 'set_lead_buyer_type', {
    target_lead_id: leadId,
    target_buyer_type: 'COMPANY',
    expected_version: stored?.version ?? 1,
    target_company: { ...company, lessor_name: null, lease_tenure_months: 0 },
    target_request_id: crypto.randomUUID(),
  });
  check(noLessor.status >= 400, 'a lease with a zero tenure is refused', noLessor.status);

  // A second enquiry on the same mobile is offered the company.
  const phone = sql(`select to_json(l.phone) from public.leads l where l.id = '${leadId}';`);
  const organization = sql(
    `select to_json(organization_id) from public.leads where id = '${leadId}';`,
  );
  const branch = sql(`select to_json(branch_id) from public.leads where id = '${leadId}';`);
  const second = await fn(owner, 'lead-ingest', {
    organization_id: organization,
    branch_id: branch,
    source: 'Manual',
    customer_name: `Intake Fleet second ${run}`,
    phone,
    interested_model: 'Harrier',
  });
  const secondId = second.json?.data?.lead_id ?? second.json?.data?.id;
  check(
    [200, 201].includes(second.status) && secondId,
    'a second car for the same company is a second lead',
    second.json,
  );
  if (secondId) {
    made.leads.add(secondId);
    // The Team Manager sees both leads; a Telecaller is offered it only when they can already see the first.
    const suggestion = (
      await rpc('team-manager', 'get_lead_company_suggestion', { target_lead_id: secondId })
    ).json;
    check(
      suggestion?.company_name === company.company_name,
      'the second lead is offered the same company',
      suggestion,
    );
    const secondOwner = ownerRole(leadRow(secondId));
    const ownerSees =
      sql(`select to_json(count(*) > 0) from public.leads where id = '${leadId}' and assigned_user_id =
      (select id from public.profiles where email = '${secondOwner}@demo.go-digital.invalid');`);
    const ownerSuggestion = (
      await rpc(secondOwner, 'get_lead_company_suggestion', { target_lead_id: secondId })
    ).json;
    check(
      ownerSees
        ? ownerSuggestion?.company_name === company.company_name
        : !ownerSuggestion?.company_name,
      'the second lead’s owner is offered it only if they can see the first lead',
      { ownerSees, ownerSuggestion },
    );
    check(
      leadRow(secondId).buyer_type === 'INDIVIDUAL',
      'but it stays an individual until someone chooses',
      leadRow(secondId).buyer_type,
    );
  }
  const back = await rpc(owner, 'set_lead_buyer_type', {
    target_lead_id: leadId,
    target_buyer_type: 'INDIVIDUAL',
    expected_version: sql(
      `select to_json(version) from public.lead_company_profiles where lead_id = '${leadId}';`,
    ),
    target_company: null,
    target_request_id: crypto.randomUUID(),
  });
  const kept = sql(
    `select to_json(company_name) from public.lead_company_profiles where lead_id = '${leadId}';`,
  );
  check(
    back.status === 200 &&
      leadRow(leadId).buyer_type === 'INDIVIDUAL' &&
      kept === company.company_name,
    'back to an individual, the company details are kept for later',
    { status: back.status, kept },
  );
}

async function metaFormLeads() {
  console.log('\n# F. Facebook and Instagram form leads');
  const metaConnection = '133c9e81-1900-4075-81f4-2e821286e451';
  const ids = sql(`select json_build_object('org', o.id, 'branch', b.id, 'team', t.id)
    from public.organizations o join public.branches b on b.organization_id = o.id and b.code = 'BLR-01'
    join public.teams t on t.branch_id = b.id and t.name = 'Demo Sales Team'
    where o.name = '${org}';`);
  // What the Meta webhook and the portal inbox call once they have the lead's fields.
  const ingest = (source, externalId, name, phone) =>
    sql(`begin;
      select set_config('request.jwt.claims', '{"role":"service_role"}', true);
      set local role service_role;
      select public.ingest_provider_lead('${ids.org}', '${metaConnection}', '${ids.branch}', '${ids.team}',
        '${externalId}', '${source}', 'Form: Intake ${run}', 'Intake ${run}', '${name}', '${phone}', null,
        null, 'Curvv', '{"test": true}'::jsonb, gen_random_uuid());
      commit;`);
  const facebook = ingest('Facebook', `fb-${run}`, `Intake Facebook ${run}`, nextPhone());
  if (facebook?.lead_id) made.leads.add(facebook.lead_id);
  const fbRow = facebook?.lead_id ? leadRow(facebook.lead_id) : null;
  check(
    fbRow?.source === 'Facebook' && Boolean(fbRow?.owner),
    'a Facebook form lead lands with a Telecaller',
    fbRow,
  );
  const again = ingest('Facebook', `fb-${run}`, `Intake Facebook ${run}`, nextPhone());
  check(
    again?.duplicate === true && again?.lead_id === facebook?.lead_id,
    'Meta sending the same lead again is not a second lead',
    again,
  );

  const instagram = ingest('Instagram', `ig-${run}`, `Intake Instagram ${run}`, nextPhone());
  if (instagram?.lead_id) made.leads.add(instagram.lead_id);
  check(
    instagram?.lead_id && leadRow(instagram.lead_id).source === 'Instagram',
    'an Instagram form lead lands as Instagram',
    instagram,
  );

  // A customer already being worked: a manual lead with a Telecaller chosen by hand.
  const mobile = nextPhone().replace(/\D/g, '').slice(-10);
  const keeper = sql(
    `select to_json(p.id) from public.profiles p where p.email = 'telecaller-bdc-3@demo.go-digital.invalid';`,
  )
    ? 'telecaller-bdc-3'
    : 'telecaller-bdc';
  const first = await fn(keeper, 'lead-ingest', {
    organization_id: ids.org,
    branch_id: ids.branch,
    team_id: ids.team,
    source: 'Manual',
    customer_name: `Intake Returning ${run}`,
    phone: mobile,
    interested_model: 'Nexon',
  });
  const firstId = first.json?.data?.lead_id;
  if (firstId) made.leads.add(firstId);
  const firstOwner = firstId ? leadRow(firstId).owner : null;
  check(Boolean(firstOwner), 'the customer’s first enquiry has a Telecaller', first.json);
  // The same mobile again from Facebook, written the way forms send it: country code, no plus.
  const returning = ingest(
    'Facebook',
    `fb-return-${run}`,
    `Intake Returning ${run}`,
    `91${mobile}`,
  );
  if (returning?.lead_id) made.leads.add(returning.lead_id);
  const returningRow = returning?.lead_id ? leadRow(returning.lead_id) : null;
  check(
    returningRow?.owner === firstOwner,
    'the returning customer stays with the same Telecaller',
    { firstOwner, now: returningRow?.owner },
  );
  const method = sql(
    `select to_json(method) from public.lead_assignment_history where lead_id = '${returning?.lead_id}' order by created_at desc limit 1;`,
  );
  check(method === 'SAME_CUSTOMER', 'and the history says why: same customer', method);
  const stored = sql(
    `select json_agg(distinct normalized_phone) from public.leads where id in ('${firstId}', '${returning?.lead_id}');`,
  );
  check(
    Array.isArray(stored) && stored.length === 1 && stored[0] === `+91${mobile}`,
    'both leads store the mobile the same way',
    stored,
  );
}

function cleanUp() {
  const leads = [...made.leads].filter(Boolean);
  const keys = [...made.keys].filter(Boolean);
  if (!leads.length && !keys.length) return;
  // Leads and the customers made for them, with everything hanging off them, by foreign key.
  const list = (ids) => (ids.length ? ids.map((id) => `'${id}'`).join(',') : 'null');
  sql(`
    begin;
    create temp table run_leads as select id, customer_id from public.leads where id in (${list(leads)});
    create or replace function pg_temp.purge(target regclass, ids uuid[], path regclass[]) returns void
    language plpgsql as $p$
    declare link record; child_ids uuid[];
    begin
      if ids is null or cardinality(ids) = 0 then return; end if;
      for link in
        select c.conrelid::regclass as child, a.attname as col, a.attnotnull as required,
               exists (select 1 from pg_attribute where attrelid = c.conrelid and attname = 'id'
                       and atttypid = 'uuid'::regtype and not attisdropped) as has_id
        from pg_constraint c cross join lateral unnest(c.conkey, c.confkey) k(cc, pc)
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.cc
        join pg_attribute p on p.attrelid = c.confrelid and p.attnum = k.pc
        where c.contype = 'f' and c.confrelid = target and p.attname = 'id' and c.confdeltype not in ('c','n','d')
      loop
        if link.child = target or link.child = any(path) then
          if not link.required then
            execute format('update %s set %I = null where %I = any($1)', link.child, link.col, link.col) using ids;
          end if;
        elsif link.has_id then
          execute format('select array_agg(id) from %s where %I = any($1)', link.child, link.col) into child_ids using ids;
          perform pg_temp.purge(link.child, child_ids, path || target);
        else
          execute format('delete from %s where %I = any($1)', link.child, link.col) using ids;
        end if;
      end loop;
      execute format('delete from %s where id = any($1)', target) using ids;
    end $p$;
    select pg_temp.purge('public.leads', array(select id from run_leads), array[]::regclass[]);
    select pg_temp.purge('public.customers', array(select customer_id from run_leads where customer_id is not null
      and not exists (select 1 from public.leads l where l.customer_id = run_leads.customer_id)), array[]::regclass[]);
    delete from public.notifications where resource_id::text in (select id::text from run_leads);
    delete from public.lead_api_keys where id in (${list(keys)});
    commit;`);
  console.log(`\nremoved ${leads.length} test leads and ${keys.length} test key(s)`);
}

try {
  const leadId = await websiteApi();
  await csvImport();
  if (leadId) {
    await reassign(leadId);
    await lostAndReopen(leadId);
    await companyLead(leadId);
  }
  await metaFormLeads();
} finally {
  if (process.env.KEEP_TEST_DATA !== 'true') cleanUp();
}
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exitCode = failures ? 1 : 0;
