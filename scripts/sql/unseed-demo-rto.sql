-- Undo scripts/sql/seed-demo-rto.sql: restore every case and checklist row from its 'demo_seed'
-- snapshot, then remove the payments, events and offices the seed added.
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/unseed-demo-rto.sql

begin;

create temp table ctx on commit drop as
select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)';

delete from public.rto_case_payments payment_row
using ctx
where payment_row.organization_id = ctx.org and payment_row.reference like 'DEMO-%';

do $restore$
declare
  columns text;
begin
  select string_agg(format('%1$I = snapshot.%1$I', column_name), ', ')
  into columns
  from information_schema.columns
  where table_schema = 'public' and table_name = 'rto_cases' and column_name <> 'id';
  execute format($sql$
    update public.rto_cases case_row set %s
    from public.rto_case_events event_row
    cross join lateral jsonb_populate_record(null::public.rto_cases, event_row.metadata -> 'case') snapshot
    where event_row.event = 'demo_seed' and event_row.rto_case_id = case_row.id
      and event_row.organization_id = (select org from ctx)
  $sql$, columns);

  select string_agg(format('%1$I = snapshot.%1$I', column_name), ', ')
  into columns
  from information_schema.columns
  where table_schema = 'public' and table_name = 'rto_case_documents' and column_name <> 'id';
  execute format($sql$
    update public.rto_case_documents document_row set %s
    from public.rto_case_events event_row
    cross join lateral jsonb_array_elements(event_row.metadata -> 'documents') element
    cross join lateral jsonb_populate_record(null::public.rto_case_documents, element) snapshot
    where event_row.event = 'demo_seed' and snapshot.id = document_row.id
      and event_row.organization_id = (select org from ctx)
  $sql$, columns);
end;
$restore$;

delete from public.rto_case_events event_row
using ctx
where event_row.organization_id = ctx.org
  and (event_row.event = 'demo_seed' or event_row.metadata ? 'demo_seed_added');

update public.rto_cases case_row set rto_office_id = null
from public.rto_offices office_row, ctx
where case_row.rto_office_id = office_row.id and office_row.organization_id = ctx.org
  and office_row.notes = 'demo_seed';

delete from public.rto_offices office_row
using ctx
where office_row.organization_id = ctx.org and office_row.notes = 'demo_seed';

commit;
