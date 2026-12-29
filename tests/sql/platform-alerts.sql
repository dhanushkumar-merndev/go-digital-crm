-- My Alerts, setup progress and announcements (202612280013). Rolled back; nothing stays.
\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;
create temp table check_results (n serial, what text, ok boolean);
grant all on check_results to public; grant all on sequence check_results_n_seq to public;
create function pg_temp.be(who uuid) returns void language plpgsql as $$
declare session uuid := gen_random_uuid();
begin
  if who is null then perform set_config('request.jwt.claims', '{"role":"service_role"}', true); return; end if;
  insert into auth.sessions (id, user_id, created_at, updated_at, aal) values (session, who, now(), now(), 'aal2'::auth.aal_level);
  perform set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated', 'aal', 'aal2', 'session_id', session)::text, true);
end $$;
create function pg_temp.code(q text) returns text language plpgsql as $$ begin execute q; return 'OK'; exception when others then return sqlerrm; end $$;
create function pg_temp.t(what text, ok boolean) returns void language sql as $$ insert into check_results(what, ok) values ($1, coalesce($2, false)) $$;
create function pg_temp.person(org uuid, r text) returns uuid language sql as $$
  select a.user_id from public.user_role_assignments a join public.roles r on r.id = a.role_id join public.profiles p on p.id = a.user_id and p.active and p.deleted_at is null
  where a.organization_id is not distinct from org and a.active and r.role_key = $2 order by a.user_id limit 1 $$;
select set_config('t.org', (select id::text from public.organizations where name = 'Go Digital Demo Motors (Test Only)'), true);
create function pg_temp.org() returns uuid language sql as $$ select current_setting('t.org')::uuid $$;

select pg_temp.be((select a.user_id from public.user_role_assignments a join public.roles r on r.id = a.role_id join public.profiles p on p.id = a.user_id and p.active where r.role_key = 'super_admin' and a.active and p.organization_id is null limit 1));
select pg_temp.be(null);
create temp table boss as select a.user_id as id from public.user_role_assignments a join public.roles r on r.id = a.role_id join public.profiles p on p.id = a.user_id and p.active where r.role_key = 'super_admin' and a.active and p.organization_id is null order by 1 limit 1;
grant select on boss to public;
update public.profiles set email = 'boss@example.com' where id = (select id from boss);
create temp table owner_ as select pg_temp.person(pg_temp.org(), 'business_owner') as id; grant select on owner_ to public;
update public.profiles set email = 'owner@example.com' where id = (select id from owner_);
-- Only this suite's own bill and message count.
delete from public.platform_payments where organization_id = pg_temp.org();
delete from public.platform_bills where organization_id = pg_temp.org();
delete from public.platform_announcement_reads;
delete from public.platform_announcements;
insert into public.platform_bills (id, organization_id, kind, title, amount_inr, due_on) values ('33333333-3333-4333-8333-333333333333', pg_temp.org(), 'OTHER', 'Set up fee', 120000, app_private.india_today() - 4);
select pg_temp.t('rupees the Indian way', app_private.rupees(120000) = '₹1,20,000' and app_private.rupees(950) = '₹950' and app_private.rupees(12345678) = '₹1,23,45,678');
select pg_temp.be(null);
select public.detect_platform_incidents();
select pg_temp.t('the late payment is found', exists (select 1 from public.platform_incidents where kind = 'PAYMENT' and organization_id = pg_temp.org() and closed_at is null and title like '%₹1,20,000'));
select pg_temp.t('many of one kind are one line', (select max(n) <= 3 from (select count(*) as n from public.notifications where user_id = (select id from boss) and organization_id is null group by event_type) x));
select pg_temp.t('one email, not many', (select count(*) from public.platform_emails where recipient_email = 'boss@example.com') = 1);
create temp table seen as select count(*) as n from public.notifications where organization_id is null;
select public.detect_platform_incidents();
select pg_temp.t('a second pass says nothing new', (select count(*) from public.notifications where organization_id is null) = (select n from seen) and (select count(*) from public.platform_emails where recipient_email = 'boss@example.com') = 1);
create temp table mail as select public.claim_platform_emails(20, 'http://localhost:3000') as m;
select pg_temp.t('the email opens My Alerts', (select m::text like '%http://localhost:3000/super-admin/my-alerts%' from mail));
select public.complete_platform_email((select (e ->> 'id')::uuid from mail, jsonb_array_elements(m) e where e ->> 'recipient' = 'boss@example.com'), 'x');
select pg_temp.t('it is sent once', (select status from public.platform_emails where recipient_email = 'boss@example.com') = 'SENT');
select public.remind_platform_bills((app_private.india_today() + time '11:00') at time zone 'Asia/Kolkata');
select public.remind_platform_bills((app_private.india_today() + time '12:00') at time zone 'Asia/Kolkata');
select pg_temp.t('the owner is reminded once', (select count(*) from public.notifications where user_id = (select id from owner_) and event_type = 'owner.platform_bill' and title = 'Your CRM bill is 4 days late') = 1);
select pg_temp.t('by email too', (select count(*) from public.platform_emails where recipient_email = 'owner@example.com') = 1);
select pg_temp.t('not at night', public.remind_platform_bills((app_private.india_today() + time '23:00') at time zone 'Asia/Kolkata') = 0);
update public.platform_bills set paid_inr = amount_inr where id = '33333333-3333-4333-8333-333333333333';
update public.platform_incidents set last_seen_at = last_seen_at - interval '1 minute';
select public.detect_platform_incidents();
select pg_temp.t('paid closes it', (select closed_at is not null from public.platform_incidents where kind = 'PAYMENT' and organization_id = pg_temp.org()));
select pg_temp.be((select id from boss));
set local role authenticated;
select pg_temp.t('the bell shows it to the Super Admin', (select count(*) from public.notifications) > 0);
select pg_temp.t('reading one works', (select public.mark_notification_read((select id from public.notifications limit 1))) is not null);
reset role;
select public.save_platform_alert_settings(false, array['QUIET'], 10, true);
select pg_temp.t('settings are kept', (public.get_platform_alerts() #>> '{settings,quiet_days}') = '10' and (public.get_platform_alerts() #>> '{settings,email_enabled}') = 'false');
select pg_temp.t('setup adds up', (select (s ->> 'dealerships')::int = (s ->> 'finished')::int + (select sum((x ->> 'stuck')::int) from jsonb_array_elements(s -> 'steps') x) from public.get_platform_setup_progress() s));
select pg_temp.t('a stuck step filters', (select bool_and(r ->> 'stuck' = 'WHATSAPP') from jsonb_array_elements(public.get_platform_setup_progress(null, 'WHATSAPP') -> 'rows') r));
create temp table news as select public.save_platform_announcement(null, 'Update tonight at 10', 'The CRM stops for 5 minutes.', 'WARNING', 'ADMINS', array[pg_temp.org()], now() - interval '1 minute', now() + interval '1 day', null, gen_random_uuid()) as id; grant select on news to public;
select pg_temp.t('an end before the start is refused', pg_temp.code('select public.save_platform_announcement(null, ''Bad one'', null, ''INFO'', ''EVERYONE'', null, now(), now() - interval ''1 day'', null, gen_random_uuid())') = 'INVALID_ANNOUNCEMENT');
select pg_temp.be(pg_temp.person(pg_temp.org(), 'client_admin'));
select pg_temp.t('the admin sees it', jsonb_array_length(public.get_my_announcements()) = 1);
select public.close_my_announcement((select id from news));
select pg_temp.t('and closes it', jsonb_array_length(public.get_my_announcements()) = 0);
select pg_temp.be(pg_temp.person(pg_temp.org(), 'telecaller_bdc'));
select pg_temp.t('a telecaller does not get an admin message', jsonb_array_length(public.get_my_announcements()) = 0);
select pg_temp.t('nor the alerts', pg_temp.code('select public.get_platform_alerts()') = 'PLATFORM_ADMIN_REQUIRED');
select pg_temp.be(pg_temp.person((select id from public.organizations where status = 'ACTIVE' and id <> pg_temp.org() and pg_temp.person(id, 'client_admin') is not null limit 1), 'client_admin'));
select pg_temp.t('another dealership does not see it', jsonb_array_length(public.get_my_announcements()) = 0);

select n || ' ' || case when ok then 'ok   ' else 'FAIL ' end || what from check_results order by n;
do $$ begin if exists (select 1 from check_results where not ok) then raise exception 'platform alert checks failed'; end if; end $$;
rollback;
