-- Digital Marketing desk end-to-end flows against the local database, as the real demo users, inside
-- one transaction that is rolled back (nothing is kept). Needs the demo organization
-- "Go Digital Demo Motors (Test Only)", its Digital Marketing Manager and the Executive
-- (scripts/sql/demo-digital-marketing-executive-users.sql).
--
--   npm run test:marketing:sql
--
-- Each check prints "ok <what>"; the first failure stops the run with "FAILED: <what>".
-- No real post, message or ad call is made: the publish and send queues are only claimed, never sent.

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
create function pg_temp.as_service() returns void language sql as $$
  select set_config('request.jwt.claims', '{"role":"service_role"}', true);
$$;
create function pg_temp.grp(group_id uuid) returns setof public.social_post_groups language sql as $$
  select * from public.social_post_groups where id = group_id;
$$;
create function pg_temp.gv(group_id uuid) returns bigint language sql as $$
  select version from public.social_post_groups where id = group_id;
$$;

-- ------------------------------------------------------------------ setup
select o.id as org from public.organizations o where o.name = 'Go Digital Demo Motors (Test Only)' \gset
select id as mgr from public.profiles where email = 'digital-marketing-manager@demo.go-digital.invalid' \gset
select id as exe from public.profiles where email = 'digital-marketing-executive@demo.go-digital.invalid' \gset
select id as tc from public.profiles where email = 'telecaller-bdc-2@demo.go-digital.invalid' \gset
select id as other_mgr from public.profiles where email = 'digital-marketing-manager@sapphire.demo.go-digital.invalid' \gset
select id as demo from public.branches where organization_id = :'org' and name = 'Bengaluru Demo Showroom' \gset
select p.id as admin from public.profiles p
join public.user_role_assignments a on a.user_id = p.id and a.active
join public.roles r on r.id = a.role_id and r.role_key = 'client_admin'
where p.organization_id = :'org' and p.active limit 1 \gset
select pg_temp.expect(:'exe' <> '' and :'demo' <> '', 'the demo marketing desk and branch exist');

insert into auth.sessions (id, user_id, aal, created_at, updated_at) values
  ('00000000-0000-4000-8000-00000000e001', :'mgr', 'aal2', now(), now()),
  ('00000000-0000-4000-8000-00000000e002', :'exe', 'aal2', now(), now()),
  ('00000000-0000-4000-8000-00000000e003', :'tc', 'aal2', now(), now()),
  ('00000000-0000-4000-8000-00000000e004', :'other_mgr', 'aal2', now(), now());

-- Connections for the platforms the posts go to (rolled back with everything else).
select pg_temp.as_service();
insert into public.connected_accounts (organization_id, provider_key, display_name, scope_mode, status, created_by)
values (:'org', 'linkedin', 'Test LinkedIn page', 'ALL_BRANCHES', 'CONNECTED', :'admin')
returning id as linkedin \gset
select id as meta from public.connected_accounts
where organization_id = :'org' and provider_key = 'meta' and status = 'CONNECTED' and deleted_at is null limit 1 \gset
-- An image in the Asset Library (the file itself is never fetched: nothing is published).
insert into public.object_files (organization_id, branch_id, resource_type, resource_id, bucket, object_key,
  mime_type, size_bytes, checksum, uploaded_by, original_file_name)
values (:'org', :'demo', 'marketing_asset', gen_random_uuid(), 'test', 'marketing/test-' || gen_random_uuid() || '.png',
  'image/png', 1000, 'test', :'mgr', 'nexon-diwali.png')
returning id as asset_file \gset
insert into public.marketing_assets (organization_id, branch_id, object_file_id, name, source, created_by)
values (:'org', :'demo', :'asset_file', 'Nexon Diwali banner', 'UPLOADED', :'mgr')
returning id as asset \gset

-- ------------------------------------------------------------------ people rules
select pg_temp.act_as(:'tc', '00000000-0000-4000-8000-00000000e003');
select pg_temp.expect_error('select public.get_marketing_dashboard()', 'MARKETING_PERMISSION_REQUIRED',
  'a Telecaller cannot open the marketing desk');
select pg_temp.expect_error('select public.begin_marketing_caption()', 'MARKETING_PERMISSION_REQUIRED',
  'a Telecaller cannot ask AI for captions');

select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect((public.get_marketing_dashboard() ->> 'is_lead')::boolean = false, 'the Executive is not an approver');
select pg_temp.expect(public.begin_marketing_caption() ->> 'organization_id' = :'org', 'the Executive may ask AI for captions');
select pg_temp.expect_error($$select public.save_marketing_settings(1, '{"quiet_source_hours": 12}')$$,
  'MARKETING_LEAD_REQUIRED', 'the Executive cannot change Settings');
select pg_temp.expect_error($$select public.save_marketing_occasion(null, null, '{"date": "2027-02-14", "name": "Launch"}')$$,
  'MARKETING_LEAD_REQUIRED', 'the Executive cannot add occasions');

-- ------------------------------------------------------------------ a post for three platforms
select (public.save_post_group(null, null, jsonb_build_object(
  'title', 'Diwali on the Nexon', 'branch_id', :'demo', 'asset_id', :'asset',
  'scheduled_for', now() + interval '3 days',
  'posts', jsonb_build_array(
    jsonb_build_object('platform', 'FACEBOOK', 'content', 'Drive home the Nexon this Diwali.', 'connected_account_id', :'meta'),
    jsonb_build_object('platform', 'INSTAGRAM', 'content', 'Nexon. Diwali. Home.', 'connected_account_id', :'meta'),
    jsonb_build_object('platform', 'LINKEDIN', 'content', 'Our Diwali offer on the Nexon.', 'connected_account_id', :'linkedin'))),
  'DRAFT', gen_random_uuid()) ->> 'id') as grp1 \gset
select pg_temp.expect((select status from pg_temp.grp(:'grp1')) = 'DRAFT'
  and (select count(*) from public.social_posts where group_id = :'grp1' and status = 'DRAFT') = 3,
  'a draft holds one post per platform');

select public.save_post_group(:'grp1', pg_temp.gv(:'grp1'), jsonb_build_object(
  'title', 'Diwali on the Nexon', 'branch_id', :'demo', 'asset_id', :'asset',
  'scheduled_for', now() + interval '3 days',
  'posts', jsonb_build_array(
    jsonb_build_object('platform', 'FACEBOOK', 'content', 'Drive home the Nexon this Diwali.', 'connected_account_id', :'meta'),
    jsonb_build_object('platform', 'INSTAGRAM', 'content', 'Nexon. Diwali. Home.', 'connected_account_id', :'meta'),
    jsonb_build_object('platform', 'LINKEDIN', 'content', 'Our Diwali offer on the Nexon.', 'connected_account_id', :'linkedin'))),
  'SUBMIT', gen_random_uuid()) is not null as submitted \gset
select pg_temp.expect((select status from pg_temp.grp(:'grp1')) = 'PENDING_APPROVAL'
  and not exists (select 1 from public.social_posts where group_id = :'grp1' and status <> 'PENDING_APPROVAL')
  and not exists (select 1 from public.social_posts where group_id = :'grp1' and next_attempt_at is not null),
  'the Executive''s post waits for the Manager and is not in the publish queue');
select id as appr1 from public.marketing_approval_requests where kind = 'POST_GROUP' and resource_id = :'grp1' and status = 'PENDING' \gset
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'mgr' and resource_id = :'appr1'
  and event_type = 'marketing.approval'), 'the Manager is asked');
select pg_temp.expect_error(format('select public.decide_marketing_item(%L, true, null)', :'appr1'),
  'MARKETING_LEAD_REQUIRED', 'the Executive cannot approve their own post');
select pg_temp.expect_error(format('select public.save_post_group(%L, 1, %L, ''DRAFT'', gen_random_uuid())', :'grp1',
  jsonb_build_object('title', 'Diwali on the Nexon', 'branch_id', :'demo', 'posts', jsonb_build_array(
    jsonb_build_object('platform', 'FACEBOOK', 'content', 'Old text', 'connected_account_id', :'meta')))),
  'POST_GROUP_VERSION_CONFLICT', 'a stale edit is refused (409)');

-- The publish worker never sees a post that waits.
select pg_temp.as_service();
select pg_temp.expect(not exists (select 1 from public.claim_due_social_posts('test-worker', 25) claimed
  where claimed.id in (select id from public.social_posts where group_id = :'grp1')),
  'a waiting post is not published');

select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect_error(format('select public.decide_marketing_item(%L, false, null)', :'appr1'),
  'MARKETING_DECISION_INVALID', 'a rejection needs a reason');
select public.decide_marketing_item(:'appr1', false, 'Use the festive banner, not the plain one') is not null as rejected \gset
select pg_temp.expect((select status from pg_temp.grp(:'grp1')) = 'REJECTED'
  and (select count(*) from public.social_posts where group_id = :'grp1' and status = 'REJECTED') = 3
  and exists (select 1 from public.notifications where user_id = :'exe' and event_type = 'marketing.rejected'),
  'the Manager rejects with a reason and the Executive is told');

select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select public.save_post_group(:'grp1', pg_temp.gv(:'grp1'), jsonb_build_object(
  'title', 'Diwali on the Nexon', 'branch_id', :'demo', 'asset_id', :'asset',
  'scheduled_for', now() + interval '3 days',
  'posts', jsonb_build_array(
    jsonb_build_object('platform', 'FACEBOOK', 'content', 'Drive home the Nexon this Diwali, festive offer inside.', 'connected_account_id', :'meta'),
    jsonb_build_object('platform', 'LINKEDIN', 'content', 'Our Diwali offer on the Nexon.', 'connected_account_id', :'linkedin'))),
  'SUBMIT', gen_random_uuid()) is not null as resubmitted \gset
select pg_temp.expect((select status from pg_temp.grp(:'grp1')) = 'PENDING_APPROVAL'
  and (select count(*) from public.social_posts where group_id = :'grp1' and status = 'CANCELLED' and platform = 'INSTAGRAM') = 1,
  'edited and sent again; the platform taken out is cancelled');
select id as appr2 from public.marketing_approval_requests where kind = 'POST_GROUP' and resource_id = :'grp1' and status = 'PENDING' \gset

select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select public.decide_marketing_item(:'appr2', true, null) is not null as approved \gset
select pg_temp.expect((select status from pg_temp.grp(:'grp1')) = 'APPROVED'
  and app_private.post_group_view_status(:'grp1') = 'SCHEDULED'
  and (select count(*) from public.social_posts where group_id = :'grp1' and status = 'PUBLISH_REQUESTED'
         and next_attempt_at > now() + interval '2 days' and approved_by = :'mgr') = 2,
  'approved: both posts are queued for their time');
select pg_temp.expect_error(format('select public.decide_marketing_item(%L, true, null)', :'appr2'),
  'MARKETING_APPROVAL_ALREADY_DECIDED', 'a decision is made once (409)');

-- Calendar drag: the Manager's move keeps the approval; the Executive's asks again.
select public.reschedule_post_group(:'grp1', pg_temp.gv(:'grp1'), now() + interval '4 days') is not null as moved \gset
select pg_temp.expect((select status from pg_temp.grp(:'grp1')) = 'APPROVED'
  and (select min(next_attempt_at) from public.social_posts where group_id = :'grp1' and status = 'PUBLISH_REQUESTED')
      > now() + interval '3 days', 'the Manager moves an approved post and it stays approved');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select public.reschedule_post_group(:'grp1', pg_temp.gv(:'grp1'), now() + interval '5 days') is not null as moved_again \gset
select pg_temp.expect((select status from pg_temp.grp(:'grp1')) = 'PENDING_APPROVAL'
  and not exists (select 1 from public.social_posts where group_id = :'grp1' and status = 'PUBLISH_REQUESTED'),
  'the Executive moving it sends it back to the Manager');
select pg_temp.expect(exists (select 1 from jsonb_array_elements(public.get_content_calendar(current_date, current_date + 10) -> 'items') item
  where item ->> 'id' = :'grp1' and item ->> 'status' = 'PENDING_APPROVAL'),
  'the calendar shows it as waiting');
select public.withdraw_marketing_approval((select id from public.marketing_approval_requests
  where kind = 'POST_GROUP' and resource_id = :'grp1' and status = 'PENDING')) is not null as withdrawn \gset
select pg_temp.expect((select status from pg_temp.grp(:'grp1')) = 'DRAFT', 'the Executive takes a request back to a draft');

-- Instagram needs an image; the publish rules are the existing ones.
select pg_temp.expect_error(format($f$select public.save_post_group(null, null, %L, 'SUBMIT', gen_random_uuid())$f$,
  jsonb_build_object('title', 'No picture', 'branch_id', :'demo',
    'posts', jsonb_build_array(jsonb_build_object('platform', 'INSTAGRAM', 'content', 'Hello', 'connected_account_id', :'meta')))),
  'SOCIAL_IMAGE_REQUIRED', 'Instagram without a picture is refused');

-- The Manager's own post goes straight to the queue.
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select (public.save_post_group(null, null, jsonb_build_object('title', 'Service camp', 'branch_id', :'demo',
  'posts', jsonb_build_array(jsonb_build_object('platform', 'FACEBOOK', 'content', 'Free service camp this Sunday.',
    'connected_account_id', :'meta'))), 'SUBMIT', gen_random_uuid()) ->> 'id') as grp2 \gset
select pg_temp.expect((select status from pg_temp.grp(:'grp2')) = 'APPROVED'
  and exists (select 1 from public.social_posts where group_id = :'grp2' and status = 'PUBLISH_REQUESTED'),
  'the Manager''s post needs no approval');
select public.cancel_post_group(:'grp2', pg_temp.gv(:'grp2'), 'Camp moved') is not null as cancelled \gset
select pg_temp.expect((select status from pg_temp.grp(:'grp2')) = 'CANCELLED'
  and not exists (select 1 from public.social_posts where group_id = :'grp2' and status <> 'CANCELLED'),
  'the Manager cancels a post before it goes out');

-- The old single-post path still asks the Manager for an Executive.
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select (public.create_social_post_draft('FACEBOOK', 'Old dialog post', :'demo', gen_random_uuid()) ->> 'id') as single \gset
select public.request_social_post_publish(:'single', :'meta', null, now() + interval '1 day', gen_random_uuid()) ->> 'status' as single_status \gset
select pg_temp.expect(:'single_status' = 'PENDING_APPROVAL'
  and exists (select 1 from public.marketing_approval_requests approval_row
    join public.social_posts post_row on post_row.group_id = approval_row.resource_id
    where post_row.id = :'single' and approval_row.status = 'PENDING'),
  'a single post from the old dialog waits for the Manager too');

-- Another dealership's Manager cannot open it.
select pg_temp.act_as(:'other_mgr', '00000000-0000-4000-8000-00000000e004');
select pg_temp.expect_error(format('select public.get_post_group_detail(%L)', :'grp1'),
  'POST_GROUP_NOT_FOUND', 'another dealership cannot open the post');

-- ------------------------------------------------------------------ bulk sends
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select id as tpl from public.templates where organization_id = :'org' and channel = 'EMAIL'
  and upper(status) = 'APPROVED' and deleted_at is null limit 1 \gset
-- One customer turned DORMANT: never a recipient.
select lead_row.customer_id as dormant_customer, lead_row.id as dormant_lead
from public.leads lead_row join public.customers customer_row on customer_row.id = lead_row.customer_id
where lead_row.organization_id = :'org' and lead_row.branch_id = :'demo' and lead_row.deleted_at is null
  and customer_row.primary_email is not null and lead_row.temperature::text = 'HOT' limit 1 \gset
update public.leads set temperature = 'DORMANT' where id = :'dormant_lead';
select (public.count_bulk_audience('EMAIL', :'demo',
  '{"temperature": ["HOT", "WARM", "COLD", "DORMANT"]}'::jsonb) ->> 'people')::int as counted \gset
select (public.create_bulk_campaign('E2E festive email', 'EMAIL', :'tpl', '{}'::jsonb, null, :'demo',
  '{"temperature": ["HOT", "WARM", "COLD", "DORMANT"]}'::jsonb, gen_random_uuid(),
  now() + interval '2 hours') ->> 'id') as bulk \gset
select pg_temp.expect((select status from public.bulk_campaigns where id = :'bulk') = 'PENDING_APPROVAL'
  and (select recipient_count from public.bulk_campaigns where id = :'bulk') > 0,
  'the Executive''s bulk campaign waits for the Manager');
select pg_temp.expect((select recipient_count from public.bulk_campaigns where id = :'bulk') = :'counted'::int,
  '"About N people" before creating is the number created');
select (public.create_bulk_campaign('E2E every showroom', 'EMAIL', :'tpl', '{}'::jsonb, null, null,
  '{"temperature": ["HOT"]}'::jsonb, gen_random_uuid(), now() + interval '2 hours') ->> 'id') as bulk_null \gset
select pg_temp.expect((select branch_id from public.bulk_campaigns where id = :'bulk_null') = :'demo'::uuid,
  'a one-branch Executive''s send keeps their showroom, so they and the Manager see it');
select pg_temp.expect(not exists (select 1 from public.bulk_campaign_recipients
  where campaign_id = :'bulk' and customer_id = :'dormant_customer'), 'a DORMANT customer is never a recipient (§9.7)');

select pg_temp.as_service();
select pg_temp.expect(not exists (select 1 from public.claim_due_bulk_messages('test-worker', 200) claimed
  where claimed.campaign_id = :'bulk'), 'nothing is sent before approval');

select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select public.decide_marketing_item((select id from public.marketing_approval_requests
  where kind = 'BULK_CAMPAIGN' and resource_id = :'bulk' and status = 'PENDING'), true, null) is not null as bulk_ok \gset
select pg_temp.expect((select status from public.bulk_campaigns where id = :'bulk') = 'QUEUED', 'the Manager approves the send');
select pg_temp.as_service();
select pg_temp.expect(not exists (select 1 from public.claim_due_bulk_messages('test-worker', 200) claimed
  where claimed.campaign_id = :'bulk'), 'nothing is sent before its time');
update public.bulk_campaigns set scheduled_for = now() - interval '1 minute' where id = :'bulk';
-- A recipient re-rated DORMANT after the campaign was made is dropped at send time.
select recipient_row.customer_id as late_dormant from public.bulk_campaign_recipients recipient_row
where recipient_row.campaign_id = :'bulk' limit 1 \gset
update public.leads set temperature = 'DORMANT' where customer_id = :'late_dormant' and deleted_at is null;
select pg_temp.as_service();
select coalesce(max(app_private.customer_marketing_rank(recipient_row.customer_id)), -1) as worst,
  count(*) as claimed
from public.claim_due_bulk_messages('test-worker', 20) claimed
join public.bulk_campaign_recipients recipient_row on recipient_row.id = claimed.id
where claimed.campaign_id = :'bulk' \gset
select pg_temp.expect(:'claimed'::int > 0, 'at its time the send starts');
select pg_temp.expect((select safe_error_code from public.bulk_campaign_recipients
  where campaign_id = :'bulk' and customer_id = :'late_dormant') = 'LEAD_IS_DORMANT',
  'a customer turned DORMANT later is not sent to');
select pg_temp.expect(not exists (select 1 from public.bulk_campaign_recipients recipient_row
  where recipient_row.campaign_id = :'bulk' and recipient_row.status = 'QUEUED'
    and app_private.customer_marketing_rank(recipient_row.customer_id) < :'worst'::int),
  'HOT goes first, then WARM, then COLD (§9.7)');
-- Every message tried (here: the rest failed for good): the next claim closes the campaign.
update public.bulk_campaign_recipients set status = 'FAILED', safe_error_code = 'BULK_EMAIL_REJECTED'
where campaign_id = :'bulk' and status in ('QUEUED', 'SENDING');
select count(*) as claimed_after from public.claim_due_bulk_messages('test-worker', 1) \gset
select pg_temp.expect((select status from public.bulk_campaigns where id = :'bulk') = 'COMPLETED',
  'a campaign with nothing left to try is finished, even when its last messages failed');

-- ------------------------------------------------------------------ UI pass: festivals, guidance, review results
select id as festival from public.marketing_occasions where organization_id is null and deleted_at is null
  and occasion_date >= current_date order by occasion_date limit 1 \gset
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect_error(format('select public.set_marketing_occasion_hidden(%L, true)', :'festival'),
  'MARKETING_LEAD_REQUIRED', 'only the Manager hides a festival');
select pg_temp.expect_error($s$select public.save_ai_image_prompt_settings('x', 'y', 'z', gen_random_uuid())$s$,
  'MARKETING_LEAD_REQUIRED', 'only the Manager changes the AI image guidance');
select pg_temp.expect((public.get_review_results(current_date - 365, current_date) -> 'kpis' ->> 'reviews')::int
  = (select count(*) from public.feedback_requests where organization_id = :'org' and branch_id = :'demo'
       and rating is not null
       and coalesce(submitted_at, completed_at) >= ((current_date - 365)::timestamp at time zone 'Asia/Kolkata')),
  'Review Results counts the ratings in the Executive''s showroom');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select public.set_marketing_occasion_hidden(:'festival', true) is not null as hid \gset
select pg_temp.expect(not exists (select 1 from jsonb_array_elements(public.get_content_calendar(current_date,
  current_date + 60) -> 'items') item where item ->> 'id' = :'festival'), 'a hidden festival leaves the calendar');
select public.set_marketing_occasion_hidden(:'festival', false) is not null as shown \gset
select pg_temp.act_as(:'other_mgr', '00000000-0000-4000-8000-00000000e004');
select pg_temp.expect(not exists (select 1 from jsonb_array_elements(public.get_review_results(current_date - 365,
  current_date) -> 'latest') item where item ->> 'id' in (select id::text from public.feedback_requests
  where organization_id = :'org')), 'another dealership never sees these reviews');

-- ------------------------------------------------------------------ settings and occasions
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select (public.get_marketing_settings() ->> 'version')::bigint as sv \gset
select pg_temp.expect_error(format($f$select public.save_marketing_settings(%s, '{"quiet_source_hours": 2}')$f$, :'sv'),
  'INVALID_MARKETING_SETTINGS', 'quiet hours must be 6 to 168');
select pg_temp.expect((public.save_marketing_settings(:'sv', '{"quiet_source_hours": 12, "show_festivals": false}')
  -> 'settings' ->> 'quiet_source_hours')::int = 12, 'the Manager saves Settings');
select pg_temp.expect_error(format($f$select public.save_marketing_settings(%s, '{}')$f$, :'sv'),
  'MARKETING_SETTINGS_VERSION_CONFLICT', 'stale Settings are refused (409)');
select pg_temp.expect(not exists (select 1 from jsonb_array_elements(public.get_content_calendar('2027-10-20', '2027-11-05') -> 'items') item
  where item ->> 'kind' = 'OCCASION' and not (item ->> 'own')::boolean), 'festivals off: the calendar hides them');
select pg_temp.expect(exists (select 1 from jsonb_array_elements(public.save_marketing_occasion(null, null,
  jsonb_build_object('date', '2027-01-20', 'name', 'New Curvv launch', 'kind', 'LAUNCH', 'branch_id', :'demo'))
  -> 'occasions') item where item ->> 'name' = 'New Curvv launch'), 'the Manager adds a launch date');

-- ------------------------------------------------------------------ analytics match the leads
select pg_temp.expect((public.get_lead_analytics('BY_DAY', current_date - 60, current_date) -> 'totals' ->> 'period')::int
  = (select count(*) from public.leads where organization_id = :'org' and branch_id = :'demo' and deleted_at is null
       and created_at >= ((current_date - 60)::timestamp at time zone 'Asia/Kolkata')
       and created_at < ((current_date + 1)::timestamp at time zone 'Asia/Kolkata')),
  'Lead Analytics counts every lead in the branch');
select pg_temp.expect((select sum((item ->> 'leads')::int) from jsonb_array_elements(
    public.get_lead_analytics('QUALITY', current_date - 60, current_date) -> 'sources') item)
  = (public.get_lead_analytics('BY_DAY', current_date - 60, current_date) -> 'totals' ->> 'period')::int,
  'quality and by-day agree');
select pg_temp.expect(public.get_lead_analytics('RESPONSE', current_date - 60, current_date) ? 'hour_series'
  and public.get_lead_analytics('BRANCH_MODEL', current_date - 60, current_date) ? 'model_chart',
  'response and branch & model tabs answer');

-- ------------------------------------------------------------------ quiet-source alert
insert into public.leads (organization_id, branch_id, source, customer_name, phone, normalized_phone, created_at, updated_at)
select :'org', :'demo', 'IndiaMART', 'Quiet test ' || n, '+9190000' || lpad(n::text, 5, '0'),
  '+9190000' || lpad(n::text, 5, '0'), now() - interval '2 days' - (n || ' hours')::interval, now()
from generate_series(1, 60) n;
select pg_temp.as_service();
select public.run_marketing_source_alerts() ->> 'raised' as raised1 \gset
select public.run_marketing_source_alerts() ->> 'raised' as raised2 \gset
select pg_temp.expect(exists (select 1 from public.marketing_source_alerts where organization_id = :'org'
  and branch_id = :'demo' and source = 'IndiaMART' and resolved_at is null) and :'raised2' = '0',
  'a source that went quiet raises one alert a day');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'exe' and event_type = 'marketing.quiet_source'),
  'the desk is told');
insert into public.leads (organization_id, branch_id, source, customer_name, phone, normalized_phone, created_at, updated_at)
values (:'org', :'demo', 'IndiaMART', 'Quiet test back', '+919000099999', '+919000099999', now(), now());
select pg_temp.as_service();
select public.run_marketing_source_alerts() is not null as rerun \gset
select pg_temp.expect(not exists (select 1 from public.marketing_source_alerts where organization_id = :'org'
  and source = 'IndiaMART' and resolved_at is null), 'a new lead closes the alert');

-- ------------------------------------------------------------------ Google Ads metrics
select pg_temp.as_service();
insert into public.connected_accounts (organization_id, provider_key, display_name, scope_mode, status, created_by)
values (:'org', 'google_ads', 'Test Google Ads', 'ALL_BRANCHES', 'CONNECTED', :'admin') returning id as gads \gset
select pg_temp.as_service();
select public.apply_google_ads_metrics(:'org', :'gads', jsonb_build_array(
  jsonb_build_object('customer_id', '1234567890', 'campaign_id', '9001', 'campaign_name', 'Nexon Search', 'status', 'ENABLED',
    'date', current_date - 1, 'cost_micros', 1500000000, 'impressions', 3000, 'clicks', 90, 'conversions', 4.5),
  jsonb_build_object('customer_id', '1234567890', 'campaign_id', '9001', 'campaign_name', 'Nexon Search', 'status', 'ENABLED',
    'date', current_date - 2, 'cost_micros', 500000000, 'impressions', 1000, 'clicks', 20, 'conversions', 1),
  jsonb_build_object('campaign_id', 'bad', 'date', current_date))) ->> 'days' as days1 \gset
select public.apply_google_ads_metrics(:'org', :'gads', jsonb_build_array(
  jsonb_build_object('customer_id', '1234567890', 'campaign_id', '9001', 'campaign_name', 'Nexon Search', 'status', 'ENABLED',
    'date', current_date - 1, 'cost_micros', 1500000000, 'impressions', 3000, 'clicks', 90, 'conversions', 4.5))) is not null as again \gset
select id as gcampaign from public.marketing_campaigns where connected_account_id = :'gads' \gset
select pg_temp.expect(:'days1' = '2' and (select count(*) from public.marketing_campaigns where connected_account_id = :'gads') = 1
  and (select sum(spend_amount) from public.marketing_campaign_daily_metrics where campaign_id = :'gcampaign') = 2000
  and (select sum(conversions) from public.marketing_campaign_daily_metrics where campaign_id = :'gcampaign') = 5.5,
  'Google spend is written once per campaign and day (micros to rupees)');
select pg_temp.expect((select last_error_code is null and last_synced_at is not null from public.marketing_ad_syncs
  where connected_account_id = :'gads'), 'the sync is recorded');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect((public.get_ad_campaigns_page('GOOGLE_ADS', current_date - 7, current_date) -> 'kpis' ->> 'spend')::numeric >= 2000,
  'the Ads page shows Google spend');
select pg_temp.expect(public.request_ad_sync(:'gads') ? 'sync_requested_at', '"Sync now" is recorded');

-- ------------------------------------------------------------------ reports and credits
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect_error($$select public.request_report_export('MKT_APPROVALS')$$,
  'REPORT_EXPORT_PERMISSION_REQUIRED', 'the Approvals report is the Manager''s');
select pg_temp.expect(public.request_report_export('MKT_LEADS_BY_DAY') is not null, 'the Executive downloads lead reports');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect(public.request_report_export('MKT_APPROVALS') is not null, 'the Manager downloads the Approvals report');
select public.request_report_export('MKT_SOURCE_QUALITY', null, gen_random_uuid(), 'CSV', current_date - 60, current_date)
  is not null as asked \gset
select pg_temp.expect(jsonb_array_length(app_private.marketing_report_rows((select export_row from public.report_exports export_row
  where export_row.requested_by = :'mgr' and export_row.report_key = 'MKT_SOURCE_QUALITY'
  order by export_row.created_at desc limit 1))) > 0, 'the source quality report has rows');

select pg_temp.as_service();
select public.reserve_ai_credits(:'org', 1, 'MARKETING_CAPTION', 'caption:test-' || gen_random_uuid()) as reservation \gset
select public.reverse_ai_credit_reservation(:'reservation') is not null as reversed \gset
select pg_temp.expect(:'reversed' = 't', 'a caption Credit is refunded when AI fails');

rollback;
