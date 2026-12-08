-- Demo data for the Super Admin dashboard and Dealerships page: 100 dealerships across every
-- lifecycle state, 12 months of growth, plans, modules, Credits use, provider connections,
-- users (some going quiet), leads, approvals and a platform activity feed.
--
-- LOCAL / STAGING ONLY. Nothing is sent: rows go straight into tables, side-effect triggers
-- (realtime, lead history, WhatsApp sync, seat checks) are skipped where noted, and no
-- dealership is soft-deleted with a purge date in reach of the retention job.
-- Every row is tagged: slug `seed-sa-*`, emails `@seed-sa.invalid`, plans `(seed)`.
-- Undo with scripts/sql/unseed-super-admin-dashboard.sql.
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/seed-super-admin-dashboard.sql

begin;
select setseed(0.42);

do $$
begin
  if exists (select 1 from public.organizations where slug like 'seed-sa-%') then
    raise exception 'Super Admin demo data is already seeded; run unseed-super-admin-dashboard.sql first';
  end if;
end;
$$;

-- The platform admin who "did" the seeded platform actions.
create temp table seed_actor on commit drop as
select assignment_row.user_id as id
from public.user_role_assignments assignment_row
join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'super_admin'
where assignment_row.active
order by assignment_row.user_id
limit 1;

-- Plans
insert into public.subscription_plans (name, active, description, max_users, max_branches,
  storage_limit_gb, monthly_credit_allowance, integration_limit, report_limit, support_level)
values
  ('Starter (seed)', true, 'Single showroom', 25, 1, 10, 5000, 3, 10, 'STANDARD'),
  ('Growth (seed)', true, 'Up to five showrooms', 120, 5, 50, 25000, 10, 50, 'PRIORITY'),
  ('Enterprise (seed)', true, 'Groups and chains', 600, 30, 250, 100000, 40, 500, 'DEDICATED');

-- 100 dealerships
create temp table seed_orgs on commit drop as
with names as (
  select n,
    (array['Apex','Bharat','Crown','Delta','Elite','Falcon','Galaxy','Horizon','Indus','Jupiter',
           'Kaveri','Lotus','Metro','Nova','Orbit','Prime','Quest','Royal','Summit','Trident'])[1 + (n % 20)] as word,
    (array['Hyundai','Tata Motors','Mahindra','Kia','Honda','Toyota','Maruti','MG','Skoda','Renault'])[1 + ((n * 7) % 10)] as oem,
    (array['Bengaluru','Mysuru','Chennai','Hyderabad','Pune','Mumbai','Kochi','Coimbatore','Hubballi','Mangaluru'])[1 + ((n * 3) % 10)] as city,
    (array['Karnataka','Karnataka','Tamil Nadu','Telangana','Maharashtra','Maharashtra','Kerala','Tamil Nadu','Karnataka','Karnataka'])[1 + ((n * 3) % 10)] as state
  from generate_series(1, 100) n
)
select gen_random_uuid() as id, n,
  word || ' ' || oem || ' ' || city as name,
  'seed-sa-' || lpad(n::text, 3, '0') as slug,
  oem, city, state,
  case
    when n <= 62 then 'ACTIVE'
    when n <= 72 then 'ONBOARDING'
    when n <= 76 then 'CHANGES_REQUIRED'
    when n <= 84 then 'UNDER_REVIEW'
    when n <= 91 then 'SUSPENDED'
    when n <= 95 then 'REJECTED'
    else 'SOFT_DELETED'
  end::public.tenant_status as status,
  -- Weighted towards recent months so the growth line climbs.
  now() - make_interval(days => (power(random(), 1.6) * 360)::int, hours => (random() * 23)::int) as created_at,
  case when random() < 0.82 then (array['Starter (seed)','Growth (seed)','Enterprise (seed)'])[1 + floor(random() * 3)::int] end as plan_name,
  random() < 0.12 as quiet,
  random() < 0.10 as low_credits
from names;

-- Approved dealerships were created earlier than they went live; push ACTIVE ones back a bit.
update seed_orgs set created_at = created_at - interval '10 days' where status in ('ACTIVE', 'SUSPENDED');

insert into public.organizations (id, name, slug, legal_name, status, created_at, updated_at,
  country, state, city, dealer_oem, primary_phone, contact_email, plan_id,
  deleted_at, deletion_reason, purge_after)
select seed_orgs.id, seed_orgs.name, seed_orgs.slug, seed_orgs.name || ' Private Limited',
  seed_orgs.status, seed_orgs.created_at, seed_orgs.created_at,
  'India', seed_orgs.state, seed_orgs.city, seed_orgs.oem,
  '+9190000' || lpad(seed_orgs.n::text, 5, '0'), 'contact+' || seed_orgs.slug || '@seed-sa.invalid',
  (select plan_row.id from public.subscription_plans plan_row where plan_row.name = seed_orgs.plan_name),
  case when seed_orgs.status = 'SOFT_DELETED' then now() - interval '3 days' end,
  case when seed_orgs.status = 'SOFT_DELETED' then 'Seeded demo: dealership closed' end,
  -- Far beyond the retention job's reach; the unseed script removes them instead.
  case when seed_orgs.status = 'SOFT_DELETED' then now() + interval '5 years' end
from seed_orgs;

-- Side-effect triggers off for the bulk rows below (realtime, history, seat checks, sync).
set local session_replication_role = replica;

-- One branch each
create temp table seed_branches on commit drop as
select gen_random_uuid() as id, seed_orgs.id as organization_id, seed_orgs.city
from seed_orgs;
insert into public.branches (id, organization_id, code, name, active, created_at)
select seed_branches.id, seed_branches.organization_id, 'MAIN', seed_branches.city || ' Main Showroom', true,
  seed_orgs.created_at
from seed_branches join seed_orgs on seed_orgs.id = seed_branches.organization_id;

-- Users: owner + staff. Live dealerships sign in recently unless marked quiet.
create temp table seed_users on commit drop as
select gen_random_uuid() as id, seed_orgs.id as organization_id, seed_orgs.slug, staff.k,
  case
    when seed_orgs.status not in ('ACTIVE') then case when random() < 0.5 then seed_orgs.created_at + interval '1 day' end
    when seed_orgs.quiet then case when random() < 0.4 then now() - make_interval(days => 9 + (random() * 40)::int) end
    when random() < 0.85 then now() - make_interval(hours => (random() * 24 * 6)::int)
    else now() - make_interval(days => 8 + (random() * 20)::int)
  end as last_sign_in_at
from seed_orgs
cross join lateral generate_series(1,
  case when seed_orgs.status = 'ACTIVE' then 3 + (random() * 22)::int else 1 end) staff(k);

insert into auth.users (id, email, created_at, updated_at, last_sign_in_at, email_confirmed_at)
select seed_users.id, 'user' || seed_users.k || '+' || seed_users.slug || '@seed-sa.invalid',
  now() - interval '30 days', now(), seed_users.last_sign_in_at, now() - interval '30 days'
from seed_users;
insert into public.profiles (id, full_name, email, organization_id, active, created_at)
select seed_users.id, 'Seed User ' || seed_users.k, 'user' || seed_users.k || '+' || seed_users.slug || '@seed-sa.invalid',
  seed_users.organization_id, true, now() - interval '30 days'
from seed_users;
update public.organizations organization_row
set primary_owner_id = seed_users.id
from seed_users
where seed_users.organization_id = organization_row.id and seed_users.k = 1;

-- Leads for live dealerships, last 90 days, busier dealerships get more.
insert into public.leads (organization_id, branch_id, source, customer_name, phone, normalized_phone, created_at)
select seed_orgs.id, seed_branches.id,
  (array['Facebook','Website','Google Ads','CarWale','CarDekho','Walk-in','Justdial','WhatsApp Business'])[1 + floor(random() * 8)::int],
  'Seed Customer ' || seed_orgs.n || '-' || lead_no,
  '+9198' || lpad((seed_orgs.n * 1000 + lead_no)::text, 8, '0'),
  '+9198' || lpad((seed_orgs.n * 1000 + lead_no)::text, 8, '0'),
  now() - make_interval(days => (power(random(), 1.3) * 89)::int, hours => (random() * 23)::int)
from seed_orgs
join seed_branches on seed_branches.organization_id = seed_orgs.id
cross join lateral generate_series(1,
  case when seed_orgs.status = 'ACTIVE' and not seed_orgs.quiet then (power(random(), 2) * 260)::int + 5 else 0 end) lead_no;

-- Modules: most live dealerships use the core, fewer use the operations desks.
insert into public.organization_module_entitlements (organization_id, module_id, enabled, updated_at, updated_by)
select seed_orgs.id, module_row.id, true, seed_orgs.created_at, (select id from seed_actor)
from seed_orgs
cross join public.modules module_row
where module_row.active
  and seed_orgs.status in ('ACTIVE', 'SUSPENDED')
  -- `+ 0 * seed_orgs.n` ties the roll to the dealership; without it Postgres rolls once per module.
  and random() + 0 * seed_orgs.n < case
    when module_row.module_key in ('leads', 'customers', 'calls', 'appointments', 'bookings', 'quotations', 'test-drives') then 0.97
    when module_row.module_key in ('inventory', 'integrations', 'ai') then 0.75
    when module_row.module_key in ('finance', 'insurance', 'delivery') then 0.55
    when module_row.module_key in ('rto', 'exchange', 'customer-care') then 0.40
    else 0.30 end;

-- Provider connections: a few failing, a few warning.
insert into public.connected_accounts (organization_id, provider_key, display_name, scope_mode, status,
  last_error_code, created_at, updated_at, connected_at)
select seed_orgs.id, provider.key, initcap(replace(provider.key, '_', ' ')) || ' · ' || seed_orgs.city,
  'ALL_BRANCHES'::public.branch_scope_mode,
  case when random() < 0.10 then 'ERROR' else 'CONNECTED' end,
  case when random() < 0.06 then 'TOKEN_EXPIRING' end,
  least(now(), seed_orgs.created_at + interval '5 days'), now(), least(now(), seed_orgs.created_at + interval '5 days')
from seed_orgs
cross join lateral (
  select key from unnest(array['meta', 'whatsapp_cloud', 'google_ads', 'website', 'brevo', 'justdial',
                               'cardekho', 'google_business_profile']) key
  -- A hash of dealership + provider: Postgres may evaluate random() once per lateral call,
  -- which gave each dealership all providers or none.
  where abs(hashtext(seed_orgs.slug || key)) % 100 < 38
) provider
where seed_orgs.status = 'ACTIVE';
update public.connected_accounts set last_error_code = 'PROVIDER_AUTH_FAILED'
where status = 'ERROR' and display_name like '%·%'
  and organization_id in (select id from seed_orgs);

set local session_replication_role = origin;

-- Credits: allocations, then consumption over the last 90 days. The ledger trigger keeps
-- credit_balances in step, so it stays on.
insert into public.credit_ledger (organization_id, ledger_kind, transaction_type, amount, feature,
  reference_id, reason, created_by, created_at)
select seed_orgs.id, 'AI', 'ALLOCATION',
  case when seed_orgs.low_credits then 600 else (array[5000, 10000, 25000, 50000, 100000])[1 + floor(random() * 5)::int] end,
  'ai_credit_allocation', 'seed-sa-alloc-' || seed_orgs.n, 'Seeded demo: monthly package',
  (select id from seed_actor), least(now() - interval '1 hour', seed_orgs.created_at + interval '12 days')
from seed_orgs where seed_orgs.status in ('ACTIVE', 'SUSPENDED');

insert into public.credit_ledger (organization_id, ledger_kind, transaction_type, amount, feature,
  reference_id, reason, created_by, created_at)
select seed_orgs.id, 'AI', 'CONSUMPTION', -use_row.amount, use_row.feature,
  'seed-sa-use-' || seed_orgs.n || '-' || use_row.k, 'Seeded demo usage', null, use_row.at
from seed_orgs
cross join lateral (
  select k,
    (array['call_transcription', 'ai_summary', 'field_extraction', 'ai_image', 'PLATFORM_EMAIL', 'business_summary'])[1 + floor(random() * 6)::int] as feature,
    (5 + random() * 60)::bigint as amount,
    now() - make_interval(days => (random() * 89)::int, hours => (random() * 23)::int) as at
  from generate_series(1, case when seed_orgs.low_credits then 9 else 8 + (random() * 40)::int end) k
) use_row
where seed_orgs.status = 'ACTIVE';

-- Lifecycle history: submitted, then approved a few days later; suspensions after that.
insert into public.tenant_status_history (organization_id, from_status, to_status, changed_by, reason, created_at)
select seed_orgs.id, 'ONBOARDING', 'UNDER_REVIEW', null, 'Seeded demo: submitted',
  least(now() - interval '3 hours', seed_orgs.created_at + interval '3 days')
from seed_orgs where seed_orgs.status in ('ACTIVE', 'SUSPENDED', 'UNDER_REVIEW', 'REJECTED', 'CHANGES_REQUIRED');
insert into public.tenant_status_history (organization_id, from_status, to_status, changed_by, reason, created_at)
select seed_orgs.id, 'UNDER_REVIEW', 'ACTIVE', (select id from seed_actor), 'Seeded demo: approved',
  least(now() - interval '2 hours', seed_orgs.created_at + interval '3 days' + make_interval(hours => 6 + (random() * 110)::int))
from seed_orgs where seed_orgs.status in ('ACTIVE', 'SUSPENDED');
insert into public.tenant_status_history (organization_id, from_status, to_status, changed_by, reason, created_at)
select seed_orgs.id, 'ACTIVE', 'SUSPENDED', (select id from seed_actor), 'Seeded demo: payment overdue',
  now() - make_interval(days => (random() * 30)::int)
from seed_orgs where seed_orgs.status = 'SUSPENDED';
insert into public.tenant_status_history (organization_id, from_status, to_status, changed_by, reason, created_at)
select seed_orgs.id, 'UNDER_REVIEW', 'REJECTED', (select id from seed_actor), 'Seeded demo: documents invalid',
  least(now() - interval '1 hour', seed_orgs.created_at + interval '6 days')
from seed_orgs where seed_orgs.status = 'REJECTED';

-- Support requests waiting on the dealership
insert into public.support_access_requests (organization_id, requested_by, purpose, capability_scope, status, created_at)
select seed_orgs.id, (select id from seed_actor), 'Seeded demo: fix Meta field mapping',
  '["integrations"]'::jsonb, 'PENDING', now() - make_interval(hours => (random() * 30)::int)
from seed_orgs where seed_orgs.status = 'ACTIVE' and seed_orgs.n in (5, 17, 29);

-- Platform activity feed
insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata, created_at)
select seed_orgs.id, (select id from seed_actor), 'tenant.owner_provisioned', 'organization', seed_orgs.id::text,
  jsonb_build_object('platform', true, 'seed', 'seed-sa'), seed_orgs.created_at
from seed_orgs;
insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata, created_at)
select history_row.organization_id, (select id from seed_actor), 'tenant.onboarding_approved', 'organization',
  history_row.organization_id::text, jsonb_build_object('platform', true, 'seed', 'seed-sa'), history_row.created_at
from public.tenant_status_history history_row
where history_row.to_status = 'ACTIVE' and history_row.organization_id in (select id from seed_orgs);
insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata, created_at)
select ledger_row.organization_id, (select id from seed_actor), 'platform.ai_credits.allocated', 'credit_ledger',
  ledger_row.reference_id, jsonb_build_object('platform', true, 'seed', 'seed-sa', 'amount', ledger_row.amount), ledger_row.created_at
from public.credit_ledger ledger_row
where ledger_row.transaction_type = 'ALLOCATION' and ledger_row.reference_id like 'seed-sa-alloc-%';
insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata, created_at)
select history_row.organization_id, (select id from seed_actor), 'tenant.suspended', 'organization',
  history_row.organization_id::text, jsonb_build_object('platform', true, 'seed', 'seed-sa'), history_row.created_at
from public.tenant_status_history history_row
where history_row.to_status = 'SUSPENDED' and history_row.organization_id in (select id from seed_orgs);

do $$
begin
  if exists (select 1 from public.audit_logs where metadata ->> 'seed' = 'seed-sa' and created_at > now())
     or exists (select 1 from public.credit_ledger where reference_id like 'seed-sa-%' and created_at > now())
     or exists (select 1 from public.tenant_status_history h join public.organizations o on o.id = h.organization_id
                where o.slug like 'seed-sa-%' and h.created_at > now()) then
    raise exception 'Seed produced a timestamp in the future';
  end if;
end;
$$;

select
  (select count(*) from public.organizations where slug like 'seed-sa-%') as dealerships,
  (select count(*) from public.profiles where email like '%@seed-sa.invalid') as users,
  (select count(*) from public.leads where organization_id in (select id from seed_orgs)) as leads,
  (select count(*) from public.connected_accounts where organization_id in (select id from seed_orgs)) as connections,
  (select count(*) from public.credit_ledger where reference_id like 'seed-sa-%') as ledger_rows;

commit;

-- Fresh statistics after the bulk insert; without them Postgres picks the wrong audit_logs
-- index and the Dealerships list takes ~650 ms instead of ~30 ms.
analyze public.organizations;
analyze public.profiles;
analyze auth.users;
analyze public.leads;
analyze public.audit_logs;
analyze public.connected_accounts;
analyze public.credit_ledger;
analyze public.organization_module_entitlements;
analyze public.tenant_status_history;
analyze public.branches;
