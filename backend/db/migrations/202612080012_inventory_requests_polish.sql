-- Inventory requests polish:
-- * get_inventory_request_page resolves the caller's branches once instead of calling
--   can_access_branch per request row (451 ms -> a few ms on the demo queue).
-- * A lead marked Lost closes the booking's requests with "Lead marked lost: <reason>" before
--   cancelling the booking (the booking trigger used to close them first as "Booking cancelled").
-- Both patched from the live definitions.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_inventory_request_page(text, text, text, uuid, text, integer, integer)'::regprocedure);
  old_text text := $o$  with scoped as materialized (
    select request_row.*
    from public.inventory_requests request_row
    where request_row.organization_id = organization
      and (target_branch_id is null or request_row.branch_id = target_branch_id)
      and app_private.can_access_branch(organization, request_row.branch_id)
  ), filtered$o$;
  new_text text := $n$  with accessible as materialized (
    select branch_row.id from public.branches branch_row
    where branch_row.organization_id = organization and branch_row.deleted_at is null
      and app_private.can_access_branch(organization, branch_row.id)
  ), scoped as materialized (
    select request_row.*
    from public.inventory_requests request_row
    where request_row.organization_id = organization
      and (target_branch_id is null or request_row.branch_id = target_branch_id)
      and request_row.branch_id in (select id from accessible)
  ), filtered$n$;
begin
  if position('with accessible as materialized' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_inventory_request_page anchor not found: branch resolution not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('app_private.cancel_bookings_for_lost_lead()'::regprocedure);
  old_text text := $o$    else
      update public.bookings
      set status = 'CANCELLED', cancel_reason = why, version = version + 1, updated_at = now()
      where id = booking_record.id;$o$;
  new_text text := $n$    else
      perform app_private.close_inventory_requests(booking_record.id, null, array['BOOKING_CAR', 'REPLACE_CAR'],
        'CANCELLED', null, why, auth.uid());
      update public.bookings
      set status = 'CANCELLED', cancel_reason = why, version = version + 1, updated_at = now()
      where id = booking_record.id;$n$;
begin
  if position($c$'CANCELLED', null, why, auth.uid());
      update public.bookings
      set status = 'CANCELLED'$c$ in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'cancel_bookings_for_lost_lead anchor not found: lost reason not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
