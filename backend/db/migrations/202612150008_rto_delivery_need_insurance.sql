-- RTO and Delivery need the car insured (owner decision 2026-12-15, after the Insurance desk).
--
-- A registration application needs a valid policy (cover note) and a car cannot be handed over
-- uninsured. So, on the operations desk:
--   * RTO cannot move a case to Submitted, In process or Registered,
--   * Delivery cannot move a case to Ready, Scheduled or Delivered,
-- unless the booking is insured: the dealer's policy is issued or the customer's own policy was
-- checked by the Insurance desk (app_private.booking_insured). A case without a booking is not
-- checked. Cases already past those stages are left as they are.
-- Patched in place from the live definition; the anchor must match once.

do $patch$
declare
  definition text := pg_get_functiondef('public.update_operational_case(text,uuid,bigint,text,jsonb,text,uuid)'::regprocedure);
  anchor text := $o$  ) then raise exception using errcode = '23514', message = 'INVALID_OPERATIONAL_CASE_TRANSITION'; end if;
$o$;
  guard text := $n$  ) then raise exception using errcode = '23514', message = 'INVALID_OPERATIONAL_CASE_TRANSITION'; end if;
  -- The car must be insured before registration or handover (insurance plan 2026-12-15).
  if normalized_status <> current_status and case_booking_id is not null
     and ((normalized_department = 'RTO' and normalized_status in ('SUBMITTED', 'IN_PROCESS', 'REGISTERED'))
          or (normalized_department = 'DELIVERY' and normalized_status in ('READY', 'SCHEDULED', 'DELIVERED')))
     and not app_private.booking_insured(case_booking_id) then
    raise exception using errcode = '23514',
      message = case when normalized_department = 'RTO' then 'RTO_NEEDS_INSURANCE' else 'DELIVERY_NEEDS_INSURANCE' end;
  end if;
$n$;
begin
  if position('RTO_NEEDS_INSURANCE' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, anchor), 1) <> 2 then
    raise exception 'update_operational_case transition anchor not found once';
  end if;
  execute replace(definition, anchor, guard);
end;
$patch$;
