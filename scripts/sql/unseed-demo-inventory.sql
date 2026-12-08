-- Removes what scripts/sql/seed-demo-inventory.sql added to "Go Digital Demo Motors (Test Only)".
-- Fleet papers stay filled in (they were empty before, and empty papers only produce warnings).
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/unseed-demo-inventory.sql

begin;

create temp table ctx on commit drop as
select organization_row.id as org,
  (select id from public.branches where organization_id = organization_row.id and name = 'Bengaluru Demo Showroom') as demo,
  (select id from public.profiles where email = 'inventory-manager@demo.go-digital.invalid') as mgr,
  (select id from public.profiles where email = 'client-admin@demo.go-digital.invalid') as admin
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';

-- Test drives booked by the seed: cancelled (their requests close with them).
update public.test_drive_appointments appointment_row set status = 'CANCELLED', cancelled_at = now(),
  cancellation_reason = 'Demo data removed', version = appointment_row.version + 1, updated_at = now()
from ctx
where appointment_row.organization_id = ctx.org and appointment_row.start_location ->> 'label' = '[demo-seed] Showroom'
  and appointment_row.status = 'SCHEDULED';

-- Requests the seed took or failed go back to the queue.
update public.inventory_requests request_row set status = 'PENDING', claimed_by = null, claimed_at = null,
  closed_by = null, closed_at = null, outcome_note = null, version = request_row.version + 1, updated_at = now()
from ctx
where request_row.organization_id = ctx.org and request_row.kind = 'BOOKING_CAR'
  and exists (select 1 from public.inventory_request_events where request_id = request_row.id and note like '[demo-seed]%');
delete from public.inventory_request_events event_row using ctx
where event_row.organization_id = ctx.org and event_row.note like '[demo-seed]%';

-- Transfers: cars in transit go back to available, then the transfers go.
update public.stock_units unit_row set status = coalesce(transfer_row.previous_unit_status, 'AVAILABLE'),
  version = unit_row.version + 1, updated_at = now()
from public.stock_transfers transfer_row, ctx
where transfer_row.stock_unit_id = unit_row.id and transfer_row.organization_id = ctx.org
  and transfer_row.transfer_number like 'TR-2612-9%' and transfer_row.status = 'DISPATCHED' and unit_row.status = 'IN_TRANSIT';
delete from public.stock_transfers transfer_row using ctx
where transfer_row.organization_id = ctx.org and transfer_row.transfer_number like 'TR-2612-9%';

delete from public.stock_orders order_row using ctx
where order_row.organization_id = ctx.org and order_row.notes like '[demo-seed]%';

-- Accessories added by the seed, with their stock, movements and booking lines.
delete from public.accessory_stock_movements movement_row using public.accessories accessory_row, ctx
where movement_row.accessory_id = accessory_row.id and accessory_row.organization_id = ctx.org and accessory_row.part_number like 'TGA-%';
delete from public.booking_accessories item_row using public.accessories accessory_row, ctx
where item_row.accessory_id = accessory_row.id and accessory_row.organization_id = ctx.org and accessory_row.part_number like 'TGA-%';
delete from public.accessory_branch_stock stock_row using public.accessories accessory_row, ctx
where stock_row.accessory_id = accessory_row.id and accessory_row.organization_id = ctx.org and accessory_row.part_number like 'TGA-%';
delete from public.accessories accessory_row using ctx
where accessory_row.organization_id = ctx.org and accessory_row.part_number like 'TGA-%';

-- The Inventory Manager back to the one showroom, through the same administration RPC.
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.update_tenant_user_administration(
  ctx.admin, ctx.mgr, profile_row.version, profile_row.full_name, profile_row.phone, profile_row.employee_id,
  assignment_row.role_id, 'ONE_BRANCH', ctx.demo, '{}'::uuid[], '{}'::uuid[], true,
  profile_row.mfa_required, gen_random_uuid(), 'USER_ADMIN')
from ctx
join public.profiles profile_row on profile_row.id = ctx.mgr
join public.user_role_assignments assignment_row on assignment_row.user_id = ctx.mgr and assignment_row.active
where assignment_row.data_scope::text = 'SELECTED_BRANCHES';
select set_config('request.jwt.claims', '', true);

commit;
