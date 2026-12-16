-- Undo scripts/sql/seed-demo-customer-relationship.sql: remove the calls and complaints the seed
-- added and the escalations raised since, restore every case from its 'demo_seed' snapshot, then
-- remove the seed's events.
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/unseed-demo-customer-relationship.sql

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select min(event_row.created_at) from public.customer_care_events event_row
   where event_row.organization_id = organization_row.id and event_row.event = 'demo_seed') as seeded_at
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

do $check$
begin
  if (select seeded_at from ctx) is null then
    raise exception 'Customer Relationship demo data is not seeded';
  end if;
end;
$check$;

create temp table snapshots on commit drop as
select (event_row.metadata -> 'case' ->> 'id')::uuid as id, event_row.metadata -> 'case' as row_data
from public.customer_care_events event_row, ctx
where event_row.organization_id = ctx.org and event_row.event = 'demo_seed' and event_row.metadata ->> 'kind' = 'case';

create temp table seeded_calls on commit drop as
select jsonb_array_elements_text(event_row.metadata -> 'ids')::uuid as id
from public.customer_care_events event_row, ctx
where event_row.organization_id = ctx.org and event_row.event = 'demo_seed' and event_row.metadata ->> 'kind' = 'calls';

-- Cases the seed added, and any opened on a seeded call since.
create temp table seeded_cases on commit drop as
select jsonb_array_elements_text(event_row.metadata -> 'ids')::uuid as id
from public.customer_care_events event_row, ctx
where event_row.organization_id = ctx.org and event_row.event = 'demo_seed' and event_row.metadata ->> 'kind' = 'cases'
union
select case_row.id from public.customer_care_cases case_row
where case_row.source_call_id in (select id from seeded_calls);

-- Escalations raised on a case since the seed.
create temp table seeded_escalations on commit drop as
select case_row.escalation_id as id
from public.customer_care_cases case_row
join public.escalations escalation_row on escalation_row.id = case_row.escalation_id
cross join ctx
left join snapshots on snapshots.id = case_row.id
where escalation_row.created_at >= ctx.seeded_at
  and (case_row.id in (select id from seeded_cases)
       or (snapshots.id is not null and snapshots.row_data ->> 'escalation_id' is null));

-- Events on the seed's calls and cases, the events it added, and lines written on a seeded case
-- after the seed.
delete from public.customer_care_events event_row
using ctx
where event_row.organization_id = ctx.org
  and (event_row.call_id in (select id from seeded_calls)
       or event_row.case_id in (select id from seeded_cases)
       or event_row.metadata ? 'demo_seed_added'
       or (event_row.case_id in (select id from snapshots) and event_row.created_at > ctx.seeded_at));

update public.care_calls set case_id = null where id in (select id from seeded_calls);
update public.customer_care_cases set escalation_id = null
where escalation_id in (select id from seeded_escalations);
delete from public.escalations where id in (select id from seeded_escalations);
delete from public.complaints where customer_case_id in (select id from seeded_cases);
delete from public.customer_care_cases where id in (select id from seeded_cases);
delete from public.care_calls where id in (select id from seeded_calls);

-- Restore every column of every seeded case from its snapshot.
do $restore$
declare
  columns text;
begin
  select string_agg(format('%I = restored.%I', column_name, column_name), ', ')
  into columns
  from information_schema.columns
  where table_schema = 'public' and table_name = 'customer_care_cases' and column_name <> 'id';
  execute format(
    'update public.customer_care_cases case_row set %s
     from (select (jsonb_populate_record(null::public.customer_care_cases, snapshots.row_data)).* from snapshots) restored
     where restored.id = case_row.id', columns);
end;
$restore$;

delete from public.customer_care_events event_row
using ctx
where event_row.organization_id = ctx.org and event_row.event = 'demo_seed';

select (select count(*) from snapshots) as cases_restored, (select count(*) from seeded_calls) as calls_removed,
  (select count(*) from seeded_cases) as cases_removed, (select count(*) from seeded_escalations) as escalations_removed;

commit;
