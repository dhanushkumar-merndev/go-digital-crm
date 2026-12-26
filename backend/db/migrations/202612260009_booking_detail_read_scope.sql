-- Payments, accessories and PDI results of a booking follow the booking itself. Until now anyone in
-- the dealership who may see bookings could read every branch's payments from the table.
drop policy if exists booking_payments_tenant_read on public.booking_payments;
create policy booking_payments_tenant_read on public.booking_payments for select to authenticated
  using (organization_id = app_private.current_tenant_organization()
    and app_private.has_permission(organization_id, 'booking.view')
    and app_private.can_access_booking(organization_id, booking_id));

-- These two also allowed direct writes to anyone in the dealership; every real write goes through a
-- function, so they become read only.
drop policy booking_accessories_tenant_isolation on public.booking_accessories;
create policy booking_accessories_read on public.booking_accessories for select to authenticated
  using (organization_id = app_private.current_tenant_organization()
    and app_private.can_access_booking(organization_id, booking_id));
drop policy pdi_inspections_tenant_isolation on public.pdi_inspections;
create policy pdi_inspections_read on public.pdi_inspections for select to authenticated
  using (organization_id = app_private.current_tenant_organization()
    and app_private.can_access_booking(organization_id, booking_id));
