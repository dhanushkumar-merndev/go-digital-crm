-- Clean the cars old automated browser tests left in the demo organization
-- "Go Digital Demo Motors (Test Only)" (VIN E2E… / TST…, or colours like "Browser booking
-- allocation" / "Allocation verification"). Owner decision 2026-12-08.
--   * cars with no allocation, drive or transfer history are soft-deleted (deleted_at set,
--     reason recorded): nothing is hard-deleted;
--   * cars with history keep their records but get a real colour from the dealership's list,
--     so the client never sees test text.
-- Safe to run twice. Run against one database:
--   docker exec -i gdm-local-db-1 psql -X -U postgres -v ON_ERROR_STOP=1 < scripts/sql/cleanup-e2e-test-cars.sql
begin;

create temp table e2e_cars on commit drop as
select unit_row.id, unit_row.organization_id,
  (exists (select 1 from public.stock_allocations where stock_unit_id = unit_row.id)
   or exists (select 1 from public.test_drive_appointments where stock_unit_id = unit_row.id)
   or exists (select 1 from public.stock_transfers where stock_unit_id = unit_row.id)) as has_history,
  row_number() over (order by unit_row.created_at, unit_row.id) as position
from public.stock_units unit_row
join public.organizations organization_row on organization_row.id = unit_row.organization_id
where organization_row.name = 'Go Digital Demo Motors (Test Only)'
  and unit_row.deleted_at is null
  and (unit_row.vin like 'E2E%' or unit_row.vin like 'TST%'
       or unit_row.color ilike 'browser%' or unit_row.color ilike '%verification%');

select count(*) filter (where not has_history) as to_hide, count(*) filter (where has_history) as to_recolour
from e2e_cars;

update public.stock_units unit_row
set deleted_at = now(), deletion_reason = 'Automated test car removed from the demo (2026-12-08 cleanup)',
    deleted_by = (select profile_row.id from public.profiles profile_row
                  where profile_row.organization_id = e2e_cars.organization_id
                    and profile_row.email = 'client-admin@demo.go-digital.invalid'),
    updated_at = now(), version = version + 1
from e2e_cars
where e2e_cars.id = unit_row.id and not e2e_cars.has_history;

with palette as (
  select array_agg(name order by name) as names
  from public.vehicle_colours colour_row
  where colour_row.organization_id = (select organization_id from e2e_cars limit 1) and colour_row.active
)
update public.stock_units unit_row
set color = palette.names[1 + ((e2e_cars.position - 1) % array_length(palette.names, 1))],
    updated_at = now(), version = version + 1
from e2e_cars, palette
where e2e_cars.id = unit_row.id and e2e_cars.has_history
  and (unit_row.color is null or unit_row.color ilike 'browser%' or unit_row.color ilike '%verification%');

commit;
