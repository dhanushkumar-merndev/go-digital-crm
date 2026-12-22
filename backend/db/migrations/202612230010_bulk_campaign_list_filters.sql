-- Bulk Campaigns list: page-local search by name, and Channel and Showroom filters, all on the
-- server (UI audit 2026-12-21). The tab counts follow the filters; this month's send figures stay
-- over every campaign in scope. Patched from the deployed body; only the filters are new.

drop function if exists public.get_bulk_campaigns_page(text, integer, integer);

CREATE OR REPLACE FUNCTION public.get_bulk_campaigns_page(target_view text DEFAULT 'ALL'::text, target_page integer DEFAULT 1, target_page_size integer DEFAULT 25, target_search text DEFAULT NULL::text, target_channel text DEFAULT NULL::text, target_branch_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  organization uuid := app_private.current_tenant_organization();
  view_name text := upper(btrim(coalesce(target_view, 'ALL')));
  search_text text := nullif(btrim(coalesce(target_search, '')), '');
  channel_name text := nullif(upper(btrim(coalesce(target_channel, ''))), '');
  scope uuid[];
  month_start timestamptz := date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
begin
  if auth.uid() is null or organization is null
    or not app_private.has_permission(organization, 'marketing.automation.view')
  then
    raise exception using errcode = '42501', message = 'MARKETING_AUTOMATION_PERMISSION_REQUIRED';
  end if;
  if view_name not in ('WAITING', 'SCHEDULED', 'SENDING', 'FINISHED', 'ALL')
    or target_page not between 1 and 100000 or target_page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_BULK_CAMPAIGN_PAGE';
  end if;
  if length(search_text) > 100
    or (channel_name is not null and channel_name not in ('WHATSAPP', 'EMAIL', 'SMS')) then
    raise exception using errcode = '22023', message = 'INVALID_BULK_CAMPAIGN_FILTER';
  end if;
  scope := app_private.marketing_branch_scope(organization, null);
  return (
    with visible as (
      select campaign_row.* from public.bulk_campaigns campaign_row
      where campaign_row.organization_id = organization and campaign_row.deleted_at is null
        and (campaign_row.branch_id = any(scope)
             or (campaign_row.branch_id is null and array_position(scope, null::uuid) is not null))
    ), filtered as (
      -- The list's own search and filters; this month's send figures stay over every campaign.
      select * from visible
      where (search_text is null or visible.name ilike '%' || replace(replace(replace(search_text, '\', '\\'), '%', '\%'), '_', '\_') || '%')
        and (channel_name is null or visible.channel = channel_name)
        and (target_branch_id is null or visible.branch_id = target_branch_id)
    ), page_rows as (
      select * from filtered
      where app_private.bulk_view_matches(filtered.status, filtered.scheduled_for, view_name)
      order by coalesce(filtered.scheduled_for, filtered.created_at) desc, filtered.id desc
      limit target_page_size offset (target_page - 1) * target_page_size
    ), progress as (
      select recipient_row.campaign_id,
        count(*) filter (where recipient_row.status = 'SENT') as sent,
        count(*) filter (where recipient_row.status = 'FAILED') as failed,
        count(*) filter (where recipient_row.status in ('QUEUED', 'SENDING')) as pending
      from public.bulk_campaign_recipients recipient_row
      where recipient_row.campaign_id in (select id from page_rows)
      group by recipient_row.campaign_id
    ), month_sends as (
      select recipient_row.status, recipient_row.customer_id
      from public.bulk_campaign_recipients recipient_row
      join visible on visible.id = recipient_row.campaign_id
      where recipient_row.updated_at >= month_start and recipient_row.status in ('SENT', 'FAILED')
    )
    select jsonb_build_object(
      'is_lead', app_private.is_marketing_lead(organization),
      'viewer_id', auth.uid(),
      'counts', jsonb_build_object(
        'WAITING', (select count(*) from filtered where app_private.bulk_view_matches(status, scheduled_for, 'WAITING')),
        'SCHEDULED', (select count(*) from filtered where app_private.bulk_view_matches(status, scheduled_for, 'SCHEDULED')),
        'SENDING', (select count(*) from filtered where app_private.bulk_view_matches(status, scheduled_for, 'SENDING')),
        'FINISHED', (select count(*) from filtered where app_private.bulk_view_matches(status, scheduled_for, 'FINISHED')),
        'ALL', (select count(*) from filtered)),
      'kpis', jsonb_build_object(
        'sent_month', (select count(*) from month_sends where status = 'SENT'),
        'people_month', (select count(distinct customer_id) from month_sends where status = 'SENT'),
        'failed_month', (select count(*) from month_sends where status = 'FAILED'),
        'waiting', (select count(*) from visible where status = 'PENDING_APPROVAL')),
      'total', (select count(*) from filtered
                where app_private.bulk_view_matches(filtered.status, filtered.scheduled_for, view_name)),
      'records', coalesce((select jsonb_agg(jsonb_build_object(
          'id', page_rows.id, 'name', page_rows.name, 'channel', page_rows.channel,
          'status', page_rows.status, 'recipient_count', page_rows.recipient_count,
          'created_at', page_rows.created_at, 'scheduled_for', page_rows.scheduled_for,
          'version', page_rows.version, 'created_by', page_rows.created_by,
          'created_by_name', creator.full_name, 'approved_by_name', approver.full_name,
          'rejection_reason', page_rows.rejection_reason, 'branch', branch_row.name,
          'audience', page_rows.audience_filter,
          'approval_id', (select approval_row.id from public.marketing_approval_requests approval_row
                          where approval_row.kind = 'BULK_CAMPAIGN' and approval_row.resource_id = page_rows.id
                            and approval_row.status = 'PENDING'),
          'sent', coalesce(progress.sent, 0), 'failed', coalesce(progress.failed, 0),
          'pending', coalesce(progress.pending, 0))
          order by coalesce(page_rows.scheduled_for, page_rows.created_at) desc, page_rows.id desc)
        from page_rows
        left join progress on progress.campaign_id = page_rows.id
        left join public.profiles creator on creator.id = page_rows.created_by
        left join public.profiles approver on approver.id = page_rows.approved_by
        left join public.branches branch_row on branch_row.id = page_rows.branch_id), '[]'::jsonb)));
end;
$function$;

revoke all on function public.get_bulk_campaigns_page(text, integer, integer, text, text, uuid)
  from public, anon;
grant execute on function public.get_bulk_campaigns_page(text, integer, integer, text, text, uuid)
  to authenticated, service_role;
