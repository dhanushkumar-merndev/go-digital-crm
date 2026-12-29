-- Report columns came out in the order jsonb keeps its keys (shortest name first: "km", "case", "phone"),
-- on screen and in every file. One list decides the order: who or what the row is, the customer, the car,
-- the place, the stage, then people, dates and money, and remarks last. A column not listed goes before remarks.

create function app_private.report_columns(report_rows jsonb) returns jsonb
language plpgsql immutable set search_path to '' as $$
declare
  first_keys constant text[] := array[
    'date', 'when', 'person', 'user', 'email', 'role', 'case', 'transfer', 'document_type', 'direction', 'source', 'platform',
    'provider', 'connection', 'module', 'feature', 'lender', 'insurer', 'bay', 'accessory', 'part_number', 'category', 'age_band', 'team', 'model', 'call', 'kind',
    'type', 'why', 'subject', 'priority', 'customer', 'phone', 'applicant', 'buyer', 'booking', 'vehicle', 'car', 'old_car', 'new_car', 'vin', 'chassis', 'engine',
    'colour', 'registration', 'registration_number', 'temporary_number', 'application_number', 'policy_number', 'own_policy', 'gate_pass', 'km', 'odometer_km', 'condition',
    'fee', 'fee_code', 'branch', 'from_branch', 'to_branch', 'origin', 'yard', 'office', 'rto_office', 'stage', 'status', 'lifecycle_status', 'outcome', 'action', 'active',
    'needs_action', 'waiting_on', 'blocked_by', 'missing', 'missing_documents', 'papers_missing', 'query', 'days_left', 'days_late', 'assigned_to', 'owner', 'handled_by',
    'consultant', 'sales_consultant', 'requested_by', 'delivered_by', 'received_by', 'taken_by', 'recorded_by', 'allowed_by', 'by', 'department',
    'requested', 'requested_on', 'raised', 'opened', 'opened_on', 'due', 'due_on', 'due_date', 'deadline', 'promised', 'expected_delivery', 'slot', 'taken_at', 'dispatched', 'eta',
    'submitted_on', 'registered_on', 'issued_on', 'policy_start', 'od_end', 'tp_end', 'valid_until', 'delivered_on', 'delivered_at', 'picked_up_on', 'filed_on', 'transferred_on',
    'rc_transferred_on', 'received', 'done_on', 'closed_at', 'closed_by', 'days_open', 'days_in_stock', 'days_in_transit', 'days_on_vahan', 'days_since_number', 'days_since_pickup',
    'days_from_booking', 'hours_to_close', 'hours_to_resolve', 'documents', 'quotes', 'lenders', 'chosen_lender', 'expected', 'proposed', 'offered', 'offered_on', 'offer_valid_until',
    'times_offered', 'agreed', 'gap_pct', 'bank', 'loan_payoff', 'loan_paid_off', 'credit', 'credited_to_booking', 'customer_owes', 'on_road_price', 'ex_showroom_price', 'purchase_cost',
    'price', 'loan_amount', 'disbursed_amount', 'disbursed_on', 'do_number', 'utr', 'idv', 'od_premium', 'tp_premium', 'pa_premium', 'addon_premium', 'gst', 'total_premium', 'premium',
    'payout_percent', 'payout_expected', 'payout_due', 'payout_received', 'received_on', 'collected_on_quotation', 'estimated', 'amount', 'paid', 'paid_on', 'difference', 'mode',
    'leads_30_days', 'calls_30_days', 'bookings_30_days', 'users', 'active_users', 'inactive_users', 'taken', 'open_now', 'in_stock', 'reserved', 'reorder_level', 'low_stock'];
  last_keys constant text[] := array['reference', 'reason', 'hold_reason', 'retire_reason', 'closing_reason', 'closed_reason', 'close_reason', 'lost_reason', 'declined_because', 'root_cause',
    'resolution', 'corrective_action', 'comments', 'remarks', 'note'];
begin
  return coalesce((
    select jsonb_agg(k.key order by coalesce(array_position(first_keys, k.key), case when k.key = any(last_keys) then 20000 + array_position(last_keys, k.key) else 10000 end), k.seen)
    from (
      select x.key, min(r.ordinality * 1000 + x.ordinality) as seen
      from jsonb_array_elements(case when jsonb_typeof(report_rows) = 'array' then report_rows else '[]'::jsonb end) with ordinality r,
        lateral jsonb_object_keys(case when jsonb_typeof(r.value) = 'object' then r.value else '{}'::jsonb end) with ordinality x(key, ordinality)
      group by x.key
    ) k), '[]'::jsonb);
end $$;
revoke all on function app_private.report_columns(jsonb) from public, anon, authenticated;

-- The file also names the branch; it used to print its internal id.
select app_private.patch_function('public.get_report_export_payload(uuid)',
$a$'branch_id', export_row.branch_id, 'generated_at', now(), 'rows', result);$a$,
$b$'branch_id', export_row.branch_id,
    'branch_name', (select b.name from public.branches b where b.id = export_row.branch_id and b.organization_id = export_row.organization_id),
    'generated_at', now(), 'columns', app_private.report_columns(result), 'rows', result);$b$);
select app_private.patch_function('public.preview_report(text,uuid,date,date)',
$a$  return jsonb_build_object('total', jsonb_array_length(payload -> 'rows'),$a$,
$b$  return jsonb_build_object('total', jsonb_array_length(payload -> 'rows'), 'columns', payload -> 'columns',$b$);
