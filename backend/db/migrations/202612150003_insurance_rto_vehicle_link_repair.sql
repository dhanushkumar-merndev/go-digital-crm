-- Demo seeding stored the stock unit id in insurance_cases.vehicle_id and rto_cases.vehicle_id,
-- which point at the customer's own vehicle (customer_vehicles). The NOT VALID foreign keys let
-- those rows in but refuse every later update, so the Insurance (and later RTO) desk could not
-- save them. Same repair as 202612080035 did for delivery_cases: clear the wrong links, then
-- validate the keys so they hold for every row. The car on order is read from the booking's
-- stock allocation instead.
update public.insurance_cases case_row
set vehicle_id = null
where case_row.vehicle_id is not null
  and not exists (
    select 1 from public.customer_vehicles vehicle_row
    where vehicle_row.organization_id = case_row.organization_id
      and vehicle_row.customer_id = case_row.customer_id
      and vehicle_row.id = case_row.vehicle_id);

update public.rto_cases case_row
set vehicle_id = null
where case_row.vehicle_id is not null
  and not exists (
    select 1 from public.customer_vehicles vehicle_row
    where vehicle_row.organization_id = case_row.organization_id
      and vehicle_row.customer_id = case_row.customer_id
      and vehicle_row.id = case_row.vehicle_id);

-- Fire the deferred cache triggers queued by the updates first; ALTER refuses pending events.
set constraints all immediate;
alter table public.insurance_cases validate constraint insurance_cases_vehicle_org_fk;
alter table public.rto_cases validate constraint rto_cases_vehicle_org_fk;
