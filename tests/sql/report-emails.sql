-- Weekly / monthly report emails and accessory categories, as the real demo users, inside
-- one transaction that is rolled back (nothing is kept, no email leaves).
--
--   docker exec -i gdm-local-db-1 psql -X -U postgres -q < tests/sql/report-emails.sql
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

create temp table ctx as
select organization_row.id as org,
  (select profile_row.id from public.profiles profile_row
   join public.user_role_assignments assignment_row on assignment_row.user_id = profile_row.id and assignment_row.active
   join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'client_admin'
   where profile_row.organization_id = organization_row.id order by profile_row.email limit 1) as admin,
  (select id from public.profiles where email = 'business-owner@demo.go-digital.invalid') as owner,
  (select id from public.profiles where email = 'inventory-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'inventory-executive@demo.go-digital.invalid') as exe,
  (select id from public.profiles where email = 'sales-consultant@demo.go-digital.invalid') as sc,
  (select id from public.profiles where email = 'accessories-manager@demo.go-digital.invalid') as amgr,
  (select id from public.profiles where email = 'accessories-executive@demo.go-digital.invalid') as aexe
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx where admin is not null and mgr is not null and exe is not null
  and amgr is not null and aexe is not null) = 1,
  'demo organization and people exist');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-00000000e301'::uuid, admin, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e302'::uuid, owner, now(), now(), 'aal2'::auth.aal_level from ctx where owner is not null union all
select '00000000-0000-4000-8000-00000000e303'::uuid, mgr, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e304'::uuid, exe, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e305'::uuid, sc, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e306'::uuid, amgr, now(), now(), 'aal2'::auth.aal_level from ctx union all
select '00000000-0000-4000-8000-00000000e307'::uuid, aexe, now(), now(), 'aal2'::auth.aal_level from ctx;
-- Demo addresses end in .invalid and never get mail; give the inventory manager and the owner a
-- deliverable-looking address inside this transaction only.
set local session_replication_role = replica;
update public.profiles set email = 'report-mgr@example.com' where id = (select mgr from ctx);
update public.profiles set email = 'report-owner@example.com' where id = (select owner from ctx);
set local session_replication_role = origin;
create temp table t(k text primary key, v jsonb);
grant select on ctx to authenticated;
grant all on t to authenticated;
set local role authenticated;

-- ------------------------------------------------------------------ accessory categories
-- Categories are the Accessories Manager's (owner plan 2026-12-17); Inventory no longer runs them.
select pg_temp.act_as((select exe from ctx), '00000000-0000-4000-8000-00000000e304');
select pg_temp.expect(not (public.get_accessory_categories() ->> 'can_add')::boolean
    and jsonb_array_length(public.get_accessory_categories() -> 'categories') >= 5,
  'an inventory executive sees the categories but cannot add one');
select pg_temp.expect_error($$select public.add_accessory_category('Wraps')$$, 'ACCESSORIES_LEAD_REQUIRED',
  'an inventory executive cannot add a category');
select pg_temp.act_as((select aexe from ctx), '00000000-0000-4000-8000-00000000e307');
select pg_temp.expect(not (public.get_accessory_categories() ->> 'can_add')::boolean,
  'the Accessories Executive cannot add one either');
select pg_temp.act_as((select amgr from ctx), '00000000-0000-4000-8000-00000000e306');
select pg_temp.expect((public.get_accessory_categories() ->> 'can_add')::boolean, 'the Accessories Manager may add one');
insert into t values ('cat', public.add_accessory_category('  Lighting   kits '));
select pg_temp.expect((select v ->> 'key' = 'LIGHTING_KITS' and v ->> 'name' = 'Lighting kits' from t where k = 'cat'),
  'adding "Lighting kits" makes key LIGHTING_KITS with a tidy name');
select pg_temp.expect_error($$select public.add_accessory_category('lighting KITS')$$, 'ACCESSORY_CATEGORY_EXISTS',
  'the same name again is refused');
select pg_temp.expect((public.upsert_accessory(null, 'Fog lamp kit', 'TEST-FOG-1', 'LIGHTING_KITS', 2500, 4, true, true, null, false) ->> 'category') = 'LIGHTING_KITS',
  'an accessory can be saved in the new category');
select pg_temp.expect_error($$select public.upsert_accessory(null, 'Bad', 'TEST-BAD-1', 'NOT_A_CATEGORY', 10, 1, true, true, null, false)$$,
  'ACCESSORY_CATEGORY_UNKNOWN', 'an unknown category is refused');
select pg_temp.act_as((select sc from ctx), '00000000-0000-4000-8000-00000000e305');
select pg_temp.expect_error($$select public.add_accessory_category('Wraps')$$, 'ACCESSORIES_LEAD_REQUIRED',
  'a Sales Consultant cannot add a category directly');
insert into t select 'catreq', public.request_master_data('CATEGORY', jsonb_build_object('name', 'Wraps'), 'For a booked customer', 'OTHER', null);
select pg_temp.expect(not exists (select 1 from public.notifications where resource_id = (select (v ->> 'id')::uuid from t where k = 'catreq')
                                    and user_id in ((select aexe from ctx), (select mgr from ctx))),
  'only people who can decide are told about the request');
select pg_temp.act_as((select mgr from ctx), '00000000-0000-4000-8000-00000000e303');
select pg_temp.expect_error(format('select public.decide_master_data_request(%L, 1, %L, null)', (select v ->> 'id' from t where k = 'catreq'),
    'APPROVE'),
  'MASTER_DATA_DECIDE_NOT_ALLOWED', 'the inventory manager no longer decides category requests');
select pg_temp.act_as((select amgr from ctx), '00000000-0000-4000-8000-00000000e306');
select pg_temp.expect((public.decide_master_data_request((select (v ->> 'id')::uuid from t where k = 'catreq'),
    (select version from public.master_data_requests where id = (select (v ->> 'id')::uuid from t where k = 'catreq')), 'APPROVE', null) ->> 'status') = 'APPROVED',
  'the Accessories Manager approves the category request');
select pg_temp.expect(exists (select 1 from jsonb_array_elements(public.get_accessory_categories() -> 'categories') c where c ->> 'key' = 'WRAPS'),
  'the approved category is in the list');

-- ------------------------------------------------------------------ report email settings
select pg_temp.act_as((select admin from ctx), '00000000-0000-4000-8000-00000000e301');
select pg_temp.expect((public.get_report_email_settings() ->> 'can_edit')::boolean, 'a Client Admin can edit the settings');
insert into t values ('set', public.set_report_email_settings(true, true, array['inventory_manager', 'business_owner', 'made_up'], 0));
select pg_temp.expect((public.get_report_email_settings() ->> 'recipients')::int = 2,
  'two people with a working address receive them (demo .invalid addresses are left out)');
select pg_temp.expect_error($$select public.set_report_email_settings(false, false, '{}', 0)$$, 'REPORT_EMAIL_SETTINGS_CHANGED',
  'saving over someone else''s change is refused');
select pg_temp.expect((public.preview_report_email('WEEKLY', 'inventory_manager') ->> 'html') like '%Your executives%',
  'the inventory manager''s preview has the per-executive table');
select pg_temp.expect((public.preview_report_email('MONTHLY', 'showroom_manager') ->> 'html') like '%Your people%',
  'the sales manager''s preview has the per-person table');
select pg_temp.expect((public.preview_report_email('MONTHLY', 'finance_manager') ->> 'subject') like '%Monthly report%',
  'the finance manager''s monthly preview renders');
select pg_temp.act_as((select owner from ctx), '00000000-0000-4000-8000-00000000e302');
select pg_temp.expect(not (public.get_report_email_settings() ->> 'can_edit')::boolean,
  'the Business Owner sees the settings read-only');
select pg_temp.expect_error($$select public.send_report_emails_now('WEEKLY')$$, 'REPORT_EMAIL_CLIENT_ADMIN_ONLY',
  'the Business Owner cannot send them');
select pg_temp.act_as((select exe from ctx), '00000000-0000-4000-8000-00000000e304');
select pg_temp.expect_error($$select public.get_report_email_settings()$$, 'REPORT_EMAIL_NOT_ALLOWED',
  'an inventory executive cannot open the settings');

-- ------------------------------------------------------------------ scheduling and sending
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
-- 2026-12-09 is a Wednesday: nothing is due.
select pg_temp.expect(public.queue_due_report_emails('2026-12-09 10:00+05:30') = 0
    or not exists (select 1 from public.report_email_runs, ctx where organization_id = ctx.org),
  'nothing is queued on a Wednesday');
-- Monday 14 Dec 08:30 IST: too early; 09:05: last week and (not the 1st) no monthly.
select pg_temp.expect((select count(*) from public.report_email_runs, ctx where organization_id = ctx.org) = 0
    and public.queue_due_report_emails('2026-12-14 08:30+05:30') >= 0
    and (select count(*) from public.report_email_runs, ctx where organization_id = ctx.org) = 0,
  'nothing is queued before 9 am on Monday');
select public.queue_due_report_emails('2026-12-14 09:05+05:30');
select pg_temp.expect((select count(*) = 2 and bool_and(period_kind = 'WEEKLY' and period_start = '2026-12-07' and period_end = '2026-12-13')
    from public.report_email_runs, ctx where organization_id = ctx.org),
  'Monday 9:05 queues last week (7–13 Dec) for the two recipients');
select public.queue_due_report_emails('2026-12-14 11:00+05:30');
select pg_temp.expect((select count(*) from public.report_email_runs, ctx where organization_id = ctx.org) = 2,
  'running again the same Monday queues nothing more');
select public.queue_due_report_emails('2027-01-01 09:30+05:30');
select pg_temp.expect((select count(*) from public.report_email_runs, ctx where organization_id = ctx.org
    and period_kind = 'MONTHLY' and period_start = '2026-12-01' and period_end = '2026-12-31') = 2,
  'the 1st of January queues December');
insert into t values ('claim', public.claim_report_emails(50, 'https://dealercrm.in'));
select pg_temp.expect((select jsonb_array_length(v) >= 4 and bool_and(item ->> 'html' like '%https://dealercrm.in/%'
      and item ->> 'recipient' like '%@example.com')
    from t, jsonb_array_elements(t.v) item where k = 'claim' group by t.v),
  'claiming returns the rendered emails with the CRM link');
select public.complete_report_email((v -> 0 ->> 'id')::uuid, 'brevo-msg-1') from t where k = 'claim';
select public.complete_report_email((v -> 1 ->> 'id')::uuid, null, 'BREVO_UNREACHABLE', true) from t where k = 'claim';
select public.complete_report_email((v -> 2 ->> 'id')::uuid, null, 'BREVO_REJECTED', false) from t where k = 'claim';
select pg_temp.expect((select status = 'SENT' and sent_at is not null and provider_message_id = 'brevo-msg-1'
    from public.report_email_runs, t where t.k = 'claim' and id = (t.v -> 0 ->> 'id')::uuid),
  'a sent email is marked sent with Brevo''s message id');
select pg_temp.expect((select status = 'QUEUED' and next_attempt_at > now()
    from public.report_email_runs, t where t.k = 'claim' and id = (t.v -> 1 ->> 'id')::uuid),
  'a temporary failure goes back to the queue for later');
select pg_temp.expect((select status = 'FAILED' and error_code = 'BREVO_REJECTED'
    from public.report_email_runs, t where t.k = 'claim' and id = (t.v -> 2 ->> 'id')::uuid),
  'a refused email is marked failed with the reason');

set local role authenticated;
select pg_temp.act_as((select admin from ctx), '00000000-0000-4000-8000-00000000e301');
select pg_temp.expect((select jsonb_array_length(public.get_report_email_settings() -> 'runs') >= 2),
  'the settings card lists the recent sends');
select pg_temp.expect((public.send_report_emails_now('WEEKLY') ->> 'recipients')::int = 2,
  'Send now queues one email per recipient');
select pg_temp.expect_error($$select public.send_report_emails_now('WEEKLY')$$, 'REPORT_EMAIL_SENT_RECENTLY',
  'Send now twice within 10 minutes is refused');
select pg_temp.expect((select count(*) from public.audit_logs, ctx where audit_logs.organization_id = ctx.org
    and action in ('report_email.settings_changed', 'report_email.sent_now') and created_at >= now()) >= 2,
  'changes and sends are audited');

rollback;
\echo 'report emails and categories: all passed'
