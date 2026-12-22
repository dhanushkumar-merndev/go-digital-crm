-- My Performance counts (owner review 2026-12-21): a post written once for Facebook and
-- Instagram is one post published, not two; "published of written" compares the same posts;
-- AI images count only generations that made a picture. The deployed body from
-- pg_get_functiondef, patched.

CREATE OR REPLACE FUNCTION public.get_marketing_performance(target_from date, target_to date, target_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  is_lead boolean := app_private.is_marketing_lead(organization);
  person uuid := coalesce(target_user_id, auth.uid());
  range_start timestamptz;
  range_end timestamptz;
begin
  if target_from is null or target_to is null or target_to < target_from or target_to - target_from > 400 then
    raise exception using errcode = '22023', message = 'INVALID_PERFORMANCE_RANGE';
  end if;
  if person <> auth.uid() and not is_lead then
    raise exception using errcode = '42501', message = 'MARKETING_LEAD_REQUIRED';
  end if;
  range_start := target_from::timestamp at time zone 'Asia/Kolkata';
  range_end := (target_to + 1)::timestamp at time zone 'Asia/Kolkata';
  return jsonb_build_object(
    'is_lead', is_lead, 'person_id', person,
    'person_name', (select full_name from public.profiles where id = person),
    'kpis', (select jsonb_build_object(
        -- One post written for several platforms counts once; platform_posts counts each.
        'posts_published', count(distinct coalesce(post_row.group_id, post_row.id))
          filter (where post_row.status = 'PUBLISHED'),
        'platform_posts', count(*) filter (where post_row.status = 'PUBLISHED'),
        'engagement', coalesce(sum(coalesce((post_row.metrics ->> 'likes')::numeric, 0)
          + coalesce((post_row.metrics ->> 'comments')::numeric, 0)
          + coalesce((post_row.metrics ->> 'shares')::numeric, 0)) filter (where post_row.status = 'PUBLISHED'), 0),
        'views', coalesce(sum((post_row.metrics ->> 'views')::numeric) filter (where post_row.status = 'PUBLISHED'), 0))
      from public.social_posts post_row
      where post_row.organization_id = organization and post_row.created_by = person and post_row.deleted_at is null
        and coalesce(post_row.published_at, post_row.created_at) >= range_start
        and coalesce(post_row.published_at, post_row.created_at) < range_end)
      || (select jsonb_build_object(
        'post_groups', count(*),
        'post_groups_published', count(*) filter (where exists (
          select 1 from public.social_posts published_row
          where published_row.group_id = group_row.id and published_row.status = 'PUBLISHED'
            and published_row.deleted_at is null)),
        'first_time_approved', count(*) filter (where status = 'APPROVED' and not exists (
          select 1 from public.marketing_approval_requests approval_row
          where approval_row.resource_id = group_row.id and approval_row.status = 'REJECTED')),
        'rejected', count(*) filter (where status = 'REJECTED'))
      from public.social_post_groups group_row
      where group_row.organization_id = organization and group_row.created_by = person and group_row.deleted_at is null
        and group_row.created_at >= range_start and group_row.created_at < range_end)
      || (select jsonb_build_object('bulk_campaigns', count(*) filter (where status in ('QUEUED', 'RUNNING', 'COMPLETED')),
          'bulk_recipients', coalesce(sum(recipient_count) filter (where status in ('QUEUED', 'RUNNING', 'COMPLETED')), 0))
      from public.bulk_campaigns bulk_row
      where bulk_row.organization_id = organization and bulk_row.created_by = person and bulk_row.deleted_at is null
        and bulk_row.created_at >= range_start and bulk_row.created_at < range_end)
      -- Only generations that made a picture; a failed one made nothing.
      || (select jsonb_build_object('ai_images', count(*))
      from public.ai_image_generations image_row
      where image_row.organization_id = organization and image_row.requested_by = person
        and image_row.status = 'COMPLETED'
        and image_row.created_at >= range_start and image_row.created_at < range_end)
      || (select jsonb_build_object('waiting_now', count(*))
      from public.marketing_approval_requests approval_row
      where approval_row.organization_id = organization and approval_row.requested_by = person
        and approval_row.status = 'PENDING')
      || (select jsonb_build_object('approvals_decided', count(*),
          'average_approval_hours', round((avg(extract(epoch from decided_at - requested_at)) / 3600)::numeric, 1))
      from public.marketing_approval_requests approval_row
      where approval_row.organization_id = organization and approval_row.decided_by = person
        and approval_row.decided_at >= range_start and approval_row.decided_at < range_end),
    'days', (select jsonb_agg(jsonb_build_object('date', day,
        'posts', (select count(distinct coalesce(post_row.group_id, post_row.id)) from public.social_posts post_row
                  where post_row.organization_id = organization
                  and post_row.created_by = person and post_row.status = 'PUBLISHED'
                  and (post_row.published_at at time zone 'Asia/Kolkata')::date = day),
        'campaigns', (select count(*) from public.bulk_campaigns bulk_row where bulk_row.organization_id = organization
                      and bulk_row.created_by = person and bulk_row.status in ('QUEUED', 'RUNNING', 'COMPLETED')
                      and (bulk_row.created_at at time zone 'Asia/Kolkata')::date = day)) order by day)
      from generate_series(target_from, target_to, interval '1 day') as series(day_ts),
      lateral (select day_ts::date as day) as d),
    'people', case when is_lead then coalesce((select jsonb_agg(jsonb_build_object('id', profile_row.id,
        'name', profile_row.full_name,
        'role', (select role_row.role_key from public.user_role_assignments assignment_row
                 join public.roles role_row on role_row.id = assignment_row.role_id
                 where assignment_row.user_id = profile_row.id and assignment_row.active
                   and role_row.role_key like 'digital_marketing_%' limit 1),
        'posts_published', (select count(distinct coalesce(post_row.group_id, post_row.id)) from public.social_posts post_row
          where post_row.created_by = profile_row.id
          and post_row.status = 'PUBLISHED' and post_row.published_at >= range_start and post_row.published_at < range_end),
        'post_groups', (select count(*) from public.social_post_groups group_row where group_row.created_by = profile_row.id
          and group_row.deleted_at is null and group_row.created_at >= range_start and group_row.created_at < range_end),
        'rejected', (select count(*) from public.marketing_approval_requests approval_row
          where approval_row.requested_by = profile_row.id and approval_row.status = 'REJECTED'
            and approval_row.decided_at >= range_start and approval_row.decided_at < range_end),
        'waiting', (select count(*) from public.marketing_approval_requests approval_row
          where approval_row.requested_by = profile_row.id and approval_row.status = 'PENDING'),
        'bulk_campaigns', (select count(*) from public.bulk_campaigns bulk_row where bulk_row.created_by = profile_row.id
          and bulk_row.status in ('QUEUED', 'RUNNING', 'COMPLETED')
          and bulk_row.created_at >= range_start and bulk_row.created_at < range_end),
        'ai_images', (select count(*) from public.ai_image_generations image_row where image_row.requested_by = profile_row.id
          and image_row.status = 'COMPLETED'
          and image_row.created_at >= range_start and image_row.created_at < range_end))
        order by profile_row.full_name)
      from public.profiles profile_row
      where profile_row.id in (select app_private.marketing_desk_users(organization, null, false))), '[]'::jsonb)
      else '[]'::jsonb end
  );
end;
$function$;
