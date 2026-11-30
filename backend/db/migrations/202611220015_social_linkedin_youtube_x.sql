-- Social publishing to LinkedIn, YouTube and X, beside Facebook and Instagram.
--
--   social_posts.platform        gains LINKEDIN, YOUTUBE and X
--   create_social_post_draft     accepts them
--   request_social_post_publish  pins a connection of the matching provider
--                                (linkedin / youtube / x / meta); YouTube needs a video,
--                                other platforms refuse one; X text is at most 280 characters
--   get_social_publish_options   the connections and library assets a post can use, for the
--                                Publish dialog (the composer had no way to publish before)
--   marketing_asset uploads      a person can upload their own image or MP4 to the asset
--                                library (resource type marketing_asset, needs
--                                marketing.social.manage); add_marketing_asset_upload files it
-- The worker posts through each provider's official API (crm-worker marketing.rs).

alter table public.social_posts drop constraint social_posts_platform_check;
alter table public.social_posts add constraint social_posts_platform_check
  check (platform = any (array['FACEBOOK', 'INSTAGRAM', 'GOOGLE_BUSINESS_PROFILE', 'LINKEDIN',
    'YOUTUBE', 'X', 'OTHER']));

do $patch$
declare
  body text;
begin
  body := pg_get_functiondef('public.create_social_post_draft(text, text, uuid, uuid)'::regprocedure);
  if position($a$not in ('FACEBOOK', 'INSTAGRAM', 'GOOGLE_BUSINESS_PROFILE', 'OTHER')$a$ in body) = 0 then
    raise exception 'create_social_post_draft anchor missing';
  end if;
  execute replace(body,
    $a$not in ('FACEBOOK', 'INSTAGRAM', 'GOOGLE_BUSINESS_PROFILE', 'OTHER')$a$,
    $a$not in ('FACEBOOK', 'INSTAGRAM', 'GOOGLE_BUSINESS_PROFILE', 'LINKEDIN', 'YOUTUBE', 'X', 'OTHER')$a$);

  body := pg_get_functiondef(
    'public.request_social_post_publish(uuid, uuid, uuid, timestamptz, uuid)'::regprocedure);
  if position($a$  resolved_due timestamptz;
begin$a$ in body) = 0
    or position($a$if post_row.platform not in ('FACEBOOK', 'INSTAGRAM') then$a$ in body) = 0
    or position($a$and account_row.provider_key = 'meta'$a$ in body) = 0
    or position($a$  resolved_due := coalesce(target_scheduled_for, now());$a$ in body) = 0 then
    raise exception 'request_social_post_publish anchor missing';
  end if;
  body := replace(body, $a$  resolved_due timestamptz;
begin$a$, $a$  resolved_due timestamptz;
  media_mime text;
begin$a$);
  body := replace(body,
    $a$if post_row.platform not in ('FACEBOOK', 'INSTAGRAM') then$a$,
    $a$if post_row.platform not in ('FACEBOOK', 'INSTAGRAM', 'LINKEDIN', 'YOUTUBE', 'X') then$a$);
  body := replace(body,
    $a$and account_row.provider_key = 'meta'$a$,
    $a$and account_row.provider_key = case post_row.platform
        when 'LINKEDIN' then 'linkedin' when 'YOUTUBE' then 'youtube' when 'X' then 'x'
        else 'meta' end$a$);
  body := replace(body, $a$  resolved_due := coalesce(target_scheduled_for, now());$a$,
    $a$  select file_row.mime_type into media_mime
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

  resolved_due := coalesce(target_scheduled_for, now());$a$);
  execute body;

  body := pg_get_functiondef(
    'public.authorize_object_action(uuid, uuid, text, uuid, text)'::regprocedure);
  if position($a$    when 'organization' then target_resource_id = target_organization_id$a$ in body) = 0 then
    raise exception 'authorize_object_action anchor missing';
  end if;
  execute replace(body,
    $a$    when 'organization' then target_resource_id = target_organization_id$a$,
    $a$    -- A file for the marketing asset library, uploaded before the asset row exists.
    when 'marketing_asset' then target_resource_id = target_organization_id
      and app_private.has_permission(target_organization_id, 'marketing.social.manage')
    when 'organization' then target_resource_id = target_organization_id$a$);
end;
$patch$;

create function public.add_marketing_asset_upload(target_object_file_id uuid, target_name text)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  file_row public.object_files%rowtype;
  asset_id uuid;
  normalized_name text := btrim(coalesce(target_name, ''));
begin
  if auth.uid() is null or org is null
    or not app_private.has_permission(org, 'marketing.social.manage') then
    raise exception using errcode = '42501', message = 'MARKETING_SOCIAL_PERMISSION_REQUIRED';
  end if;
  if char_length(normalized_name) not between 2 and 180 then
    raise exception using errcode = '22023', message = 'ASSET_NAME_INVALID';
  end if;
  select * into file_row from public.object_files
  where id = target_object_file_id and organization_id = org and deleted_at is null
    and resource_type = 'marketing_asset' and uploaded_by = auth.uid();
  if not found or not (file_row.mime_type like 'image/%' or file_row.mime_type like 'video/%') then
    raise exception using errcode = '22023', message = 'ASSET_FILE_NOT_FOUND';
  end if;
  insert into public.marketing_assets (organization_id, branch_id, object_file_id, name, source,
    tags, created_by)
  values (org, file_row.branch_id, file_row.id, normalized_name, 'UPLOADED', '{}', auth.uid())
  on conflict do nothing
  returning id into asset_id;
  if asset_id is null then
    raise exception using errcode = 'PT409', message = 'ASSET_ALREADY_ADDED';
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    metadata)
  values (org, auth.uid(), 'marketing_asset.uploaded', 'marketing_asset', asset_id::text,
    jsonb_build_object('mime_type', file_row.mime_type, 'size_bytes', file_row.size_bytes));
  return jsonb_build_object('id', asset_id);
end;
$$;

create function public.get_social_publish_options(target_post_id uuid)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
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
    when 'YOUTUBE' then 'youtube' when 'X' then 'x' end;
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
$$;

revoke all on function public.add_marketing_asset_upload(uuid, text),
  public.get_social_publish_options(uuid) from public, anon;
grant execute on function public.add_marketing_asset_upload(uuid, text),
  public.get_social_publish_options(uuid) to authenticated, service_role;
