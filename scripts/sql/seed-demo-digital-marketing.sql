-- Demo data for the Digital Marketing desk, "Go Digital Demo Motors (Test Only)" only.
-- Undo with scripts/sql/unseed-demo-digital-marketing.sql. Needs the Digital Marketing Executive demo
-- user (scripts/sql/demo-digital-marketing-executive-users.sql).
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/seed-demo-digital-marketing.sql
--
-- Nothing here can reach a real page or customer:
--   * published history is written with no connected account, so the metrics reader never asks a
--     provider about it;
--   * new posts are only drafts, waiting for approval or not approved: none is in the publish queue;
--   * the bulk email waits for the Manager; nothing is sent unless someone approves it;
--   * Google Ads numbers are sample campaigns typed in (no connection), named "Sample · …".
-- What it gives the desk: three weeks of published posts with likes and views, two posts waiting
-- for the Manager, a draft, one sent back with a reason, a bulk email waiting, Google campaigns
-- next to the real Meta ones, two dealership dates and one quiet source.
-- One marketing_events row (event 'demo_seed') keeps the ids of everything added for the unseed.

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.profiles where email = 'digital-marketing-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'digital-marketing-executive@demo.go-digital.invalid') as exe,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.connected_accounts where organization_id = organization_row.id and provider_key = 'meta'
     and status = 'CONNECTED' and deleted_at is null order by created_at limit 1) as meta,
  (select id from public.templates where organization_id = organization_row.id and channel = 'EMAIL'
     and upper(status) = 'APPROVED' and deleted_at is null order by created_at limit 1) as email_template
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

do $check$
begin
  if (select count(*) from ctx where org is not null and mgr is not null and exe is not null
        and demo is not null and meta is not null) <> 1 then
    raise exception 'Demo organization, branch, Meta connection or Digital Marketing demo users not found';
  end if;
  if exists (select 1 from public.marketing_events event_row, ctx
             where event_row.organization_id = ctx.org and event_row.event = 'demo_seed') then
    raise exception 'Digital Marketing demo data is already seeded; run unseed-demo-digital-marketing.sql first';
  end if;
end;
$check$;

create temp table seed_sessions on commit drop as
select gen_random_uuid() as id, mgr as user_id from ctx union all
select gen_random_uuid(), exe from ctx;
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select id, user_id, now(), now(), 'aal2'::auth.aal_level from seed_sessions;
create function pg_temp.act_as(target_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', target_user, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', (select id from seed_sessions where user_id = target_user))::text, true);
$$;
create temp table added (kind text, id uuid) on commit drop;

do $seed$
declare
  c record;
  started timestamptz := now();
  group_id uuid;
  result jsonb;
  item record;
  campaign_id uuid;
  day integer;
  local_day date := (now() at time zone 'Asia/Kolkata')::date;
begin
  select * into c from ctx;

  -- ---------------------------------------------------------------- published history (no account)
  for item in select * from (values
    ('Weekend test drive camp', 20, array['FACEBOOK', 'INSTAGRAM'], 'Book a test drive this weekend at our Bengaluru showroom. Free car wash for every visitor!', 'exe', null::text),
    ('Customer delivery · Harrier', 16, array['FACEBOOK'], 'Congratulations to the Rao family on their new Harrier! Welcome to the family.', 'exe', null),
    ('Nexon EV: your range questions', 12, array['FACEBOOK', 'LINKEDIN'], 'How far does the Nexon EV really go on a charge? Our product expert answers the five questions we hear most.', 'mgr', null),
    ('Service camp this Sunday', 8, array['GOOGLE_BUSINESS_PROFILE'], 'Free 30-point check-up this Sunday, 9 am to 5 pm. Walk in with your car.', 'exe', null),
    ('Curvv launch teaser', 4, array['FACEBOOK', 'INSTAGRAM'], 'Something new is arriving in our showroom. Can you guess?', 'exe', 'INSTAGRAM')
  ) as rows(title, days_ago, platforms, body, author, failed_platform) loop
    insert into public.social_post_groups (organization_id, branch_id, title, scheduled_for, status, submitted_at,
      approved_by, approved_at, created_by, created_at, updated_at)
    values (c.org, c.demo, item.title, now() - make_interval(days => item.days_ago), 'APPROVED',
      now() - make_interval(days => item.days_ago + 1), c.mgr, now() - make_interval(days => item.days_ago + 1),
      case item.author when 'mgr' then c.mgr else c.exe end, now() - make_interval(days => item.days_ago + 2),
      now() - make_interval(days => item.days_ago))
    returning id into group_id;
    insert into added values ('group', group_id);
    insert into public.social_posts (organization_id, branch_id, platform, content, status, scheduled_for, published_at,
      provider_post_id, safe_error_code, metrics, metrics_synced_at, created_by, group_id, approved_by, approved_at,
      created_at, updated_at)
    select c.org, c.demo, platform,
      case platform when 'LINKEDIN' then item.body || ' #ElectricVehicles #TataMotors' else item.body end,
      case when platform = item.failed_platform then 'FAILED' else 'PUBLISHED' end,
      now() - make_interval(days => item.days_ago),
      case when platform = item.failed_platform then null else now() - make_interval(days => item.days_ago) end,
      case when platform = item.failed_platform then null else 'demo-' || substr(md5(item.title || platform), 1, 12) end,
      case when platform = item.failed_platform then 'SOCIAL_PROVIDER_REJECTED' end,
      case when platform = item.failed_platform then '{}'::jsonb
           else jsonb_build_object('likes', 40 + (abs(hashtext(item.title || platform)) % 260),
             'comments', 3 + (abs(hashtext(platform || item.title)) % 40),
             'shares', 1 + (abs(hashtext(item.title)) % 25),
             'views', 900 + (abs(hashtext(item.body || platform)) % 6000),
             'clicks', 20 + (abs(hashtext(platform)) % 140)) end,
      now() - make_interval(days => greatest(item.days_ago - 1, 0)),
      case item.author when 'mgr' then c.mgr else c.exe end, group_id, c.mgr,
      now() - make_interval(days => item.days_ago + 1), now() - make_interval(days => item.days_ago + 2), now()
    from unnest(item.platforms) as platform;
    insert into public.marketing_events (organization_id, post_group_id, event, actor_id, created_at)
    values (c.org, group_id, 'approved', c.mgr, now() - make_interval(days => item.days_ago + 1));
  end loop;

  -- ---------------------------------------------------------------- planned posts (never queued)
  perform pg_temp.act_as(c.exe);
  for item in select * from (values
    ('Christmas family offer', 7, 'Celebrate Christmas with a family drive. Visit us for festive offers on the Punch and Nexon.', 'Checked the offer with Sales.'),
    ('Year-end price protection', 13, 'Book before 31 December and keep this year''s price. Ask us how.', null)
  ) as rows(title, days_ahead, body, note) loop
    result := public.save_post_group(null, null, jsonb_build_object('title', item.title, 'branch_id', c.demo,
      'scheduled_for', ((local_day + item.days_ahead)::timestamp + time '10:00') at time zone 'Asia/Kolkata',
      'note', item.note,
      'posts', jsonb_build_array(jsonb_build_object('platform', 'FACEBOOK', 'content', item.body, 'connected_account_id', c.meta))),
      'SUBMIT', gen_random_uuid());
    insert into added values ('group', (result ->> 'id')::uuid);
  end loop;

  result := public.save_post_group(null, null, jsonb_build_object('title', 'New Year launch countdown', 'branch_id', c.demo,
    'scheduled_for', ((local_day + 15)::timestamp + time '18:00') at time zone 'Asia/Kolkata',
    'posts', jsonb_build_array(
      jsonb_build_object('platform', 'FACEBOOK', 'content', '3 days to go. Something big lands in January.', 'connected_account_id', c.meta),
      jsonb_build_object('platform', 'INSTAGRAM', 'content', '3 days. #NewYearNewCar', 'connected_account_id', c.meta))),
    'DRAFT', gen_random_uuid());
  insert into added values ('group', (result ->> 'id')::uuid);

  result := public.save_post_group(null, null, jsonb_build_object('title', 'Pongal service camp', 'branch_id', c.demo,
    'scheduled_for', ((local_day + 25)::timestamp + time '09:00') at time zone 'Asia/Kolkata',
    'posts', jsonb_build_array(jsonb_build_object('platform', 'FACEBOOK',
      'content', 'Pongal service camp: 20% off labour this week only!', 'connected_account_id', c.meta))),
    'SUBMIT', gen_random_uuid());
  group_id := (result ->> 'id')::uuid;
  insert into added values ('group', group_id);
  perform pg_temp.act_as(c.mgr);
  perform public.decide_marketing_item((select id from public.marketing_approval_requests
    where kind = 'POST_GROUP' and resource_id = group_id and status = 'PENDING'), false,
    'The 20% labour offer is not approved by the Service Manager; check the offer first.');

  -- ---------------------------------------------------------------- a bulk email waiting
  if c.email_template is not null then
    perform pg_temp.act_as(c.exe);
    result := public.create_bulk_campaign('Year-end email to HOT leads', 'EMAIL', c.email_template, '{}'::jsonb,
      null, c.demo, '{"temperature": ["HOT"], "created_within_days": 180}'::jsonb, gen_random_uuid(),
      ((local_day + 6)::timestamp + time '10:30') at time zone 'Asia/Kolkata');
    insert into added values ('bulk', (result ->> 'id')::uuid);
  end if;

  -- ---------------------------------------------------------------- sample Google Ads campaigns
  for item in select * from (values
    ('Sample · Search · Nexon', 1800, 4200, 160, 6.0),
    ('Sample · Performance Max · SUVs', 2600, 9800, 210, 4.5),
    ('Sample · Search · Service bookings', 600, 1500, 70, 3.0)
  ) as rows(name, daily_spend, daily_impressions, daily_clicks, daily_conversions) loop
    insert into public.marketing_campaigns (organization_id, branch_id, name, platform, canonical_source, status,
      starts_on, budget_amount, currency_code, notes, created_by)
    values (c.org, c.demo, item.name, 'GOOGLE_ADS', 'Google Ads', 'ACTIVE', local_day - 30, item.daily_spend * 31,
      'INR', 'Sample numbers for the demo; not from Google.', c.mgr)
    returning id into campaign_id;
    insert into added values ('campaign', campaign_id);
    for day in 1 .. 30 loop
      insert into public.marketing_campaign_daily_metrics (organization_id, campaign_id, metric_date, spend_amount,
        impressions, clicks, conversions, data_source, recorded_by)
      values (c.org, campaign_id, local_day - day,
        round(item.daily_spend * (0.75 + (abs(hashtext(item.name || day)) % 50) / 100.0), 2),
        round(item.daily_impressions * (0.8 + (abs(hashtext(day || item.name)) % 40) / 100.0)),
        round(item.daily_clicks * (0.8 + (abs(hashtext(item.name || day || 'c')) % 40) / 100.0)),
        round(item.daily_conversions * (0.5 + (abs(hashtext(item.name || 'v' || day)) % 100) / 100.0), 1),
        'MANUAL', c.mgr);
    end loop;
  end loop;

  -- ---------------------------------------------------------------- dealership dates and a quiet source
  perform pg_temp.act_as(c.mgr);
  perform public.save_marketing_occasion(null, null, jsonb_build_object('date', local_day + 34, 'name', 'Curvv.ev launch day',
    'kind', 'LAUNCH', 'branch_id', c.demo, 'idea', 'Live unveiling at 6 pm; first 20 bookings get a home charger.'));
  perform public.save_marketing_occasion(null, null, jsonb_build_object('date', local_day + 24, 'name', 'Showroom anniversary sale',
    'kind', 'EVENT', 'branch_id', c.demo, 'idea', 'Five years in Bengaluru: customer stories and a weekend of offers.'));
  insert into added select 'occasion', id from public.marketing_occasions
  where organization_id = c.org and name in ('Curvv.ev launch day', 'Showroom anniversary sale') and deleted_at is null;

  insert into public.marketing_source_alerts (organization_id, branch_id, source, alert_date, last_lead_at, average_daily, quiet_hours)
  values (c.org, c.demo, 'Justdial', local_day, now() - interval '31 hours', 4.2, 24)
  on conflict do nothing;
  insert into added select 'alert', id from public.marketing_source_alerts
  where organization_id = c.org and branch_id = c.demo and source = 'Justdial' and alert_date = local_day;

  perform set_config('request.jwt.claims', '', true);
  insert into public.marketing_events (organization_id, event, metadata)
  values (c.org, 'demo_seed', jsonb_build_object('started_at', started,
    'groups', (select coalesce(jsonb_agg(id), '[]') from added where kind = 'group'),
    'bulk', (select coalesce(jsonb_agg(id), '[]') from added where kind = 'bulk'),
    'campaigns', (select coalesce(jsonb_agg(id), '[]') from added where kind = 'campaign'),
    'occasions', (select coalesce(jsonb_agg(id), '[]') from added where kind = 'occasion'),
    'alerts', (select coalesce(jsonb_agg(id), '[]') from added where kind = 'alert')));
  raise notice 'Digital Marketing demo: % post groups, % bulk send, % Google campaigns, % dates, % quiet source',
    (select count(*) from added where kind = 'group'), (select count(*) from added where kind = 'bulk'),
    (select count(*) from added where kind = 'campaign'), (select count(*) from added where kind = 'occasion'),
    (select count(*) from added where kind = 'alert');
end;
$seed$;

delete from auth.sessions where id in (select id from seed_sessions);
commit;
