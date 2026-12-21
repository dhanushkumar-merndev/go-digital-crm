// Removes test bookings and everything hanging off them, for the end-to-end specs' afterAll.
//
// A booking opens a case on every desk (Finance, Insurance, RTO, Delivery, Accessories, Exchange,
// Customer Relationship), and each desk added since a spec was written left that spec's hand-made
// cleanup list short. This follows the database's own foreign keys instead, so a new desk needs no
// change here:
//   - a row that points at a removed row is removed too, its own dependants first;
//   - a loop back to a table already being removed (a finance case's chosen application) is broken
//     by clearing that link;
//   - shared master data (cars, the test-drive fleet, stock counts and transfers) is never removed:
//     a link from it is cleared when it may be, and otherwise the cleanup stops with an error.
// Notifications and timeline lines that name a removed row are removed as well. Audit rows stay,
// as they always do.
//
// The result is SQL to run inside the caller's own transaction, e.g.
//   sql(`begin; ${purgeBookingsSql("select id from public.bookings where booking_number like 'BK-E2E%'")} commit;`)
// purgeLeadsSql does the same for test leads, and for the customers made only for them;
// purgeRowsSql for any other table.

const protectedTables = [
  'public.stock_units',
  'public.test_drive_fleet_vehicles',
  'public.test_drive_appointments',
  'public.stock_count_lines',
  'public.stock_transfers',
  'public.stock_arrival_checks',
];

function purgeFunctionSql() {
  return `
create temp table if not exists e2e_purged (id uuid primary key);
create or replace function pg_temp.e2e_purge(target regclass, ids uuid[], path regclass[])
returns void language plpgsql as $purge$
declare
  link record;
  child_ids uuid[];
begin
  if ids is null or cardinality(ids) = 0 then
    return;
  end if;
  if cardinality(path) > 8 then
    raise exception 'e2e cleanup went too deep at %', target;
  end if;
  insert into e2e_purged select unnest(ids) on conflict do nothing;
  for link in
    -- Each foreign key into the target, by the column that holds the target's id.
    select c.conrelid::regclass as child, a.attname as col, a.attnotnull as required,
           exists (select 1 from pg_attribute where attrelid = c.conrelid and attname = 'id'
                   and atttypid = 'uuid'::regtype and not attisdropped) as has_id
    from pg_constraint c
    cross join lateral unnest(c.conkey, c.confkey) as k(child_col, parent_col)
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.child_col
    join pg_attribute p on p.attrelid = c.confrelid and p.attnum = k.parent_col
    where c.contype = 'f' and c.confrelid = target and p.attname = 'id'
      and c.confdeltype not in ('c', 'n', 'd')
  loop
    if link.child = target or link.child = any(path)
       or link.child::text = any(array['${protectedTables.join("','")}']) then
      if link.required then
        raise exception 'e2e cleanup cannot unlink %.% from %', link.child, link.col, target;
      end if;
      execute format('update %s set %I = null where %I = any($1)', link.child, link.col, link.col)
        using ids;
    elsif link.has_id then
      execute format('select array_agg(id) from %s where %I = any($1)', link.child, link.col)
        into child_ids using ids;
      perform pg_temp.e2e_purge(link.child, child_ids, path || target);
    else
      execute format('delete from %s where %I = any($1)', link.child, link.col) using ids;
    end if;
  end loop;
  execute format('delete from %s where id = any($1)', target) using ids;
end;
$purge$;
`;
}

const purgeTrailSql = `
delete from public.notifications where resource_id::text in (select id::text from e2e_purged);
delete from public.activities where metadata ->> 'booking_id' in (select id::text from e2e_purged);
`;

/** Any table's rows by a query of their ids, e.g. purgeRowsSql('public.quotations', '...'). */
export function purgeRowsSql(table, idsQuery) {
  return `${purgeFunctionSql()}
select pg_temp.e2e_purge('${table}', array(${idsQuery})::uuid[], array[]::regclass[]);
${purgeTrailSql}`;
}

export function purgeBookingsSql(bookingIdsQuery) {
  return purgeRowsSql('public.bookings', bookingIdsQuery);
}

export function purgeLeadsSql(leadIdsQuery) {
  return `${purgeFunctionSql()}
create temp table if not exists e2e_purge_leads (id uuid, customer_id uuid);
insert into e2e_purge_leads select l.id, l.customer_id from public.leads l where l.id in (${leadIdsQuery});
select pg_temp.e2e_purge('public.leads', array(select id from e2e_purge_leads), array[]::regclass[]);
select pg_temp.e2e_purge('public.customers', array(
  select distinct r.customer_id from e2e_purge_leads r
  where r.customer_id is not null
    and not exists (select 1 from public.leads l where l.customer_id = r.customer_id)
), array[]::regclass[]);
${purgeTrailSql}`;
}
