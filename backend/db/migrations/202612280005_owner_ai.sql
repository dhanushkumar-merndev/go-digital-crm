-- Business Owner AI: a written summary (2 Credits) and Ask AI (1 Credit). The database works out every
-- figure and writes it as a plain line; the AI only puts them into words, and never sees a customer.

create table public.owner_ai_answers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  user_id uuid not null references public.profiles (id),
  kind text not null check (kind in ('SUMMARY', 'QUESTION')),
  question text check (char_length(question) <= 300),
  answer jsonb not null,
  period_from date not null,
  period_to date not null,
  branch_id uuid references public.branches (id),
  created_at timestamptz not null default now()
);
create index owner_ai_answers_list_idx on public.owner_ai_answers (organization_id, kind, created_at desc, id desc);
alter table public.owner_ai_answers enable row level security;
revoke all on public.owner_ai_answers from anon, authenticated;
grant all on public.owner_ai_answers to service_role;

select app_private.patch_function('app_private.ai_feature_group(text)'::regprocedure,
  'when ''business_summary'' then ''BUSINESS_SUMMARY''', 'when ''business_summary'' then ''BUSINESS_SUMMARY''
    when ''owner_question'' then ''BUSINESS_SUMMARY''');

-- "12 (was 9, up 33%)"
create or replace function app_private.fact_change(now_value numeric, before_value numeric, as_money boolean default false) returns text
language sql immutable set search_path to '' as $$
  select case when as_money then app_private.short_money(coalesce(now_value, 0)) else coalesce(now_value, 0)::text end
    || case when coalesce(before_value, 0) = 0 then '' else ' (was ' || case when as_money then app_private.short_money(before_value) else before_value::text end
      || case when coalesce(now_value, 0) = before_value then ', the same)' else ', ' || case when coalesce(now_value, 0) > before_value then 'up ' else 'down ' end
        || round(100 * abs(coalesce(now_value, 0) - before_value) / before_value) || '%)' end end
$$;

create or replace function app_private.owner_ai_facts(target_from date, target_to date, target_branch_id uuid) returns text
language plpgsql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  o jsonb := public.get_owner_overview(target_from, target_to, target_branch_id);
  s jsonb := public.get_owner_sales(target_from, target_to, target_branch_id);
  a jsonb := public.get_owner_attention(target_branch_id);
  m jsonb := public.get_owner_money(target_from, target_to, target_branch_id);
  k jsonb := public.get_owner_stock(target_branch_id);
  p jsonb := public.get_owner_operations(target_from, target_to, target_branch_id);
  d jsonb := public.get_owner_deliveries(target_from, target_to, target_branch_id);
  x jsonb := public.get_owner_addons(target_from, target_to, target_branch_id);
  c jsonb := public.get_owner_customers(target_from, target_to, target_branch_id);
  g jsonb := public.get_owner_marketing(target_from, target_to, target_branch_id);
  n jsonb := o -> 'totals' -> 'current';
  b jsonb := o -> 'totals' -> 'previous';
begin
  return concat_ws(E'\n',
    '[sales-overview] Period ' || to_char(target_from, 'FMDD Mon YYYY') || ' to ' || to_char(target_to, 'FMDD Mon YYYY') || ', "was" = ' || to_char((o #>> '{periods,previous,from}')::date, 'FMDD Mon YYYY') || ' to ' || to_char((o #>> '{periods,previous,to}')::date, 'FMDD Mon YYYY')
      || coalesce('. Only the showroom ' || (select name from public.branches where id = target_branch_id), '. All showrooms'),
    '[sales-overview] New leads ' || app_private.fact_change((n ->> 'leads')::numeric, (b ->> 'leads')::numeric) || '; test drives ' || app_private.fact_change((n ->> 'test_drives')::numeric, (b ->> 'test_drives')::numeric)
      || '; bookings ' || app_private.fact_change((n ->> 'bookings')::numeric, (b ->> 'bookings')::numeric) || '; booking value ' || app_private.fact_change((n ->> 'booking_value')::numeric, (b ->> 'booking_value')::numeric, true),
    '[bookings-delivery] Cars delivered ' || app_private.fact_change((n ->> 'delivered')::numeric, (b ->> 'delivered')::numeric) || '; bookings cancelled ' || app_private.fact_change((n ->> 'cancelled')::numeric, (b ->> 'cancelled')::numeric) || '; leads lost ' || app_private.fact_change((n ->> 'lost')::numeric, (b ->> 'lost')::numeric),
    '[money] Money received ' || app_private.fact_change((n ->> 'collected')::numeric, (b ->> 'collected')::numeric, true),
    case when (o #>> '{month,target_units}')::numeric > 0 then '[showroom-performance] This month''s target ' || (o #>> '{month,target_units}') || ' cars, booked ' || (o #>> '{month,booked}') || ', day ' || (o #>> '{month,day}') || ' of ' || (o #>> '{month,days}') end,
    (select string_agg('[showroom-performance] ' || (r ->> 'branch') || ': leads ' || app_private.fact_change((r #>> '{current,leads}')::numeric, (r #>> '{previous,leads}')::numeric) || ', bookings ' || app_private.fact_change((r #>> '{current,bookings}')::numeric, (r #>> '{previous,bookings}')::numeric), E'\n') from jsonb_array_elements(o -> 'branches') r),
    (select '[sales-overview] By source: ' || string_agg((r ->> 'name') || ' ' || (r ->> 'leads') || ' leads and ' || (r ->> 'bookings') || ' bookings', '; ') from (select r from jsonb_array_elements(s -> 'sources') r limit 8) y),
    (select '[sales-overview] By model: ' || string_agg((r ->> 'name') || ' ' || (r ->> 'leads') || ' leads, ' || (r ->> 'test_drives') || ' test drives, ' || (r ->> 'bookings') || ' bookings', '; ') from (select r from jsonb_array_elements(s -> 'models') r limit 8) y),
    (select string_agg('[showroom-performance] ' || line, E'\n') from (
      select m.model || ' by showroom: ' || string_agg(m.branch || ' ' || m.leads || ' leads, ' || m.booked || ' booked, ' || m.lost || ' lost', '; ' order by m.lost desc, m.branch) as line
      from (select coalesce(nullif(btrim(l.interested_model), ''), 'Model not known') as model, br.name as branch, count(*) as leads, sum(count(*)) over (partition by coalesce(nullif(btrim(l.interested_model), ''), 'Model not known')) as size,
          count(*) filter (where l.lifecycle_status = 'Lost') as lost,
          count(*) filter (where exists (select 1 from public.bookings bk where bk.lead_id = l.id and bk.organization_id = l.organization_id and bk.deleted_at is null and bk.status <> 'CANCELLED')) as booked
        from public.leads l join public.branches br on br.id = l.branch_id
        where l.organization_id = app_private.current_tenant_organization() and l.deleted_at is null and l.created_at::date between target_from and target_to
          and (target_branch_id is null or l.branch_id = target_branch_id) group by 1, 2) m
      group by m.model, m.size order by m.size desc limit 8) y),
    (select '[people] Bookings by consultant: ' || string_agg((r ->> 'name') || ' has ' || (r ->> 'bookings'), '; ') from (select r from jsonb_array_elements(s -> 'consultants') r limit 6) y),
    '[sales-overview] Follow-ups overdue now ' || (a #>> '{followups,count}') || coalesce(', oldest ' || (a #>> '{followups,oldest_days}') || ' days', ''),
    (select '[people] Overdue follow-ups by person: ' || string_agg((r ->> 'name') || ' has ' || (r ->> 'followups'), '; ') from (select r from jsonb_array_elements(s #> '{overdue,people}') r limit 5) y),
    '[approvals] Requests waiting for approval ' || (a #>> '{approvals,count}'),
    '[money] Still to be paid: ' || app_private.short_money((m #>> '{due,open}')::numeric) || ' on ' || (m #>> '{due,open_cars}') || ' booked cars, and ' || app_private.short_money((m #>> '{due,delivered}')::numeric) || ' on ' || (m #>> '{due,delivered_cars}') || ' cars already delivered',
    '[money] Approved loans the bank has not paid: ' || (m #>> '{loans,count}') || ' worth ' || app_private.short_money((m #>> '{loans,amount}')::numeric),
    '[stock] Cars in stock ' || (k ->> 'cars') || ' worth ' || app_private.short_money((k ->> 'value')::numeric) || '; over 60 days ' || (k ->> 'over_60') || '; over 90 days ' || (k ->> 'over_90') || '; booked customers with no car yet ' || (k ->> 'waiting'),
    (select '[stock] By model: ' || string_agg((r ->> 'name') || ' ' || (r ->> 'cars') || ' in stock, ' || (r ->> 'waiting') || ' customers waiting, ' || (r ->> 'old') || ' old', '; ') from (select r from jsonb_array_elements(k -> 'models') r limit 8) y),
    '[bookings-delivery] Customers waiting for delivery ' || (d ->> 'waiting') || ', past the promised date ' || (d ->> 'late'),
    (select '[operations-overview] Open work and how much is late: ' || string_agg(case r ->> 'key' when 'RTO' then 'RTO' else initcap(lower(replace(r ->> 'key', '_', ' '))) end || ' ' || (r ->> 'open') || ' open, ' || (r ->> 'late') || ' late', '; ') from jsonb_array_elements(p -> 'departments') r),
    '[add-on-sales] Of ' || (x #>> '{periods,current,cars}') || ' cars delivered: ' || (x #>> '{periods,current,finance}') || ' took our loan, ' || (x #>> '{periods,current,insurance}') || ' our insurance, ' || (x #>> '{periods,current,accessories}') || ' accessories, ' || (x #>> '{periods,current,exchange}') || ' gave an old car',
    '[customer-happiness] Score after delivery ' || coalesce((c #>> '{periods,current,score}') || ' of 10', 'not known') || '; review stars ' || coalesce((c #>> '{periods,current,rating}') || ' of 5 from ' || (c #>> '{periods,current,reviews}') || ' reviews', 'none')
      || '; complaints not solved ' || (c #>> '{complaints,open}') || ', past the deadline ' || (c #>> '{complaints,late}'),
    (select '[customer-happiness] Complaints are about: ' || string_agg((r ->> 'name') || ' ' || (r ->> 'total'), '; ') from (select r from jsonb_array_elements(c #> '{complaints,categories}') r limit 5) y),
    '[marketing] Spent on ads ' || coalesce(app_private.short_money((g #>> '{periods,current,spend}')::numeric), 'not known') || '; online leads ' || (g #>> '{periods,current,leads}') || ', of which booked ' || (g #>> '{periods,current,bookings}')
      || case when (g #>> '{periods,current,spend}')::numeric > 0 and (g #>> '{periods,current,paid_leads}')::numeric > 0 then '; cost of one lead from paid ads ' || app_private.short_money(round((g #>> '{periods,current,spend}')::numeric / (g #>> '{periods,current,paid_leads}')::numeric)) else '' end);
end $$;

create or replace function public.begin_owner_ai(target_kind text, target_question text, target_from date, target_to date, target_branch_id uuid) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.assert_business_owner();
begin
  if target_kind is null or target_kind not in ('SUMMARY', 'QUESTION') or (target_kind = 'QUESTION' and char_length(btrim(coalesce(target_question, ''))) not between 5 and 300) then
    raise exception using errcode = '22023', message = 'INVALID_OWNER_QUESTION';
  end if;
  if (select count(*) from public.owner_ai_answers where user_id = auth.uid() and created_at > now() - interval '1 hour') >= 30 then
    raise exception using errcode = '54000', message = 'TOO_MANY_AI_REQUESTS';
  end if;
  return jsonb_build_object('organization_id', org, 'facts', app_private.owner_ai_facts(target_from, target_to, target_branch_id));
end $$;
create or replace function public.save_owner_ai_answer(target_organization_id uuid, target_user_id uuid, target_kind text, target_question text, target_answer jsonb, target_from date, target_to date, target_branch_id uuid) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare saved public.owner_ai_answers%rowtype;
begin
  if auth.role() is distinct from 'service_role' then raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED'; end if;
  insert into public.owner_ai_answers (organization_id, user_id, kind, question, answer, period_from, period_to, branch_id)
  values (target_organization_id, target_user_id, target_kind, nullif(btrim(target_question), ''), target_answer, target_from, target_to, target_branch_id) returning * into saved;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (target_organization_id, target_user_id, 'owner.ai_' || lower(target_kind), 'owner_ai_answer', saved.id::text, target_branch_id, jsonb_build_object('from', target_from, 'to', target_to));
  return jsonb_build_object('id', saved.id, 'kind', saved.kind, 'question', saved.question, 'answer', saved.answer, 'from', saved.period_from, 'to', saved.period_to,
    'branch', (select name from public.branches where id = saved.branch_id), 'created_at', saved.created_at);
end $$;
create or replace function public.get_owner_ai_answers(target_kind text, target_page integer default 1) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.assert_business_owner();
begin
  if target_kind is null or target_kind not in ('SUMMARY', 'QUESTION') or target_page is null or target_page < 1 then raise exception using errcode = '22023', message = 'INVALID_PAGE'; end if;
  return jsonb_build_object('total', (select count(*) from public.owner_ai_answers where organization_id = org and kind = target_kind),
    'rows', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'kind', r.kind, 'question', r.question, 'answer', r.answer, 'from', r.period_from, 'to', r.period_to,
        'branch', (select name from public.branches where id = r.branch_id), 'created_at', r.created_at) order by r.created_at desc, r.id desc)
      from (select * from public.owner_ai_answers where organization_id = org and kind = target_kind order by created_at desc, id desc limit 10 offset (target_page - 1) * 10) r), '[]'::jsonb));
end $$;
revoke all on function public.begin_owner_ai(text, text, date, date, uuid), public.get_owner_ai_answers(text, integer) from public, anon;
grant execute on function public.begin_owner_ai(text, text, date, date, uuid), public.get_owner_ai_answers(text, integer) to authenticated, service_role;
revoke all on function public.save_owner_ai_answer(uuid, uuid, text, text, jsonb, date, date, uuid) from public, anon, authenticated;
grant execute on function public.save_owner_ai_answer(uuid, uuid, text, text, jsonb, date, date, uuid) to service_role;
revoke all on function app_private.fact_change(numeric, numeric, boolean), app_private.owner_ai_facts(date, date, uuid) from public;
