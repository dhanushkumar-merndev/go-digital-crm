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
-- Bulk list search and filters run on the server (UI audit 2026-12-21).
select pg_temp.expect(exists (select 1 from jsonb_array_elements(public.get_bulk_campaigns_page('ALL', 1, 25,
    'festive EMAIL', null, null) -> 'records') row_item where row_item ->> 'id' = :'bulk')
  and not exists (select 1 from jsonb_array_elements(public.get_bulk_campaigns_page('ALL', 1, 25,
    'festive', null, null) -> 'records') row_item where row_item ->> 'id' = :'bulk_null'),
  'bulk list search finds a campaign by name, case ignored, and leaves out the rest');
select pg_temp.expect((public.get_bulk_campaigns_page('ALL', 1, 25, null, 'SMS', null) -> 'records')
    @? ('$[*] ? (@.id == "' || :'bulk' || '")')::jsonpath is false
  and (public.get_bulk_campaigns_page('ALL', 1, 25, null, 'email', :'demo') -> 'records')
    @? ('$[*] ? (@.id == "' || :'bulk' || '")')::jsonpath,
  'bulk list filters by channel and showroom');
select pg_temp.expect((public.get_bulk_campaigns_page('ALL', 1, 25, '100%_off', null, null) ->> 'total')::int = 0
  and (public.get_bulk_campaigns_page('ALL', 1, 25, '100%_off', null, null) -> 'counts' ->> 'ALL')::int = 0,
  'a % or _ in the search is a letter, not a wildcard, and the tab counts follow the search');
select pg_temp.expect_error($$select public.get_bulk_campaigns_page('ALL', 1, 25, null, 'FAX', null)$$,
  'INVALID_BULK_CAMPAIGN_FILTER', 'an unknown channel is refused');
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
-- The demo dealership's sample ads step aside, so the lists below hold only the ones made here.
delete from public.marketing_campaign_daily_metrics m using public.marketing_campaigns c
  where c.id = m.campaign_id and c.organization_id = :'org' and c.platform = 'GOOGLE_ADS';
delete from public.marketing_campaigns where organization_id = :'org' and platform = 'GOOGLE_ADS';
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
select pg_temp.expect_error($$select public.finish_marketing_ad_sync(gen_random_uuid(), gen_random_uuid(), 1)$$,
  'SERVICE_ROLE_REQUIRED', 'only the sync ends a read');
select pg_temp.as_service();
select public.finish_marketing_ad_sync(:'org', :'gads', 3) as ended \gset
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect((select item ->> 'last_finished_at' is not null and item ->> 'last_campaign_count' = '3'
  from jsonb_array_elements(public.get_ad_campaigns_page('GOOGLE_ADS', current_date - 7, current_date) -> 'connections') item
  where item ->> 'id' = :'gads'), 'the page hears that the read ended and what it found');

-- ------------------------------------------------------------------ ads inside a campaign
select pg_temp.expect_error($$select public.apply_marketing_ads(gen_random_uuid(), gen_random_uuid(), '[]', '[]')$$,
  'SERVICE_ROLE_REQUIRED', 'only the sync writes ads');
select pg_temp.as_service();
select public.apply_google_ads_metrics(:'org', :'gads', jsonb_build_array(
  jsonb_build_object('campaign_id', '9001', 'campaign_name', 'Nexon Search', 'status', 'ENABLED', 'channel_type', 'SEARCH',
    'budget_micros', 750000000, 'date', current_date - 1, 'cost_micros', 1500000000, 'impressions', 3000, 'clicks', 90, 'conversions', 4.5),
  jsonb_build_object('campaign_id', '9002', 'campaign_name', 'Harrier Display', 'status', 'PAUSED',
    'date', current_date - 12, 'cost_micros', 900000000, 'impressions', 9000, 'clicks', 30, 'conversions', 9))) is not null as more \gset
select public.apply_marketing_ads(:'org', :'gads', jsonb_build_array(
    jsonb_build_object('id', '71', 'campaign_id', '9001', 'name', 'Book a drive', 'status', 'ENABLED', 'preview_url', 'https://dealer.example/n',
      'thumbnail_url', 'javascript:alert(1)'),
    jsonb_build_object('id', '72', 'campaign_id', 'unknown', 'name', 'Orphan', 'status', 'ENABLED')),
  jsonb_build_array(
    jsonb_build_object('ad_id', '71', 'campaign_id', '9001', 'date', current_date - 1, 'spend', '1200.50', 'impressions', 2500, 'clicks', 80, 'results', 4),
    jsonb_build_object('ad_id', '71', 'campaign_id', '9001', 'date', date_trunc('month', current_date - 200)::date + 3, 'spend', '10', 'impressions', 5, 'clicks', 1, 'results', 1),
    jsonb_build_object('ad_id', '71', 'campaign_id', '9001', 'date', date_trunc('month', current_date - 200)::date + 9, 'spend', '15', 'impressions', 5, 'clicks', 1, 'results', 0))) as saved \gset
select pg_temp.expect((:'saved'::jsonb ->> 'ads') = '1' and (select count(*) = 1 and bool_and(thumbnail_url is null)
  from public.marketing_ads where organization_id = :'org' and external_ad_id in ('71', '72')), 'an ad needs its campaign, and a bad picture link is dropped');
select pg_temp.expect((select count(*) = 2 and sum(spend_amount) = 1225.50 and min(metric_date) = date_trunc('month', current_date - 200)::date
  from public.marketing_ad_daily_metrics metric_row join public.marketing_ads ad_row on ad_row.id = metric_row.ad_id
  where ad_row.external_ad_id = '71' and ad_row.organization_id = :'org'), 'old ad days fold into one monthly row and lose nothing');
select public.apply_marketing_ads(:'org', :'gads', '[]', jsonb_build_array(
  jsonb_build_object('ad_id', '71', 'campaign_id', '9001', 'date', current_date - 1, 'spend', '1300', 'impressions', 2600, 'clicks', 81, 'results', 5))) is not null as again2 \gset
select pg_temp.expect((select sum(spend_amount) = 1325 from public.marketing_ad_daily_metrics metric_row
  join public.marketing_ads ad_row on ad_row.id = metric_row.ad_id where ad_row.external_ad_id = '71' and ad_row.organization_id = :'org'),
  'reading a day again corrects it and keeps the monthly total');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select public.get_ad_campaign_detail(:'gcampaign', current_date - 7, current_date) as sheet \gset
select pg_temp.expect((:'sheet'::jsonb ->> 'objective') = 'SEARCH' and (:'sheet'::jsonb ->> 'daily_budget')::numeric = 750
  and jsonb_array_length(:'sheet'::jsonb -> 'ads') = 1 and (:'sheet'::jsonb #>> '{ads,0,spend}')::numeric = 1300
  and (:'sheet'::jsonb #>> '{figures,spend}')::numeric = 2000, 'the campaign sheet has the facts, the figures and its ads');
select pg_temp.expect((public.get_ad_campaign_list('GOOGLE_ADS', current_date - 29, current_date, null, 'nexon search') #>> '{records,0,name}') = 'Nexon Search'
  and (public.get_ad_campaign_list('GOOGLE_ADS', current_date - 29, current_date, null, 'harrier', 'ANY') ->> 'total') = '1'
  and (public.get_ad_campaign_list('GOOGLE_ADS', current_date - 29, current_date, null, 'harrier', 'AUTO') ->> 'activity') = 'RUNNING'
  and (public.get_ad_campaign_list('GOOGLE_ADS', current_date - 29, current_date, null, 'harrier', 'LAST_7') ->> 'total') = '0'
  and (public.get_ad_campaign_list('GOOGLE_ADS', current_date - 29, current_date, null, 'harrier', 'LAST_14') ->> 'total') = '1',
  'campaigns are searched and filtered by when they last ran');
select pg_temp.expect((public.get_ad_campaign_list('GOOGLE_ADS', current_date - 29, current_date, null, '', 'ANY', 'RESULTS') #>> '{records,0,name}') = 'Harrier Display'
  and (public.get_ad_campaign_list('GOOGLE_ADS', current_date - 29, current_date, null, '', 'ANY', 'SPENT') #>> '{records,0,name}') = 'Nexon Search',
  'campaigns are sorted by results or money');
select pg_temp.expect_error($$select public.get_ad_campaign_list('META', null, null, null, null, 'ANY', 'name; drop')$$,
  'INVALID_AD_QUERY', 'an unknown sort is refused');
select pg_temp.expect((public.get_ad_campaigns_page('GOOGLE_ADS', current_date - 29, current_date) #>> '{kpis,total_campaigns}')::int >= 2
  and (public.get_ad_campaigns_page('GOOGLE_ADS', current_date - 29, current_date) #>> '{kpis,results}')::numeric >= 14.5,
  'the totals count campaigns and results');
select pg_temp.act_as(:'other_mgr', '00000000-0000-4000-8000-00000000e004');
select pg_temp.expect_error(format('select public.get_ad_campaign_detail(%L, null, null)', :'gcampaign'),
  'MARKETING_CAMPAIGN_NOT_FOUND', 'another dealership cannot open the campaign');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');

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

-- ------------------------------------------------------------------ automations
select m.team_id as tc_team from public.team_members m join public.teams t on t.id = m.team_id
where m.user_id = :'tc' and m.active and t.branch_id = :'demo' limit 1 \gset
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select public.save_marketing_automation(null, null, :'demo', jsonb_build_object(
  'name', 'Test: new Facebook lead alert', 'description', null, 'event_type', 'LEAD_CREATED',
  'conditions', jsonb_build_object('sources', jsonb_build_array('Facebook'), 'models', '[]'::jsonb,
     'temperatures', '[]'::jsonb, 'stages', '[]'::jsonb),
  'actions', jsonb_build_array(jsonb_build_object('type', 'NOTIFY_OWNER', 'title', 'New Facebook lead',
     'message', 'Call them within 10 minutes', 'include_team_manager', false))),
  gen_random_uuid()) as auto_saved \gset
select (:'auto_saved'::jsonb ->> 'id') as auto_rule, (:'auto_saved'::jsonb ->> 'version') as auto_v \gset
select public.set_marketing_automation_state(:'auto_rule', 'ENABLED', :'auto_v'::bigint) is not null as auto_on \gset
select pg_temp.as_service();
insert into public.leads (organization_id, branch_id, source, customer_name, phone, normalized_phone,
  assigned_user_id, team_id, created_at, updated_at)
values (:'org', :'demo', 'Facebook', 'Automation test FB', '+919000099001', '+919000099001', :'tc', :'tc_team', now(), now()),
       (:'org', :'demo', 'Website', 'Automation test Web', '+919000099002', '+919000099002', :'tc', :'tc_team', now(), now());
select public.run_event_drip_matches(500) is not null as pass1 \gset
select pg_temp.expect((select count(*) from public.automation_runs where rule_id = :'auto_rule') = 1,
  'an automation acts on the matching lead only');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'tc'
  and title = 'New Facebook lead'), 'the lead owner gets the automation alert');
select public.run_event_drip_matches(500) is not null as pass2 \gset
select pg_temp.expect((select count(*) from public.automation_runs where rule_id = :'auto_rule') = 1,
  'the next pass does not act on the same lead again');

-- ------------------------------------------------------------------ drips
select id as email_drip from public.marketing_drip_campaigns
where organization_id = :'org' and name = 'New lead thank-you - Other (Email)' \gset
insert into public.leads (organization_id, branch_id, source, customer_name, phone, normalized_phone, email,
  assigned_user_id, team_id, created_at, updated_at)
values (:'org', :'demo', 'Other', 'Drip test', '+919000099003', '+919000099003', 'drip-test@demo.go-digital.invalid',
  :'tc', :'tc_team', now(), now()) returning id as drip_lead \gset
select public.run_event_drip_matches(500) is not null as pass3 \gset
select pg_temp.expect(exists (select 1 from public.customer_drip_enrollments e
  join public.customer_drip_messages m on m.enrollment_id = e.id
  where e.lead_id = :'drip_lead' and e.source_campaign_id = :'email_drip' and e.status = 'ACTIVE'
    and m.channel = 'EMAIL' and m.status = 'QUEUED'), 'a new lead joins the email drip with its email queued');
select id as old_drip, version as old_v from public.marketing_drip_campaigns
where organization_id = :'org' and name = 'Quotation nudge' \gset
select pg_temp.expect((select status from public.marketing_drip_campaigns where id = :'old_drip') = 'PAUSED',
  'a drip whose steps have no template is paused');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect_error(format('select public.set_marketing_drip_campaign_status(%L, %L, %s)',
  :'old_drip', 'ACTIVE', :'old_v'), 'DRIP_CAMPAIGN_HAS_NO_STEPS',
  'a drip cannot be switched on while a step has no template');

-- ------------------------------------------------- Google review link from a listing
-- Mapping a Business Profile listing fills an empty review link; a showroom that already has one
-- keeps it until an admin chooses to replace it (owner review 2026-12-21).
select pg_temp.as_service();
insert into auth.sessions (id, user_id, aal, created_at, updated_at) values
  ('00000000-0000-4000-8000-00000000e0aa', :'admin', 'aal2', now(), now());
insert into public.connected_accounts (organization_id, provider_key, display_name, scope_mode, status, created_by)
values (:'org', 'google_business_profile', 'Test listing account', 'ALL_BRANCHES', 'CONNECTED', :'admin')
returning id as gbp \gset
update public.branches set google_review_url = 'https://g.page/r/old-link/review' where id = :'demo';
insert into public.integration_branch_mappings (organization_id, connected_account_id, branch_id,
  external_resource_type, external_resource_id, mapping_metadata)
values (:'org', :'gbp', :'demo', 'GBP_LOCATION', 'locations/test-1',
  jsonb_build_object('review_url', 'https://search.google.com/local/writereview?placeid=TestPlace'));
select pg_temp.expect((select google_review_url from public.branches where id = :'demo')
  = 'https://g.page/r/old-link/review', 'mapping a listing keeps a review link the showroom already has');
select pg_temp.act_as(:'tc', '00000000-0000-4000-8000-00000000e003');
select pg_temp.expect_error(format(
  'select public.replace_branch_review_url_from_gbp(%L, %L, %L)', :'gbp', 'locations/test-1', :'demo'),
  'INTEGRATION_MANAGE_PERMISSION_REQUIRED', 'a telecaller cannot replace the review link');
select pg_temp.act_as(:'admin', '00000000-0000-4000-8000-00000000e0aa');
select pg_temp.expect((public.replace_branch_review_url_from_gbp(:'gbp', 'locations/test-1', :'demo')
  ->> 'changed')::boolean, 'the admin replaces it with the listing''s link');
select pg_temp.as_service();
select pg_temp.expect((select google_review_url from public.branches where id = :'demo')
  = 'https://search.google.com/local/writereview?placeid=TestPlace', 'the showroom now opens the listing');
select pg_temp.expect(exists (select 1 from public.audit_logs where action = 'branch.google_review_url_replaced'
  and resource_id = :'demo' and metadata ->> 'previous_url' = 'https://g.page/r/old-link/review'),
  'the replacement is audited with the old link');
select pg_temp.expect_error(format(
  'select public.replace_branch_review_url_from_gbp(%L, %L, %L)', :'gbp', 'locations/not-mapped', :'demo'),
  'GBP_LOCATION_NOT_MAPPED', 'an unmapped listing cannot set a link');

-- ------------------------------------------------- Comments & Reviews (owner plan 2026-12-22)
-- Nothing here posts: the worker's calls are played by hand, as the service.
select pg_temp.as_service();
insert into public.connected_accounts (organization_id, provider_key, display_name, scope_mode, status, created_by,
  connection_config)
values (:'org', 'meta', 'Test page', 'ALL_BRANCHES', 'CONNECTED', :'admin',
  '{"capabilities":["LEAD_INGEST","FACEBOOK_COMMENTS"],"instagram_account_id":"900"}')
returning id as page \gset
insert into public.integration_branch_mappings (organization_id, connected_account_id, branch_id,
  external_resource_type, external_resource_id)
values (:'org', :'page', :'demo', 'META_PAGE', 'test-page-1');
create function pg_temp.cid(external text) returns uuid language sql as $$
  select id from public.social_comments where external_id = external;
$$;
create function pg_temp.cst(external text) returns text language sql as $$
  select status from public.social_comments where external_id = external;
$$;
create function pg_temp.cv(external text) returns bigint language sql as $$
  select version from public.social_comments where external_id = external;
$$;
create function pg_temp.lease(external text) returns text language sql as $$
  select lease_token from public.social_comments where external_id = external;
$$;
create function pg_temp.fb(external text, words text, person text, parent text default null, age interval default '1 hour')
returns jsonb language sql as $$
  select jsonb_build_object('platform', 'FACEBOOK', 'account_id', 'test-page-1', 'external_id', external,
    'external_post_id', 'test-page-1_77', 'parent_external_id', parent, 'author_name', person,
    'author_external_id', person, 'body', words, 'commented_at', now() - age);
$$;
select pg_temp.expect((public.ingest_social_comments(:'org', :'page', jsonb_build_array(
    pg_temp.fb('c-good', 'Lovely service, thank you', 'Asha'),
    pg_temp.fb('c-bad', 'Worst delivery ever', 'Ravi'),
    pg_temp.fb('c-price', 'What is the PRICE?', 'Meena'),
    pg_temp.fb('c-price-2', 'price please', 'Meena'),
    pg_temp.fb('c-pricey', 'very pricey car', 'Kiran'),
    pg_temp.fb('c-thread', 'thanks!', 'Asha', 'c-good'),
    pg_temp.fb('c-sticker', '', 'Asha'),
    pg_temp.fb('c-old', 'old one', 'Old', null, '9 days'))) ->> 'added')::int = 8, 'eight comments come in');
select pg_temp.expect((public.ingest_social_comments(:'org', :'page', jsonb_build_array(
    pg_temp.fb('c-good', 'Lovely service, thank you', 'Asha'))) ->> 'added')::int = 0,
  'the same comment delivered twice is kept once');
select pg_temp.expect(pg_temp.cst('c-old') = 'IGNORED' and pg_temp.cst('c-sticker') = 'IGNORED',
  'comments older than 7 days and stickers are never answered');
select pg_temp.expect((select branch_id from public.social_comments where external_id = 'c-good') = :'demo',
  'a comment belongs to the showroom its page is mapped to');

select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect_error('select public.save_social_reply_rule(''FACEBOOK'', ''POSITIVE'', ''OFF'', ''Say thanks'', null, 0)',
  'MARKETING_LEAD_REQUIRED', 'the Executive cannot change the reply rules');
select pg_temp.expect_error('select public.save_social_keyword_dm_rule(null, null, ''{}'')',
  'MARKETING_LEAD_REQUIRED', 'the Executive cannot change the keyword rules');
select pg_temp.expect_error('select public.claim_social_comment_work(''someone'', 5)',
  'SERVICE_ROLE_REQUIRED', 'only the worker takes comments to answer');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select pg_temp.expect_error('select public.save_social_reply_rule(''FACEBOOK'', ''NEGATIVE'', ''AUTO'', ''Say sorry'', null, 0)',
  'NEGATIVE_REPLY_NEEDS_A_PERSON', 'a negative comment can never be set to answer itself');
select pg_temp.expect(jsonb_array_length(public.save_social_reply_rule('FACEBOOK', 'POSITIVE', 'AUTO',
  'Thank them warmly', 'Team Demo', 0) -> 'reply_rules') = 12, 'the Manager saves a reply rule');
select pg_temp.expect_error('select public.save_social_reply_rule(''FACEBOOK'', ''POSITIVE'', ''OFF'', ''Say thanks'', null, 0)',
  'SOCIAL_RULE_VERSION_CONFLICT', 'a stale reply rule is refused');
select pg_temp.expect_error('select public.save_social_keyword_dm_rule(null, null, ''{"name":"No words","keywords":["!"],"dm_text":"Hello"}'')',
  'INVALID_KEYWORD_RULE', 'a keyword rule needs a word');
select pg_temp.expect(jsonb_array_length(public.save_social_keyword_dm_rule(null, null,
  '{"name":"Price list","keywords":["Price"],"dm_text":"Hi {{name}}, here is the list","public_reply":"Sent you a message"}')
  -> 'keyword_rules') >= 1, 'the Manager saves a keyword message');

select pg_temp.as_service();
update public.social_comments set next_attempt_at = now() + interval '1 day'
where status in ('NEW', 'SENDING') and connected_account_id <> :'page';
select public.claim_social_comment_work('sql-test', 50) as work \gset
select pg_temp.expect((select count(*) from jsonb_array_elements(:'work'::jsonb) item
  where jsonb_typeof(item -> 'dm') = 'object') = 1, 'one person gets the keyword message once for a post');
select pg_temp.expect((select dm_rule_id is null from public.social_comments where external_id = 'c-pricey'),
  'a keyword matches whole words only');
select pg_temp.expect(jsonb_array_length(public.claim_social_comment_work('sql-test', 50)) = 0,
  'comments already taken are not taken twice');
select external_id as dm_first from public.social_comments where dm_started_at is not null and connected_account_id = :'page' \gset
select pg_temp.expect(public.record_social_comment_dm(pg_temp.cid(:'dm_first'), pg_temp.lease(:'dm_first'), null, 'Sent you a message')
  and pg_temp.cst(:'dm_first') = 'SENDING', 'the public reply goes out after the message');
select pg_temp.expect(public.record_social_comment_reply(pg_temp.cid(:'dm_first'), pg_temp.lease(:'dm_first'), 'r-1')
  and pg_temp.cst(:'dm_first') = 'AUTO_REPLIED', 'a keyword comment ends answered');
select pg_temp.expect(public.record_social_comment_ai(pg_temp.cid('c-good'), pg_temp.lease('c-good'), 'POSITIVE', 'AI', 'Thank you Asha')
  and pg_temp.cst('c-good') = 'SENDING', 'a positive comment is answered by itself');
select pg_temp.expect(not public.record_social_comment_ai(pg_temp.cid('c-bad'), pg_temp.lease('c-bad'), 'NEGATIVE', 'AI', 'We are sorry Ravi')
  and pg_temp.cst('c-bad') = 'NEEDS_REPLY', 'a negative comment waits for a person with a draft');
select pg_temp.expect(not public.record_social_comment_ai(pg_temp.cid('c-thread'), pg_temp.lease('c-thread'), 'POSITIVE', 'AI', 'You are welcome')
  and pg_temp.cst('c-thread') = 'IGNORED', 'a thank-you under an answer is not answered again');
select pg_temp.expect(not public.record_social_comment_ai(pg_temp.cid('c-pricey'), pg_temp.lease('c-pricey'), null, null, null, 'AI_UNAVAILABLE')
  and pg_temp.cst('c-pricey') = 'NEW', 'a comment the AI could not read is tried again');
-- The worker stopped while posting: nobody knows whether it went out, so it is not posted again.
update public.social_comments set lease_until = now() - interval '1 minute' where external_id = 'c-good';
select public.claim_social_comment_work('sql-test', 50) \gset skip_
select pg_temp.expect((select status = 'FAILED' and reply_error_code = 'SOCIAL_REPLY_UNKNOWN'
  from public.social_comments where external_id = 'c-good'), 'a reply cut off half way is never sent twice');

select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect((public.get_social_comments_page('NEEDS_REPLY', 'FACEBOOK', null, null, 'worst delivery') ->> 'total')::int = 1,
  'the Executive finds the comment that needs a reply');
select pg_temp.expect((public.get_social_comments_page('ALL') -> 'connections') @>
  '[{"platform":"FACEBOOK","name":"Test page","state":"OK"},{"platform":"INSTAGRAM","name":"Test page","state":"RECONNECT"}]',
  'the page says which accounts must reconnect');
select pg_temp.expect((public.get_marketing_dashboard() -> 'attention') @> '[{"kind":"COMMENT"}]',
  'a negative comment shows under Needs action');
select pg_temp.expect_error(format('select public.reply_social_comment(%L, %L, 0)', pg_temp.cid('c-bad'), 'Sorry'),
  'SOCIAL_COMMENT_VERSION_CONFLICT', 'a reply on a changed comment is refused');
select pg_temp.expect(public.reply_social_comment(pg_temp.cid('c-bad'), 'Sorry Ravi, please message us', pg_temp.cv('c-bad'))
  ->> 'status' = 'SENDING', 'the Executive sends a reply without approval');
select pg_temp.expect_error(format('select public.ignore_social_comment(%L, %s)', pg_temp.cid('c-bad'), pg_temp.cv('c-bad')),
  'SOCIAL_COMMENT_VERSION_CONFLICT', 'a reply on its way cannot be ignored');
select pg_temp.as_service();
select public.claim_social_comment_work('sql-test', 50) \gset skip_
select pg_temp.expect(public.record_social_comment_reply(pg_temp.cid('c-bad'), pg_temp.lease('c-bad'), null,
  'SOCIAL_PROVIDER_RATE_LIMITED', true) and pg_temp.cst('c-bad') = 'SENDING', 'a rate limit is tried again later');
update public.social_comments set next_attempt_at = now() where external_id = 'c-bad';
select public.claim_social_comment_work('sql-test', 50) \gset skip_
select pg_temp.expect(public.record_social_comment_reply(pg_temp.cid('c-bad'), pg_temp.lease('c-bad'), 'r-2')
  and pg_temp.cst('c-bad') = 'REPLIED', 'the reply is recorded as sent by the person');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect((public.get_marketing_performance(current_date - 1, current_date + 1) -> 'kpis' ->> 'comments_replied')::int >= 1,
  'My Performance counts the reply');
select pg_temp.act_as(:'tc', '00000000-0000-4000-8000-00000000e003');
select pg_temp.expect_error('select public.get_social_comments_page()', 'MARKETING_PERMISSION_REQUIRED',
  'a telecaller does not see the comments');
insert into auth.sessions (id, user_id, aal, created_at, updated_at) values
  ('00000000-0000-4000-8000-00000000e0ab', :'other_mgr', 'aal2', now(), now());
select pg_temp.act_as(:'other_mgr', '00000000-0000-4000-8000-00000000e0ab');
select pg_temp.expect_error(format('select public.get_social_comment(%L)', pg_temp.cid('c-bad')),
  'SOCIAL_COMMENT_NOT_FOUND', 'another dealership cannot open the comment');

-- ------------------------------------------------------------------ AI image brand kit
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
delete from public.ai_brand_guides where organization_id = :'org';
delete from public.ai_brand_kits where organization_id = :'org';
insert into public.object_files (id, organization_id, resource_type, resource_id, bucket, object_key,
  original_file_name, mime_type, size_bytes, checksum, uploaded_by) values
  ('00000000-0000-4000-8000-0000000b0001', :'org', 'marketing_brand', :'org', 'b', 'brand/guide.pdf', 'guide.pdf', 'application/pdf', 10, 'x', :'mgr'),
  ('00000000-0000-4000-8000-0000000b0002', :'org', 'marketing_brand', :'org', 'b', 'brand/logo.png', 'logo.png', 'image/png', 10, 'x', :'mgr'),
  ('00000000-0000-4000-8000-0000000b0003', :'org', 'marketing_asset', :'org', 'b', 'brand/other.png', 'other.png', 'image/png', 10, 'x', :'mgr');
select pg_temp.as_service();
insert into public.connected_accounts (id, organization_id, provider_key, display_name, created_by, status, scope_mode, connection_config)
values ('00000000-0000-4000-8000-0000000b00aa', :'org', 'openrouter', 'Brand test AI', :'admin', 'CONNECTED', 'ALL_BRANCHES',
  '{"models":{"text_model":"m","image_model":"i"},"capabilities":["TEXT_GENERATION","IMAGE_GENERATION"]}');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
create function pg_temp.kit(changes jsonb) returns jsonb language sql as $$
  select '{"logo_object_file_id":"00000000-0000-4000-8000-0000000b0002","logo_position":"TOP_RIGHT","logo_size":"MEDIUM",
    "footer_enabled":true,"footer_name":"Demo","footer_phone":"1","footer_address":"","footer_color":"#1D4ED8"}'::jsonb || changes;
$$;
select pg_temp.expect(public.get_ai_brand_kit() -> 'kit' ->> 'footer_name' = 'Go Digital Demo Motors (Test Only)',
  'an unsaved brand kit starts with the dealership name');
select pg_temp.expect(public.save_ai_brand_kit(pg_temp.kit('{}'), 0) ->> 'footer_color' = '#1d4ed8', 'the Manager saves the brand kit');
select pg_temp.expect_error('select public.save_ai_brand_kit(pg_temp.kit(''{}''), 0)', 'BRAND_KIT_CHANGED', 'a stale brand kit save is refused');
select pg_temp.expect_error($q$select public.save_ai_brand_kit(pg_temp.kit('{"logo_object_file_id":"00000000-0000-4000-8000-0000000b0003"}'), 1)$q$,
  'BRAND_LOGO_NOT_FOUND', 'a file from elsewhere cannot be the logo');
select pg_temp.expect_error($q$select public.save_ai_brand_kit(pg_temp.kit('{"footer_name":"","footer_phone":""}'), 1)$q$,
  'BRAND_FOOTER_EMPTY', 'an empty footer strip is refused');
select pg_temp.expect(public.authorize_object_action(:'org', null, 'marketing_brand', :'org', 'UPLOAD'), 'the Manager may upload brand files');
select pg_temp.expect_error($q$select public.request_ai_brand_guide_reading('00000000-0000-4000-8000-0000000b0002', '{}', gen_random_uuid())$q$,
  'BRAND_GUIDE_FILE_NOT_FOUND', 'only a PDF can be read as the guideline');
select public.request_ai_brand_guide_reading('00000000-0000-4000-8000-0000000b0001', array['00000000-0000-4000-8000-0000000b0002']::uuid[],
  '00000000-0000-4000-8000-0000000b0099') ->> 'id' as guide \gset
select pg_temp.expect((public.request_ai_brand_guide_reading('00000000-0000-4000-8000-0000000b0001', '{}',
  '00000000-0000-4000-8000-0000000b0099') ->> 'replayed')::boolean, 'the same request is not read twice');
select pg_temp.expect_error($q$select public.request_ai_brand_guide_reading('00000000-0000-4000-8000-0000000b0001', '{}', gen_random_uuid())$q$,
  'BRAND_GUIDE_ALREADY_READING', 'one reading at a time');
select pg_temp.expect_error('select public.claim_ai_brand_guides(''w'')', 'SERVICE_ROLE_REQUIRED', 'only the worker claims readings');
select pg_temp.as_service();
select g -> 0 ->> 'lease_token' as lease, g -> 0 -> 'pdf' ->> 'key' as pdf_key, jsonb_array_length(g -> 0 -> 'samples') as samples
from public.claim_ai_brand_guides('test') g \gset
select pg_temp.expect(:'pdf_key' = 'brand/guide.pdf' and :samples = 1, 'the worker gets the PDF and the samples');
select public.retry_ai_brand_guide(:'guide', :'lease', 'AI_PROVIDER_RATE_LIMITED', false);
select pg_temp.expect((select status from public.ai_brand_guides where id = :'guide') = 'QUEUED', 'a busy provider is tried again');
update public.ai_brand_guides set next_attempt_at = now() where id = :'guide';
select g -> 0 ->> 'lease_token' as lease from public.claim_ai_brand_guides('test') g \gset
select pg_temp.expect(not public.complete_ai_brand_guide(:'guide', 'wrong', '{"system_prompt":"x"}'), 'a lost lease cannot finish a reading');
select pg_temp.expect(public.complete_ai_brand_guide(:'guide', :'lease',
  '{"system_prompt":"AI look","poster_guide":"AI poster","image_policy":"AI policy","summary":{"tone":"warm"}}'), 'the reading is stored');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select public.save_ai_image_prompt_settings('Old look', 'Old poster', 'Old policy', gen_random_uuid());
select pg_temp.expect(public.get_ai_brand_kit() -> 'guidance' ->> 'system_prompt' = 'Old look'
  and public.get_ai_brand_kit() -> 'guide' ->> 'status' = 'READY', 'nothing changes until the Manager uses it');
select pg_temp.act_as(:'exe', '00000000-0000-4000-8000-00000000e002');
select pg_temp.expect_error(format($q$select public.use_ai_brand_guide(%L, 'x', '', '')$q$, :'guide'), 'MARKETING_LEAD_REQUIRED', 'an Executive cannot use a reading');
select pg_temp.expect_error('select public.get_ai_brand_kit()', 'MARKETING_LEAD_REQUIRED', 'an Executive does not open the brand kit');
select pg_temp.expect(not public.authorize_object_action(:'org', null, 'marketing_brand', :'org', 'UPLOAD'), 'an Executive cannot upload brand files');
select pg_temp.expect((public.get_ai_image_generation_workspace() -> 'brand' ->> 'logo')::boolean, 'an Executive sees that the logo is added');
select pg_temp.act_as(:'other_mgr', '00000000-0000-4000-8000-00000000e004');
select pg_temp.expect_error(format($q$select public.use_ai_brand_guide(%L, 'x', '', '')$q$, :'guide'), 'BRAND_GUIDE_NOT_READY', 'another dealership cannot use it');
select pg_temp.act_as(:'mgr', '00000000-0000-4000-8000-00000000e001');
select public.use_ai_brand_guide(:'guide', 'AI look, edited', 'AI poster', 'AI policy');
select pg_temp.expect(public.get_ai_brand_kit() -> 'guidance' ->> 'system_prompt' = 'AI look, edited'
  and public.get_ai_brand_kit() -> 'versions' -> 0 ->> 'source' = 'BRAND_GUIDE', 'Use this makes the edited words the guidance');
select v ->> 'id' as old_version from jsonb_array_elements(public.get_ai_brand_kit() -> 'versions') v where v ->> 'system_prompt' = 'Old look' limit 1 \gset
select public.restore_ai_image_prompt_version(:'old_version');
select pg_temp.expect(public.get_ai_brand_kit() -> 'guidance' ->> 'system_prompt' = 'Old look'
  and public.get_ai_brand_kit() -> 'versions' -> 0 ->> 'source' = 'RESTORED', 'an older guidance can be put back');
insert into public.ai_image_generations (id, organization_id, connected_account_id, prompt, template_key, object_type, style_key,
  aspect_ratio, output_count, requested_by, add_footer) values
  ('00000000-0000-4000-8000-0000000b00c1', :'org', '00000000-0000-4000-8000-0000000b00aa', 'A test picture', 'SOCIAL_POST', 'CAR_EXTERIOR',
   'REALISTIC', '1:1', 1, :'mgr', false);
select pg_temp.as_service();
select pg_temp.expect(b -> 'logo' -> 'on_light' ->> 'key' = 'brand/logo.png' and b -> 'footer' = 'null'::jsonb,
  'a picture gets the logo, and no strip when it is switched off') from public.get_ai_image_brand('00000000-0000-4000-8000-0000000b00c1') b;
-- A worker that stopped mid-way: Credits come back and the picture is queued again.
update public.ai_image_generations set status = 'RUNNING', attempts = 1, lease_token = 'L1', started_at = now() - interval '40 minutes'
where id = '00000000-0000-4000-8000-0000000b00c1';
insert into public.credit_ledger (organization_id, ledger_kind, transaction_type, amount, feature, source, reference_id, reason)
values (:'org', 'AI', 'ALLOCATION', 50, 'test', 'test', 'brand-kit-test', 'test');
select public.reserve_ai_credits(:'org', 1, 'ai_image_generation', 'ai-image:00000000-0000-4000-8000-0000000b00c1:L1') as held \gset
select app_private.release_stuck_ai_work();
select pg_temp.expect((select status from public.ai_image_generations where id = '00000000-0000-4000-8000-0000000b00c1') = 'QUEUED'
  and (select status from public.ai_credit_reservations where id = :'held') = 'REVERSED', 'work left by a stopped worker is queued again and its Credits returned');

rollback;
