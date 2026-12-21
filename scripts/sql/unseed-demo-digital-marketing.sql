-- Removes what scripts/sql/seed-demo-digital-marketing.sql added to "Go Digital Demo Motors (Test
-- Only)", using the ids it kept in its 'demo_seed' marketing_events row. Nothing else is touched.
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/unseed-demo-digital-marketing.sql

begin;

create temp table seed on commit drop as
select event_row.id as event_id, event_row.organization_id as org, event_row.metadata
from public.marketing_events event_row
join public.organizations organization_row on organization_row.id = event_row.organization_id
where organization_row.name = 'Go Digital Demo Motors (Test Only)' and event_row.event = 'demo_seed';

do $check$
begin
  if (select count(*) from seed) <> 1 then
    raise exception 'No Digital Marketing demo seed found';
  end if;
end;
$check$;

create temp table seeded on commit drop as
select 'group' as kind, value::uuid as id from seed, jsonb_array_elements_text(seed.metadata -> 'groups')
union all select 'bulk', value::uuid from seed, jsonb_array_elements_text(seed.metadata -> 'bulk')
union all select 'campaign', value::uuid from seed, jsonb_array_elements_text(seed.metadata -> 'campaigns')
union all select 'occasion', value::uuid from seed, jsonb_array_elements_text(seed.metadata -> 'occasions')
union all select 'alert', value::uuid from seed, jsonb_array_elements_text(seed.metadata -> 'alerts');

create temp table approvals on commit drop as
select approval_row.id from public.marketing_approval_requests approval_row
where approval_row.resource_id in (select id from seeded where kind in ('group', 'bulk'));

delete from public.notifications
where organization_id = (select org from seed)
  and (resource_id in (select id from seeded) or resource_id in (select id from approvals));
delete from public.marketing_events
where post_group_id in (select id from seeded where kind = 'group')
   or bulk_campaign_id in (select id from seeded where kind = 'bulk')
   or approval_id in (select id from approvals);
delete from public.marketing_approval_requests where id in (select id from approvals);
delete from public.social_posts where group_id in (select id from seeded where kind = 'group');
delete from public.social_post_groups where id in (select id from seeded where kind = 'group');
delete from public.bulk_campaign_recipients where campaign_id in (select id from seeded where kind = 'bulk');
delete from public.bulk_campaigns where id in (select id from seeded where kind = 'bulk');
delete from public.marketing_campaign_daily_metrics where campaign_id in (select id from seeded where kind = 'campaign');
delete from public.marketing_campaigns where id in (select id from seeded where kind = 'campaign');
delete from public.marketing_occasions where id in (select id from seeded where kind = 'occasion');
delete from public.marketing_source_alerts where id in (select id from seeded where kind = 'alert');
delete from public.marketing_events where id = (select event_id from seed);

select format('Digital Marketing demo removed: %s post groups, %s bulk sends, %s campaigns',
  (select count(*) from seeded where kind = 'group'), (select count(*) from seeded where kind = 'bulk'),
  (select count(*) from seeded where kind = 'campaign')) as removed;

commit;
