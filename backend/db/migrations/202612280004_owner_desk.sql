-- Business Owner's own desk: approvals above a limit, "Ask why", goals, alerts and the daily picture email.

-- ------------------------------------------------------------------ tables
create table public.owner_limits (
  organization_id uuid primary key references public.organizations (id),
  -- Null = the owner is not asked.
  discount_over numeric(14,2) check (discount_over between 0 and 100000000),
  cancel_over numeric(14,2) check (cancel_over between 0 and 1000000000),
  version bigint not null default 1,
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now()
);
create table public.owner_questions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  branch_id uuid references public.branches (id),
  topic text not null check (char_length(topic) between 2 and 160),
  question text not null check (char_length(question) between 3 and 500),
  asked_by uuid not null references public.profiles (id),
  asked_to uuid not null references public.profiles (id),
  answer text check (char_length(answer) between 1 and 1000),
  created_at timestamptz not null default now(),
  answered_at timestamptz
);
create index owner_questions_list_idx on public.owner_questions (organization_id, created_at desc, id desc);
create index owner_questions_to_idx on public.owner_questions (asked_to, created_at desc);
create table public.owner_goals (
  organization_id uuid not null references public.organizations (id),
  branch_id uuid not null references public.branches (id),
  metric text not null check (metric in ('BOOKINGS', 'DELIVERIES', 'VALUE')),
  month date not null check (extract(day from month) = 1),
  goal numeric(16,2) not null check (goal >= 0),
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now(),
  primary key (organization_id, metric, branch_id, month)
);
create table public.owner_alert_settings (
  user_id uuid not null references public.profiles (id),
  organization_id uuid not null references public.organizations (id),
  stock_days integer default 90 check (stock_days between 15 and 365),
  bookings_drop integer default 20 check (bookings_drop between 5 and 90),
  review_stars integer default 2 check (review_stars between 1 and 3),
  low_credits boolean not null default true,
  alert_email boolean not null default false,
  -- The hour (India) the daily picture email goes out. Null = off.
  daily_hour integer check (daily_hour between 6 and 22),
  version bigint not null default 1,
  updated_at timestamptz not null default now(),
  primary key (organization_id, user_id)
);
create table public.owner_emails (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  recipient_id uuid not null references public.profiles (id),
  recipient_email text not null,
  kind text not null check (kind in ('ALERT', 'DAILY')),
  dedupe_key text not null unique,
  payload jsonb not null,
  status text not null default 'QUEUED' check (status in ('QUEUED', 'SENDING', 'SENT', 'FAILED')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  provider_message_id text,
  error_code text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create index owner_emails_due_idx on public.owner_emails (next_attempt_at) where status in ('QUEUED', 'SENDING');
do $$ declare t text; begin
  foreach t in array array['owner_limits', 'owner_questions', 'owner_goals', 'owner_alert_settings', 'owner_emails'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;

create or replace function app_private.assert_business_owner() returns uuid
language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null or org is null or not exists (select 1 from public.user_role_assignments a join public.roles r on r.id = a.role_id
    where a.organization_id = org and a.user_id = auth.uid() and a.active and r.role_key = 'business_owner') then
    raise exception using errcode = '42501', message = 'BUSINESS_OWNER_ONLY';
  end if;
  return org;
end $$;

-- ------------------------------------------------------------------ approvals above the owner's limit
-- The owner answers requests now, and still cannot edit a booking or a quotation.
do $$
declare body text := pg_get_functiondef('app_private.owner_default_permissions()'::regprocedure);
begin
  if position('''approval.decide''' in body) = 0 then
    if position('''report.export''' in body) = 0 then raise exception 'patch missed: owner_default_permissions'; end if;
    execute replace(body, '''report.export''', '''approval.decide'', ''report.export''');
  end if;
end $$;
do $$
declare claims text := current_setting('request.jwt.claims', true);
begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  insert into public.role_permissions (role_id, permission_id)
  select r.id, p.id from public.roles r cross join public.permissions p
  where r.role_key = 'business_owner' and r.organization_id is not null and p.permission_key = 'approval.decide' on conflict do nothing;
  perform set_config('request.jwt.claims', coalesce(claims, ''), true);
end $$;

create or replace function app_private.approver_rank(target_role_key text) returns integer
language sql immutable set search_path to '' as $$
  select case target_role_key when 'team_manager' then 500 when 'showroom_manager' then 600
    when 'gm_sales' then 700 when 'client_admin' then 800 when 'business_owner' then 900 end;
$$;
create or replace function app_private.needs_owner_for_discount(org uuid, amount numeric) returns boolean
language sql stable security definer set search_path to '' as $$
  select coalesce((select amount > l.discount_over from public.owner_limits l where l.organization_id = org), false)
$$;
create or replace function app_private.needs_owner_for_cancel(org uuid, target_booking_id uuid) returns boolean
language sql stable security definer set search_path to '' as $$
  select coalesce((select coalesce(b.total_value, b.booking_amount) > l.cancel_over from public.owner_limits l
    join public.bookings b on b.organization_id = l.organization_id and b.id = target_booking_id where l.organization_id = org), false)
$$;
-- Who has to approve this cancellation; null when the person may do it.
create or replace function app_private.booking_cancel_approver(org uuid, target_branch_id uuid, target_booking_id uuid) returns text
language plpgsql stable security definer set search_path to '' as $$
begin
  if auth.uid() is null or coalesce(current_setting('app.approved_action', true), '') = 'on' then return null; end if;
  if app_private.needs_owner_for_cancel(org, target_booking_id) and app_private.user_rank(org, auth.uid()) < 900 then return 'business_owner'; end if;
  return app_private.action_approver_role(org, target_branch_id, 'BOOKING_CANCELLATION');
end $$;
create or replace function app_private.request_approver(org uuid, target_branch_id uuid, target_type text, target_id uuid) returns text
language sql stable security definer set search_path to '' as $$
  select case when target_type = 'BOOKING_CANCELLATION' then app_private.booking_cancel_approver(org, target_branch_id, target_id)
    else app_private.action_approver_role(org, target_branch_id, target_type) end
$$;
create or replace function app_private.request_approver_label(org uuid, target_branch_id uuid, target_type text, target_id uuid) returns text
language sql stable security definer set search_path to '' as $$
  select case when target_type = 'BOOKING_CANCELLATION' and app_private.needs_owner_for_cancel(org, target_id) then 'business_owner'
    else (app_private.active_approval_rule(org, target_branch_id, target_type)).approver_role_key end
$$;
create or replace function app_private.discount_approver_role(target_organization_id uuid, target_branch_id uuid, amount numeric) returns text
language sql stable security definer set search_path to '' as $$
  select case when app_private.needs_owner_for_discount(target_organization_id, amount) then 'business_owner'
    when l is null then null
    when amount <= (l ->> 'team_manager')::numeric then 'team_manager'
    when amount <= (l ->> 'showroom_manager')::numeric then 'showroom_manager'
    when amount <= (l ->> 'gm_sales')::numeric then 'gm_sales'
    else 'client_admin' end
  from (select (app_private.active_approval_rule(target_organization_id, target_branch_id, 'QUOTATION_DISCOUNT')).role_limits l) x;
$$;

create or replace function app_private.patch_function(target regprocedure, variadic pairs text[]) returns void
language plpgsql set search_path to '' as $$
declare body text := pg_get_functiondef(target); i integer;
begin
  for i in 1 .. array_length(pairs, 1) by 2 loop
    if position(pairs[i] in body) = 0 then raise exception 'patch missed: % (%)', target, pairs[i]; end if;
    body := replace(body, pairs[i], pairs[i + 1]);
  end loop;
  execute body;
end $$;
do $$
declare fn regprocedure;
begin
  select p.oid::regprocedure into fn from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'save_quotation';
  perform app_private.patch_function(fn,
    'current_organization_id, lead_row.branch_id, auth.uid()), requires_approval);',
    'current_organization_id, lead_row.branch_id, auth.uid()), requires_approval)
    or (app_private.needs_owner_for_discount(current_organization_id, discount_amount) and app_private.user_rank(current_organization_id, auth.uid()) < 900);');
  perform app_private.patch_function('public.decide_quotation_approval(uuid,bigint,text,text,uuid)'::regprocedure,
    'if normalized_decision = ''APPROVED'' and (approval_row.requested_change ->> ''discount_amount'')::numeric',
    'if normalized_decision = ''APPROVED'' and app_private.user_rank(current_organization_id, auth.uid()) < 900
    and app_private.needs_owner_for_discount(current_organization_id, (approval_row.requested_change ->> ''discount_amount'')::numeric) then
    raise exception using errcode = ''42501'', message = ''DISCOUNT_ABOVE_YOUR_LIMIT'';
  end if;
  if normalized_decision = ''APPROVED'' and (approval_row.requested_change ->> ''discount_amount'')::numeric');
  perform app_private.patch_function('public.get_discount_approval_needs(uuid[])'::regprocedure,
    '''can_approve'', a.requester_id is distinct from auth.uid()',
    '''can_approve'', a.requester_id is distinct from auth.uid()
        and (app_private.user_rank(org, auth.uid()) >= 900 or not app_private.needs_owner_for_discount(org, d.amount))');
  select p.oid::regprocedure into fn from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'transition_booking_status';
  perform app_private.patch_function(fn,
    'or not app_private.has_permission(current_organization_id, ''booking.manage'')',
    'or not (app_private.has_permission(current_organization_id, ''booking.manage'')
      -- The owner carries out a cancellation they approve, and nothing else.
      or (upper(btrim(coalesce(target_status, ''''))) = ''CANCELLED'' and coalesce(current_setting(''app.approved_action'', true), '''') = ''on''))',
    'app_private.action_approver_role(current_organization_id,
    booking_row.branch_id, ''BOOKING_CANCELLATION'')',
    'app_private.booking_cancel_approver(current_organization_id,
    booking_row.branch_id, booking_row.id)');
  select p.oid::regprocedure into fn from pg_proc p where p.proname = 'cancel_bookings_for_lost_lead';
  perform app_private.patch_function(fn,
    'app_private.action_approver_role(new.organization_id, booking_record.branch_id, ''BOOKING_CANCELLATION'')',
    'app_private.booking_cancel_approver(new.organization_id, booking_record.branch_id, booking_record.id)');
  perform app_private.patch_function('public.request_action_approval(text,uuid,jsonb)'::regprocedure,
    'app_private.action_approver_role(org, coalesce(b.branch_id, l.branch_id), target_type)',
    'app_private.request_approver(org, coalesce(b.branch_id, l.branch_id), target_type, target_id)');
  perform app_private.patch_function('public.decide_action_approval(uuid,text,text)'::regprocedure,
    'app_private.action_approver_role(org, a.branch_id, a.approval_type)',
    'app_private.request_approver(org, a.branch_id, a.approval_type, a.resource_id)');
  perform app_private.patch_function('public.get_action_approvals(text,integer,integer)'::regprocedure,
    'app_private.action_approver_role(org, p.branch_id, p.approval_type)',
    'app_private.request_approver(org, p.branch_id, p.approval_type, p.resource_id)',
    '(app_private.active_approval_rule(org, p.branch_id, p.approval_type)).approver_role_key',
    'app_private.request_approver_label(org, p.branch_id, p.approval_type, p.resource_id)',
    'and a.resource_type in (''booking'', ''lead'')',
    'and a.resource_type in (''booking'', ''lead'')
        -- Moving a lead between people is the managers'' work, never the owner''s.
        and (a.resource_type = ''booking'' or app_private.user_rank(org, auth.uid()) < 900)');
  perform app_private.patch_function('public.get_pending_action_approval(text,uuid)'::regprocedure,
    '(app_private.active_approval_rule(org, a.branch_id, a.approval_type)).approver_role_key',
    'app_private.request_approver_label(org, a.branch_id, a.approval_type, a.resource_id)');
  perform app_private.patch_function('public.get_approval_rules()'::regprocedure,
    '''default_percent'', 10,',
    '''default_percent'', 10,
    ''owner_limits'', (select jsonb_build_object(''discount_over'', o.discount_over, ''cancel_over'', o.cancel_over) from public.owner_limits o where o.organization_id = current_organization_id),');
end $$;

create or replace function public.get_owner_limits() returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.assert_business_owner();
begin
  return coalesce((select jsonb_build_object('discount_over', l.discount_over, 'cancel_over', l.cancel_over, 'version', l.version) from public.owner_limits l where l.organization_id = org),
    jsonb_build_object('discount_over', null, 'cancel_over', null, 'version', 0));
end $$;
create or replace function public.save_owner_limits(target_discount_over numeric, target_cancel_over numeric, target_expected_version bigint) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  org uuid := app_private.assert_business_owner();
  old jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('owner_limits:' || org, 0));
  select to_jsonb(l) into old from public.owner_limits l where l.organization_id = org;
  if coalesce((old ->> 'version')::bigint, 0) is distinct from target_expected_version then
    raise exception using errcode = 'PT409', message = 'OWNER_LIMITS_VERSION_CONFLICT';
  end if;
  insert into public.owner_limits as l (organization_id, discount_over, cancel_over, updated_by) values (org, target_discount_over, target_cancel_over, auth.uid())
  on conflict (organization_id) do update set discount_over = excluded.discount_over, cancel_over = excluded.cancel_over, version = l.version + 1, updated_by = auth.uid(), updated_at = now();
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'owner.limits_saved', 'organization', org::text, jsonb_build_object('before', old, 'after', jsonb_build_object('discount_over', target_discount_over, 'cancel_over', target_cancel_over)));
  return public.get_owner_limits();
end $$;

-- ------------------------------------------------------------------ Ask why
create or replace function app_private.owner_answerers(org uuid, target_branch_id uuid)
returns table (user_id uuid, name text, role_key text, role_name text)
language sql stable security definer set search_path to '' as $$
  select distinct on (p.id) p.id, p.full_name, r.role_key, r.name from public.user_role_assignments a
  join public.roles r on r.id = a.role_id join public.profiles p on p.id = a.user_id and p.active and p.deleted_at is null
  where a.organization_id = org and a.active and r.role_key in ('gm_sales', 'showroom_manager', 'team_manager', 'client_admin', 'finance_manager', 'insurance_manager', 'rto_manager',
      'delivery_manager', 'exchange_manager', 'inventory_manager', 'accessories_manager', 'customer_relationship_manager', 'digital_marketing_manager')
    and (target_branch_id is null or case a.data_scope::text when 'ONE_BRANCH' then a.scope_branch_id = target_branch_id when 'SELECTED_BRANCHES' then target_branch_id = any(a.selected_branch_ids)
      when 'OWN_TEAM' then exists (select 1 from public.team_members m join public.teams t on t.id = m.team_id where m.user_id = a.user_id and m.active and t.branch_id = target_branch_id) else true end)
  order by p.id, r.authority_level desc
$$;
create or replace function public.get_owner_answerers(target_branch_id uuid default null) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.assert_business_owner();
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', user_id, 'name', name, 'role', role_name) order by app_private.approver_rank(role_key) desc nulls last, role_name, name)
    from app_private.owner_answerers(org, target_branch_id)), '[]'::jsonb);
end $$;
create or replace function app_private.owner_question_json(q public.owner_questions) returns jsonb
language sql stable security definer set search_path to '' as $$
  select jsonb_build_object('id', q.id, 'topic', q.topic, 'question', q.question, 'answer', q.answer, 'asked_at', q.created_at, 'answered_at', q.answered_at,
    'branch', (select name from public.branches where id = q.branch_id), 'asked_by', (select full_name from public.profiles where id = q.asked_by),
    'asked_to', (select full_name from public.profiles where id = q.asked_to), 'mine_to_answer', q.asked_to = auth.uid() and q.answer is null)
$$;
create or replace function public.ask_owner_question(target_topic text, target_question text, target_user_id uuid, target_branch_id uuid default null) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  org uuid := app_private.assert_business_owner();
  asked public.owner_questions%rowtype;
begin
  if char_length(btrim(coalesce(target_topic, ''))) not between 2 and 160 or char_length(btrim(coalesce(target_question, ''))) not between 3 and 500 then
    raise exception using errcode = '22023', message = 'INVALID_QUESTION';
  end if;
  if target_branch_id is not null and not exists (select 1 from public.branches where id = target_branch_id and organization_id = org) then
    raise exception using errcode = '42501', message = 'SHOWROOM_OUT_OF_SCOPE';
  end if;
  if not exists (select 1 from app_private.owner_answerers(org, null) where user_id = target_user_id) then
    raise exception using errcode = '22023', message = 'PERSON_CANNOT_ANSWER';
  end if;
  if (select count(*) from public.owner_questions where asked_by = auth.uid() and created_at > now() - interval '1 hour') >= 30 then
    raise exception using errcode = '54000', message = 'TOO_MANY_QUESTIONS';
  end if;
  insert into public.owner_questions (organization_id, branch_id, topic, question, asked_by, asked_to)
  values (org, target_branch_id, btrim(target_topic), btrim(target_question), auth.uid(), target_user_id) returning * into asked;
  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
  values (org, target_user_id, 'owner.question', 'The owner asks: ' || left(asked.topic, 120), asked.question, 'owner_question', asked.id, 'owner-question:' || asked.id) on conflict do nothing;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (org, auth.uid(), 'owner.question_asked', 'owner_question', asked.id::text, target_branch_id, jsonb_build_object('asked_to', target_user_id, 'topic', asked.topic));
  return app_private.owner_question_json(asked);
end $$;
create or replace function public.answer_owner_question(target_question_id uuid, target_answer text) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  org uuid := app_private.current_tenant_organization();
  q public.owner_questions%rowtype;
begin
  select * into q from public.owner_questions where id = target_question_id and organization_id = org and asked_to = auth.uid() for update;
  if q.id is null then raise exception using errcode = 'P0002', message = 'QUESTION_NOT_FOUND'; end if;
  if q.answer is not null then raise exception using errcode = 'PT409', message = 'QUESTION_ALREADY_ANSWERED'; end if;
  if char_length(btrim(coalesce(target_answer, ''))) not between 1 and 1000 then raise exception using errcode = '22023', message = 'INVALID_ANSWER'; end if;
  update public.owner_questions set answer = btrim(target_answer), answered_at = now() where id = q.id returning * into q;
  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
  values (org, q.asked_by, 'owner.question_answered', (select full_name from public.profiles where id = auth.uid()) || ' answered: ' || left(q.topic, 120), left(q.answer, 300), 'owner_question', q.id, 'owner-answer:' || q.id)
  on conflict do nothing;
  return app_private.owner_question_json(q);
end $$;
create or replace function public.get_owner_question(target_question_id uuid) returns jsonb
language sql stable security definer set search_path to '' as $$
  select app_private.owner_question_json(q) from public.owner_questions q
  where q.id = target_question_id and q.organization_id = app_private.current_tenant_organization() and auth.uid() in (q.asked_by, q.asked_to)
$$;
create or replace function public.get_owner_questions(target_status text default 'ALL', target_page integer default 1) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.assert_business_owner();
begin
  if target_status not in ('ALL', 'WAITING', 'ANSWERED') or target_page is null or target_page < 1 then raise exception using errcode = '22023', message = 'INVALID_PAGE'; end if;
  return (with rows as materialized (select q.* from public.owner_questions q where q.organization_id = org
      and case target_status when 'WAITING' then q.answer is null when 'ANSWERED' then q.answer is not null else true end)
    select jsonb_build_object('total', (select count(*) from rows), 'waiting', (select count(*) from public.owner_questions where organization_id = org and answer is null),
      'rows', coalesce((select jsonb_agg(app_private.owner_question_json(x::public.owner_questions) order by x.created_at desc, x.id desc)
        from (select * from rows order by created_at desc, id desc limit 25 offset (target_page - 1) * 25) x), '[]'::jsonb)));
end $$;

-- ------------------------------------------------------------------ goals (April to March)
create or replace function public.get_owner_goals(target_metric text, target_year integer) returns jsonb
language plpgsql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  org uuid := app_private.assert_owner_overview_access();
  scope uuid[] := app_private.actor_branch_scope(org);
  starts date;
begin
  if target_metric is null or target_metric not in ('BOOKINGS', 'DELIVERIES', 'VALUE') or target_year is null or target_year not between 2020 and 2100 then
    raise exception using errcode = '22023', message = 'INVALID_GOAL';
  end if;
  starts := make_date(target_year, 4, 1);
  return (
    with done as materialized (
      select b.branch_id, date_trunc('month', b.created_at)::date as month, case target_metric when 'VALUE' then sum(coalesce(b.total_value, b.booking_amount)) else count(*) end as actual
      from public.bookings b where target_metric <> 'DELIVERIES' and b.organization_id = org and b.branch_id = any(scope) and b.deleted_at is null and b.status <> 'CANCELLED'
        and b.created_at >= starts and b.created_at < starts + interval '1 year' group by 1, 2
      union all
      select d.branch_id, date_trunc('month', d.delivered_at)::date, count(*) from public.delivery_cases d join public.bookings b on b.id = d.booking_id and b.deleted_at is null
      where target_metric = 'DELIVERIES' and d.organization_id = org and d.branch_id = any(scope) and d.deleted_at is null and d.status = 'DELIVERED'
        and d.delivered_at >= starts and d.delivered_at < starts + interval '1 year' group by 1, 2)
    select jsonb_build_object('metric', target_metric, 'year', target_year, 'today', current_date, 'branches', coalesce(jsonb_agg(jsonb_build_object('branch_id', b.id, 'name', b.name,
        'months', (select jsonb_agg(jsonb_build_object('month', m::date, 'goal', (select g.goal from public.owner_goals g where g.organization_id = org and g.metric = target_metric and g.branch_id = b.id and g.month = m::date),
          'actual', coalesce((select sum(x.actual) from done x where x.branch_id = b.id and x.month = m::date), 0)) order by m) from generate_series(starts, starts + interval '11 months', interval '1 month') m)) order by b.name), '[]'::jsonb))
    from public.branches b where b.organization_id = org and b.id = any(scope) and b.deleted_at is null
  );
end $$;
create or replace function public.save_owner_goals(target_metric text, target_year integer, target_branch_id uuid, target_months numeric[]) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare org uuid := app_private.assert_business_owner();
begin
  if target_metric is null or target_metric not in ('BOOKINGS', 'DELIVERIES', 'VALUE') or target_year is null or target_year not between 2020 and 2100
    or cardinality(target_months) is distinct from 12 or exists (select 1 from unnest(target_months) v where v is not null and v not between 0 and 100000000000) then
    raise exception using errcode = '22023', message = 'INVALID_GOAL';
  end if;
  if not exists (select 1 from public.branches where id = target_branch_id and organization_id = org and deleted_at is null) then
    raise exception using errcode = '42501', message = 'SHOWROOM_OUT_OF_SCOPE';
  end if;
  delete from public.owner_goals where organization_id = org and metric = target_metric and branch_id = target_branch_id
    and month >= make_date(target_year, 4, 1) and month < make_date(target_year + 1, 4, 1);
  insert into public.owner_goals (organization_id, branch_id, metric, month, goal, updated_by)
  select org, target_branch_id, target_metric, (make_date(target_year, 4, 1) + (n - 1) * interval '1 month')::date, v, auth.uid()
  from unnest(target_months) with ordinality x(v, n) where v is not null;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (org, auth.uid(), 'owner.goal_saved', 'branch', target_branch_id::text, target_branch_id, jsonb_build_object('metric', target_metric, 'year', target_year, 'months', to_jsonb(target_months)));
  return public.get_owner_goals(target_metric, target_year);
end $$;

-- ------------------------------------------------------------------ alerts
create or replace function public.get_owner_alert_settings() returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.assert_business_owner();
begin
  return coalesce((select to_jsonb(s) - 'user_id' - 'organization_id' - 'updated_at' from public.owner_alert_settings s where s.organization_id = org and s.user_id = auth.uid()),
    '{"stock_days":90,"bookings_drop":20,"review_stars":2,"low_credits":true,"alert_email":false,"daily_hour":null,"version":0}'::jsonb);
end $$;
create or replace function public.save_owner_alert_settings(target_settings jsonb, target_expected_version bigint) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare org uuid := app_private.assert_business_owner();
begin
  perform pg_advisory_xact_lock(hashtextextended('owner_alerts:' || auth.uid(), 0));
  if coalesce((select version from public.owner_alert_settings where organization_id = org and user_id = auth.uid()), 0) is distinct from target_expected_version then
    raise exception using errcode = 'PT409', message = 'ALERT_SETTINGS_VERSION_CONFLICT';
  end if;
  insert into public.owner_alert_settings as s (user_id, organization_id, stock_days, bookings_drop, review_stars, low_credits, alert_email, daily_hour)
  values (auth.uid(), org, (target_settings ->> 'stock_days')::integer, (target_settings ->> 'bookings_drop')::integer, (target_settings ->> 'review_stars')::integer,
    coalesce((target_settings ->> 'low_credits')::boolean, false), coalesce((target_settings ->> 'alert_email')::boolean, false), (target_settings ->> 'daily_hour')::integer)
  on conflict (organization_id, user_id) do update set stock_days = excluded.stock_days, bookings_drop = excluded.bookings_drop, review_stars = excluded.review_stars, low_credits = excluded.low_credits,
    alert_email = excluded.alert_email, daily_hour = excluded.daily_hour, version = s.version + 1, updated_at = now();
  return public.get_owner_alert_settings();
end $$;

create or replace function app_private.short_money(amount numeric) returns text
language sql immutable set search_path to '' as $$
  select '₹' || case when amount >= 10000000 then round(amount / 10000000, 2) || ' Cr' when amount >= 100000 then round(amount / 100000, 1) || ' L' else trim(to_char(coalesce(amount, 0), 'FM99,99,990')) end
$$;

-- One day of the dealership, ready to draw.
create or replace function app_private.owner_daily_payload(org uuid, target_day date) returns jsonb
language plpgsql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  branches uuid[] := (select coalesce(array_agg(id), '{}') from public.branches where organization_id = org and deleted_at is null);
begin
  return (
    with days as (select d::date as day from generate_series(target_day - 6, target_day, interval '1 day') d),
    sold as materialized (select b.branch_id, b.created_at::date as day, coalesce(b.total_value, b.booking_amount) as value from public.bookings b
      where b.organization_id = org and b.deleted_at is null and b.status <> 'CANCELLED' and b.created_at >= target_day - 7 and b.created_at < target_day + 1),
    given as materialized (select d.branch_id, d.delivered_at::date as day from public.delivery_cases d where d.organization_id = org and d.deleted_at is null and d.status = 'DELIVERED' and d.delivered_at >= target_day - 7 and d.delivered_at < target_day + 1),
    came as materialized (select l.created_at::date as day from public.leads l where l.organization_id = org and l.deleted_at is null and l.created_at >= target_day - 1 and l.created_at < target_day + 1),
    drives as materialized (select t.scheduled_at::date as day from public.test_drive_appointments t where t.organization_id = org and t.status = 'COMPLETED' and t.scheduled_at >= target_day - 1 and t.scheduled_at < target_day + 1),
    paid as materialized (select p.received_at::date as day, p.amount from public.booking_payments p where p.organization_id = org and p.deleted_at is null and p.received_at >= target_day - 1 and p.received_at < target_day + 1)
    select jsonb_build_object('day', target_day,
      'tiles', jsonb_build_array(
        jsonb_build_object('label', 'New leads', 'value', (select count(*) from came where day = target_day)::text, 'before', (select count(*) from came where day = target_day - 1)::text),
        jsonb_build_object('label', 'Test drives', 'value', (select count(*) from drives where day = target_day)::text, 'before', (select count(*) from drives where day = target_day - 1)::text),
        jsonb_build_object('label', 'Bookings', 'value', (select count(*) from sold where day = target_day)::text, 'before', (select count(*) from sold where day = target_day - 1)::text),
        jsonb_build_object('label', 'Booking value', 'value', app_private.short_money((select coalesce(sum(value), 0) from sold where day = target_day)), 'before', app_private.short_money((select coalesce(sum(value), 0) from sold where day = target_day - 1))),
        jsonb_build_object('label', 'Cars delivered', 'value', (select count(*) from given where day = target_day)::text, 'before', (select count(*) from given where day = target_day - 1)::text),
        jsonb_build_object('label', 'Money received', 'value', app_private.short_money((select coalesce(sum(amount), 0) from paid where day = target_day)), 'before', app_private.short_money((select coalesce(sum(amount), 0) from paid where day = target_day - 1)))),
      'week', (select jsonb_agg(jsonb_build_object('name', to_char(day, 'Dy'), 'bookings', (select count(*) from sold s where s.day = d.day), 'deliveries', (select count(*) from given g where g.day = d.day)) order by day) from days d),
      'showrooms', (select coalesce(jsonb_agg(jsonb_build_object('name', b.name, 'bookings', (select count(*) from sold s where s.branch_id = b.id and s.day > target_day - 7)) order by (select count(*) from sold s where s.branch_id = b.id and s.day > target_day - 7) desc, b.name), '[]'::jsonb)
        from public.branches b where b.id = any(branches) and b.active),
      'waiting', (select coalesce(jsonb_agg(jsonb_build_object('label', label, 'count', n)) filter (where n > 0), '[]'::jsonb) from (values
        ('Complaints past the deadline', (select count(*) from public.customer_care_cases k where k.organization_id = org and k.deleted_at is null and k.case_type = 'COMPLAINT' and k.resolved_at is null and k.closed_at is null and k.sla_due_at < now())),
        ('Follow-ups overdue', (select count(*) from public.followups f where f.organization_id = org and f.status = 'OPEN' and f.due_at < now())),
        ('Requests waiting for approval', (select count(*) from public.approvals a where a.organization_id = org and a.status = 'PENDING')),
        ('Cars in stock over 90 days', (select count(*) from app_private.owner_stock_rows(org, branches) s where s.received_at < now() - interval '90 days'))) w(label, n))
    )
  );
end $$;

create or replace function app_private.owner_email_html(org_name text, kicker text, person text, line text, body text, link text, link_text text, foot text) returns text
language sql immutable set search_path to '' as $$
  select '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>'
    || '<body style="margin:0;padding:0;background:#f1f5f9;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif">'
    || '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9"><tr><td align="center" style="padding:24px 12px">'
    || '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%">'
    || '<tr><td style="background:#1d4ed8;border-radius:14px 14px 0 0;padding:20px 24px;color:#ffffff"><div style="font-size:12px;letter-spacing:.06em;text-transform:uppercase;opacity:.85">' || app_private.html_escape(kicker) || '</div>'
    || '<div style="font-size:20px;font-weight:700;margin-top:6px">' || app_private.html_escape(org_name) || '</div></td></tr>'
    || '<tr><td style="background:#ffffff;padding:20px 18px;border:1px solid #e2e8f0;border-top:0;border-radius:0 0 14px 14px">'
    || '<div style="margin:0 6px 14px;font-size:15px;color:#0f172a">Hi ' || app_private.html_escape(coalesce(nullif(split_part(person, ' ', 1), ''), 'there')) || ', ' || app_private.html_escape(line) || '</div>'
    || body || '<div style="margin:22px 6px 4px"><a href="' || app_private.html_escape(link) || '" style="display:inline-block;background:#1d4ed8;color:#ffffff;'
    || 'text-decoration:none;font-weight:600;font-size:14px;padding:11px 20px;border-radius:8px">' || app_private.html_escape(link_text) || '</a></div></td></tr>'
    || '<tr><td style="padding:14px 6px;font-size:11px;color:#94a3b8;text-align:center">' || app_private.html_escape(foot) || '</td></tr>'
    || '</table></td></tr></table></body></html>'
$$;
-- The pictures are plain table cells, so every mail app shows them without asking to load images.
create or replace function app_private.render_owner_daily(payload jsonb, org_name text, person text, app_base_url text) returns jsonb
language plpgsql immutable set search_path to '' as $$
declare
  day_text text := to_char((payload ->> 'day')::date, 'Dy, FMDD Mon YYYY');
  high numeric := greatest((select max(greatest((w ->> 'bookings')::numeric, (w ->> 'deliveries')::numeric)) from jsonb_array_elements(payload -> 'week') w), 1);
  best numeric := greatest((select max((s ->> 'bookings')::numeric) from jsonb_array_elements(payload -> 'showrooms') s), 1);
  tiles text; week text; rooms text; waits text;
begin
  select string_agg(case when n % 3 = 1 then '<tr>' else '' end || '<td width="33%" style="padding:6px;vertical-align:top"><div style="border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px">'
    || '<div style="font-size:12px;color:#64748b">' || (t ->> 'label') || '</div><div style="font-size:22px;line-height:28px;font-weight:700;color:#0f172a;margin-top:4px">' || (t ->> 'value') || '</div>'
    || '<div style="font-size:11px;color:#94a3b8;margin-top:2px">day before: ' || (t ->> 'before') || '</div></div></td>' || case when n % 3 = 0 then '</tr>' else '' end, '' order by n)
  into tiles from jsonb_array_elements(payload -> 'tiles') with ordinality x(t, n);
  select string_agg('<td align="center" style="vertical-align:bottom;padding:0 4px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>'
    || (select string_agg('<td align="center" style="vertical-align:bottom;padding:0 1px"><div style="font-size:11px;font-weight:700;color:#0f172a">' || v || '</div><div style="width:16px;height:'
      || greatest(round(90 * v / high), 2) || 'px;background:' || c || ';border-radius:3px 3px 0 0;font-size:0;line-height:0">&nbsp;</div></td>', '' order by o)
      from (values (1, (w ->> 'bookings')::numeric, '#2563eb'), (2, (w ->> 'deliveries')::numeric, '#10b981')) b(o, v, c))
    || '</tr></table><div style="font-size:11px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:4px">' || (w ->> 'name') || '</div></td>', '' order by n)
  into week from jsonb_array_elements(payload -> 'week') with ordinality x(w, n);
  select string_agg('<tr><td width="40%" style="padding:5px 8px 5px 0;font-size:13px;color:#334155">' || app_private.html_escape(s ->> 'name') || '</td><td style="padding:5px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td width="'
    || greatest(round(85 * (s ->> 'bookings')::numeric / best), 1) || '%" style="background:#2563eb;height:14px;border-radius:3px;font-size:0;line-height:0">&nbsp;</td><td style="padding-left:6px;font-size:12px;font-weight:700;color:#0f172a">'
    || (s ->> 'bookings') || '</td></tr></table></td></tr>', '' order by n)
  into rooms from jsonb_array_elements(payload -> 'showrooms') with ordinality x(s, n);
  select string_agg('<tr><td style="padding:8px 12px;border-top:1px solid #fde68a;font-size:14px;color:#78350f">' || (w ->> 'label') || '</td><td align="right" style="padding:8px 12px;border-top:1px solid #fde68a;font-size:14px;font-weight:700;color:#78350f">'
    || (w ->> 'count') || '</td></tr>', '' order by n) into waits from jsonb_array_elements(payload -> 'waiting') with ordinality x(w, n);
  return jsonb_build_object('subject', left(org_name || ' · ' || day_text, 200), 'html', app_private.owner_email_html(org_name, 'Your day · ' || day_text, person, 'here is the dealership in pictures.',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">' || tiles || '</table>'
    || '<div style="margin:20px 6px 8px;font-size:15px;font-weight:700;color:#0f172a">Last 7 days</div><div style="margin:0 6px 8px;font-size:12px;color:#64748b"><span style="color:#2563eb">&#9632;</span> Bookings &nbsp; <span style="color:#10b981">&#9632;</span> Cars delivered</div>'
    || '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' || week || '</tr></table>'
    || case when rooms is null then '' else '<div style="margin:22px 6px 6px;font-size:15px;font-weight:700;color:#0f172a">Bookings by showroom, last 7 days</div><div style="margin:0 6px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">' || rooms || '</table></div>' end
    || case when waits is null then '' else '<div style="margin:22px 6px 0"><div style="font-size:15px;font-weight:700;color:#0f172a;margin-bottom:8px">Waiting now</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fffbeb;border:1px solid #fde68a;border-radius:10px">' || waits || '</table></div>' end,
    rtrim(coalesce(nullif(app_base_url, ''), 'https://dealercrm.in'), '/') || '/business-owner/dashboard', 'Open the dashboard', 'Sent by Go Digital Marketing CRM. Switch this email off in My Alerts.'));
end $$;
create or replace function public.get_owner_daily_preview() returns jsonb
language plpgsql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare org uuid := app_private.assert_business_owner();
begin
  return app_private.render_owner_daily(app_private.owner_daily_payload(org, current_date), (select name from public.organizations where id = org), (select full_name from public.profiles where id = auth.uid()), '');
end $$;

-- Every 15 minutes. Reviews and Credits at any hour; stock and falling bookings once in the morning.
create or replace function public.run_owner_alerts(target_now timestamptz default now()) returns jsonb
language plpgsql security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  today date := target_now::date;
  morning boolean := extract(hour from target_now) between 9 and 20;
  told integer; mailed integer; daily integer;
begin
  if auth.role() is distinct from 'service_role' then raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED'; end if;
  perform pg_advisory_xact_lock(hashtextextended('run_owner_alerts', 0));
  with owners as materialized (
    select distinct on (a.organization_id, p.id) a.organization_id as org, p.id as user_id, p.email, coalesce(s.stock_days, case when s.user_id is null then 90 end) as stock_days,
      coalesce(s.bookings_drop, case when s.user_id is null then 20 end) as bookings_drop, coalesce(s.review_stars, case when s.user_id is null then 2 end) as review_stars,
      coalesce(s.low_credits, true) as low_credits, coalesce(s.alert_email, false) as alert_email
    from public.user_role_assignments a join public.roles r on r.id = a.role_id and r.role_key = 'business_owner'
    join public.organizations o on o.id = a.organization_id and o.deleted_at is null and o.status::text = 'ACTIVE'
    join public.profiles p on p.id = a.user_id and p.active and p.deleted_at is null
    left join public.owner_alert_settings s on s.organization_id = a.organization_id and s.user_id = p.id where a.active
  ), weeks as materialized (
    select b.organization_id as org, b.branch_id, count(*) filter (where b.created_at >= today - 7) as now_n, count(*) filter (where b.created_at < today - 7) as before_n
    from public.bookings b where morning and b.deleted_at is null and b.status <> 'CANCELLED' and b.created_at >= today - 14 and b.created_at < today group by 1, 2
  ), news as (
    select w.org, w.user_id, 'owner.alert_review' as event, 'A ' || f.rating || '-star review' || coalesce(' at ' || b.name, '') as title,
      coalesce(nullif(left(btrim(f.comments), 300), ''), 'The customer wrote nothing. Open Customers to see who it was.') as body, 'owner_alert_review' as kind, f.id as ref, 'owner-review:' || f.id as key
    from owners w join public.feedback_requests f on f.organization_id = w.org and f.rating <= w.review_stars and f.submitted_at > target_now - interval '1 day' and f.submitted_at <= target_now
    left join public.branches b on b.id = f.branch_id
    union all
    select w.org, w.user_id, 'owner.alert_credits', i.title, i.detail, 'owner_alert_credits', i.id, 'owner-credits:' || i.id || ':' || i.severity
    from owners w join public.admin_incidents i on i.organization_id = w.org and i.kind = 'CREDITS' and i.closed_at is null and i.opened_at is not null where w.low_credits
    union all
    select w.org, w.user_id, 'owner.alert_stock', case when n.cars = 1 then '1 car has' else n.cars || ' cars have' end || ' passed ' || w.stock_days || ' days in stock', n.names, 'owner_alert_stock', w.org, 'owner-stock:' || today
    from owners w cross join lateral (select count(*) as cars, left(string_agg(distinct coalesce(m.name, 'Car') || coalesce(' (' || b.name || ')', ''), ', '), 300) as names from public.stock_units s
      left join public.branches b on b.id = s.branch_id left join public.vehicle_variants v on v.id = s.variant_id left join public.vehicle_models m on m.id = v.model_id
      where s.organization_id = w.org and s.deleted_at is null and s.status = 'AVAILABLE' and coalesce(s.received_at, s.created_at)::date = today - w.stock_days - 1) n
    where morning and w.stock_days is not null and n.cars > 0
    union all
    select w.org, w.user_id, 'owner.alert_bookings', 'Bookings are down ' || round(100.0 * (k.before_n - k.now_n) / k.before_n) || '% at ' || b.name,
      k.now_n || ' in the last 7 days, ' || k.before_n || ' in the 7 days before.', 'owner_alert_bookings', k.branch_id, 'owner-drop:' || k.branch_id || ':' || to_char(today, 'IYYY-IW')
    from owners w join weeks k on k.org = w.org join public.branches b on b.id = k.branch_id
    where w.bookings_drop is not null and k.before_n >= 5 and 100.0 * (k.before_n - k.now_n) / k.before_n >= w.bookings_drop
  ), sent as (
    insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
    select org, user_id, event, left(title, 160), body, kind, ref, key from news on conflict (organization_id, user_id, dedupe_key) where dedupe_key is not null do nothing
    returning organization_id, user_id, title, body, dedupe_key
  ), mail as (
    insert into public.owner_emails (organization_id, recipient_id, recipient_email, kind, dedupe_key, payload)
    select s.organization_id, s.user_id, w.email, 'ALERT', 'alert:' || s.user_id || ':' || md5(string_agg(s.dedupe_key, ',' order by s.dedupe_key)), jsonb_agg(jsonb_build_object('title', s.title, 'body', s.body) order by s.title)
    from sent s join owners w on w.org = s.organization_id and w.user_id = s.user_id where w.alert_email and w.email is not null and w.email not ilike '%.invalid'
    group by 1, 2, 3 on conflict (dedupe_key) do nothing returning 1
  ) select (select count(*) from sent), (select count(*) from mail) into told, mailed;

  insert into public.owner_emails (organization_id, recipient_id, recipient_email, kind, dedupe_key, payload)
  select s.organization_id, s.user_id, p.email, 'DAILY', 'daily:' || s.organization_id || ':' || s.user_id || ':' || today,
    app_private.owner_daily_payload(s.organization_id, case when s.daily_hour < 12 then today - 1 else today end)
  from public.owner_alert_settings s join public.profiles p on p.id = s.user_id and p.active and p.deleted_at is null and p.email is not null and p.email not ilike '%.invalid'
  join public.organizations o on o.id = s.organization_id and o.deleted_at is null and o.status::text = 'ACTIVE'
  where s.daily_hour is not null and extract(hour from target_now) >= s.daily_hour
    and exists (select 1 from public.user_role_assignments a join public.roles r on r.id = a.role_id where a.organization_id = s.organization_id and a.user_id = s.user_id and a.active and r.role_key = 'business_owner')
    and not exists (select 1 from public.owner_emails e where e.dedupe_key = 'daily:' || s.organization_id || ':' || s.user_id || ':' || today)
  on conflict (dedupe_key) do nothing;
  get diagnostics daily = row_count;
  return jsonb_build_object('alerts', told, 'alert_emails', mailed, 'daily_emails', daily);
end $$;

create or replace function public.claim_owner_emails(target_batch_size integer, target_app_base_url text) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  claimed jsonb := '[]'::jsonb;
  mail public.owner_emails%rowtype;
  org_name text; person text; cards text;
begin
  if auth.role() is distinct from 'service_role' then raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED'; end if;
  update public.owner_emails set status = case when attempts >= 3 then 'FAILED' else 'QUEUED' end, error_code = 'SEND_TIMED_OUT' where status = 'SENDING' and next_attempt_at < now() - interval '15 minutes';
  for mail in update public.owner_emails set status = 'SENDING', attempts = attempts + 1, next_attempt_at = now()
    where id in (select id from public.owner_emails where status = 'QUEUED' and next_attempt_at <= now() order by next_attempt_at limit greatest(1, least(coalesce(target_batch_size, 20), 50)) for update skip locked) returning *
  loop
    select name into org_name from public.organizations where id = mail.organization_id;
    select full_name into person from public.profiles where id = mail.recipient_id;
    if mail.kind = 'DAILY' then
      claimed := claimed || (jsonb_build_object('id', mail.id, 'recipient', mail.recipient_email) || app_private.render_owner_daily(mail.payload, org_name, person, target_app_base_url));
    else
      select string_agg('<div style="border:1px solid #fde68a;background:#fffbeb;border-radius:10px;padding:12px 14px;margin:0 6px 10px"><div style="font-size:15px;font-weight:700;color:#0f172a">' || app_private.html_escape(i ->> 'title')
        || '</div><div style="font-size:14px;color:#334155;margin-top:4px">' || app_private.html_escape(i ->> 'body') || '</div></div>', '' order by n) into cards from jsonb_array_elements(mail.payload) with ordinality x(i, n);
      claimed := claimed || jsonb_build_object('id', mail.id, 'recipient', mail.recipient_email,
        'subject', left(org_name || ': ' || case when jsonb_array_length(mail.payload) = 1 then mail.payload -> 0 ->> 'title' else jsonb_array_length(mail.payload) || ' things to look at' end, 200),
        'html', app_private.owner_email_html(org_name, 'Owner alert', person, 'this needs a look.', cards, rtrim(coalesce(nullif(target_app_base_url, ''), 'https://dealercrm.in'), '/') || '/business-owner/dashboard', 'Open the CRM',
          'Sent by Go Digital Marketing CRM. Choose what you are told in My Alerts.'));
    end if;
  end loop;
  return claimed;
end $$;
create or replace function public.complete_owner_email(target_email_id uuid, target_message_id text default null, target_error text default null, target_retryable boolean default false) returns void
language plpgsql security definer set search_path to '' as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED'; end if;
  update public.owner_emails set status = case when target_error is null then 'SENT' when target_retryable and attempts < 3 then 'QUEUED' else 'FAILED' end,
    provider_message_id = coalesce(target_message_id, provider_message_id), error_code = left(target_error, 80),
    next_attempt_at = now() + case when target_error is not null then attempts * interval '10 minutes' else interval '0' end, sent_at = case when target_error is null then now() end
  where id = target_email_id and status = 'SENDING';
end $$;

do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('get_owner_limits', 'save_owner_limits', 'get_owner_answerers', 'ask_owner_question', 'answer_owner_question',
    'get_owner_question', 'get_owner_questions', 'get_owner_goals', 'save_owner_goals', 'get_owner_alert_settings', 'save_owner_alert_settings', 'get_owner_daily_preview') loop
    execute format('revoke all on function %s from public, anon', f); execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('run_owner_alerts', 'claim_owner_emails', 'complete_owner_email') loop
    execute format('revoke all on function %s from public, anon, authenticated', f); execute format('grant execute on function %s to service_role', f);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'app_private'::regnamespace and p.proname in ('assert_business_owner', 'needs_owner_for_discount', 'needs_owner_for_cancel', 'booking_cancel_approver', 'request_approver',
    'request_approver_label', 'patch_function', 'owner_answerers', 'owner_question_json', 'short_money', 'owner_daily_payload', 'owner_email_html', 'render_owner_daily') loop
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;
