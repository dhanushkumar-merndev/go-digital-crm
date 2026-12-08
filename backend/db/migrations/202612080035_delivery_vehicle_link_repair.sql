-- Demo seeding stored the stock unit id in delivery_cases.vehicle_id, which points at the
-- customer's own vehicle (customer_vehicles). The NOT VALID foreign key let those rows in but
-- refused every later update, so the Delivery desk could not save them. Clear the wrong links,
-- then validate the key so it holds for every row.
update public.delivery_cases delivery_row
set vehicle_id = null
where delivery_row.vehicle_id is not null
  and not exists (
    select 1 from public.customer_vehicles vehicle_row
    where vehicle_row.organization_id = delivery_row.organization_id
      and vehicle_row.customer_id = delivery_row.customer_id
      and vehicle_row.id = delivery_row.vehicle_id
  );

-- Fire the deferred cache triggers queued by the update first; ALTER refuses pending events.
set constraints all immediate;
alter table public.delivery_cases validate constraint delivery_cases_vehicle_org_fk;
