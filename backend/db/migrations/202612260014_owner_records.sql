-- Business Owner: the records behind any chart or number, 25 at a time.
create or replace function public.get_owner_records(
  target_kind text, target_from date default null, target_to date default null, target_branch_id uuid default null,
  target_value text default null, target_page integer default 1)
returns jsonb language plpgsql stable security definer
set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare
  scope uuid[] := app_private.owner_scope(coalesce(target_from, current_date), coalesce(target_to, target_from, current_date), target_branch_id);
  org uuid := app_private.current_tenant_organization();
  focus uuid[] := case when target_branch_id is null then scope else array[target_branch_id] end;
  range_start timestamptz := coalesce(target_from, current_date)::timestamp at time zone 'Asia/Kolkata';
  range_end timestamptz := (coalesce(target_to, target_from, current_date) + 1)::timestamp at time zone 'Asia/Kolkata';
  source_sql text;
  result jsonb;
begin
  if target_page is null or target_page not between 1 and 4000 then
    raise exception using errcode = '22023', message = 'INVALID_PAGE';
  end if;
  -- Every text below is fixed; what the caller sends is only ever passed as a value.
  -- Columns: id, customer_id, name, detail, branch_id, owner_id, at, amount, status.
  source_sql := case target_kind
    when 'leads' then $q$select l.id, l.customer_id, l.customer_name, concat_ws(' · ', l.interested_model, l.source), l.branch_id, l.assigned_user_id, l.created_at, null::numeric, l.lifecycle_status::text
      from public.leads l where l.organization_id = $1 and l.branch_id = any($2) and l.deleted_at is null and l.created_at >= $3 and l.created_at < $4$q$
    when 'source' then $q$select l.id, l.customer_id, l.customer_name, l.interested_model, l.branch_id, l.assigned_user_id, l.created_at, null::numeric, l.lifecycle_status::text
      from public.leads l where l.organization_id = $1 and l.branch_id = any($2) and l.deleted_at is null and l.created_at >= $3 and l.created_at < $4
        and coalesce(nullif(btrim(l.source), ''), 'Other') = $5$q$
    when 'model' then $q$select l.id, l.customer_id, l.customer_name, l.source, l.branch_id, l.assigned_user_id, l.created_at, null::numeric, l.lifecycle_status::text
      from public.leads l where l.organization_id = $1 and l.branch_id = any($2) and l.deleted_at is null and l.created_at >= $3 and l.created_at < $4
        and btrim(l.interested_model) = $5$q$
    when 'lost' then $q$select l.id, l.customer_id, l.customer_name, concat_ws(' · ', l.interested_model, coalesce(nullif(btrim(l.lost_reason), ''), 'Not recorded')), l.branch_id, l.assigned_user_id, h.created_at, null::numeric, 'Lost'
      from public.lead_stage_history h join public.leads l on l.id = h.lead_id and l.organization_id = $1
      where h.organization_id = $1 and h.to_status = 'Lost' and h.created_at >= $3 and h.created_at < $4 and l.branch_id = any($2) and l.deleted_at is null
        and ($5::text is null or coalesce(nullif(btrim(l.lost_reason), ''), 'Not recorded') = $5)$q$
    when 'unanswered' then $q$select l.id, l.customer_id, l.customer_name, concat_ws(' · ', l.interested_model, l.source), l.branch_id, l.assigned_user_id, l.created_at, null::numeric, l.lifecycle_status::text
      from public.leads l where l.organization_id = $1 and l.branch_id = any($2) and l.deleted_at is null and l.source <> 'Manual' and l.first_contacted_at is null
        and l.lifecycle_status = 'New' and l.created_at between now() - interval '30 days' and now() - interval '24 hours'$q$
    when 'test_drives' then $q$select d.id, d.customer_id, coalesce(c.full_name, l.customer_name), l.interested_model, d.branch_id, d.assigned_user_id, d.scheduled_at, null::numeric, d.status::text
      from public.test_drive_appointments d left join public.customers c on c.id = d.customer_id and c.organization_id = $1
      left join public.leads l on l.id = d.lead_id and l.organization_id = $1
      where d.organization_id = $1 and d.branch_id = any($2) and d.status = 'COMPLETED' and d.scheduled_at >= $3 and d.scheduled_at < $4$q$
    when 'collected' then $q$select p.id, b.customer_id, c.full_name, concat_ws(' · ', b.booking_number, initcap(replace(p.payment_mode, '_', ' '))), p.branch_id, b.assigned_user_id, p.received_at, p.amount, b.status::text
      from public.booking_payments p join public.bookings b on b.id = p.booking_id and b.organization_id = $1
      left join public.customers c on c.id = b.customer_id and c.organization_id = $1
      where p.organization_id = $1 and p.branch_id = any($2) and p.deleted_at is null and p.received_at >= $3 and p.received_at < $4$q$
    when 'delivered' then $q$select b.id, b.customer_id, c.full_name, b.booking_number, d.branch_id, b.assigned_user_id, d.delivered_at, coalesce(b.total_value, b.booking_amount), 'DELIVERED'
      from public.delivery_cases d join public.bookings b on b.id = d.booking_id and b.organization_id = $1
      left join public.customers c on c.id = b.customer_id and c.organization_id = $1
      where d.organization_id = $1 and d.branch_id = any($2) and d.deleted_at is null and d.status = 'DELIVERED' and d.delivered_at >= $3 and d.delivered_at < $4$q$
    when 'approvals' then $q$select a.id, null::uuid, initcap(replace(a.approval_type::text, '_', ' ')), null::text, a.branch_id, a.requester_id, a.created_at, null::numeric, a.status::text
      from public.approvals a where a.organization_id = $1 and a.branch_id = any($2) and a.status = 'PENDING'$q$
    when 'followups' then $q$select f.id, coalesce(f.customer_id, l.customer_id), coalesce(c.full_name, l.customer_name), f.reason, f.branch_id, f.assigned_user_id, f.due_at, null::numeric, 'Overdue'
      from public.followups f left join public.leads l on l.id = f.lead_id and l.organization_id = $1
      left join public.customers c on c.id = f.customer_id and c.organization_id = $1
      where f.organization_id = $1 and f.branch_id = any($2) and f.status = 'OPEN' and f.due_at < now()$q$
    when 'complaints' then $q$select k.id, k.customer_id, c.full_name, k.subject, k.branch_id, k.assigned_user_id, k.sla_due_at, null::numeric, k.status::text
      from public.customer_care_cases k left join public.customers c on c.id = k.customer_id and c.organization_id = $1
      where k.organization_id = $1 and k.branch_id = any($2) and k.deleted_at is null and k.closed_at is null and k.resolved_at is null and k.sla_due_at < now()$q$
    when 'low_reviews' then $q$select r.id, r.customer_id, c.full_name, r.comments, r.branch_id, r.requested_by, r.submitted_at, null::numeric, r.rating::text || ' of 5'
      from public.feedback_requests r left join public.customers c on c.id = r.customer_id and c.organization_id = $1
      where r.organization_id = $1 and r.branch_id = any($2) and r.rating <= 2 and r.submitted_at >= now() - interval '7 days'$q$
    when 'old_stock' then $q$select s.id, null::uuid, concat_ws(' ', m.name, v.name), concat_ws(' · ', s.color, s.vin), s.branch_id, null::uuid, s.received_at, v.ex_showroom_price, s.status::text
      from public.stock_units s left join public.vehicle_variants v on v.id = s.variant_id and v.organization_id = $1
      left join public.vehicle_models m on m.id = v.model_id and m.organization_id = $1
      where s.organization_id = $1 and s.branch_id = any($2) and s.deleted_at is null and s.status = 'AVAILABLE' and s.received_at < now() - interval '90 days'$q$
    else case when target_kind in ('bookings', 'cancelled', 'consultant', 'late_cars', 'no_car') then
      $q$select b.id, b.customer_id, c.full_name, b.booking_number, b.branch_id, b.assigned_user_id, $q$
      || case target_kind when 'late_cars' then $q$b.expected_delivery_date::timestamp at time zone 'Asia/Kolkata'$q$ else 'b.created_at' end
      || $q$, coalesce(b.total_value, b.booking_amount), b.status::text
        from public.bookings b left join public.customers c on c.id = b.customer_id and c.organization_id = $1
        where b.organization_id = $1 and b.branch_id = any($2) and b.deleted_at is null and $q$
      || case target_kind
        when 'bookings' then $q$b.status <> 'CANCELLED' and b.created_at >= $3 and b.created_at < $4$q$
        when 'cancelled' then $q$b.status = 'CANCELLED' and b.created_at >= $3 and b.created_at < $4$q$
        when 'consultant' then $q$b.status <> 'CANCELLED' and b.created_at >= $3 and b.created_at < $4 and b.assigned_user_id::text = $5$q$
        when 'late_cars' then $q$b.status not in ('DELIVERED', 'CANCELLED') and b.expected_delivery_date < current_date$q$
        else $q$b.status in ('CONFIRMED', 'AWAITING_ALLOCATION') and b.created_at < now() - interval '15 days'$q$ end
      end
  end;
  if source_sql is null then
    raise exception using errcode = '22023', message = 'INVALID_RECORD_KIND';
  end if;
  execute 'with found(id, customer_id, name, detail, branch_id, owner_id, at, amount, status) as materialized (' || source_sql || $q$),
    page as (select * from found order by $q$
    -- What is waiting is read oldest first, what happened newest first.
    || case when target_kind in ('late_cars', 'no_car', 'old_stock', 'complaints', 'followups', 'approvals', 'unanswered') then 'at asc' else 'at desc' end
    || $q$, id limit 25 offset $6)
    select jsonb_build_object('total', (select count(*) from found), 'rows', coalesce((select jsonb_agg(jsonb_build_object(
      'id', page.id, 'customer_id', page.customer_id, 'name', coalesce(page.name, 'Customer'), 'detail', page.detail, 'branch', b.name,
      'owner', p.full_name, 'at', page.at, 'amount', page.amount, 'status', page.status) order by $q$
    || case when target_kind in ('late_cars', 'no_car', 'old_stock', 'complaints', 'followups', 'approvals', 'unanswered') then 'page.at asc' else 'page.at desc' end
    || $q$, page.id) from page left join public.branches b on b.id = page.branch_id left join public.profiles p on p.id = page.owner_id), '[]'::jsonb))$q$
    into result using org, focus, range_start, range_end, target_value, (target_page - 1) * 25;
  return result;
end $$;
revoke all on function public.get_owner_records(text, date, date, uuid, text, integer) from public, anon;
grant execute on function public.get_owner_records(text, date, date, uuid, text, integer) to authenticated, service_role;
