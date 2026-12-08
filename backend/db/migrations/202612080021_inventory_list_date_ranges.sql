-- Date-range filters on the Inventory lists (IST dates, both ends inclusive, both optional):
--   get_inventory_request_page  raised on   (request created_at)
--   get_stock_order_page        expected arrival (expected_at)
--   get_stock_allocation_page   allocated on (allocated_at)
--   get_stock_movement_page     moved on     (moved_at)
-- Each function gains two optional parameters, so it is recreated from its live body under the
-- new signature (keeping every earlier patch) and the old signature is dropped.
create or replace function pg_temp.add_date_range(
  target_signature text, new_signature text, old_head text, new_head text, anchor text, filter text
) returns void language plpgsql as $fn$
declare
  definition text;
begin
  if to_regprocedure(new_signature) is not null then
    return;
  end if;
  definition := pg_get_functiondef(target_signature::regprocedure);
  if position(old_head in definition) = 0 or position(anchor in definition) = 0 then
    raise exception '% anchor not found: date range not applied', target_signature;
  end if;
  execute replace(replace(definition, old_head, new_head), anchor, anchor || filter);
  execute format('drop function %s', target_signature);
  execute format('revoke all on function %s from public, anon', new_signature);
  execute format('grant execute on function %s to authenticated, service_role', new_signature);
end;
$fn$;

select pg_temp.add_date_range(
  'public.get_inventory_request_page(text, text, text, uuid, text, integer, integer)',
  'public.get_inventory_request_page(text, text, text, uuid, text, integer, integer, date, date)',
  $o$page_size integer DEFAULT 25)$o$,
  $n$page_size integer DEFAULT 25, target_from date DEFAULT NULL::date, target_to date DEFAULT NULL::date)$n$,
  $a$      and (target_branch_id is null or request_row.branch_id = target_branch_id)$a$,
  $f$
      and (target_from is null or (request_row.created_at at time zone 'Asia/Kolkata')::date >= target_from)
      and (target_to is null or (request_row.created_at at time zone 'Asia/Kolkata')::date <= target_to)$f$);

select pg_temp.add_date_range(
  'public.get_stock_order_page(text, uuid, text, integer, integer)',
  'public.get_stock_order_page(text, uuid, text, integer, integer, date, date)',
  $o$page_size integer DEFAULT 25)$o$,
  $n$page_size integer DEFAULT 25, target_from date DEFAULT NULL::date, target_to date DEFAULT NULL::date)$n$,
  $a$      and (target_branch_id is null or order_row.branch_id = target_branch_id)$a$,
  $f$
      and (target_from is null or order_row.expected_at >= target_from)
      and (target_to is null or order_row.expected_at <= target_to)$f$);

select pg_temp.add_date_range(
  'public.get_stock_allocation_page(text, integer, integer, text, uuid, text)',
  'public.get_stock_allocation_page(text, integer, integer, text, uuid, text, date, date)',
  $o$target_sort text DEFAULT 'allocated:desc'::text)$o$,
  $n$target_sort text DEFAULT 'allocated:desc'::text, target_from date DEFAULT NULL::date, target_to date DEFAULT NULL::date)$n$,
  $a$      and (target_branch_id is null or scoped_row.branch_id = target_branch_id)$a$,
  $f$
      and (target_from is null or (scoped_row.allocated_at at time zone 'Asia/Kolkata')::date >= target_from)
      and (target_to is null or (scoped_row.allocated_at at time zone 'Asia/Kolkata')::date <= target_to)$f$);

select pg_temp.add_date_range(
  'public.get_stock_movement_page(text, integer, integer, text, uuid, text)',
  'public.get_stock_movement_page(text, integer, integer, text, uuid, text, date, date)',
  $o$target_sort text DEFAULT 'moved:desc'::text)$o$,
  $n$target_sort text DEFAULT 'moved:desc'::text, target_from date DEFAULT NULL::date, target_to date DEFAULT NULL::date)$n$,
  $a$        or scoped_row.to_branch_id = target_branch_id
      )$a$,
  $f$
      and (target_from is null or (scoped_row.moved_at at time zone 'Asia/Kolkata')::date >= target_from)
      and (target_to is null or (scoped_row.moved_at at time zone 'Asia/Kolkata')::date <= target_to)$f$);
