-- Recent work history for the Finance desk demo, "Go Digital Demo Motors (Test Only)" only.
-- Run AFTER scripts/sql/seed-demo-finance.sql; scripts/sql/unseed-demo-finance.sql undoes both.
--
-- The old desk left every application, DO and disbursal between April and November, so this
-- month's Dashboard, My Performance and case timelines looked idle. This script:
--   1. moves the work forward: open cases were taken and sent to lenders in the last two weeks
--      (queries, approvals and rejections after that); the latest 70 disbursed cases were paid
--      out over the last six weeks, each keeping its own order of steps;
--   2. writes the case history the desk would have written for those steps (taken, sent to
--      lender, query, query answered, approved, rejected, offer chosen, DO received, disbursed),
--      by the person who holds the case, with the lender and amounts.
-- Before moving a case it saves the old dates in one finance_case_events row (event
-- 'demo_history'); every history row carries metadata "demo_history": true. Run it once; a second
-- run stops with "already seeded".
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/seed-demo-finance-history.sql

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.profiles where email = 'finance-manager@demo.go-digital.invalid') as mgr
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

do $guard$
begin
  if not exists (select 1 from public.finance_case_events e, ctx where e.organization_id = ctx.org and e.event = 'demo_seed') then
    raise exception 'run scripts/sql/seed-demo-finance.sql first';
  end if;
  if exists (select 1 from public.finance_case_events e, ctx where e.organization_id = ctx.org and e.event = 'demo_history') then
    raise exception 'already seeded';
  end if;
end
$guard$;

-- Cases to move: every open case, the rejected ones, and the 70 most recently disbursed.
create temp table moved on commit drop as
with open_cases as (
  select case_row.id, case_row.status,
    (row_number() over (partition by case_row.status order by case_row.created_at, case_row.id))::int as rn
  from public.finance_cases case_row, ctx
  where case_row.organization_id = ctx.org and case_row.deleted_at is null
    and case_row.status in ('DOCUMENTS_PENDING', 'APPLICATION_SUBMITTED', 'UNDER_REVIEW', 'QUERY_RAISED',
                            'APPROVED', 'DO_RECEIVED', 'REJECTED')
), paid as (
  select case_row.id, case_row.status,
    (row_number() over (order by case_row.disbursed_at desc nulls last, case_row.id))::int as rn
  from public.finance_cases case_row, ctx
  where case_row.organization_id = ctx.org and case_row.deleted_at is null and case_row.status = 'DISBURSED'
)
-- t0: when the case went to the lenders. Open cases: within the last two weeks, later stages
-- further back. Disbursed: paid out about every 14 hours going back, sent nine days before that.
select id, status,
  case status
    when 'DOCUMENTS_PENDING' then now() - make_interval(days => rn % 10, hours => rn % 9)
    when 'APPLICATION_SUBMITTED' then now() - make_interval(days => 1 + rn % 12, hours => rn % 7)
    when 'UNDER_REVIEW' then now() - make_interval(days => 2 + rn % 10, hours => rn % 7)
    when 'QUERY_RAISED' then now() - make_interval(days => 3 + rn % 6, hours => rn % 5)
    when 'APPROVED' then now() - make_interval(days => 5 + rn % 6, hours => rn % 5)
    when 'DO_RECEIVED' then now() - make_interval(days => 7 + rn % 5, hours => rn % 5)
    when 'REJECTED' then now() - make_interval(days => 5 + rn % 18, hours => rn % 5)
  end as t0,
  null::timestamptz as paid_at, rn
from open_cases
union all
select id, status, now() - make_interval(hours => rn * 14 + rn % 7 + 9 * 24),
  now() - make_interval(hours => rn * 14 + rn % 7), rn
from paid where rn <= 70;

-- Save the dates this script changes (the seed's own snapshot already covers the rest).
insert into public.finance_case_events (organization_id, finance_case_id, event, actor_id, note, metadata, created_at)
select case_row.organization_id, case_row.id, 'demo_history', ctx.mgr, null,
  jsonb_build_object('demo_history', true, 'claimed_at', case_row.claimed_at, 'disbursed_at', case_row.disbursed_at,
    'do_date', case_row.do_date, 'closed_at', case_row.closed_at,
    'apps', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'submitted_at', a.submitted_at,
        'query_raised_at', a.query_raised_at, 'query_resolved_at', a.query_resolved_at, 'decided_at', a.decided_at))
      from public.finance_applications a where a.finance_case_id = case_row.id), '[]'::jsonb)),
  now() - interval '400 days'
from moved join public.finance_cases case_row on case_row.id = moved.id, ctx;

-- Applications: sent at t0 (a second lender a few hours later), query a day after, answered a day
-- after that, decided three days after sending. Nothing lands in the future.
with ranked as (
  select a.id, moved.t0, moved.status as case_status, a.status,
    -- One in six paid-out cases had a query from the lender that was answered.
    (moved.status = 'DISBURSED' and moved.rn % 6 = 0 and a.status = 'APPROVED') as answered_query,
    (row_number() over (partition by a.finance_case_id order by a.submitted_at, a.id))::int - 1 as nth
  from public.finance_applications a join moved on moved.id = a.finance_case_id
)
update public.finance_applications a set
  submitted_at = ranked.t0 + make_interval(hours => ranked.nth * 3),
  query_text = case when ranked.answered_query then coalesce(a.query_text, 'Latest salary slip and Form 16')
                    else a.query_text end,
  query_raised_at = case when a.query_raised_at is not null or a.status = 'QUERY_RAISED' or ranked.answered_query
                         then least(ranked.t0 + interval '1 day 2 hours', now() - interval '3 hours') end,
  query_resolved_at = case when (a.query_resolved_at is not null or ranked.answered_query) and a.status <> 'QUERY_RAISED'
                           then least(ranked.t0 + interval '2 days', now() - interval '2 hours') end,
  decided_at = case when a.status in ('APPROVED', 'REJECTED', 'WITHDRAWN')
                    then least(ranked.t0 + make_interval(days => 3, hours => ranked.nth * 5), now() - interval '1 hour') end,
  updated_at = now()
from ranked where a.id = ranked.id;

-- Cases: taken two days before sending (Documents pending: at t0), DO two days after approval,
-- disbursed at paid_at.
update public.finance_cases case_row set
  claimed_at = case when case_row.assigned_user_id is null then null
                    when moved.status = 'DOCUMENTS_PENDING' then moved.t0
                    else moved.t0 - interval '2 days' end,
  do_date = case when case_row.do_number is not null then
              least((coalesce(moved.paid_at - interval '2 days', moved.t0 + interval '5 days'))::date, current_date) end,
  disbursed_at = coalesce(moved.paid_at, case_row.disbursed_at),
  closed_at = case when moved.status = 'REJECTED' then moved.t0 + interval '4 days' else case_row.closed_at end,
  last_activity_at = greatest(case_row.last_activity_at, coalesce(moved.paid_at, moved.t0)),
  updated_at = now()
from moved where case_row.id = moved.id;

-- The history, as the desk writes it.
create temp table history on commit drop as
select case_row.organization_id, case_row.id as case_id, 'taken' as event, 'DOCUMENTS_PENDING' as from_status,
  'DOCUMENTS_PENDING' as to_status, case_row.assigned_user_id as actor, null::text as note,
  '{}'::jsonb as metadata, case_row.claimed_at as at
from public.finance_cases case_row join moved on moved.id = case_row.id
where case_row.claimed_at is not null
union all
select a.organization_id, a.finance_case_id, 'application_submitted', 'DOCUMENTS_PENDING', 'APPLICATION_SUBMITTED',
  case_row.assigned_user_id, a.lender_name || coalesce(' · ' || a.application_number, ''),
  jsonb_build_object('application_id', a.id), a.submitted_at
from public.finance_applications a join moved on moved.id = a.finance_case_id
join public.finance_cases case_row on case_row.id = a.finance_case_id
union all
select a.organization_id, a.finance_case_id, 'application_query_raised', 'UNDER_REVIEW', 'QUERY_RAISED',
  case_row.assigned_user_id, a.lender_name || coalesce(': ' || a.query_text, ''),
  jsonb_build_object('application_id', a.id), a.query_raised_at
from public.finance_applications a join moved on moved.id = a.finance_case_id
join public.finance_cases case_row on case_row.id = a.finance_case_id
where a.query_raised_at is not null
union all
select a.organization_id, a.finance_case_id, 'application_under_review', 'QUERY_RAISED', 'UNDER_REVIEW',
  case_row.assigned_user_id, a.lender_name || ': query answered',
  jsonb_build_object('application_id', a.id), a.query_resolved_at
from public.finance_applications a join moved on moved.id = a.finance_case_id
join public.finance_cases case_row on case_row.id = a.finance_case_id
where a.query_resolved_at is not null
union all
select a.organization_id, a.finance_case_id, 'application_' || lower(a.status), 'UNDER_REVIEW', a.status,
  case_row.assigned_user_id,
  a.lender_name || coalesce(': ' || case when a.status = 'REJECTED' then a.rejection_reason
                                          else to_char(a.sanctioned_amount, 'FM99,99,99,999') end, ''),
  jsonb_build_object('application_id', a.id, 'sanctioned_amount', a.sanctioned_amount,
    'interest_rate', a.interest_rate, 'tenure_months', a.tenure_months, 'emi', a.emi),
  a.decided_at
from public.finance_applications a join moved on moved.id = a.finance_case_id
join public.finance_cases case_row on case_row.id = a.finance_case_id
where a.decided_at is not null and a.status in ('APPROVED', 'REJECTED', 'WITHDRAWN')
union all
select a.organization_id, a.finance_case_id, 'offer_chosen', 'APPROVED', 'APPROVED', case_row.assigned_user_id,
  a.lender_name, jsonb_build_object('application_id', a.id), a.decided_at + interval '1 hour'
from public.finance_cases case_row join moved on moved.id = case_row.id
join public.finance_applications a on a.id = case_row.chosen_application_id
where a.decided_at is not null
union all
select case_row.organization_id, case_row.id, 'do_received', 'APPROVED', 'DO_RECEIVED', case_row.assigned_user_id,
  'DO ' || case_row.do_number || coalesce(' for ' || to_char(case_row.do_amount, 'FM99,99,99,999'), ''),
  jsonb_build_object('do_number', case_row.do_number, 'do_amount', case_row.do_amount, 'do_date', case_row.do_date),
  case_row.do_date + interval '11 hours'
from public.finance_cases case_row join moved on moved.id = case_row.id
where case_row.do_number is not null and case_row.do_date is not null
union all
select case_row.organization_id, case_row.id, 'disbursed', 'DO_RECEIVED', 'DISBURSED', case_row.assigned_user_id,
  to_char(coalesce(case_row.disbursed_amount, case_row.loan_amount), 'FM99,99,99,999')
    || coalesce(' · UTR ' || case_row.disbursement_utr, ''),
  jsonb_build_object('amount', coalesce(case_row.disbursed_amount, case_row.loan_amount)), moved.paid_at
from public.finance_cases case_row join moved on moved.id = case_row.id
where moved.paid_at is not null;

insert into history
select case_row.organization_id, case_row.id, 'rejected', 'UNDER_REVIEW', 'REJECTED', case_row.assigned_user_id,
  case_row.close_reason, '{}'::jsonb, case_row.closed_at
from public.finance_cases case_row join moved on moved.id = case_row.id
where moved.status = 'REJECTED';

insert into public.finance_case_events (organization_id, finance_case_id, event, from_status, to_status, actor_id,
  note, metadata, created_at)
select history.organization_id, history.case_id, history.event, history.from_status, history.to_status,
  coalesce(history.actor, ctx.mgr), history.note, history.metadata || '{"demo_history": true}'::jsonb,
  least(history.at, now() - interval '5 minutes')
from history, ctx
where history.at is not null;

select event, count(*) filter (where created_at > now() - interval '30 days') as last_30_days, count(*) as total
from public.finance_case_events e, ctx
where e.organization_id = ctx.org and e.metadata ? 'demo_history' and e.event <> 'demo_history'
group by event order by total desc;

commit;
