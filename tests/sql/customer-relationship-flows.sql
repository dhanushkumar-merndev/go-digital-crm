-- Customer Relationship desk end-to-end flows against the local database, as the real demo users,
-- inside one transaction that is rolled back (nothing is kept). Needs the demo organization
-- "Go Digital Demo Motors (Test Only)".
--
--   npm run test:care:sql
--
-- Each check prints "ok <what>"; the first failure stops the run with "FAILED: <what>".

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;

create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
  return 'ok  ' || label;
end;
$$;
create function pg_temp.expect_error(statement text, message text, label text) returns text language plpgsql as $$
begin
  begin
    execute statement;
  exception when others then
    if sqlerrm = message then return 'ok  ' || label; end if;
    raise exception 'FAILED: % (got %)', label, sqlerrm;
  end;
  raise exception 'FAILED: % (no error)', label;
end;
$$;
create function pg_temp.act_as(user_id uuid, session_id uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', session_id)::text, true);
$$;
create function pg_temp.cv(call_id uuid) returns bigint language sql as $$
  select version from public.care_calls where id = call_id;
$$;
create function pg_temp.kv(case_id uuid) returns bigint language sql as $$
  select version from public.customer_care_cases where id = case_id;
$$;
create function pg_temp.call_row(call_id uuid) returns setof public.care_calls language sql as $$
  select * from public.care_calls where id = call_id;
$$;
create function pg_temp.case_row(case_id uuid) returns setof public.customer_care_cases language sql as $$
  select * from public.customer_care_cases where id = case_id;
$$;
-- Every active question of a call answered the happy way.
create function pg_temp.happy(call_id uuid) returns jsonb language sql as $$
  select coalesce(jsonb_object_agg(q.code, case q.answer_type
      when 'YES_NO' then to_jsonb(case q.unhappy_answer when 'YES' then 'NO' else 'YES' end)
      when 'RATING' then to_jsonb(5) else to_jsonb('All good'::text) end), '{}'::jsonb)
  from public.care_call_questions q join public.care_calls c
    on c.call_type = q.call_type and c.organization_id = q.organization_id
  where c.id = call_id and q.active;
$$;

create temp table ctx as
select organization_row.id as org,
  (select id from public.profiles where email = 'customer-relationship-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'customer-relationship-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'finance-manager@demo.go-digital.invalid') as fin,
  (select id from public.profiles where email = 'showroom-manager@demo.go-digital.invalid') as sm,
  (select id from public.profiles where email = 'delivery-manager@demo.go-digital.invalid') as dlv,
  (select id from public.profiles where email = 'customer-relationship-manager@sapphire.demo.go-digital.invalid') as other
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx where org is not null and mgr is not null and exe is not null
  and fin is not null and sm is not null and dlv is not null and other is not null) = 1,
  'demo organization and people exist');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-0000000c0001'::uuid, mgr, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-0000000c0002'::uuid, exe, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-0000000c0003'::uuid, fin, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-0000000c0004'::uuid, sm, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-0000000c0005'::uuid, dlv, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-0000000c0006'::uuid, other, now(), now(), 'aal2'::auth.aal_level from ctx;
select mgr as mgr, exe as exe, fin as fin, sm as sm, dlv as dlv, other as other, org as org from ctx \gset

-- ------------------------------------------------------------------ grants
select pg_temp.expect(bool_and(has_function_privilege('authenticated', p.oid, 'execute')),
  'the app can call every Customer Relationship function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname in ('get_care_call_page', 'get_care_call_detail', 'get_care_case_page',
  'get_care_case_detail', 'get_care_assignees', 'get_customer_relationship_dashboard',
  'get_customer_relationship_feedback_page', 'get_customer_relationship_settings', 'get_customer_care_overview',
  'get_department_care_cases', 'get_customer_relationship_performance', 'update_care_call_work', 'assign_care_calls',
  'record_care_call', 'send_care_feedback_link', 'open_care_case', 'update_care_case_work', 'assign_care_cases',
  'send_care_case_to_department', 'reply_care_case_department', 'resolve_care_case', 'close_care_case',
  'save_customer_relationship_settings');
select pg_temp.expect(not bool_or(has_function_privilege('anon', p.oid, 'execute')),
  'signed-out callers cannot call any Customer Relationship function')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and (p.proname like '%care%' or p.proname like '%customer_relationship%');
select pg_temp.expect(not has_function_privilege('authenticated', 'public.run_customer_relationship_calls()', 'execute')
  and not has_function_privilege('authenticated', 'public.run_customer_care_deadlines()', 'execute')
  and has_function_privilege('service_role', 'public.run_customer_relationship_calls()', 'execute'),
  'only the worker runs the call generator and the deadline job');
select pg_temp.expect(not bool_or(has_table_privilege('authenticated', c.oid, 'INSERT')
    or has_table_privilege('authenticated', c.oid, 'UPDATE') or has_table_privilege('authenticated', c.oid, 'DELETE')),
  'the app cannot write the Customer Relationship tables directly')
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relname in ('care_calls', 'customer_care_events', 'customer_relationship_settings',
  'care_call_questions');

-- ------------------------------------------------------------------ a car is delivered
create temp table car as
select delivery_row.id, delivery_row.customer_id, delivery_row.booking_id
from public.delivery_cases delivery_row, ctx
where delivery_row.organization_id = ctx.org and delivery_row.status in ('READY', 'PREPARING', 'WAITING')
  and delivery_row.deleted_at is null and delivery_row.customer_id is not null and delivery_row.booking_id is not null
  and not exists (select 1 from public.care_calls call_row where call_row.delivery_case_id = delivery_row.id)
limit 1;
select id as car, customer_id as customer, booking_id as booking from car \gset
select branch_id as branch from public.bookings where id = :'booking' \gset
select pg_temp.expect(:'car' <> '', 'a car waiting for delivery to work with');
update public.delivery_cases set status = 'DELIVERED', delivered_at = now() where id = :'car';
select pg_temp.expect((select count(*) from public.care_calls where delivery_case_id = :'car') = 3
  and (select array_agg(call_type order by due_on) from public.care_calls where delivery_case_id = :'car')
      = array['DAY_1', 'DAY_7', 'DAY_30'],
  'a delivered car gets its day 1, 7 and 30 calls');
update public.delivery_cases set status = 'DELIVERED', updated_at = now() where id = :'car';
select public.run_customer_relationship_calls() as ignored \gset
select pg_temp.expect((select count(*) from public.care_calls where delivery_case_id = :'car') = 3,
  'the calls are made once per delivery');
select id as day1 from public.care_calls where delivery_case_id = :'car' and call_type = 'DAY_1' \gset
select id as day7 from public.care_calls where delivery_case_id = :'car' and call_type = 'DAY_7' \gset
select id as day30 from public.care_calls where delivery_case_id = :'car' and call_type = 'DAY_30' \gset

-- ------------------------------------------------------------------ the Executive's rules
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-0000000c0002');
select pg_temp.expect((public.get_care_call_page('UNASSIGNED', null, null, null, 'due:asc', 1, 100)->'rows')
  @> jsonb_build_array(jsonb_build_object('id', :'day1')), 'a new call waits in Not taken');
select pg_temp.expect_error(format('select public.record_care_call(%L, %s, %L)', :'day1', pg_temp.cv(:'day1'), 'NOT_REACHABLE'),
  'CARE_CALL_NOT_YOURS', 'an untaken call cannot be worked');
select pg_temp.expect_error(format('select public.assign_care_calls(array[%L]::uuid[], %L)', :'day1', :'exe'),
  'CUSTOMER_RELATIONSHIP_LEAD_REQUIRED', 'the Executive cannot assign calls');
select public.update_care_call_work(:'day1', pg_temp.cv(:'day1'), 'TAKE') is not null as ignored \gset
select pg_temp.expect((select assigned_user_id from pg_temp.call_row(:'day1')) = :'exe'::uuid, 'the Executive takes the call');
select pg_temp.expect_error(format('select public.record_care_call(%L, %s, %L)', :'day1', pg_temp.cv(:'day1') - 1, 'NOT_REACHABLE'),
  'CARE_CALL_VERSION_CONFLICT', 'a stale call is refused');
select pg_temp.expect_error(format('select public.record_care_call(%L, %s, %L, %L::jsonb)', :'day1', pg_temp.cv(:'day1'), 'SPOKE',
  pg_temp.happy(:'day1')), 'CARE_CALL_SCORE_REQUIRED', 'a call after delivery needs a score');

-- Day 1: happy, the feedback link is recorded as shared by hand.
select public.send_care_feedback_link(:'day1', pg_temp.cv(:'day1'), 'MANUAL') is not null as ignored \gset
select pg_temp.expect((select feedback_request_id is not null and feedback_channel = 'MANUAL' from pg_temp.call_row(:'day1')),
  'the day 1 call shares the feedback link');
select public.record_care_call(:'day1', pg_temp.cv(:'day1'), 'SPOKE', pg_temp.happy(:'day1'), 9, 'Happy with the car') is not null as ignored \gset
select pg_temp.expect((select status = 'DONE' and score = 9 and not unhappy and case_id is null from pg_temp.call_row(:'day1')),
  'a happy call is done with no complaint');

-- Day 7: not reachable three times, then could not reach.
select public.update_care_call_work(:'day7', pg_temp.cv(:'day7'), 'TAKE') is not null as ignored \gset
select public.record_care_call(:'day7', pg_temp.cv(:'day7'), 'NOT_REACHABLE') is not null as ignored \gset
select pg_temp.expect((select status = 'DUE' and attempts = 1 and due_on > current_date from pg_temp.call_row(:'day7')),
  'not reachable: try again tomorrow');
select public.record_care_call(:'day7', pg_temp.cv(:'day7'), 'SWITCHED_OFF') is not null as ignored \gset
select public.record_care_call(:'day7', pg_temp.cv(:'day7'), 'NOT_REACHABLE') is not null as ignored \gset
select pg_temp.expect((select status = 'UNREACHABLE' from pg_temp.call_row(:'day7')), 'after three tries the call is could not reach');
select pg_temp.expect_error(format('select public.update_care_call_work(%L, %s, %L, %L)', :'day7', pg_temp.cv(:'day7'), 'REOPEN', 'Customer called back'),
  'CUSTOMER_RELATIONSHIP_LEAD_REQUIRED', 'only the Manager reopens a closed call');

-- Day 30: a low score opens one complaint, linked to the call.
select public.update_care_call_work(:'day30', pg_temp.cv(:'day30'), 'TAKE') is not null as ignored \gset
select public.record_care_call(:'day30', pg_temp.cv(:'day30'), 'SPOKE', pg_temp.happy(:'day30'), 5,
  'RC not received yet', jsonb_build_object('department', 'FINANCE', 'category', 'Finance / loan',
  'description', 'Loan closure papers not received')) ->> 'department_sent' as sent \gset
select case_id as complaint from public.care_calls where id = :'day30' \gset
select pg_temp.expect((select case_type = 'COMPLAINT' and priority = 'HIGH'
    and channel = 'FOLLOWUP_CALL' and source_call_id = :'day30'::uuid and assigned_user_id = :'exe'::uuid
    from pg_temp.case_row(:'complaint')),
  'a score of 6 or less opens a complaint for the caller');
select pg_temp.expect((select count(*) from public.customer_care_cases where source_call_id = :'day30') = 1,
  'one call opens one complaint');
select pg_temp.expect((select count(*) from public.complaints where customer_case_id = :'complaint') = 1,
  'the complaint is in the complaints register');

-- ------------------------------------------------------------------ the complaint goes to Finance
-- The caller chose Finance on the call form: saving the call sends it, with nothing more to press (2026-12-30).
select pg_temp.expect(:'sent' = 'true' and (select status = 'WITH_DEPARTMENT' and department = 'FINANCE'
    and department_sent_by = :'exe'::uuid and department_note like 'Loan closure papers not received%' from pg_temp.case_row(:'complaint')),
  'saving the call sends the complaint to the chosen department');
select pg_temp.expect((select count(*) = 1 from public.notifications where user_id = :'fin'::uuid
    and resource_id = :'complaint'::uuid), 'the Finance Manager is told once, by the call itself');
select public.update_care_case_work(:'complaint', pg_temp.kv(:'complaint'), 'RECALL', 'Adding the loan number') is not null as ignored \gset
select pg_temp.expect_error(format('select public.resolve_care_case(%L, %s, %L, false)', :'complaint', pg_temp.kv(:'complaint'),
  'Called the customer'), 'CUSTOMER_CARE_CUSTOMER_NOT_SATISFIED', 'a case is not resolved until the customer is satisfied');
select public.send_care_case_to_department(:'complaint', pg_temp.kv(:'complaint'), 'FINANCE',
  'Please send the loan closure papers to the customer.') is not null as ignored \gset
select pg_temp.expect((select status = 'WITH_DEPARTMENT' and department = 'FINANCE' from pg_temp.case_row(:'complaint')),
  'the complaint is with Finance');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'fin'::uuid
    and resource_id = :'complaint'::uuid), 'the Finance Manager is told');

select pg_temp.act_as(:'fin', '00000000-0000-4000-8000-0000000c0003');
select pg_temp.expect(public.get_department_care_cases() @> jsonb_build_array(jsonb_build_object('id', :'complaint')),
  'the Finance Manager sees the complaint');
select pg_temp.expect((select (d->'permissions'->>'can_reply')::boolean and not (d->'permissions'->>'can_work')::boolean
    and not (d->'permissions'->>'is_desk')::boolean from public.get_care_case_detail(:'complaint') d),
  'the department manager can only reply');
select pg_temp.expect_error(format('select public.resolve_care_case(%L, %s, %L, true)', :'complaint', pg_temp.kv(:'complaint'),
  'Done'), 'CUSTOMER_RELATIONSHIP_PERMISSION_REQUIRED', 'the department manager cannot resolve');
select public.reply_care_case_department(:'complaint', pg_temp.kv(:'complaint'), 'Papers couriered today, AWB 1234.', true) is not null as ignored \gset
select pg_temp.expect((select status = 'IN_PROGRESS' and department_done_at is not null from pg_temp.case_row(:'complaint')),
  'done from our side sends it back to the desk');
select pg_temp.expect_error(format('select public.reply_care_case_department(%L, %s, %L, true)', :'complaint', pg_temp.kv(:'complaint'),
  'Again'), 'CUSTOMER_CARE_NOT_WITH_DEPARTMENT', 'no reply once it is back with the desk');

select pg_temp.act_as(:'sm', '00000000-0000-4000-8000-0000000c0004');
select pg_temp.expect_error(format('select public.get_care_case_detail(%L)', :'complaint'),
  'CUSTOMER_CARE_CASE_NOT_FOUND', 'another department manager cannot open it');

select pg_temp.act_as(:'other', '00000000-0000-4000-8000-0000000c0006');
select pg_temp.expect_error(format('select public.get_care_case_detail(%L)', :'complaint'),
  'CUSTOMER_CARE_CASE_NOT_FOUND', 'another dealership cannot open it');

select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-0000000c0002');
select pg_temp.expect_error(format('select public.resolve_care_case(%L, %s, %L, true)', :'complaint', pg_temp.kv(:'complaint'),
  'Customer received the papers and is happy.'), 'CARE_ROOT_CAUSE_REQUIRED', 'a complaint is not resolved without its root cause');
select pg_temp.expect_error(format('select public.resolve_care_case(%L, %s, %L, true, %L)', :'complaint', pg_temp.kv(:'complaint'),
  'Customer received the papers and is happy.', 'BAD_LUCK'), 'INVALID_CARE_ROOT_CAUSE', 'only a listed root cause is taken');
select public.resolve_care_case(:'complaint', pg_temp.kv(:'complaint'), 'Customer received the papers and is happy.', true,
  'DEPARTMENT_DELAY', 'Finance sends loan closure papers within 7 days of delivery.') is not null as ignored \gset
select pg_temp.expect((select status = 'RESOLVED' and customer_confirmed and root_cause = 'DEPARTMENT_DELAY'
    and corrective_action like 'Finance sends%' from pg_temp.case_row(:'complaint')),
  'resolved with the customer''s confirmation, the root cause and the fix');
select pg_temp.expect((public.get_care_case_detail(:'complaint') ->> 'root_cause_label') = 'Delay by a department',
  'the case shows the root cause');
select public.close_care_case(:'complaint', pg_temp.kv(:'complaint'), null) is not null as ignored \gset
select pg_temp.expect((select status = 'CLOSED' from pg_temp.case_row(:'complaint'))
  and (select status = 'RESOLVED' from public.complaints where customer_case_id = :'complaint'),
  'closed, and the register says resolved');
select pg_temp.expect((select array_agg(distinct event) from public.customer_care_events where case_id = :'complaint')
  @> array['opened', 'sent_to_department', 'department_done', 'resolved', 'closed'], 'the timeline tells the story');

-- ------------------------------------------------------------------ the Manager
select public.open_care_case(:'customer', :'booking', jsonb_build_object('case_type', 'DOCUMENTATION_QUERY',
  'channel', 'CALL', 'priority', 'NORMAL', 'subject', 'Invoice copy needed',
  'description', 'Customer needs a copy of the invoice for the office.'), '00000000-0000-4000-8000-0000000cc001') ->> 'id' as query_case \gset
select pg_temp.expect((select status = 'IN_PROGRESS' and assigned_user_id = :'exe'::uuid from pg_temp.case_row(:'query_case')),
  'a logged query is the logger''s') is not null as ignored \gset
select pg_temp.expect((public.open_care_case(:'customer', :'booking', jsonb_build_object('case_type', 'DOCUMENTATION_QUERY',
  'channel', 'CALL', 'priority', 'NORMAL', 'subject', 'Invoice copy needed',
  'description', 'Customer needs a copy of the invoice for the office.'), '00000000-0000-4000-8000-0000000cc001') ->> 'id') = :'query_case',
  'the same request opens the case once');
select pg_temp.expect_error(format('select public.close_care_case(%L, %s, %L)', :'query_case', pg_temp.kv(:'query_case'), 'Duplicate'),
  'CUSTOMER_RELATIONSHIP_LEAD_REQUIRED', 'the Executive cannot close an open case');
select pg_temp.expect_error(format('select public.save_customer_relationship_settings(%s, %L::jsonb)',
  (select version from public.customer_relationship_settings where organization_id = :'org'), '{"low_score": 5}'),
  'CUSTOMER_RELATIONSHIP_LEAD_REQUIRED', 'the Executive cannot change settings');
select pg_temp.expect_error(format('select public.request_report_export(%L, null, gen_random_uuid(), %L, null, null)', 'CARE_TEAM', 'CSV'),
  'REPORT_EXPORT_PERMISSION_REQUIRED', 'the team report is the Manager''s');
select pg_temp.expect((public.request_report_export('CARE_CALLS', null, gen_random_uuid(), 'CSV', null, null) ->> 'id') is not null,
  'the Executive exports the call register');

select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-0000000c0001');
select public.close_care_case(:'query_case', pg_temp.kv(:'query_case'), 'Duplicate of an earlier query') is not null as ignored \gset
select pg_temp.expect((select status = 'CLOSED' and customer_confirmed = false and close_reason = 'Duplicate of an earlier query'
    from pg_temp.case_row(:'query_case')), 'the Manager closes an open case with a reason');
select public.update_care_case_work(:'query_case', pg_temp.kv(:'query_case'), 'REOPEN', 'Customer called again') is not null as ignored \gset
select pg_temp.expect((select status = 'IN_PROGRESS' and reopened_count = 1 from pg_temp.case_row(:'query_case')),
  'a closed case reopens');
select public.update_care_call_work(:'day7', pg_temp.cv(:'day7'), 'REOPEN', 'Customer called back') is not null as ignored \gset
select pg_temp.expect((select status = 'DUE' from pg_temp.call_row(:'day7')), 'the Manager reopens a could-not-reach call');
select public.assign_care_calls(array[:'day7']::uuid[], :'exe') is not null as ignored \gset
select pg_temp.expect((select assigned_user_id = :'exe'::uuid from pg_temp.call_row(:'day7')), 'the Manager assigns a call');
select public.save_customer_relationship_settings(
  (select version from public.customer_relationship_settings where organization_id = :'org'),
  '{"low_score": 5}', '[{"call_type": "DAY_7", "label": "Did we call you back on time?", "answer_type": "YES_NO", "unhappy_answer": "NO"}]') is not null as ignored \gset
select pg_temp.expect((select low_score = 5 from public.customer_relationship_settings where organization_id = :'org')
  and exists (select 1 from public.care_call_questions where organization_id = :'org' and label = 'Did we call you back on time?'),
  'the Manager changes the settings and adds a question');
select pg_temp.expect_error(format('select public.save_customer_relationship_settings(%s, %L::jsonb)',
  (select version from public.customer_relationship_settings where organization_id = :'org') - 1, '{"low_score": 4}'),
  'CUSTOMER_RELATIONSHIP_SETTINGS_CONFLICT', 'stale settings are refused');
select pg_temp.expect((public.get_customer_relationship_performance() -> 'people') is not null
  and (public.get_customer_relationship_dashboard() -> 'team') is not null, 'the Manager sees each person');

-- ------------------------------------------------------------------ root cause and NPS
select public.open_care_case(:'customer', :'booking', jsonb_build_object('case_type', 'COMPLAINT',
  'channel', 'CALL', 'priority', 'NORMAL', 'subject', 'Salesperson rude at delivery',
  'description', 'Customer says the consultant was rude while explaining the features.'),
  '00000000-0000-4000-8000-0000000cc002') ->> 'id' as rude_case \gset
select pg_temp.expect_error(format('select public.close_care_case(%L, %s, %L)', :'rude_case', pg_temp.kv(:'rude_case'),
  'Customer stopped answering'), 'CARE_ROOT_CAUSE_REQUIRED', 'the Manager closes a complaint only with its root cause');
select public.close_care_case(:'rude_case', pg_temp.kv(:'rude_case'), 'Customer stopped answering', 'STAFF_BEHAVIOUR',
  'Consultant coached on handover') is not null as ignored \gset
select pg_temp.expect((select status = 'CLOSED' and root_cause = 'STAFF_BEHAVIOUR' from pg_temp.case_row(:'rude_case')),
  'closed without the customer, root cause kept');

-- ------------------------------------------------------------------ a department chosen while logging a complaint
select public.open_care_case(:'customer', :'booking', jsonb_build_object('case_type', 'COMPLAINT', 'channel', 'WALK_IN',
  'priority', 'NORMAL', 'department', 'FINANCE', 'subject', 'Loan papers missing',
  'description', 'Customer has not received the loan closure papers.'), '00000000-0000-4000-8000-0000000cc003') as logged \gset
select pg_temp.expect(((:'logged'::jsonb) ->> 'department_sent')::boolean and (:'logged'::jsonb) ->> 'status' = 'WITH_DEPARTMENT',
  'logging a complaint for a department sends it there');
select pg_temp.expect((public.open_care_case(:'customer', :'booking', jsonb_build_object('case_type', 'COMPLAINT', 'channel', 'WALK_IN',
    'priority', 'NORMAL', 'department', 'FINANCE', 'subject', 'Loan papers missing',
    'description', 'Customer has not received the loan closure papers.'), '00000000-0000-4000-8000-0000000cc003') ->> 'id')
    = (:'logged'::jsonb) ->> 'id'
  and (select count(*) = 1 from public.customer_care_events where case_id = ((:'logged'::jsonb) ->> 'id')::uuid and event = 'sent_to_department'),
  'pressing Save twice sends it once');
set local session_replication_role = replica;
update public.profiles set active = false where id in (select app_private.care_department_managers(:'org', :'branch', 'FINANCE'));
set local session_replication_role = origin;
select public.open_care_case(:'customer', :'booking', jsonb_build_object('case_type', 'COMPLAINT', 'channel', 'CALL',
  'priority', 'NORMAL', 'department', 'FINANCE', 'subject', 'Loan papers missing again',
  'description', 'Customer has still not received the papers.'), '00000000-0000-4000-8000-0000000cc004') as kept \gset
select pg_temp.expect(not ((:'kept'::jsonb) ->> 'department_sent')::boolean and (select status = 'IN_PROGRESS' and department = 'FINANCE'
    and department_sent_at is null from pg_temp.case_row(((:'kept'::jsonb) ->> 'id')::uuid)),
  'with no manager in that department the complaint is kept, and says it was not sent');
select pg_temp.expect((select bool_or(item ->> 'root_cause' = 'STAFF_BEHAVIOUR')
    from jsonb_array_elements(public.get_customer_relationship_dashboard() -> 'root_causes') item),
  'the dashboard counts complaints by root cause');
select pg_temp.expect((public.get_customer_relationship_dashboard(:'branch') -> 'kpis' -> 'nps_month') =
    coalesce((select to_jsonb(round(100.0 * (count(*) filter (where score >= 9) - count(*) filter (where score <= 6))
                / nullif(count(*), 0)))
              from public.care_calls where organization_id = :'org' and branch_id = :'branch'
                and status = 'DONE' and score is not null and call_type in ('DAY_1', 'DAY_7', 'DAY_30')
                and done_at >= date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'), 'null'::jsonb),
  'NPS is the % scoring 9-10 less the % scoring 0-6');
select pg_temp.expect((public.get_customer_relationship_dashboard(:'branch') -> 'kpis' ->> 'promoters_month')::int
    + (public.get_customer_relationship_dashboard(:'branch') -> 'kpis' ->> 'passives_month')::int
    + (public.get_customer_relationship_dashboard(:'branch') -> 'kpis' ->> 'detractors_month')::int > 0,
  'promoters, passives and detractors are counted');
select public.request_report_export('CARE_COMPLAINTS', null, gen_random_uuid(), 'CSV', null, null) ->> 'id' as complaints_export \gset
select pg_temp.expect(exists (select 1 from public.report_exports export_row,
    jsonb_array_elements(app_private.customer_relationship_report_rows(export_row)) item
  where export_row.id = :'complaints_export' and item ->> 'case' = (select case_number from pg_temp.case_row(:'rude_case'))
    and item ->> 'root_cause' = 'Staff behaviour' and item ->> 'corrective_action' = 'Consultant coached on handover'),
  'the complaints report has the root cause and the fix');
select public.request_report_export('CARE_CSI', null, gen_random_uuid(), 'CSV', null, null) ->> 'id' as csi_export \gset
select pg_temp.expect((select bool_and(item ? 'nps' and item ? 'promoters_9_10' and item ? 'detractors_0_6')
    from public.report_exports export_row,
    jsonb_array_elements(app_private.customer_relationship_report_rows(export_row)) item
  where export_row.id = :'csi_export'), 'the CSI report has NPS with promoters and detractors');
select pg_temp.expect((public.request_report_export('CARE_TEAM', null, gen_random_uuid(), 'CSV', null, null) ->> 'id') is not null,
  'the Manager exports the team report');

-- ------------------------------------------------------------------ deadlines
update public.customer_care_cases set sla_due_at = now() - interval '3 days', created_at = now() - interval '5 days',
  deadline_breached_at = null, escalated_at = null, escalation_id = null
where id = :'query_case';
reset request.jwt.claims;
select public.run_customer_care_deadlines() as ignored \gset
select pg_temp.expect((select deadline_breached_at is not null and escalation_id is not null from pg_temp.case_row(:'query_case')),
  'past twice its deadline the case goes to the Sales Manager');
select escalation_id as escalation from public.customer_care_cases where id = :'query_case' \gset
select pg_temp.expect((select resource_type = 'customer_care_case' and status = 'OPEN' and assigned_user_id is not null
    from public.escalations where id = :'escalation'), 'an open escalation for the branch''s Sales Manager');
select public.run_customer_care_deadlines() as ignored \gset
select pg_temp.expect((select count(*) from public.escalations where customer_case_id = :'query_case') = 1,
  'the escalation is raised once');
update public.escalations set status = 'RESOLVED', resolved_at = now() where id = :'escalation';
select pg_temp.expect(exists (select 1 from public.customer_care_events where case_id = :'query_case'
    and event = 'escalation_answered'), 'the Sales Manager''s answer is on the timeline');

-- ------------------------------------------------------------------ old paths
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-0000000c0001');
select pg_temp.expect_error(format('select public.update_customer_care_case(%L, 1, %L, %L, null, null, null, null, null, null, gen_random_uuid())',
  :'query_case', 'NEW', 'NORMAL'), 'USE_CUSTOMER_RELATIONSHIP_DESK', 'the old case update is retired');
select pg_temp.expect_error(format('select public.create_customer_care_case(%L, %L, null, %L, %L, %L, %L, null, gen_random_uuid())',
  :'customer', :'booking', 'COMPLAINT', 'NORMAL', 'Old path', 'Through the old screen'),
  'USE_CUSTOMER_RELATIONSHIP_DESK', 'the old case create is retired');
select pg_temp.act_as(:'dlv', '00000000-0000-4000-8000-0000000c0005');
select pg_temp.expect_error(format('select public.request_delivery_feedback(%L, %L, gen_random_uuid())', :'car', 'MANUAL'),
  'DELIVERY_FEEDBACK_MANAGE_PERMISSION_REQUIRED', 'Delivery no longer sends the feedback request');

select 'all Customer Relationship flows passed';
-- ------------------------------------------------------------------ inviting to a Google review
select id as answered from public.feedback_requests where organization_id = :'org' and branch_id = :'branch'
  and customer_id is not null order by created_at desc limit 1 \gset
update public.feedback_requests set status = 'COMPLETED', review_request_id = null where id = :'answered';
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-0000000c0002');
select pg_temp.expect(public.approve_feedback_review_invite(:'answered', 'Please share it on Google', gen_random_uuid()) ->> 'replayed' = 'false',
  'the desk invites a customer to a Google review');
select pg_temp.act_as(:'fin', '00000000-0000-4000-8000-0000000c0003');
select pg_temp.expect_error(format('select public.approve_feedback_review_invite(%L, %L, gen_random_uuid())', :'answered', 'Hello'),
  'REVIEW_INVITE_PERMISSION_REQUIRED', 'another department cannot');
rollback;
