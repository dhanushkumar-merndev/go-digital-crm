-- Business Owner admin pages: Credits, Security and Reports.

-- Credits used is what was really spent: a refund takes it back, an expiry is not use, and one feature
-- written in two letter cases is one feature.
select app_private.patch_function('public.get_owner_ai_business_summary(integer)'::regprocedure,
  'filter (where usage_row.transaction_type = ''CONSUMPTION'')', 'filter (where usage_row.transaction_type in (''CONSUMPTION'', ''REVERSAL'') and usage_row.feature is distinct from ''credit_expiry'')',
  'coalesce(nullif(usage_row.feature, ''''), ''Unspecified'')', 'coalesce(app_private.ai_feature_group(usage_row.feature), nullif(upper(usage_row.feature), ''''), ''OTHER'')');
select app_private.patch_function('public.get_tenant_ai_usage(integer)'::regprocedure,
  'where transaction_type in (''CONSUMPTION'', ''REVERSAL'') and feature_group not in (''EMAIL'')',
  'where transaction_type in (''CONSUMPTION'', ''REVERSAL'') and feature_group not in (''EMAIL'') and feature is distinct from ''credit_expiry''');

-- These four reports ignored the period that was chosen.
create or replace function app_private.in_report_period(at timestamptz, target_from date, target_to date) returns boolean
language sql stable set search_path to '' set timezone to 'Asia/Kolkata' as $$
  select (target_from is null or at::date >= target_from) and (target_to is null or at::date <= target_to)
$$;
select app_private.patch_function('public.get_report_export_payload(uuid)'::regprocedure,
  'where organization_id = export_row.organization_id and deleted_at is null and (export_row.branch_id is null or branch_id = export_row.branch_id)
      group by source, lifecycle_status',
  'where organization_id = export_row.organization_id and deleted_at is null and (export_row.branch_id is null or branch_id = export_row.branch_id)
        and app_private.in_report_period(created_at, export_row.period_from, export_row.period_to)
      group by source, lifecycle_status',
  'where organization_id = export_row.organization_id and (export_row.branch_id is null or branch_id = export_row.branch_id)
      group by direction',
  'where organization_id = export_row.organization_id and (export_row.branch_id is null or branch_id = export_row.branch_id)
        and app_private.in_report_period(created_at, export_row.period_from, export_row.period_to)
      group by direction',
  'where organization_id = export_row.organization_id and (export_row.branch_id is null or branch_id = export_row.branch_id)
      group by status',
  'where organization_id = export_row.organization_id and (export_row.branch_id is null or branch_id = export_row.branch_id)
        and app_private.in_report_period(scheduled_at, export_row.period_from, export_row.period_to)
      group by status',
  '''document_count'', document_count)', '''document_count'', document_count, ''total_value'', total_value)',
  'count(*)::integer document_count from public.quotations where organization_id = export_row.organization_id and deleted_at is null and (export_row.branch_id is null or branch_id = export_row.branch_id) group by status',
  'count(*)::integer document_count, coalesce(sum(total_amount), 0) as total_value from public.quotations where organization_id = export_row.organization_id and deleted_at is null and (export_row.branch_id is null or branch_id = export_row.branch_id) and app_private.in_report_period(created_at, export_row.period_from, export_row.period_to) group by status',
  '''BOOKING'', status, count(*)::integer from public.bookings where organization_id = export_row.organization_id and deleted_at is null and (export_row.branch_id is null or branch_id = export_row.branch_id) group by status',
  '''BOOKING'', status, count(*)::integer, coalesce(sum(coalesce(total_value, booking_amount)), 0) from public.bookings where organization_id = export_row.organization_id and deleted_at is null and (export_row.branch_id is null or branch_id = export_row.branch_id) and app_private.in_report_period(created_at, export_row.period_from, export_row.period_to) group by status');

-- The first rows of a report, without making a file. The request is written, read and rolled back, so the
-- same permission and showroom checks apply and nothing is left behind.
create or replace function public.preview_report(target_report_key text, target_branch_id uuid default null, target_from date default null, target_to date default null) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare requested jsonb; payload jsonb; claims text := current_setting('request.jwt.claims', true);
begin
  begin
    requested := public.request_report_export(target_report_key, target_branch_id, gen_random_uuid(), 'CSV', target_from, target_to);
    perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
    payload := public.get_report_export_payload((requested ->> 'id')::uuid);
    raise exception using errcode = 'P0PRV';
  exception when sqlstate 'P0PRV' then null;
  end;
  perform set_config('request.jwt.claims', claims, true);
  return jsonb_build_object('total', jsonb_array_length(payload -> 'rows'),
    'rows', coalesce((select jsonb_agg(r.value order by r.ordinality) from jsonb_array_elements(payload -> 'rows') with ordinality r where r.ordinality <= 10), '[]'::jsonb));
end $$;
revoke all on function public.preview_report(text, uuid, date, date) from public, anon;
grant execute on function public.preview_report(text, uuid, date, date) to authenticated, service_role;

create or replace function public.get_owner_security() returns jsonb
language plpgsql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare org uuid := app_private.assert_business_owner();
begin
  return (
    with staff as materialized (
      select p.id, p.full_name, u.last_sign_in_at, app_private.tenant_user_locked(p.id) as locked, app_private.tenant_user_mfa_enrolled(p.id) as code,
        encode(pg_catalog.sha256(convert_to(lower(coalesce(u.email, '')), 'UTF8')), 'hex') as subject
      from public.profiles p join auth.users u on u.id = p.id where p.organization_id = org and p.deleted_at is null and p.active
    ), failures as materialized (
      select f.created_at::date as day, s.id from auth.login_failures f
      join staff s on (f.kind = 'password' and f.subject = s.subject) or (f.kind = 'mfa' and f.subject = s.id::text)
      where f.created_at >= current_date - 13
    )
    select jsonb_build_object(
      'people', (select count(*) from staff),
      'signed_in_week', (select count(*) from staff where last_sign_in_at > now() - interval '7 days'),
      'code_on', app_private.mfa_enforced(),
      'with_code', (select count(*) from staff where code),
      'locked', coalesce((select jsonb_agg(full_name order by full_name) from staff where locked), '[]'::jsonb),
      'unused', coalesce((select jsonb_agg(full_name order by full_name) from (select full_name from staff where last_sign_in_at is null or last_sign_in_at < now() - interval '60 days' order by full_name limit 50) x), '[]'::jsonb),
      'failures', (select jsonb_agg(jsonb_build_object('day', d::date, 'count', (select count(*) from failures where day = d::date)) order by d) from generate_series(current_date - 13, current_date, interval '1 day') d),
      'failed_people', coalesce((select jsonb_agg(jsonb_build_object('name', x.full_name, 'count', x.n) order by x.n desc, x.full_name) from (select s.full_name, count(*) as n from failures f join staff s on s.id = f.id group by s.id, s.full_name having count(*) >= 5 order by n desc limit 5) x), '[]'::jsonb),
      'changes', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'action', a.action, 'who', p.full_name, 'at', a.created_at) order by a.created_at desc, a.id desc)
        from (select * from public.audit_logs where organization_id = org and (action like 'user.%' or action like 'role%' or action like 'support%' or action like 'integration.connected' or action like 'integration.disconnected'
            or action like 'integration.removed' or action like 'security%' or action like 'customer.merge%' or action like 'owner.limits%' or action like 'branch.%' or action like 'credit%')
          and action not in ('security.login_failed', 'security.mfa_failed', 'branch.google_review_url_filled', 'role_permission.granted', 'role_presets.provisioned')
          order by created_at desc, id desc limit 10) a left join public.profiles p on p.id = a.actor_id), '[]'::jsonb))
  );
end $$;
revoke all on function public.get_owner_security() from public, anon;
grant execute on function public.get_owner_security() to authenticated, service_role;
