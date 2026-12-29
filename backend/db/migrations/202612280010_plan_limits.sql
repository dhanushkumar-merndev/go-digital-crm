-- Plans that work (product decision 2026-12-28): what a plan promises is what a dealership gets.
-- Monthly Credits are added once a month; users, branches, storage, connections and reports are
-- checked when something new is added, so nothing that exists already is ever taken away. Module
-- usage is counted every hour instead of always reading 0.

create table public.plan_credit_grants (
  organization_id uuid not null references public.organizations(id),
  period date not null,
  plan_id uuid not null references public.subscription_plans(id),
  amount bigint not null check (amount > 0),
  ledger_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (organization_id, period)
);
alter table public.plan_credit_grants enable row level security;
alter table public.plan_credit_grants force row level security;
revoke all on public.plan_credit_grants from public, anon, authenticated;
grant all on public.plan_credit_grants to service_role;

create index object_files_org_size_idx on public.object_files (organization_id) include (size_bytes) where deleted_at is null;
create index report_exports_org_created_idx on public.report_exports (organization_id, created_at desc);

-- Used and allowed, one row per limit; a null limit means the plan sets none.
create or replace function app_private.plan_usage(target_organization_id uuid)
returns table (limit_key text, label text, unit text, used numeric, allowed numeric)
language sql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
  with org as (
    select o.id, coalesce(o.max_branches, p.max_branches) as branches, p.max_users, p.storage_limit_gb, p.integration_limit, p.report_limit
    from public.organizations o left join public.subscription_plans p on p.id = o.plan_id
    where o.id = target_organization_id
  )
  select 'users', 'Users', '', (select count(distinct a.user_id) from public.user_role_assignments a
      join public.profiles u on u.id = a.user_id and u.active and u.deleted_at is null
      where a.organization_id = org.id and a.active)::numeric, org.max_users::numeric from org
  union all
  select 'branches', 'Branches', '', (select count(*) from public.branches b
      where b.organization_id = org.id and b.active and b.deleted_at is null)::numeric, org.branches::numeric from org
  union all
  select 'storage', 'Storage', 'GB', round((select coalesce(sum(f.size_bytes), 0) from public.object_files f
      where f.organization_id = org.id and f.deleted_at is null) / 1073741824.0, 2), org.storage_limit_gb::numeric from org
  union all
  select 'connections', 'Connections', '', (select count(*) from public.connected_accounts c
      where c.organization_id = org.id and c.deleted_at is null and c.owner_user_id is null
        and c.status not in ('AUTHORIZING', 'PENDING'))::numeric, org.integration_limit::numeric from org
  union all
  select 'reports', 'Reports this month', '', (select count(*) from public.report_exports r
      where r.organization_id = org.id and r.status <> 'FAILED' and r.created_at >= date_trunc('month', now()))::numeric, org.report_limit::numeric from org;
$$;
revoke all on function app_private.plan_usage(uuid) from public, anon, authenticated;

create or replace function app_private.plan_usage_json(target_organization_id uuid)
returns jsonb language sql stable security definer set search_path to '' as $$
  select jsonb_build_object(
    'plan', (select p.name from public.organizations o join public.subscription_plans p on p.id = o.plan_id where o.id = target_organization_id),
    'support_level', (select p.support_level from public.organizations o join public.subscription_plans p on p.id = o.plan_id where o.id = target_organization_id),
    'monthly_credits', (select p.monthly_credit_allowance from public.organizations o join public.subscription_plans p on p.id = o.plan_id where o.id = target_organization_id),
    'last_monthly_grant', (select max(g.created_at) from public.plan_credit_grants g where g.organization_id = target_organization_id),
    'limits', (select jsonb_agg(jsonb_build_object('key', u.limit_key, 'label', u.label, 'unit', u.unit, 'used', u.used, 'allowed', u.allowed)) from app_private.plan_usage(target_organization_id) u));
$$;
revoke all on function app_private.plan_usage_json(uuid) from public, anon, authenticated;

create or replace function public.get_platform_plan_usage(target_organization_id uuid)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  perform app_private.require_platform_admin();
  if not exists (select 1 from public.organizations o where o.id = target_organization_id) then
    raise exception using errcode = 'P0002', message = 'ORGANIZATION_NOT_FOUND';
  end if;
  return app_private.plan_usage_json(target_organization_id);
end $$;

-- For the Business Owner and the admins: what their own plan allows and how much is used.
create or replace function public.get_my_plan_usage()
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.current_tenant_organization();
begin
  if org is null or not (app_private.has_permission(org, 'credit.view') or app_private.has_permission(org, 'integration.view')) then
    raise exception using errcode = '42501', message = 'PLAN_VIEW_PERMISSION_REQUIRED';
  end if;
  return app_private.plan_usage_json(org);
end $$;
revoke all on function public.get_platform_plan_usage(uuid), public.get_my_plan_usage() from public, anon;
grant execute on function public.get_platform_plan_usage(uuid), public.get_my_plan_usage() to authenticated, service_role;

-- ── Checks, only when something new is added ─────────────────────────────────────────────
select app_private.patch_function('app_private.enforce_branch_limit()',
$a$  select organization_row.max_branches into branch_limit
  from public.organizations organization_row$a$,
$b$  select coalesce(organization_row.max_branches, plan_row.max_branches) into branch_limit
  from public.organizations organization_row
  left join public.subscription_plans plan_row on plan_row.id = organization_row.plan_id$b$);

select app_private.patch_function('app_private.assert_role_seats(uuid,uuid,uuid)',
$a$  for role_row in
    select distinct held_role.role_key$a$,
$b$  -- The plan's total. The person themself is not counted, so editing someone never trips it.
  if target_branch_id is null and exists (
    select 1 from public.user_role_assignments own_row
    where own_row.organization_id = target_organization_id and own_row.user_id = target_user_id and own_row.active
  ) then
    select plan_row.max_users into others from public.organizations organization_row
    join public.subscription_plans plan_row on plan_row.id = organization_row.plan_id
    where organization_row.id = target_organization_id;
    if others is not null and others <= (
      select count(distinct assignment_row.user_id) from public.user_role_assignments assignment_row
      join public.profiles profile_row on profile_row.id = assignment_row.user_id and profile_row.active and profile_row.deleted_at is null
      where assignment_row.organization_id = target_organization_id and assignment_row.active and assignment_row.user_id <> target_user_id
    ) then
      raise exception using errcode = 'P0001', message = 'ROLE_SEAT_LIMIT_REACHED',
        detail = format('Your plan allows %s users and all are in use.', others);
    end if;
  end if;

  for role_row in
    select distinct held_role.role_key$b$);

create or replace function app_private.enforce_connection_limit() returns trigger
language plpgsql security definer set search_path to '' as $$
declare allowed integer; others integer;
begin
  -- A person's own WhatsApp is not a dealership connection.
  if new.owner_user_id is not null or new.deleted_at is not null then return null; end if;
  select p.integration_limit into allowed from public.organizations o
  join public.subscription_plans p on p.id = o.plan_id where o.id = new.organization_id;
  if allowed is null then return null; end if;
  select count(*) into others from public.connected_accounts c
  where c.organization_id = new.organization_id and c.id <> new.id and c.deleted_at is null
    and c.owner_user_id is null and c.status not in ('AUTHORIZING', 'PENDING');
  if others >= allowed then
    raise exception using errcode = 'P0001', message = 'PLAN_CONNECTION_LIMIT',
      detail = format('Your plan allows %s connections and all are in use.', allowed);
  end if;
  return null;
end $$;
-- AFTER INSERT, so connecting an existing account again (an upsert) is never refused.
create trigger connected_accounts_plan_limit after insert on public.connected_accounts
  for each row execute function app_private.enforce_connection_limit();

create or replace function app_private.enforce_storage_limit() returns trigger
language plpgsql security definer set search_path to '' as $$
declare allowed bigint; held bigint;
begin
  select p.storage_limit_gb::bigint * 1073741824 into allowed from public.organizations o
  join public.subscription_plans p on p.id = o.plan_id where o.id = new.organization_id and o.status = 'ACTIVE';
  if allowed is null then return new; end if;
  select coalesce(sum(f.size_bytes), 0) into held from public.object_files f
  where f.organization_id = new.organization_id and f.deleted_at is null;
  if held + new.expected_size_bytes > allowed then
    raise exception using errcode = 'P0001', message = 'PLAN_STORAGE_FULL',
      detail = format('Your plan allows %s GB of files and it is full.', allowed / 1073741824);
  end if;
  return new;
end $$;
-- Only what a person uploads is refused. Call recordings and reports made by the system still save.
create trigger object_upload_intents_plan_limit before insert on public.object_upload_intents
  for each row execute function app_private.enforce_storage_limit();

create or replace function app_private.enforce_report_limit() returns trigger
language plpgsql security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare allowed integer; others integer;
begin
  select p.report_limit into allowed from public.organizations o
  join public.subscription_plans p on p.id = o.plan_id where o.id = new.organization_id;
  if allowed is null then return null; end if;
  select count(*) into others from public.report_exports r
  where r.organization_id = new.organization_id and r.id <> new.id and r.status <> 'FAILED'
    and r.created_at >= date_trunc('month', now());
  if others >= allowed then
    raise exception using errcode = 'P0001', message = 'PLAN_REPORT_LIMIT',
      detail = format('Your plan allows %s reports a month and all are used.', allowed);
  end if;
  return null;
end $$;
create trigger report_exports_plan_limit after insert on public.report_exports
  for each row execute function app_private.enforce_report_limit();
revoke all on function app_private.enforce_connection_limit(), app_private.enforce_storage_limit(), app_private.enforce_report_limit() from public, anon, authenticated;

-- ── The 80% warning goes to the dealership's own admins ──────────────────────────────────
alter table public.admin_incidents drop constraint admin_incidents_kind_check;
alter table public.admin_incidents add constraint admin_incidents_kind_check
  check (kind in ('CONNECTION', 'EVENTS', 'CREDITS', 'BACKUP', 'USER_LOCKED', 'AUTOMATION', 'PLAN_LIMIT'));

select app_private.patch_function('app_private.current_admin_problems()',
$a$
  union all
  select r.organization_id, 'automation:' || r.id$a$,
$b$
  union all
  select org.id, 'plan:' || u.limit_key, 'PLAN_LIMIT', 'WARNING',
    case when u.used >= u.allowed then u.label || ': your plan limit is reached' else u.label || ': ' || round(u.used * 100 / u.allowed) || '% of your plan is used' end,
    trim(to_char(u.used, 'FM999999990.##'), '.') || ' of ' || u.allowed || case when u.unit <> '' then ' ' || u.unit else '' end || ' used. '
      || case when u.used >= u.allowed then 'Nothing is removed, but no more can be added. ' else '' end || 'Ask Go Digital Marketing for a bigger plan.',
    null, null, true
  from org cross join lateral app_private.plan_usage(org.id) u
  where u.allowed > 0 and u.used >= u.allowed * 0.8

  union all
  select r.organization_id, 'automation:' || r.id$b$);

-- ── Monthly Credits ──────────────────────────────────────────────────────────────────────
-- One grant per dealership and Indian month. What is not used stays in the wallet.
create or replace function public.grant_monthly_plan_credits()
returns integer language plpgsql security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare due record; ledger uuid; given integer := 0; this_month date := date_trunc('month', now())::date;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  for due in
    select o.id, p.id as plan_id, p.name, p.monthly_credit_allowance as amount
    from public.organizations o join public.subscription_plans p on p.id = o.plan_id
    where o.status in ('ACTIVE', 'SUPPORT_MAINTENANCE') and o.deleted_at is null and p.monthly_credit_allowance > 0
      and not exists (select 1 from public.plan_credit_grants g where g.organization_id = o.id and g.period = this_month)
    order by o.id limit 200 for update of o skip locked
  loop
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(due.id::text || ':AI:wallet', 0));
    insert into public.credit_ledger (organization_id, ledger_kind, transaction_type, amount, feature, source, reference_id, reason)
    values (due.id, 'AI', 'ALLOCATION', due.amount, 'plan_monthly_credits', 'PLAN_MONTHLY',
      'plan-monthly:' || to_char(this_month, 'YYYY-MM'), 'Monthly Credits of the ' || due.name || ' plan')
    on conflict (organization_id, ledger_kind, reference_id) do nothing returning id into ledger;
    if ledger is null then continue; end if;
    insert into public.plan_credit_grants (organization_id, period, plan_id, amount, ledger_id)
    values (due.id, this_month, due.plan_id, due.amount, ledger);
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
    values (due.id, null, 'platform.credits.monthly_added', 'credit_ledger', ledger::text,
      jsonb_build_object('plan', due.name, 'amount', due.amount, 'month', to_char(this_month, 'YYYY-MM'), 'platform', true));
    given := given + 1;
  end loop;
  return given;
end $$;

-- ── Module usage ─────────────────────────────────────────────────────────────────────────
-- How much work was done in each module on each Indian day. Safe to run again for the same day.
create or replace function public.record_module_usage(target_from date default null, target_to date default null)
returns integer language plpgsql security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare d date; first_day date := coalesce(target_from, current_date - 1); last_day date := coalesce(target_to, current_date);
  written integer := 0; n integer; day_start timestamptz; day_end timestamptz;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if last_day - first_day > 92 then raise exception using errcode = '22023', message = 'INVALID_USAGE_PERIOD'; end if;
  for d in select generate_series(first_day, last_day, interval '1 day')::date loop
    day_start := d::timestamptz; day_end := (d + 1)::timestamptz;
    insert into public.module_usage as u (organization_id, module_id, usage_date, quantity)
    select x.organization_id, m.id, d, sum(x.n) from (
      select 'customers' as k, c.organization_id, count(*) as n from public.customers c where c.created_at >= day_start and c.created_at < day_end group by 2
      union all select 'leads', l.organization_id, count(*) from public.leads l where l.created_at >= day_start and l.created_at < day_end group by 2
      union all select 'calls', c.organization_id, count(*) from public.calls c where c.created_at >= day_start and c.created_at < day_end group by 2
      union all select 'appointments', a.organization_id, count(*) from public.appointments a where a.created_at >= day_start and a.created_at < day_end group by 2
      union all select 'test-drives', t.organization_id, count(*) from public.test_drives t where t.created_at >= day_start and t.created_at < day_end group by 2
      union all select 'quotations', q.organization_id, count(*) from public.quotations q where q.created_at >= day_start and q.created_at < day_end group by 2
      union all select 'bookings', b.organization_id, count(*) from public.bookings b where b.created_at >= day_start and b.created_at < day_end group by 2
      union all select 'inventory', s.organization_id, count(*) from public.stock_movements s where s.moved_at >= day_start and s.moved_at < day_end group by 2
      union all select 'inventory', s.organization_id, count(*) from public.inventory_request_events s where s.created_at >= day_start and s.created_at < day_end group by 2
      union all select 'finance', e.organization_id, count(*) from public.finance_case_events e where e.created_at >= day_start and e.created_at < day_end group by 2
      union all select 'insurance', e.organization_id, count(*) from public.insurance_case_events e where e.created_at >= day_start and e.created_at < day_end group by 2
      union all select 'rto', e.organization_id, count(*) from public.rto_case_events e where e.created_at >= day_start and e.created_at < day_end group by 2
      union all select 'exchange', e.organization_id, count(*) from public.exchange_case_events e where e.created_at >= day_start and e.created_at < day_end group by 2
      union all select 'delivery', e.organization_id, count(*) from public.delivery_case_events e where e.created_at >= day_start and e.created_at < day_end group by 2
      union all select 'customer-care', e.organization_id, count(*) from public.customer_care_events e where e.created_at >= day_start and e.created_at < day_end group by 2
      union all select 'marketing', e.organization_id, count(*) from public.social_posts e where e.created_at >= day_start and e.created_at < day_end group by 2
      union all select 'marketing', e.organization_id, count(*) from public.marketing_events e where e.created_at >= day_start and e.created_at < day_end group by 2
      union all select 'integrations', e.organization_id, count(*) from public.provider_events e where e.received_at >= day_start and e.received_at < day_end group by 2
      union all select 'ai', e.organization_id, count(*) from public.credit_ledger e where e.transaction_type = 'CONSUMPTION'
        and e.feature not in ('PLATFORM_EMAIL', 'TRACKING_BOOST') and e.created_at >= day_start and e.created_at < day_end group by 2
    ) x join public.modules m on m.module_key = x.k
    where x.organization_id is not null
    group by 1, 2
    on conflict (organization_id, module_id, usage_date) do update set quantity = excluded.quantity
      where u.quantity is distinct from excluded.quantity;
    get diagnostics n = row_count; written := written + n;
  end loop;
  return written;
end $$;
revoke all on function public.grant_monthly_plan_credits(), public.record_module_usage(date, date) from public, anon, authenticated;
grant execute on function public.grant_monthly_plan_credits(), public.record_module_usage(date, date) to service_role;
