-- What each dealership pays Go Digital Marketing (2026-12-28). The Super Admin only records it:
-- there is no payment gateway and no tax invoice here. Nobody is ever locked out by a late bill.

alter table public.subscription_plans
  add column price_monthly_inr numeric(12, 2) check (price_monthly_inr >= 0),
  add column price_yearly_inr numeric(12, 2) check (price_yearly_inr >= 0);

create table public.organization_billing (
  organization_id uuid primary key references public.organizations (id) on delete cascade,
  cycle text not null default 'MONTHLY' check (cycle in ('MONTHLY', 'YEARLY')),
  special_price_inr numeric(12, 2) check (special_price_inr >= 0), -- null: the plan's price
  trial_ends_on date,
  next_bill_on date,                                              -- null: no bills are made
  bill_day smallint not null default 1 check (bill_day between 1 and 31), -- so the 31st stays the 31st after February
  note text check (length(note) <= 500),
  version bigint not null default 1,
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now()
);
create index organization_billing_next_idx on public.organization_billing (next_bill_on) where next_bill_on is not null;

create table public.platform_bills (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  kind text not null default 'PLAN' check (kind in ('PLAN', 'OTHER')),
  title text not null check (length(btrim(title)) between 2 and 160),
  period_start date,
  period_end date,
  amount_inr numeric(12, 2) not null check (amount_inr > 0),
  paid_inr numeric(12, 2) not null default 0 check (paid_inr >= 0 and paid_inr <= amount_inr),
  due_on date not null,
  cancelled_at timestamptz,
  cancelled_by uuid references public.profiles (id),
  cancel_reason text,
  created_by uuid references public.profiles (id),
  request_id uuid unique,
  created_at timestamptz not null default now()
);
create unique index platform_bills_period_idx on public.platform_bills (organization_id, period_start) where kind = 'PLAN' and cancelled_at is null;
create index platform_bills_open_idx on public.platform_bills (due_on) where cancelled_at is null and paid_inr < amount_inr;
create index platform_bills_org_idx on public.platform_bills (organization_id, due_on desc);

create table public.platform_payments (
  id uuid primary key default gen_random_uuid(),
  bill_id uuid not null references public.platform_bills (id) on delete cascade,
  organization_id uuid not null references public.organizations (id) on delete cascade,
  amount_inr numeric(12, 2) not null check (amount_inr > 0),
  paid_on date not null,
  method text not null check (method in ('BANK', 'UPI', 'CHEQUE', 'CARD', 'CASH', 'OTHER')),
  reference text check (length(reference) <= 120),
  bill_number text check (length(bill_number) <= 60),
  recorded_by uuid references public.profiles (id),
  request_id uuid not null unique,
  created_at timestamptz not null default now(),
  reversed_at timestamptz,
  reversed_by uuid references public.profiles (id),
  reverse_reason text
);
create index platform_payments_paid_idx on public.platform_payments (paid_on) where reversed_at is null;
create index platform_payments_bill_idx on public.platform_payments (bill_id);
create index platform_payments_org_idx on public.platform_payments (organization_id, paid_on desc);

alter table public.organization_billing enable row level security;
alter table public.platform_bills enable row level security;
alter table public.platform_payments enable row level security;
revoke all on public.organization_billing, public.platform_bills, public.platform_payments from anon, authenticated;
grant select, insert, update on public.organization_billing, public.platform_bills, public.platform_payments to service_role;

create function app_private.india_today() returns date language sql stable set search_path to '' as $$
  select timezone('Asia/Kolkata', now())::date $$;

-- ── Plan prices ──────────────────────────────────────────────────────────────────────────
select app_private.patch_function('app_private.plan_details_valid(jsonb)',
$a$'integration_limit', 'report_limit', 'support_level')
    )$a$, $b$'integration_limit', 'report_limit', 'support_level', 'price_monthly_inr', 'price_yearly_inr')
    )$b$);
select app_private.patch_function('public.save_platform_subscription_plan(uuid,text,boolean,uuid[],uuid,jsonb)',
$a$    support_level = coalesce($a$, $b$    price_monthly_inr = case when details ? 'price_monthly_inr' then (details->>'price_monthly_inr')::numeric else price_monthly_inr end,
    price_yearly_inr = case when details ? 'price_yearly_inr' then (details->>'price_yearly_inr')::numeric else price_yearly_inr end,
    support_level = coalesce($b$);
select app_private.patch_function('public.get_platform_subscription_plan_workspace()',
$a$      'support_level', plan_row.support_level,$a$,
$b$      'support_level', plan_row.support_level,
      'price_monthly_inr', plan_row.price_monthly_inr,
      'price_yearly_inr', plan_row.price_yearly_inr,$b$);

-- ── Bills ────────────────────────────────────────────────────────────────────────────────
-- What one period costs a dealership; null when nobody set a price.
create function app_private.billing_price(target_organization_id uuid) returns numeric
language sql stable security definer set search_path to '' as $$
  select coalesce(b.special_price_inr, case b.cycle when 'YEARLY' then p.price_yearly_inr else p.price_monthly_inr end)
  from public.organization_billing b join public.organizations o on o.id = b.organization_id
  left join public.subscription_plans p on p.id = o.plan_id where b.organization_id = target_organization_id;
$$;

create function app_private.bill_state(bill public.platform_bills) returns text
language sql stable set search_path to '' as $$
  select case when bill.cancelled_at is not null then 'CANCELLED' when bill.paid_inr >= bill.amount_inr then 'PAID'
    when bill.due_on < app_private.india_today() then 'LATE' when bill.paid_inr > 0 then 'PARTLY_PAID' else 'DUE' end;
$$;

-- Bills appear 10 days before their due date. One per period, however often this runs.
create function app_private.make_plan_bills(target_organization_id uuid default null) returns integer
language plpgsql security definer set search_path to '' as $$
declare setting record; price numeric; period_from date; period_to date; made integer := 0; steps integer;
begin
  for setting in
    select b.*, p.name as plan_name from public.organization_billing b
    join public.organizations o on o.id = b.organization_id and o.deleted_at is null and o.status::text in ('ACTIVE', 'SUPPORT_MAINTENANCE')
    left join public.subscription_plans p on p.id = o.plan_id
    where b.next_bill_on <= app_private.india_today() + 10 and (target_organization_id is null or b.organization_id = target_organization_id)
    for update of b skip locked
  loop
    price := app_private.billing_price(setting.organization_id);
    continue when price is null;
    period_from := setting.next_bill_on; steps := 0;
    while period_from <= app_private.india_today() + 10 and steps < 24 loop
      period_to := (date_trunc('month', period_from) + case setting.cycle when 'YEARLY' then interval '1 year' else interval '1 month' end)::date;
      period_to := period_to + least(setting.bill_day, extract(day from period_to + interval '1 month' - interval '1 day')::integer) - 1;
      if price > 0 then
        insert into public.platform_bills (organization_id, title, period_start, period_end, amount_inr, due_on)
        values (setting.organization_id, coalesce(setting.plan_name, 'CRM') || case setting.cycle when 'YEARLY' then ', 1 year' else ', 1 month' end,
          period_from, period_to - 1, price, period_from)
        on conflict (organization_id, period_start) where kind = 'PLAN' and cancelled_at is null do nothing;
        if found then made := made + 1; end if;
      end if;
      period_from := period_to; steps := steps + 1;
    end loop;
    update public.organization_billing set next_bill_on = period_from where organization_id = setting.organization_id;
  end loop;
  return made;
end $$;

create function public.make_platform_bills() returns integer
language plpgsql security definer set search_path to '' as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED'; end if;
  return app_private.make_plan_bills();
end $$;

create function app_private.audit_billing(target_organization_id uuid, action text, resource uuid, request uuid, details jsonb) returns void
language sql security definer set search_path to '' as $$
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, request_id, metadata)
  values (target_organization_id, auth.uid(), action, 'platform_billing', resource::text, request, details);
$$;

create function public.save_organization_billing(target_organization_id uuid, target_cycle text, target_special_price numeric, target_trial_ends_on date,
  target_next_bill_on date, target_note text, expected_version bigint, target_reason text) returns bigint
language plpgsql security definer set search_path to '' as $$
declare saved public.organization_billing%rowtype; before jsonb;
begin
  perform app_private.require_platform_admin();
  if not exists (select 1 from public.organizations where id = target_organization_id and deleted_at is null) then
    raise exception using errcode = 'P0002', message = 'ORGANIZATION_NOT_FOUND';
  end if;
  if target_cycle not in ('MONTHLY', 'YEARLY') or target_special_price < 0 or target_special_price > 99999999
    or length(btrim(coalesce(target_reason, ''))) < 5 or length(coalesce(target_note, '')) > 500
    or target_next_bill_on < app_private.india_today() - 366 or target_next_bill_on > app_private.india_today() + 1100
    or (target_trial_ends_on is not null and target_next_bill_on is not null and target_next_bill_on <= target_trial_ends_on) then
    raise exception using errcode = '22023', message = 'INVALID_BILLING_SETTINGS';
  end if;
  select * into saved from public.organization_billing where organization_id = target_organization_id for update;
  before := to_jsonb(saved);
  if coalesce(saved.version, 0) <> coalesce(expected_version, 0) then raise exception using errcode = 'PT409', message = 'BILLING_CHANGED'; end if;
  insert into public.organization_billing as b (organization_id, cycle, special_price_inr, trial_ends_on, next_bill_on, bill_day, note, updated_by)
  values (target_organization_id, target_cycle, target_special_price, target_trial_ends_on, target_next_bill_on, coalesce(extract(day from target_next_bill_on), 1), nullif(btrim(coalesce(target_note, '')), ''), auth.uid())
  on conflict (organization_id) do update set cycle = excluded.cycle, special_price_inr = excluded.special_price_inr, trial_ends_on = excluded.trial_ends_on,
    next_bill_on = excluded.next_bill_on, bill_day = case when excluded.next_bill_on is distinct from b.next_bill_on then excluded.bill_day else b.bill_day end, note = excluded.note, version = b.version + 1, updated_by = excluded.updated_by, updated_at = now()
  returning * into saved;
  perform app_private.audit_billing(target_organization_id, 'billing.settings_saved', target_organization_id, null,
    jsonb_build_object('before', before, 'after', to_jsonb(saved), 'reason', btrim(target_reason)));
  perform app_private.make_plan_bills(target_organization_id);
  return saved.version;
end $$;

create function public.add_platform_bill(target_organization_id uuid, target_title text, target_amount numeric, target_due_on date, target_request_id uuid) returns uuid
language plpgsql security definer set search_path to '' as $$
declare bill uuid;
begin
  perform app_private.require_platform_admin();
  if target_request_id is null or length(btrim(coalesce(target_title, ''))) not between 2 and 160 or target_amount is null or target_amount <= 0 or target_amount > 99999999
    or target_due_on is null or target_due_on not between app_private.india_today() - 366 and app_private.india_today() + 366 then
    raise exception using errcode = '22023', message = 'INVALID_BILL';
  end if;
  if not exists (select 1 from public.organizations where id = target_organization_id and deleted_at is null) then raise exception using errcode = 'P0002', message = 'ORGANIZATION_NOT_FOUND'; end if;
  insert into public.platform_bills (organization_id, kind, title, amount_inr, due_on, created_by, request_id)
  values (target_organization_id, 'OTHER', btrim(target_title), target_amount, target_due_on, auth.uid(), target_request_id)
  on conflict (request_id) do nothing returning id into bill;
  if bill is null then return (select id from public.platform_bills where request_id = target_request_id and organization_id = target_organization_id); end if;
  perform app_private.audit_billing(target_organization_id, 'billing.bill_added', bill, target_request_id, jsonb_build_object('title', btrim(target_title), 'amount', target_amount, 'due_on', target_due_on));
  return bill;
end $$;

create function public.cancel_platform_bill(target_bill_id uuid, target_reason text) returns void
language plpgsql security definer set search_path to '' as $$
declare bill public.platform_bills%rowtype;
begin
  perform app_private.require_platform_admin();
  if length(btrim(coalesce(target_reason, ''))) < 5 then raise exception using errcode = '22023', message = 'REASON_REQUIRED'; end if;
  select * into bill from public.platform_bills where id = target_bill_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'BILL_NOT_FOUND'; end if;
  if bill.cancelled_at is not null then return; end if;
  if bill.paid_inr > 0 then raise exception using errcode = '23514', message = 'BILL_HAS_PAYMENTS'; end if;
  update public.platform_bills set cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = left(btrim(target_reason), 500) where id = bill.id;
  perform app_private.audit_billing(bill.organization_id, 'billing.bill_cancelled', bill.id, null, jsonb_build_object('title', bill.title, 'amount', bill.amount_inr, 'reason', btrim(target_reason)));
end $$;

create function public.record_platform_payment(target_bill_id uuid, target_amount numeric, target_paid_on date, target_method text, target_reference text,
  target_bill_number text, target_request_id uuid) returns uuid
language plpgsql security definer set search_path to '' as $$
declare bill public.platform_bills%rowtype; payment uuid;
begin
  perform app_private.require_platform_admin();
  if target_request_id is null or target_amount is null or target_amount <= 0 or target_method is null
    or target_method not in ('BANK', 'UPI', 'CHEQUE', 'CARD', 'CASH', 'OTHER') or target_paid_on is null
    or target_paid_on > app_private.india_today() or target_paid_on < app_private.india_today() - 1100
    or length(coalesce(target_reference, '')) > 120 or length(coalesce(target_bill_number, '')) > 60 then
    raise exception using errcode = '22023', message = 'INVALID_PAYMENT';
  end if;
  select * into bill from public.platform_bills where id = target_bill_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'BILL_NOT_FOUND'; end if;
  select id into payment from public.platform_payments where request_id = target_request_id and bill_id = bill.id;
  if found then return payment; end if;
  if bill.cancelled_at is not null then raise exception using errcode = '23514', message = 'BILL_CANCELLED'; end if;
  if bill.paid_inr + target_amount > bill.amount_inr then raise exception using errcode = '23514', message = 'PAYMENT_ABOVE_BILL'; end if;
  insert into public.platform_payments (bill_id, organization_id, amount_inr, paid_on, method, reference, bill_number, recorded_by, request_id)
  values (bill.id, bill.organization_id, target_amount, target_paid_on, target_method, nullif(btrim(coalesce(target_reference, '')), ''),
    nullif(btrim(coalesce(target_bill_number, '')), ''), auth.uid(), target_request_id) returning id into payment;
  update public.platform_bills set paid_inr = paid_inr + target_amount where id = bill.id;
  perform app_private.audit_billing(bill.organization_id, 'billing.payment_recorded', payment, target_request_id,
    jsonb_build_object('bill', bill.title, 'amount', target_amount, 'paid_on', target_paid_on, 'method', target_method));
  return payment;
end $$;

create function public.reverse_platform_payment(target_payment_id uuid, target_reason text) returns void
language plpgsql security definer set search_path to '' as $$
declare payment public.platform_payments%rowtype; bill uuid;
begin
  perform app_private.require_platform_admin();
  if length(btrim(coalesce(target_reason, ''))) < 5 then raise exception using errcode = '22023', message = 'REASON_REQUIRED'; end if;
  select bill_id into bill from public.platform_payments where id = target_payment_id;
  if not found then raise exception using errcode = 'P0002', message = 'PAYMENT_NOT_FOUND'; end if;
  perform 1 from public.platform_bills where id = bill for update;
  select * into payment from public.platform_payments where id = target_payment_id for update;
  if payment.reversed_at is not null then return; end if;
  update public.platform_payments set reversed_at = now(), reversed_by = auth.uid(), reverse_reason = left(btrim(target_reason), 500) where id = payment.id;
  update public.platform_bills set paid_inr = paid_inr - payment.amount_inr where id = bill;
  perform app_private.audit_billing(payment.organization_id, 'billing.payment_reversed', payment.id, null, jsonb_build_object('amount', payment.amount_inr, 'reason', btrim(target_reason)));
end $$;

-- ── Reading ──────────────────────────────────────────────────────────────────────────────
-- One row per dealership that is or was a customer.
create function app_private.billing_rows() returns table (organization_id uuid, name text, org_status text, plan_name text, cycle text, price numeric, special boolean,
  trial_ends_on date, next_bill_on date, owed numeric, late numeric, late_since date, next_due date, last_paid_on date, paid_total numeric, state text)
language sql stable security definer set search_path to '' as $$
  with open_bills as (
    select b.organization_id, sum(b.amount_inr - b.paid_inr) as owed, sum(b.amount_inr - b.paid_inr) filter (where b.due_on < app_private.india_today()) as late,
      min(b.due_on) filter (where b.due_on < app_private.india_today()) as late_since, min(b.due_on) filter (where b.due_on >= app_private.india_today()) as next_due
    from public.platform_bills b where b.cancelled_at is null and b.paid_inr < b.amount_inr group by 1
  ), paid as (select organization_id, max(paid_on) as last_paid_on, sum(amount_inr) as total from public.platform_payments where reversed_at is null group by 1)
  select o.id, o.name, o.status::text, p.name, s.cycle, app_private.billing_price(o.id), s.special_price_inr is not null, s.trial_ends_on, s.next_bill_on,
    coalesce(b.owed, 0), coalesce(b.late, 0), b.late_since, coalesce(b.next_due, s.next_bill_on), paid.last_paid_on, coalesce(paid.total, 0),
    case when b.late > 0 then 'LATE' when b.owed > 0 then 'DUE' when s.trial_ends_on >= app_private.india_today() then 'TRIAL'
      when s.organization_id is null or s.next_bill_on is null or app_private.billing_price(o.id) is null then 'NOT_SET' else 'PAID' end
  from public.organizations o left join public.subscription_plans p on p.id = o.plan_id left join public.organization_billing s on s.organization_id = o.id
  left join open_bills b on b.organization_id = o.id left join paid on paid.organization_id = o.id
  where o.deleted_at is null and (o.status::text in ('ACTIVE', 'SUSPENDED', 'SUPPORT_MAINTENANCE') or b.owed > 0);
$$;

create function public.get_platform_billing_overview() returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare today date := app_private.india_today(); month_start date := date_trunc('month', app_private.india_today())::date;
begin
  perform app_private.require_platform_admin();
  return (with r as materialized (select * from app_private.billing_rows()) select jsonb_build_object(
    'received_this_month', (select coalesce(sum(amount_inr), 0) from public.platform_payments where reversed_at is null and paid_on >= month_start and paid_on < month_start + interval '1 month'),
    'received_last_month', (select coalesce(sum(amount_inr), 0) from public.platform_payments where reversed_at is null and paid_on >= month_start - interval '1 month' and paid_on < month_start),
    'monthly_value', (select coalesce(round(sum(case when cycle = 'YEARLY' then price / 12 else price end)), 0) from r where org_status = 'ACTIVE' and next_bill_on is not null and price is not null and state <> 'TRIAL'),
    'late', (select coalesce(sum(late), 0) from r), 'due', (select coalesce(sum(owed - late), 0) from r),
    'counts', (select jsonb_build_object('all', count(*), 'late', count(*) filter (where state = 'LATE'), 'due', count(*) filter (where state = 'DUE'), 'paid', count(*) filter (where state = 'PAID'),
      'trial', count(*) filter (where state = 'TRIAL'), 'not_set', count(*) filter (where state = 'NOT_SET')) from r),
    'months', (select jsonb_agg(jsonb_build_object('month', to_char(m, 'YYYY-MM'),
        'received', (select coalesce(sum(amount_inr), 0) from public.platform_payments where reversed_at is null and paid_on >= m and paid_on < m + interval '1 month'),
        'billed', (select coalesce(sum(amount_inr), 0) from public.platform_bills where cancelled_at is null and due_on >= m and due_on < m + interval '1 month')) order by m)
      from generate_series(month_start - interval '11 months', month_start, interval '1 month') m),
    'late_list', (select coalesce(jsonb_agg(jsonb_build_object('organization_id', organization_id, 'name', name, 'amount', late, 'days', today - late_since) order by late desc), '[]') from (select * from r where late > 0 order by late desc limit 8) x),
    'plans', (select coalesce(jsonb_agg(jsonb_build_object('name', plan, 'dealerships', n, 'monthly_value', v) order by v desc), '[]') from (
      select coalesce(plan_name, 'No plan') as plan, count(*) as n, coalesce(round(sum(case when cycle = 'YEARLY' then price / 12 else price end) filter (where next_bill_on is not null and state <> 'TRIAL')), 0) as v from r where org_status = 'ACTIVE' group by 1) x)
  ));
end $$;

create function public.get_platform_billing_page(target_search text default null, target_state text default 'ALL', target_page integer default 1, target_page_size integer default 25) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare size integer := least(greatest(coalesce(target_page_size, 25), 1), 100); q text := lower(btrim(coalesce(target_search, '')));
begin
  perform app_private.require_platform_admin();
  if coalesce(target_state, 'ALL') not in ('ALL', 'LATE', 'DUE', 'PAID', 'TRIAL', 'NOT_SET') then raise exception using errcode = '22023', message = 'INVALID_FILTER'; end if;
  return (with r as materialized (select * from app_private.billing_rows() b where (q = '' or strpos(lower(b.name), q) > 0) and (coalesce(target_state, 'ALL') = 'ALL' or b.state = target_state))
    select jsonb_build_object('total', (select count(*) from r), 'rows', coalesce((select jsonb_agg(to_jsonb(x) order by x.late desc, x.next_due nulls last, x.name, x.organization_id)
      from (select * from r order by late desc, next_due nulls last, name, organization_id limit size offset (greatest(coalesce(target_page, 1), 1) - 1) * size) x), '[]')));
end $$;

create function app_private.bills_json(target_organization_id uuid, with_people boolean) returns jsonb
language sql stable security definer set search_path to '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'title', b.title, 'kind', b.kind, 'period_start', b.period_start, 'period_end', b.period_end, 'amount', b.amount_inr, 'paid', b.paid_inr,
    'due_on', b.due_on, 'state', app_private.bill_state(b), 'cancel_reason', case when with_people then b.cancel_reason end,
    'payments', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'amount', p.amount_inr, 'paid_on', p.paid_on, 'method', p.method, 'reference', p.reference, 'bill_number', p.bill_number,
      'reversed', p.reversed_at is not null, 'reverse_reason', case when with_people then p.reverse_reason end,
      'recorded_by', case when with_people then (select full_name from public.profiles where id = p.recorded_by) end) order by p.paid_on desc, p.created_at desc), '[]')
      from public.platform_payments p where p.bill_id = b.id and (with_people or p.reversed_at is null))) order by b.due_on desc, b.created_at desc), '[]')
  from (select * from public.platform_bills where organization_id = target_organization_id and (with_people or cancelled_at is null) order by due_on desc, created_at desc limit 60) b;
$$;

create function public.get_platform_billing_detail(target_organization_id uuid) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
begin
  perform app_private.require_platform_admin();
  return (select jsonb_build_object('organization_id', o.id, 'name', o.name, 'plan', p.name, 'plan_monthly', p.price_monthly_inr, 'plan_yearly', p.price_yearly_inr,
    'cycle', coalesce(s.cycle, 'MONTHLY'), 'special_price', s.special_price_inr, 'price', app_private.billing_price(o.id), 'trial_ends_on', s.trial_ends_on, 'next_bill_on', s.next_bill_on,
    'note', s.note, 'version', coalesce(s.version, 0), 'started_on', o.created_at::date, 'bills', app_private.bills_json(o.id, true))
    from public.organizations o left join public.subscription_plans p on p.id = o.plan_id left join public.organization_billing s on s.organization_id = o.id where o.id = target_organization_id and o.deleted_at is null);
end $$;

-- The Business Owner sees their own bills, never anyone else's and never our notes.
create function public.get_my_platform_bills() returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.current_tenant_organization();
begin
  if org is null or not app_private.can_access_organization(org) or not exists (select 1 from public.user_role_assignments a join public.roles r on r.id = a.role_id
    where a.user_id = auth.uid() and a.organization_id = org and a.active and r.role_key = 'business_owner') then
    raise exception using errcode = '42501', message = 'BILLS_PERMISSION_REQUIRED';
  end if;
  return (select jsonb_build_object('plan', p.name, 'cycle', s.cycle, 'price', app_private.billing_price(o.id), 'trial_ends_on', s.trial_ends_on, 'next_bill_on', s.next_bill_on,
    'bills', app_private.bills_json(o.id, false)) from public.organizations o left join public.subscription_plans p on p.id = o.plan_id left join public.organization_billing s on s.organization_id = o.id where o.id = org);
end $$;

-- ── Profit: what a dealership paid, what its use cost us ─────────────────────────────────
-- Only costs that are really recorded are counted. AI and storage have no recorded cost, so the page
-- says "not known" and shows how many Credits of AI were used instead.
create function public.get_platform_profit(target_months integer default 1) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare this_month date := date_trunc('month', app_private.india_today())::date; day_from date; since timestamptz; email_cost numeric; trend_since timestamptz; trend_from date;
begin
  perform app_private.require_platform_admin();
  if target_months is null or target_months not between 1 and 12 then raise exception using errcode = '22023', message = 'INVALID_PERIOD'; end if;
  day_from := (this_month - make_interval(months => target_months - 1))::date;
  since := day_from::timestamp at time zone 'Asia/Kolkata';
  trend_from := (this_month - interval '11 months')::date; trend_since := trend_from::timestamp at time zone 'Asia/Kolkata';
  select cost_inr_per_email into email_cost from public.platform_email_pricing limit 1;
  return (with call_costs as materialized (
      -- An AI auto call runs on our own account; the CRM call says whose it was.
      select coalesce(c.organization_id, v.tenant_id) as org, v.created_at, v.cost_inr as speech, v.telephony_cost_inr as line, v.answered_at is not null and v.telephony_cost_inr is null as waiting
      from voice.calls v left join public.calls c on c.id = v.crm_call_id where v.created_at >= trend_since
      union all select tenant_id, created_at, cost_inr, null, false from voice.spend_ledger where created_at >= trend_since
      union all select tenant_id, created_at, cost_inr, null, false from voice.kb_ai_runs where created_at >= trend_since
    ), charges as materialized (
      select b.tenant_id as org, b.created_at, -b.amount_paise / 100.0 as amount, coalesce((c.charge_breakdown ->> 'gst_paise')::numeric, 0) / 100 as gst
      from voice.billing_ledger b left join voice.calls c on c.id = b.call_id and b.kind = 'call' where b.kind in ('call', 'number_rental') and b.created_at >= trend_since
    ), mails as materialized (select organization_id as org, created_at from public.platform_email_usage where created_at >= trend_since
    ), pays as materialized (select organization_id as org, paid_on, amount_inr from public.platform_payments where reversed_at is null and paid_on >= trend_from
    ), used as (select organization_id as org, -sum(amount) as credits from public.credit_ledger where created_at >= since and transaction_type::text in ('CONSUMPTION', 'REVERSAL')
        and feature not in ('platform_email', 'PLATFORM_EMAIL', 'TRACKING_BOOST') group by 1
    ), rows_ as (
      select o.id, o.name, coalesce((select sum(amount_inr) from pays where org = o.id and paid_on >= day_from), 0) as paid,
        coalesce((select sum(amount - gst) from charges where org = o.id and created_at >= since), 0) as calling,
        coalesce((select sum(coalesce(speech, 0) + coalesce(line, 0)) from call_costs where org = o.id and created_at >= since), 0) as call_cost,
        coalesce((select count(*) from call_costs where org = o.id and created_at >= since and waiting), 0) as calls_waiting,
        (select count(*) from mails where org = o.id and created_at >= since) as emails,
        greatest(coalesce((select credits from used where org = o.id), 0), 0) as ai_credits
      from public.organizations o where o.deleted_at is null
    ), kept as (select *, emails * coalesce(email_cost, 0) as email_cost_inr, paid + calling as income from rows_ where paid + calling + call_cost + emails + ai_credits > 0)
    select jsonb_build_object('from', day_from, 'months', target_months,
      'totals', (select jsonb_build_object('paid', coalesce(sum(paid), 0), 'calling', round(coalesce(sum(calling), 0), 2), 'call_cost', round(coalesce(sum(call_cost), 0)::numeric, 2), 'email_cost', round(coalesce(sum(email_cost_inr), 0), 2),
        'left', round((coalesce(sum(income), 0) - coalesce(sum(call_cost), 0) - coalesce(sum(email_cost_inr), 0))::numeric, 2), 'ai_credits', coalesce(sum(ai_credits), 0), 'calls_waiting', coalesce(sum(calls_waiting), 0), 'emails', coalesce(sum(emails), 0)) from kept),
      'own_cost', (select round(coalesce(sum(coalesce(speech, 0) + coalesce(line, 0)), 0)::numeric, 2) from call_costs c where c.created_at >= since and not exists (select 1 from public.organizations o where o.id = c.org)),
      'rows', coalesce((select jsonb_agg(jsonb_build_object('organization_id', id, 'name', name, 'paid', paid, 'calling', round(calling, 2), 'call_cost', round(call_cost::numeric, 2), 'calls_waiting', calls_waiting,
        'emails', emails, 'email_cost', round(email_cost_inr, 2), 'ai_credits', ai_credits, 'left', round((income - call_cost - email_cost_inr)::numeric, 2)) order by income - call_cost - email_cost_inr desc, name) from kept), '[]'),
      'trend', (select jsonb_agg(jsonb_build_object('month', to_char(m, 'YYYY-MM'),
        'income', round(coalesce((select sum(amount_inr) from pays where paid_on >= m and paid_on < m + interval '1 month'), 0) + coalesce((select sum(amount - gst) from charges where timezone('Asia/Kolkata', created_at) >= m and timezone('Asia/Kolkata', created_at) < m + interval '1 month'), 0), 2),
        'cost', round((coalesce((select sum(coalesce(speech, 0) + coalesce(line, 0)) from call_costs where timezone('Asia/Kolkata', created_at) >= m and timezone('Asia/Kolkata', created_at) < m + interval '1 month'), 0)
          + coalesce((select count(*) from mails where timezone('Asia/Kolkata', created_at) >= m and timezone('Asia/Kolkata', created_at) < m + interval '1 month'), 0) * coalesce(email_cost, 0))::numeric, 2)) order by m)
        from generate_series(trend_from::timestamp, this_month::timestamp, interval '1 month') m)));
end $$;

do $$ declare f regprocedure; begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'app_private') and p.proname in
    ('india_today', 'billing_price', 'bill_state', 'make_plan_bills', 'make_platform_bills', 'audit_billing', 'save_organization_billing', 'add_platform_bill', 'cancel_platform_bill', 'record_platform_payment',
     'reverse_platform_payment', 'billing_rows', 'get_platform_billing_overview', 'get_platform_billing_page', 'bills_json', 'get_platform_billing_detail', 'get_my_platform_bills', 'get_platform_profit')
  loop execute format('revoke all on function %s from public, anon, authenticated', f); end loop;
end $$;
grant execute on function public.save_organization_billing(uuid, text, numeric, date, date, text, bigint, text), public.add_platform_bill(uuid, text, numeric, date, uuid), public.cancel_platform_bill(uuid, text),
  public.record_platform_payment(uuid, numeric, date, text, text, text, uuid), public.reverse_platform_payment(uuid, text), public.get_platform_billing_overview(),
  public.get_platform_billing_page(text, text, integer, integer), public.get_platform_billing_detail(uuid), public.get_my_platform_bills(), public.get_platform_profit(integer) to authenticated;
grant execute on function public.make_platform_bills() to service_role;
