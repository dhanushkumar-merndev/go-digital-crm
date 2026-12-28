-- Business Owner's desk: approvals above a limit, Ask why, goals, alerts, daily email. Everything is rolled back.
begin;
set local statement_timeout = '60s';
create function pg_temp.expect(ok boolean, what text) returns text language plpgsql as $$ begin if ok is not true then raise exception 'FAILED: %', what; end if; return 'ok  ' || what; end $$;
create function pg_temp.act_as(person uuid) returns void language plpgsql as $$
declare session uuid := gen_random_uuid();
begin
  if person is null then perform set_config('request.jwt.claims', '{"role":"service_role"}', true); return; end if;
  insert into auth.sessions (id, user_id, created_at, updated_at, aal) values (session, person, now(), now(), 'aal2'::auth.aal_level);
  perform set_config('request.jwt.claims', json_build_object('sub', person, 'role', 'authenticated', 'aal', 'aal2', 'session_id', session)::text, true);
end $$;
create function pg_temp.error_of(statement text) returns text language plpgsql as $$ begin execute statement; return 'no error'; exception when others then return sqlerrm; end $$;
create function pg_temp.user_with(org uuid, role_name text) returns uuid language sql as $$ select a.user_id from public.user_role_assignments a join public.roles r on r.id = a.role_id join public.profiles p on p.id = a.user_id and p.active
  where a.organization_id = org and a.active and r.role_key = role_name order by (a.data_scope::text in ('ALL_BRANCHES', 'ORGANIZATION')) desc, a.user_id limit 1 $$;
\t on
\pset format unaligned
select id as org from public.organizations where name like 'Go Digital Demo Motors%' limit 1 \gset
select pg_temp.user_with(:'org', 'business_owner') as owner, pg_temp.user_with(:'org', 'gm_sales') as gm, pg_temp.user_with(:'org', 'client_admin') as admin, pg_temp.user_with(:'org', 'telecaller_bdc') as telecaller \gset
delete from public.owner_limits where organization_id = :'org'; delete from public.owner_goals where organization_id = :'org'; delete from public.owner_alert_settings where organization_id = :'org';
delete from public.owner_emails where organization_id = :'org'; delete from public.owner_questions where organization_id = :'org'; delete from public.notifications where event_type like 'owner.%';
delete from public.approval_rules where organization_id = :'org';

-- Limits: off until the owner sets one.
select id as booking, version as booking_version, branch_id as booking_branch, assigned_user_id as seller, coalesce(total_value, booking_amount) as booking_value from public.bookings b
where organization_id = :'org' and deleted_at is null and status = 'AWAITING_ALLOCATION' and cancel_requested_at is null and coalesce(total_value, booking_amount) > 500000
  and exists (select 1 from public.user_role_assignments x join public.roles r on r.id = x.role_id join public.role_permissions rp on rp.role_id = r.id join public.permissions pm on pm.id = rp.permission_id
    where x.user_id = b.assigned_user_id and x.active and pm.permission_key = 'booking.manage')
  and not exists (select 1 from public.approvals a where a.resource_id = b.id and a.status = 'PENDING') order by created_at desc limit 1 \gset
select pg_temp.act_as(:'gm');
select pg_temp.expect(pg_temp.error_of('select public.save_owner_limits(1, 1, 0)') = 'BUSINESS_OWNER_ONLY', 'only the owner sets the limits');
select pg_temp.expect(app_private.booking_cancel_approver(:'org', :'booking_branch', :'booking') is null, 'no limit: the GM cancels as before');
select pg_temp.act_as(:'owner');
select pg_temp.expect((public.save_owner_limits(20000, 500000, 0) ->> 'version')::int = 1, 'the owner saves limits');
select pg_temp.expect(pg_temp.error_of('select public.save_owner_limits(1, 1, 0)') = 'OWNER_LIMITS_VERSION_CONFLICT', 'an old page cannot overwrite them');

-- A big cancellation waits for the owner, for everyone below them.
select pg_temp.act_as(:'admin');
select pg_temp.expect(app_private.booking_cancel_approver(:'org', :'booking_branch', :'booking') = 'business_owner', 'even a Client Admin needs the owner');
select pg_temp.act_as(:'seller');
select pg_temp.expect(pg_temp.error_of(format('select public.transition_booking_status(%L, %s, ''CANCELLED'', ''test'', null, gen_random_uuid())', :'booking', :'booking_version')) = 'BOOKING_CANCEL_APPROVAL_REQUIRED', 'the consultant cannot cancel it directly');
select pg_temp.expect(public.request_action_approval('BOOKING_CANCELLATION', :'booking', '{"reason":"Customer moved abroad"}') ->> 'approver_role' = 'business_owner', 'the request goes to the owner');
select id as request from public.approvals where resource_id = :'booking' and status = 'PENDING' \gset
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'owner' and resource_id = :'request' and event_type = 'approval.requested'), 'the owner is told');
select pg_temp.act_as(:'admin');
select pg_temp.expect(pg_temp.error_of(format('select public.decide_action_approval(%L, ''APPROVED'', null)', :'request')) = 'APPROVAL_ABOVE_YOUR_ROLE', 'a Client Admin cannot approve it');
select pg_temp.act_as(:'owner');
select pg_temp.expect(pg_temp.error_of(format('select public.transition_booking_status(%L, %s, ''CANCELLED'', ''test'', null, gen_random_uuid())', :'booking', :'booking_version')) = 'BOOKING_MANAGE_PERMISSION_REQUIRED', 'the owner still cannot edit a booking');
select pg_temp.expect((select bool_or((r ->> 'id')::uuid = :'request' and (r ->> 'can_decide')::boolean and r ->> 'approver_role' = 'business_owner') from jsonb_array_elements(public.get_action_approvals('PENDING', 1, 25) -> 'records') r), 'it is on the owner''s list');
select pg_temp.expect(public.decide_action_approval(:'request', 'APPROVED', null) ->> 'status' = 'APPROVED', 'the owner approves');
select pg_temp.expect((select status from public.bookings where id = :'booking') = 'CANCELLED', 'and the booking is cancelled');
select pg_temp.expect(not exists (select 1 from jsonb_array_elements(public.get_action_approvals('DECIDED', 1, 100) -> 'records') r where r ->> 'type' = 'LEAD_TRANSFER'), 'lead transfers stay with the managers');

-- A big discount.
select id as quote, version as quote_version from public.quotations where organization_id = :'org' and deleted_at is null and status = 'DRAFT' and not exists (select 1 from public.approvals a where a.resource_id = quotations.id and a.status = 'PENDING') order by created_at desc limit 1 \gset
set local session_replication_role = replica;
update public.quotations set status = 'PENDING_APPROVAL', approval_status = 'PENDING' where id = :'quote';
set local session_replication_role = origin;
select pg_temp.act_as(:'telecaller');
insert into public.approvals (organization_id, branch_id, resource_type, resource_id, approval_type, requested_change, requester_id, status)
select organization_id, branch_id, 'quotation', id, 'QUOTATION_DISCOUNT', '{"discount_amount": 25000}', :'telecaller', 'PENDING' from public.quotations where id = :'quote';
select pg_temp.expect(exists (select 1 from public.notifications n join public.approvals a on a.id = n.resource_id where a.resource_id = :'quote' and n.user_id = :'owner'), 'a discount above the limit tells the owner');
select pg_temp.act_as(:'admin');
select pg_temp.expect(pg_temp.error_of(format('select public.decide_quotation_approval(%L, %s, ''APPROVED'', null, gen_random_uuid())', :'quote', :'quote_version')) = 'DISCOUNT_ABOVE_YOUR_LIMIT', 'a Client Admin cannot approve that discount');
select pg_temp.expect((public.get_discount_approval_needs(array[:'quote'::uuid]) -> :'quote' ->> 'can_approve')::boolean = false, 'and the page says so');
select pg_temp.act_as(:'owner');
select pg_temp.expect((public.get_discount_approval_needs(array[:'quote'::uuid]) -> :'quote' ->> 'can_approve')::boolean, 'the owner can');
select pg_temp.expect(public.decide_quotation_approval(:'quote', :'quote_version', 'APPROVED', null, gen_random_uuid()) ->> 'approval_status' = 'APPROVED', 'the owner approves the discount');
select pg_temp.expect((public.save_owner_limits(null, null, 1) ->> 'discount_over') is null, 'the owner switches the limits off');
select pg_temp.expect(app_private.discount_approver_role(:'org', :'booking_branch', 9999999) is distinct from 'business_owner', 'and is not asked any more');

-- Ask why.
select pg_temp.expect(jsonb_array_length(public.get_owner_answerers()) > 5, 'the managers are offered');
select pg_temp.expect(pg_temp.error_of(format('select public.ask_owner_question(''Bookings'', ''Why?'', %L)', :'telecaller')) = 'PERSON_CANNOT_ANSWER', 'a telecaller is not asked');
select public.ask_owner_question('Bookings by showroom', 'Why is Mysuru low?', :'gm') ->> 'id' as question \gset
select pg_temp.act_as(:'admin');
select pg_temp.expect(public.get_owner_question(:'question') is null and pg_temp.error_of(format('select public.answer_owner_question(%L, ''x'')', :'question')) = 'QUESTION_NOT_FOUND', 'nobody else reads or answers it');
select pg_temp.expect(pg_temp.error_of('select public.get_owner_questions()') = 'BUSINESS_OWNER_ONLY', 'the list is the owner''s');
select pg_temp.act_as(:'gm');
select pg_temp.expect((public.get_owner_question(:'question') ->> 'mine_to_answer')::boolean and exists (select 1 from public.notifications where user_id = :'gm' and resource_id = :'question'), 'the GM is told and sees it');
select pg_temp.expect(public.answer_owner_question(:'question', 'Two consultants were on leave.') ->> 'answer' like 'Two%', 'the GM answers');
select pg_temp.expect(pg_temp.error_of(format('select public.answer_owner_question(%L, ''again'')', :'question')) = 'QUESTION_ALREADY_ANSWERED', 'once');
select pg_temp.act_as(:'owner');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'owner' and event_type = 'owner.question_answered' and resource_id = :'question') and (public.get_owner_questions('ANSWERED') ->> 'total')::int = 1, 'the owner gets the answer');

-- Goals.
select pg_temp.expect((select sum((m ->> 'goal')::numeric) from jsonb_array_elements(public.save_owner_goals('BOOKINGS', 2026, :'booking_branch', array[10,10,10,10,10,10,20,10,10,10,10,10]::numeric[]) -> 'branches') b, jsonb_array_elements(b -> 'months') m) = 130, 'a goal is saved');
select pg_temp.expect((select sum((m ->> 'actual')::numeric) from jsonb_array_elements(public.get_owner_goals('BOOKINGS', 2026) -> 'branches') b, jsonb_array_elements(b -> 'months') m) = (select count(*) from public.bookings where organization_id = :'org' and deleted_at is null and status <> 'CANCELLED'
  and created_at >= '2026-04-01 00:00+05:30' and created_at < '2027-04-01 00:00+05:30'), 'what is reached equals the bookings');
select pg_temp.expect((select sum((m ->> 'actual')::numeric) from jsonb_array_elements(public.get_owner_goals('DELIVERIES', 2026) -> 'branches') b, jsonb_array_elements(b -> 'months') m) = (select count(*) from public.delivery_cases d join public.bookings b on b.id = d.booking_id and b.deleted_at is null
  where d.organization_id = :'org' and d.deleted_at is null and d.status = 'DELIVERED' and d.delivered_at >= '2026-04-01 00:00+05:30' and d.delivered_at < '2027-04-01 00:00+05:30'), 'and the cars delivered');
select pg_temp.expect(pg_temp.error_of(format('select public.save_owner_goals(''BOOKINGS'', 2026, %L, array_fill(1::numeric, array[12]))', (select id from public.branches where organization_id <> :'org' limit 1))) = 'SHOWROOM_OUT_OF_SCOPE', 'another dealership''s showroom is refused');
select pg_temp.act_as(:'gm');
select pg_temp.expect(pg_temp.error_of(format('select public.save_owner_goals(''BOOKINGS'', 2026, %L, array_fill(1::numeric, array[12]))', :'booking_branch')) = 'BUSINESS_OWNER_ONLY', 'a GM cannot change the owner''s goals');

-- Alerts. A real address stands in for the demo one so the email is queued; nothing is sent here.
set local session_replication_role = replica;
update public.profiles set email = 'owner@example.test' where id = :'owner';
update public.feedback_requests set rating = 1, comments = 'Very slow <b>delivery</b>', submitted_at = '2026-12-28 09:30+05:30' where id = (select id from public.feedback_requests where organization_id = :'org' limit 1);
update public.stock_units set received_at = '2026-09-28 12:00+05:30' where id = (select id from public.stock_units where organization_id = :'org' and status = 'AVAILABLE' and deleted_at is null limit 1);
set local session_replication_role = origin;
select pg_temp.act_as(:'owner');
select pg_temp.expect((public.save_owner_alert_settings('{"stock_days":90,"bookings_drop":20,"review_stars":2,"low_credits":true,"alert_email":true,"daily_hour":9}', 0) ->> 'daily_hour')::int = 9, 'alerts are saved');
select pg_temp.expect(pg_temp.error_of('select public.run_owner_alerts()') = 'SERVICE_ROLE_REQUIRED', 'only the worker runs the alerts');
select pg_temp.act_as(null);
create temp table first_run as select public.run_owner_alerts('2026-12-28 10:00+05:30') as r;
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'owner' and event_type = 'owner.alert_review') and exists (select 1 from public.notifications where user_id = :'owner' and event_type = 'owner.alert_stock'), 'a bad review and an old car tell the owner');
select pg_temp.expect((r ->> 'alert_emails')::int = 1 and (r ->> 'daily_emails')::int = 1, 'one email for all alerts, and the daily one') from first_run;
select pg_temp.expect(public.run_owner_alerts('2026-12-28 10:15+05:30') = '{"alerts": 0, "daily_emails": 0, "alert_emails": 0}', 'nothing is said twice');
create temp table mails as select m from jsonb_array_elements(public.claim_owner_emails(20, 'http://localhost:3000')) m where m ->> 'recipient' = 'owner@example.test';
select pg_temp.expect((select count(*) from mails) = 2 and not exists (select 1 from mails where m ->> 'html' is null or m ->> 'subject' is null), 'both emails are drawn');
select pg_temp.expect(exists (select 1 from mails where m ->> 'html' like '%&lt;b&gt;delivery%') and not exists (select 1 from mails where m ->> 'html' like '%<b>delivery%'), 'a customer''s words cannot change the email');
select public.complete_owner_email((m ->> 'id')::uuid, 'test-id') from mails;
select pg_temp.expect((select bool_and(status = 'SENT') from public.owner_emails where recipient_id = :'owner'), 'and marked as sent');
select pg_temp.act_as(:'owner');
select pg_temp.expect(public.save_owner_alert_settings('{"stock_days":null,"bookings_drop":null,"review_stars":null,"low_credits":false,"alert_email":false,"daily_hour":null}', 1) ->> 'stock_days' is null, 'everything can be switched off');
select pg_temp.act_as(null);
delete from public.notifications where event_type like 'owner.%'; delete from public.owner_emails;
select public.run_owner_alerts('2026-12-29 10:00+05:30');
select pg_temp.expect(not exists (select 1 from public.notifications where user_id = :'owner' and event_type like 'owner.alert%') and not exists (select 1 from public.owner_emails where recipient_id = :'owner'), 'then the owner hears nothing');
rollback;
