-- Three faults found on 2026-12-30.
-- 1. The old car was taken off twice: once in the quotation's total, again when the Exchange desk credited it.
--    The old car is a payment, not a lower price. Its line is now type EXCHANGE and leaves the total alone.
-- 2. That line counted as a discount, so the quotation asked for approval.
-- 3. A complaint opened with a department chosen was saved but never sent to that department.
-- A dealership without the Exchange module has no desk to check or credit the old car, so there the value
-- stays a price reduction (DISCOUNT) and still needs approval above the limit.

alter table public.quotation_items drop constraint quotation_items_type_check;
alter table public.quotation_items add constraint quotation_items_type_check
  check (item_type in ('VEHICLE', 'ACCESSORY', 'INSURANCE', 'SERVICE', 'DISCOUNT', 'EXCHANGE', 'OTHER')) not valid;

-- ------------------------------------------------------------------ quotation
select app_private.patch_function('public.save_quotation(uuid,bigint,uuid,jsonb,uuid)',
$a$  discount_amount numeric := 0;
$a$,
$b$  discount_amount numeric := 0;
  exchange_amount numeric := 0;
  exchange_desk boolean := false;
$b$,
$a$  for item in select value from jsonb_array_elements(target_items)
  loop
$a$,
$b$  exchange_desk := not app_private.module_off(current_organization_id, 'exchange');
  for item in select value from jsonb_array_elements(target_items)
  loop
$b$,
$a$    if normalized_type not in ('VEHICLE', 'ACCESSORY', 'INSURANCE', 'SERVICE', 'DISCOUNT', 'OTHER')$a$,
$b$    -- The old car, also from a page opened before this release.
    if normalized_type = 'EXCHANGE' or (normalized_type = 'DISCOUNT' and lower(normalized_description) = 'exchange value') then
      normalized_type := case when exchange_desk then 'EXCHANGE' else 'DISCOUNT' end;
      normalized_description := 'Exchange Value';
    end if;
    if normalized_type not in ('VEHICLE', 'ACCESSORY', 'INSURANCE', 'SERVICE', 'DISCOUNT', 'EXCHANGE', 'OTHER')$b$,
$a$      or (normalized_type = 'DISCOUNT' and (item_unit_price <> 0 or item_adjustment >= 0))$a$,
$b$      or (normalized_type in ('DISCOUNT', 'EXCHANGE') and (item_unit_price <> 0 or item_adjustment >= 0))$b$,
$a$    if not item_free then
      discount_amount := discount_amount + greatest(-item_adjustment, 0);
    end if;
    computed_total_amount := computed_total_amount
      + item_quantity * item_unit_price + item_adjustment;
$a$,
$b$    if normalized_type = 'EXCHANGE' then
      exchange_amount := exchange_amount - item_adjustment;
    else
      if not item_free then
        discount_amount := discount_amount + greatest(-item_adjustment, 0);
      end if;
      computed_total_amount := computed_total_amount
        + item_quantity * item_unit_price + item_adjustment;
    end if;
$b$,
$a$    or computed_total_amount < 0
$a$,
$b$    or computed_total_amount - exchange_amount < 0
$b$);

-- What the quotation form must know before saving: whether an Exchange desk credits the old car, and how much
-- discount this person may give. The form used to assume 10% for everyone.
create function public.get_quotation_rules(target_branch_id uuid)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare
  org uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'quotation.manage') then
    raise exception using errcode = '42501', message = 'QUOTATION_MANAGE_PERMISSION_REQUIRED';
  end if;
  if target_branch_id is null or not exists (
      select 1 from public.branches b where b.id = target_branch_id and b.organization_id = org) then
    raise exception using errcode = 'P0002', message = 'BRANCH_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'exchange_desk', not app_private.module_off(org, 'exchange'),
    -- Rupees when the dealership set limits by role; else the share of the price. No limit reads as null.
    'limit_by_role', app_private.discount_limit(org, target_branch_id, auth.uid()) is not null,
    'limit_amount', nullif(app_private.discount_limit(org, target_branch_id, auth.uid()), 'infinity'::numeric),
    'limit_percent', app_private.quotation_discount_approval_percent(org, target_branch_id),
    'owner_over', case when app_private.user_rank(org, auth.uid()) < 900
      then (select l.discount_over from public.owner_limits l where l.organization_id = org) end);
end $$;
revoke all on function public.get_quotation_rules(uuid) from public, anon;
grant execute on function public.get_quotation_rules(uuid) to authenticated, service_role;

-- The old car is not a discount in these totals either; nor is a free accessory, which the approval never counted.
select app_private.patch_function('public.get_quotation_approval_summary(text)',
$a$        where item_row.organization_id = current_organization_id
          and item_row.deleted_at is null$a$,
$b$        where item_row.organization_id = current_organization_id
          and item_row.item_type <> 'EXCHANGE' and not item_row.free_offer
          and item_row.deleted_at is null$b$);
select app_private.patch_function('public.get_team_sales_value(date,date,uuid)',
$a$filter (where i.adjustment < 0), 0) as discount,$a$,
$b$filter (where i.adjustment < 0 and i.item_type <> 'EXCHANGE'), 0) as discount,$b$);

-- ------------------------------------------------------------------ booking
create function app_private.quotation_exchange_value(target_quotation_id uuid)
returns numeric language sql stable security definer set search_path to '' as $$
  select coalesce(-sum(i.adjustment), 0) from public.quotation_items i
  where i.quotation_id = target_quotation_id and i.item_type = 'EXCHANGE' and i.deleted_at is null
$$;
-- The part of the old car already taken off the booking's price: a quotation made while the Exchange module was off.
create function app_private.booking_exchange_in_price(target_booking_id uuid)
returns numeric language sql stable security definer set search_path to '' as $$
  select coalesce(-sum(i.adjustment), 0)
  from public.bookings b join public.quotation_items i on i.organization_id = b.organization_id and i.quotation_id = b.quotation_id
  where b.id = target_booking_id and i.deleted_at is null and i.item_type = 'DISCOUNT'
    and lower(btrim(i.description)) = 'exchange value'
$$;
revoke all on function app_private.quotation_exchange_value(uuid), app_private.booking_exchange_in_price(uuid) from public, anon;

-- A quotation with an old car always opens the exchange case: without it nobody would credit the car.
select app_private.patch_function('public.create_booking_from_quotation(uuid,bigint,numeric,boolean,boolean,date,uuid,uuid,text)',
$a$    coalesce(target_finance_required, false), coalesce(target_exchange_required, false),
    target_expected_delivery_date, 1,$a$,
$b$    coalesce(target_finance_required, false),
    coalesce(target_exchange_required, false) or app_private.quotation_exchange_value(quotation_row.id) > 0,
    target_expected_delivery_date, 1,$b$);
select app_private.patch_function('public.get_booking_quotation_options(text,integer)',
$a$      quotation_row.total_amount,
$a$,
$b$      quotation_row.total_amount,
      app_private.quotation_exchange_value(quotation_row.id) as exchange_value,
$b$);
-- One lead's quotations that can be finished as a booking, with the old car on each. Read as the caller, so
-- the quotations' own access rules apply.
create function public.get_lead_bookable_quotations(target_lead_id uuid)
returns jsonb language sql stable security invoker set search_path to '' as $$
  select coalesce(jsonb_agg(to_jsonb(q) - 'created_at' order by q.created_at desc), '[]'::jsonb) from (
    select r.id, r.quotation_number, r.status, r.version, r.total_amount, r.created_at,
      (select coalesce(-sum(i.adjustment), 0) from public.quotation_items i
       where i.organization_id = r.organization_id and i.quotation_id = r.id and i.item_type = 'EXCHANGE' and i.deleted_at is null) as exchange_value
    from public.quotations r
    where r.lead_id = target_lead_id and r.deleted_at is null and r.status in ('DRAFT', 'SENT', 'ACCEPTED')
      and r.approval_status not in ('PENDING', 'REJECTED')
    order by r.created_at desc limit 10) q
$$;
revoke all on function public.get_lead_bookable_quotations(uuid) from public, anon;
grant execute on function public.get_lead_bookable_quotations(uuid) to authenticated, service_role;

-- The desk sees what Sales told the customer when the enquiry has no expected price.
select app_private.patch_function('app_private.open_exchange_case_for_booking(public.bookings,text)',
$a$    requirement.expected_exchange_value, 'NORMAL',$a$,
$b$    coalesce(requirement.expected_exchange_value, nullif(app_private.quotation_exchange_value(target_booking.quotation_id), 0)), 'NORMAL',$b$);

-- ------------------------------------------------------------------ credit at pickup, and Delivery's expectation of it
select app_private.patch_function('app_private.booking_exchange_pending(uuid)',
$a$ then coalesce(case_row.loan_outstanding, 0) else 0 end, 0))
$a$,
$b$ then coalesce(case_row.loan_outstanding, 0) else 0 end
                    - app_private.booking_exchange_in_price(target_booking_id), 0))
$b$);
select app_private.patch_function('public.complete_exchange_pickup(uuid,bigint,jsonb)',
$a$  missing text[];
begin$a$,
$b$  missing text[];
  in_price numeric := 0;
begin$b$,
$a$  credit := greatest(case_row.accepted_value - payoff, 0);
  shortfall := greatest(payoff - case_row.accepted_value, 0);
$a$,
$b$  in_price := app_private.booking_exchange_in_price(booking_row.id);
  credit := greatest(case_row.accepted_value - payoff - in_price, 0);
  shortfall := greatest(payoff + in_price - case_row.accepted_value, 0);
$b$,
$a$                                    || app_private.exchange_rupees(payoff) else '' end, 500),$a$,
$b$                                    || app_private.exchange_rupees(payoff) else '' end
        || case when in_price > 0 then ' · ' || app_private.exchange_rupees(in_price) || ' was already off the price' else '' end, 500),$b$,
$a$'. The loan is more than the price: ' || app_private.exchange_rupees(shortfall) || ' to collect.'$a$,
$b$'. The loan' || case when in_price > 0 then ' and the amount already off the price are' else ' is' end
        || ' more than the price: ' || app_private.exchange_rupees(shortfall) || ' to collect.'$b$,
$a$'shortfall', shortfall, 'payment_id', payment));$a$,
$b$'shortfall', shortfall, 'in_price', in_price, 'payment_id', payment));$b$);

-- ------------------------------------------------------------------ complaints
-- Sends a complaint that was just opened with a department. False when no department was chosen, or when that
-- department has no manager in the branch: the call and the complaint are saved all the same.
create function app_private.send_new_care_case(organization uuid, target_case_id uuid)
returns boolean language plpgsql security definer set search_path to '' as $$
declare
  case_row public.customer_care_cases%rowtype;
begin
  select * into case_row from public.customer_care_cases where id = target_case_id and organization_id = organization;
  if case_row.department is null
     or not exists (select app_private.care_department_managers(organization, case_row.branch_id, case_row.department)) then
    return false;
  end if;
  perform public.send_care_case_to_department(case_row.id, case_row.version, case_row.department, left(case_row.description, 2000));
  return true;
end $$;
revoke all on function app_private.send_new_care_case(uuid, uuid) from public, anon, authenticated;

select app_private.patch_function('public.record_care_call(uuid,bigint,text,jsonb,integer,text,jsonb,date)',
$a$  opened_case uuid;
$a$,
$b$  opened_case uuid;
  sent boolean := false;
$b$,
$a$jsonb_build_object('case_id', opened_case));
    end if;$a$,
$b$jsonb_build_object('case_id', opened_case));
      sent := app_private.send_new_care_case(organization, opened_case);
    end if;$b$,
$a$  return app_private.care_call_result(call_row.id);
end;$a$,
$b$  return app_private.care_call_result(call_row.id) || jsonb_build_object('department_sent', sent);
end;$b$);
select app_private.patch_function('public.open_care_case(uuid,uuid,jsonb,uuid)',
$a$  existing uuid;
begin$a$,
$b$  existing uuid;
  sent boolean;
begin$b$,
$a$    target_case, target_request_id);
  return app_private.care_case_result(case_id);$a$,
$b$    target_case, target_request_id);
  sent := app_private.send_new_care_case(organization, case_id);
  return app_private.care_case_result(case_id) || jsonb_build_object('department_sent', sent);$b$);
