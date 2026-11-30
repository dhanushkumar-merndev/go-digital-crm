-- Google Business Profile post publishing, and engagement numbers (likes, comments,
-- shares, views) synced by crm-worker for published social posts.
--
-- Business Profile posts go to accounts/{a}/locations/{l}/localPosts (v4). The location
-- comes from the connection's branch mapping (integration_branch_mappings, type
-- GBP_LOCATION, parent_id = the account).

-- The location a Business Profile post goes to: the mapping for the post's branch, else
-- the only mapped location when the post has no branch. Returns null when none fits.
create or replace function app_private.social_post_gbp_location(
  target_organization_id uuid,
  target_connected_account_id uuid,
  target_branch_id uuid
) returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with locations as (
    select mapping_row.external_resource_id as location_name,
      mapping_row.mapping_metadata ->> 'parent_id' as account_name,
      mapping_row.branch_id
    from public.integration_branch_mappings mapping_row
    where mapping_row.organization_id = target_organization_id
      and mapping_row.connected_account_id = target_connected_account_id
      and mapping_row.external_resource_type = 'GBP_LOCATION'
      and mapping_row.deleted_at is null
      and mapping_row.external_resource_id like 'locations/%'
      and coalesce(mapping_row.mapping_metadata ->> 'parent_id', '') like 'accounts/%'
  )
  select jsonb_build_object('account_name', picked.account_name,
    'location_name', picked.location_name)
  from (
    select * from locations where target_branch_id is not null and branch_id = target_branch_id
    union all
    select * from locations
    where target_branch_id is null and (select count(distinct location_name) from locations) = 1
  ) picked
  order by picked.location_name
  limit 1
$$;
revoke all on function app_private.social_post_gbp_location(uuid, uuid, uuid) from public;

CREATE OR REPLACE FUNCTION public.request_social_post_publish(target_post_id uuid, target_connected_account_id uuid, target_asset_id uuid, target_scheduled_for timestamp with time zone, target_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  current_organization_id uuid;
  post_row public.social_posts%rowtype;
  asset_file uuid;
  resolved_status text;
  resolved_due timestamptz;
  media_mime text;
begin
  current_organization_id := app_private.current_tenant_organization();
  if auth.uid() is null or current_organization_id is null
    or not app_private.has_permission(current_organization_id, 'marketing.social.manage')
  then
    raise exception using errcode = '42501', message = 'MARKETING_SOCIAL_PERMISSION_REQUIRED';
  end if;
  if target_post_id is null or target_request_id is null then
    raise exception using errcode = '22023', message = 'INVALID_SOCIAL_PUBLISH_INPUT';
  end if;

  select * into post_row from public.social_posts
  where id = target_post_id and organization_id = current_organization_id and deleted_at is null;
  if not found then
    raise exception using errcode = 'P0002', message = 'SOCIAL_POST_NOT_FOUND';
  end if;
  if post_row.branch_id is not null
    and not app_private.can_access_branch(current_organization_id, post_row.branch_id)
  then
    raise exception using errcode = '42501', message = 'SOCIAL_POST_SCOPE_DENIED';
  end if;
  -- Requesting publication twice is a double click; a published post is final.
  if post_row.status = 'PUBLISH_REQUESTED' then
    return jsonb_build_object('id', post_row.id, 'status', post_row.status, 'replayed', true);
  end if;
  if post_row.status not in ('DRAFT', 'SCHEDULED', 'FAILED') then
    raise exception using errcode = '22023', message = 'SOCIAL_POST_NOT_PUBLISHABLE';
  end if;

  if post_row.platform not in (
    'FACEBOOK', 'INSTAGRAM', 'LINKEDIN', 'YOUTUBE', 'X', 'GOOGLE_BUSINESS_PROFILE'
  ) then
    raise exception using errcode = '22023', message = 'SOCIAL_PLATFORM_NOT_PUBLISHABLE';
  end if;
  if not exists (
    select 1 from public.connected_accounts account_row
    where account_row.id = target_connected_account_id
      and account_row.organization_id = current_organization_id
      and account_row.provider_key = case post_row.platform
        when 'LINKEDIN' then 'linkedin' when 'YOUTUBE' then 'youtube' when 'X' then 'x'
        when 'GOOGLE_BUSINESS_PROFILE' then 'google_business_profile'
        else 'meta' end
      and account_row.status = 'CONNECTED'
      and account_row.deleted_at is null
  ) then
    raise exception using errcode = '22023', message = 'SOCIAL_CONNECTION_NOT_AVAILABLE';
  end if;

  if target_asset_id is not null then
    select asset_row.object_file_id into asset_file
    from public.marketing_assets asset_row
    where asset_row.id = target_asset_id
      and asset_row.organization_id = current_organization_id
      and asset_row.deleted_at is null;
    if asset_file is null then
      raise exception using errcode = '22023', message = 'SOCIAL_ASSET_NOT_FOUND';
    end if;
  end if;
  -- Instagram will not accept a post without an image.
  if post_row.platform = 'INSTAGRAM' and asset_file is null
    and jsonb_array_length(post_row.media_object_file_ids) = 0
  then
    raise exception using errcode = '22023', message = 'SOCIAL_IMAGE_REQUIRED';
  end if;

  select file_row.mime_type into media_mime
  from public.object_files file_row
  where file_row.organization_id = current_organization_id
    and file_row.deleted_at is null
    and file_row.id = coalesce(asset_file,
      nullif(post_row.media_object_file_ids ->> 0, '')::uuid);
  if post_row.platform = 'YOUTUBE' and coalesce(media_mime, '') not like 'video/%' then
    raise exception using errcode = '22023', message = 'SOCIAL_VIDEO_REQUIRED';
  end if;
  if post_row.platform <> 'YOUTUBE' and coalesce(media_mime, '') like 'video/%' then
    raise exception using errcode = '22023', message = 'SOCIAL_VIDEO_NOT_SUPPORTED';
  end if;
  if post_row.platform = 'X' and char_length(btrim(post_row.content)) > 280 then
    raise exception using errcode = '22023', message = 'SOCIAL_TEXT_TOO_LONG';
  end if;
  -- A Business Profile post belongs to one location: the one mapped to the post's
  -- branch, or the only mapped location when the post has no branch.
  if post_row.platform = 'GOOGLE_BUSINESS_PROFILE' then
    if char_length(btrim(post_row.content)) > 1500 then
      raise exception using errcode = '22023', message = 'SOCIAL_TEXT_TOO_LONG';
    end if;
    if app_private.social_post_gbp_location(
      current_organization_id, target_connected_account_id, post_row.branch_id
    ) is null then
      raise exception using errcode = '22023', message = 'SOCIAL_GBP_LOCATION_NOT_MAPPED';
    end if;
  end if;

  resolved_due := coalesce(target_scheduled_for, now());
  resolved_status := 'PUBLISH_REQUESTED';

  update public.social_posts
  set status = resolved_status,
    connected_account_id = target_connected_account_id,
    asset_id = target_asset_id,
    media_object_file_ids = case
      when asset_file is null then media_object_file_ids
      else jsonb_build_array(asset_file) end,
    scheduled_for = resolved_due,
    next_attempt_at = resolved_due,
    attempts = 0,
    lease_token = null,
    safe_error_code = null,
    version = version + 1,
    updated_at = now()
  where id = post_row.id and organization_id = current_organization_id;

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, branch_id, request_id, metadata
  ) values (
    current_organization_id, auth.uid(), 'social_post.publish_requested', 'social_post',
    post_row.id::text, post_row.branch_id, target_request_id,
    jsonb_build_object('platform', post_row.platform, 'scheduled_for', resolved_due)
  );
  return jsonb_build_object('id', post_row.id, 'status', resolved_status, 'replayed', false);
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_social_publish_options(target_post_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  org uuid := app_private.current_tenant_organization();
  post_row public.social_posts%rowtype;
  provider text;
  wants_video boolean;
begin
  if auth.uid() is null or org is null
    or not app_private.has_permission(org, 'marketing.social.manage') then
    raise exception using errcode = '42501', message = 'MARKETING_SOCIAL_PERMISSION_REQUIRED';
  end if;
  select * into post_row from public.social_posts
  where id = target_post_id and organization_id = org and deleted_at is null;
  if not found then
    raise exception using errcode = 'P0002', message = 'SOCIAL_POST_NOT_FOUND';
  end if;
  provider := case post_row.platform
    when 'FACEBOOK' then 'meta' when 'INSTAGRAM' then 'meta' when 'LINKEDIN' then 'linkedin'
    when 'YOUTUBE' then 'youtube' when 'X' then 'x'
    when 'GOOGLE_BUSINESS_PROFILE' then 'google_business_profile' end;
  wants_video := post_row.platform = 'YOUTUBE';
  return jsonb_build_object(
    'platform', post_row.platform,
    'publishable', provider is not null,
    'media', case when post_row.platform = 'YOUTUBE' then 'VIDEO_REQUIRED'
      when post_row.platform = 'INSTAGRAM' then 'IMAGE_REQUIRED' else 'IMAGE_OPTIONAL' end,
    'connections', coalesce((
      select jsonb_agg(jsonb_build_object('id', account_row.id,
          'display_name', account_row.display_name) order by account_row.display_name)
      from public.connected_accounts account_row
      where account_row.organization_id = org and account_row.provider_key = provider
        and account_row.status = 'CONNECTED' and account_row.deleted_at is null
    ), '[]'::jsonb),
    'assets', coalesce((
      select jsonb_agg(jsonb_build_object('id', item.id, 'name', item.name,
          'mime_type', item.mime_type) order by item.created_at desc)
      from (
        select asset_row.id, asset_row.name, file_row.mime_type, asset_row.created_at
        from public.marketing_assets asset_row
        join public.object_files file_row on file_row.id = asset_row.object_file_id
        where asset_row.organization_id = org and asset_row.deleted_at is null
          and file_row.deleted_at is null
          and (asset_row.branch_id is null or app_private.can_access_branch(org, asset_row.branch_id))
          and file_row.mime_type like case when wants_video then 'video/%' else 'image/%' end
        order by asset_row.created_at desc
        limit 50
      ) item
    ), '[]'::jsonb)
  );
end;
$function$;

alter table public.social_posts
  add column if not exists metrics jsonb,
  add column if not exists metrics_synced_at timestamptz,
  add column if not exists metrics_error_code text;
alter table public.social_posts
  add constraint social_posts_metrics_object
    check (metrics is null or jsonb_typeof(metrics) = 'object'),
  add constraint social_posts_metrics_error_code
    check (metrics_error_code is null or metrics_error_code ~ '^[A-Z0-9_]{3,80}$');
create index if not exists social_posts_metrics_due_idx
  on public.social_posts (metrics_synced_at nulls first, published_at desc)
  where status = 'PUBLISHED' and deleted_at is null and provider_post_id is not null;

-- Published posts whose numbers are due: every 3 hours for the first two days, then
-- daily, for 90 days. X charges per read, so its posts are read daily from the start.
-- Claiming stamps metrics_synced_at, so a crashed run waits for the next window instead
-- of being read twice.
create or replace function public.claim_social_posts_for_metrics(target_batch_size integer default 20)
returns table (
  id uuid, organization_id uuid, branch_id uuid, platform text,
  connected_account_id uuid, provider_post_id text, published_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if target_batch_size not between 1 and 100 then
    raise exception using errcode = '22023', message = 'INVALID_SOCIAL_METRICS_CLAIM';
  end if;
  return query
  with due as (
    select post_row.id from public.social_posts post_row
    join public.connected_accounts account_row
      on account_row.id = post_row.connected_account_id
      and account_row.organization_id = post_row.organization_id
      and account_row.status = 'CONNECTED' and account_row.deleted_at is null
    where post_row.status = 'PUBLISHED'
      and post_row.deleted_at is null
      and post_row.provider_post_id is not null
      and post_row.published_at > now() - interval '90 days'
      and (
        post_row.metrics_synced_at is null
        or post_row.metrics_synced_at < now() - case
          when post_row.platform <> 'X' and post_row.published_at > now() - interval '2 days'
            then interval '3 hours'
          else interval '24 hours' end
      )
    order by post_row.metrics_synced_at nulls first, post_row.published_at desc
    for update of post_row skip locked
    limit target_batch_size
  ), stamped as (
    update public.social_posts post_row
    set metrics_synced_at = now()
    from due where post_row.id = due.id
    returning post_row.*
  )
  select stamped.id, stamped.organization_id, stamped.branch_id, stamped.platform,
    stamped.connected_account_id, stamped.provider_post_id, stamped.published_at
  from stamped;
end;
$$;
revoke all on function public.claim_social_posts_for_metrics(integer) from public, anon, authenticated;
grant execute on function public.claim_social_posts_for_metrics(integer) to service_role;

-- Stores what one read returned. Counts the provider did not give keep their last value;
-- a failed read keeps every number and records only the safe code.
create or replace function public.record_social_post_metrics(
  target_post_id uuid,
  target_metrics jsonb,
  target_error_code text
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  cleaned jsonb;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  select coalesce(jsonb_object_agg(item.key, item.value), '{}'::jsonb) into cleaned
  from jsonb_each(coalesce(target_metrics, '{}'::jsonb)) item
  where item.key in ('likes', 'comments', 'shares', 'views', 'clicks')
    and case when jsonb_typeof(item.value) = 'number' then (item.value)::numeric >= 0
      else false end;
  update public.social_posts
  set metrics = case when cleaned = '{}'::jsonb then metrics
      else coalesce(metrics, '{}'::jsonb) || cleaned end,
    metrics_error_code = case
      when target_error_code ~ '^[A-Z0-9_]{3,80}$' then target_error_code
      else null end,
    metrics_synced_at = now()
  where id = target_post_id and status = 'PUBLISHED';
end;
$$;
revoke all on function public.record_social_post_metrics(uuid, jsonb, text) from public, anon, authenticated;
grant execute on function public.record_social_post_metrics(uuid, jsonb, text) to service_role;

-- Engagement numbers for the posts on the caller's current page (at most 100).
create or replace function public.get_social_post_metrics(target_post_ids uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null or org is null
    or not app_private.has_permission(org, 'marketing.view') then
    raise exception using errcode = '42501', message = 'MARKETING_VIEW_PERMISSION_REQUIRED';
  end if;
  if coalesce(cardinality(target_post_ids), 0) > 100 then
    raise exception using errcode = '22023', message = 'TOO_MANY_SOCIAL_POSTS';
  end if;
  return coalesce((
    select jsonb_object_agg(post_row.id, jsonb_build_object(
      'metrics', post_row.metrics,
      'synced_at', case when post_row.metrics is null and post_row.metrics_error_code is null
        then null else post_row.metrics_synced_at end,
      'error_code', post_row.metrics_error_code))
    from public.social_posts post_row
    where post_row.id = any(target_post_ids)
      and post_row.organization_id = org
      and post_row.deleted_at is null
      and post_row.status = 'PUBLISHED'
      and (post_row.branch_id is null or app_private.can_access_branch(org, post_row.branch_id))
  ), '{}'::jsonb);
end;
$$;
revoke all on function public.get_social_post_metrics(uuid[]) from public, anon;
grant execute on function public.get_social_post_metrics(uuid[]) to authenticated;
