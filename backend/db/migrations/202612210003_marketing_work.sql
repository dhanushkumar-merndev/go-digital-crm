-- Digital Marketing desk work (owner plan 2026-12-17).
--
-- Posts: one post group for several platforms (save_post_group). An Executive's post waits for
-- the Manager; a Manager's goes straight to the publish queue. Approve / reject, reschedule
-- (calendar drag), cancel, withdraw.
-- Bulk WhatsApp / SMS / email: a send time, the Manager's approval for an Executive's campaign,
-- DORMANT customers never included, HOT claimed first (AGENTS §9.7).
-- Drip campaigns and automations: an Executive switching one on asks the Manager.
-- Settings, the dealership's own occasions and "sync ads now".
-- Existing functions are patched from their live definition, never re-emitted.

select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ------------------------------------------------------------------ 1. single-post publish
-- request_social_post_publish: an Executive's request waits for the Manager. A post in a group
-- just waits (the group carries the approval); a single post gets a group of its own.
do $patch$
declare
  definition text := pg_get_functiondef('public.request_social_post_publish(uuid,uuid,uuid,timestamp with time zone,uuid)'::regprocedure);
  anchors text[] := array[
    $a$  if post_row.status not in ('DRAFT', 'SCHEDULED', 'FAILED') then$a$,
    $a$  resolved_status := 'PUBLISH_REQUESTED';$a$,
    $a$    next_attempt_at = resolved_due,$a$,
    $a$  return jsonb_build_object('id', post_row.id, 'status', resolved_status, 'replayed', false);$a$];
  replacements text[] := array[
    $r$  if post_row.status not in ('DRAFT', 'SCHEDULED', 'FAILED', 'PENDING_APPROVAL', 'REJECTED') then$r$,
    $r$  -- The Digital Marketing Executive's posts wait for the Manager (owner plan 2026-12-17).
  resolved_status := case when app_private.is_marketing_lead(current_organization_id)
    then 'PUBLISH_REQUESTED' else 'PENDING_APPROVAL' end;$r$,
    $r$    next_attempt_at = case when resolved_status = 'PUBLISH_REQUESTED' then resolved_due end,
    approved_by = case when resolved_status = 'PUBLISH_REQUESTED' then auth.uid() end,
    approved_at = case when resolved_status = 'PUBLISH_REQUESTED' then now() end,
    rejection_reason = null,$r$,
    $r$  if resolved_status = 'PENDING_APPROVAL' and post_row.group_id is null then
    perform app_private.wrap_post_for_approval(current_organization_id, post_row.id, resolved_due);
  end if;
  return jsonb_build_object('id', post_row.id, 'status', resolved_status, 'replayed', false);$r$];
  index integer;
begin
  if position('is_marketing_lead' in definition) > 0 then
    return;
  end if;
  for index in 1 .. array_length(anchors, 1) loop
    if array_length(string_to_array(definition, anchors[index]), 1) <> 2 then
      raise exception 'request_social_post_publish anchor % not found once', index;
    end if;
    definition := replace(definition, anchors[index], replacements[index]);
  end loop;
  execute definition;
end;
$patch$;

-- A single post an Executive asks to publish becomes a one-platform group waiting for approval.
create or replace function app_private.wrap_post_for_approval(target_organization_id uuid, target_post_id uuid,
  target_due timestamptz)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  post_row public.social_posts%rowtype;
  new_group_id uuid;
begin
  select * into post_row from public.social_posts where id = target_post_id;
  insert into public.social_post_groups (organization_id, branch_id, title, asset_id, scheduled_for, status,
    submitted_at, created_by)
  values (target_organization_id, post_row.branch_id,
    coalesce(nullif(left(regexp_replace(btrim(post_row.content), '\s+', ' ', 'g'), 80), ''), 'Post'),
    post_row.asset_id, target_due, 'PENDING_APPROVAL', now(), coalesce(post_row.created_by, auth.uid()))
  returning id into new_group_id;
  update public.social_posts set group_id = new_group_id where id = target_post_id;
  perform app_private.request_marketing_approval(target_organization_id, post_row.branch_id, 'POST_GROUP', new_group_id,
    (select title from public.social_post_groups where id = new_group_id), null);
  return new_group_id;
end;
$$;
revoke all on function app_private.wrap_post_for_approval(uuid, uuid, timestamptz) from public, anon, authenticated;

-- ------------------------------------------------------------------ 2. composer options
create or replace function public.get_post_composer_options()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.social.manage');
begin
  return jsonb_build_object(
    'is_lead', app_private.is_marketing_lead(organization),
    'platforms', (select jsonb_agg(jsonb_build_object('platform', platform_row.platform,
        'label', platform_row.label, 'limit', platform_row.char_limit, 'media', platform_row.media,
        'connections', coalesce((select jsonb_agg(jsonb_build_object('id', account_row.id,
            'display_name', account_row.display_name) order by account_row.display_name)
          from public.connected_accounts account_row
          where account_row.organization_id = organization and account_row.provider_key = platform_row.provider
            and account_row.status = 'CONNECTED' and account_row.deleted_at is null), '[]'::jsonb))
        order by platform_row.sort)
      from (values
        (1, 'FACEBOOK', 'Facebook', 'meta', 5000, 'IMAGE_OPTIONAL'),
        (2, 'INSTAGRAM', 'Instagram', 'meta', 2200, 'IMAGE_REQUIRED'),
        (3, 'LINKEDIN', 'LinkedIn', 'linkedin', 3000, 'IMAGE_OPTIONAL'),
        (4, 'X', 'X', 'x', 280, 'IMAGE_OPTIONAL'),
        (5, 'YOUTUBE', 'YouTube', 'youtube', 5000, 'VIDEO_REQUIRED'),
        (6, 'GOOGLE_BUSINESS_PROFILE', 'Google Business', 'google_business_profile', 1500, 'IMAGE_OPTIONAL')
      ) as platform_row(sort, platform, label, provider, char_limit, media)),
    'assets', coalesce((select jsonb_agg(jsonb_build_object('id', item.id, 'name', item.name,
        'mime_type', item.mime_type, 'object_file_id', item.object_file_id) order by item.created_at desc)
      from (select asset_row.id, asset_row.name, asset_row.object_file_id, asset_row.created_at, file_row.mime_type
            from public.marketing_assets asset_row
            join public.object_files file_row on file_row.id = asset_row.object_file_id and file_row.deleted_at is null
            where asset_row.organization_id = organization and asset_row.deleted_at is null
            order by asset_row.created_at desc limit 60) item), '[]'::jsonb),
    'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name)
        order by branch_row.name)
      from public.branches branch_row
      where branch_row.organization_id = organization and branch_row.active
        and app_private.can_access_branch(organization, branch_row.id)), '[]'::jsonb),
    'all_branches', app_private.has_organization_wide_scope(organization),
    'occasions', coalesce((select jsonb_agg(jsonb_build_object('id', occasion_row.id, 'name', occasion_row.name,
        'date', occasion_row.occasion_date, 'idea', occasion_row.idea) order by occasion_row.occasion_date)
      from public.marketing_occasions occasion_row
      where occasion_row.deleted_at is null
        and occasion_row.occasion_date between (now() at time zone 'Asia/Kolkata')::date - 3
                                           and (now() at time zone 'Asia/Kolkata')::date + 120
        and (occasion_row.organization_id is null or occasion_row.organization_id = organization)), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_post_composer_options() from public, anon;
grant execute on function public.get_post_composer_options() to authenticated;

-- ------------------------------------------------------------------ 3. post groups
create or replace function app_private.lock_post_group(target_group_id uuid, expected_version bigint,
  organization uuid)
returns public.social_post_groups
language plpgsql
security definer
set search_path = ''
as $$
declare
  group_row public.social_post_groups%rowtype;
begin
  select * into group_row from public.social_post_groups
  where id = target_group_id and organization_id = organization and deleted_at is null for update;
  if not found or (group_row.branch_id is not null and not app_private.can_access_branch(organization, group_row.branch_id))
     or (group_row.branch_id is null and not app_private.has_organization_wide_scope(organization)) then
    raise exception using errcode = 'P0002', message = 'POST_GROUP_NOT_FOUND';
  end if;
  if expected_version is not null and group_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'POST_GROUP_VERSION_CONFLICT';
  end if;
  return group_row;
end;
$$;
revoke all on function app_private.lock_post_group(uuid, bigint, uuid) from public, anon, authenticated;

-- Creates or edits a post group and its platform posts.
--   target_action DRAFT: save only. SUBMIT: publish at scheduled_for (or now). A Manager's goes
--   to the publish queue; an Executive's waits for the Manager.
-- target_group: {title, branch_id, occasion_id, campaign_id, asset_id, scheduled_for,
--                posts: [{platform, content, connected_account_id}]}
create or replace function public.save_post_group(target_group_id uuid, expected_version bigint,
  target_group jsonb, target_action text, target_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.social.manage');
  requested_action text := upper(btrim(coalesce(target_action, 'DRAFT')));
  is_lead boolean := app_private.is_marketing_lead(organization);
  group_row public.social_post_groups%rowtype;
  title_value text := btrim(coalesce(target_group ->> 'title', ''));
  branch_value uuid := nullif(target_group ->> 'branch_id', '')::uuid;
  occasion_value uuid := nullif(target_group ->> 'occasion_id', '')::uuid;
  campaign_value uuid := nullif(target_group ->> 'campaign_id', '')::uuid;
  asset_value uuid := nullif(target_group ->> 'asset_id', '')::uuid;
  scheduled_value timestamptz := nullif(target_group ->> 'scheduled_for', '')::timestamptz;
  posts jsonb := coalesce(target_group -> 'posts', '[]'::jsonb);
  post_input jsonb;
  platform_value text;
  platforms text[] := '{}';
  post_id uuid;
  existing uuid;
  outcome jsonb;
  pending integer := 0;
begin
  if target_request_id is not null then
    select resource_id::uuid into existing from public.audit_logs
    where organization_id = organization and request_id = target_request_id and actor_id = auth.uid()
      and action = 'social_post_group.saved' limit 1;
    if existing is not null then
      return public.get_post_group_detail(existing) || jsonb_build_object('replayed', true);
    end if;
  end if;
  if requested_action not in ('DRAFT', 'SUBMIT') or char_length(title_value) not between 2 and 160
     or jsonb_typeof(posts) <> 'array' or jsonb_array_length(posts) not between 1 and 6
     or (scheduled_value is not null and scheduled_value < now() - interval '5 minutes' and requested_action = 'SUBMIT')
     or (scheduled_value is not null and scheduled_value > now() + interval '400 days') then
    raise exception using errcode = '22023', message = 'INVALID_POST_GROUP';
  end if;
  if branch_value is null then
    if not app_private.has_organization_wide_scope(organization) then
      raise exception using errcode = '42501', message = 'SOCIAL_POST_ORGANIZATION_SCOPE_DENIED';
    end if;
  elsif not app_private.can_access_branch(organization, branch_value) then
    raise exception using errcode = '42501', message = 'SOCIAL_POST_BRANCH_SCOPE_DENIED';
  end if;
  if asset_value is not null and not exists (select 1 from public.marketing_assets
      where id = asset_value and organization_id = organization and deleted_at is null) then
    raise exception using errcode = '22023', message = 'SOCIAL_ASSET_NOT_FOUND';
  end if;
  if occasion_value is not null and not exists (select 1 from public.marketing_occasions where id = occasion_value
      and deleted_at is null and (organization_id is null or organization_id = organization)) then
    raise exception using errcode = '22023', message = 'MARKETING_OCCASION_NOT_FOUND';
  end if;

  if target_group_id is null then
    insert into public.social_post_groups (organization_id, branch_id, title, occasion_id, campaign_id, asset_id,
      scheduled_for, status, created_by)
    values (organization, branch_value, title_value, occasion_value, campaign_value, asset_value,
      scheduled_value, 'DRAFT', auth.uid())
    returning * into group_row;
    perform app_private.log_marketing_event(organization, group_row.id, null, null, 'created', null, '{}'::jsonb);
  else
    group_row := app_private.lock_post_group(target_group_id, expected_version, organization);
    if not is_lead and group_row.created_by <> auth.uid() then
      raise exception using errcode = '42501', message = 'POST_GROUP_NOT_YOURS';
    end if;
    if group_row.status = 'CANCELLED'
       or app_private.post_group_view_status(group_row.id) in ('PUBLISHED', 'PARTLY_PUBLISHED', 'PUBLISHING') then
      raise exception using errcode = '22023', message = 'POST_GROUP_ALREADY_PUBLISHED';
    end if;
    -- Editing pulls a waiting or approved group back to a draft until it is submitted again.
    update public.marketing_approval_requests set status = 'WITHDRAWN', decided_at = now(), decided_by = auth.uid()
    where kind = 'POST_GROUP' and resource_id = group_row.id and status = 'PENDING';
    update public.social_post_groups set title = title_value, branch_id = branch_value, occasion_id = occasion_value,
      campaign_id = campaign_value, asset_id = asset_value, scheduled_for = scheduled_value, status = 'DRAFT',
      approved_by = null, approved_at = null, rejected_by = null, rejection_reason = null,
      version = version + 1, updated_at = now()
    where id = group_row.id returning * into group_row;
    update public.social_posts set status = 'DRAFT', scheduled_for = null, next_attempt_at = null,
      approved_by = null, approved_at = null, rejection_reason = null, version = version + 1, updated_at = now()
    where group_id = group_row.id and deleted_at is null
      and status in ('PENDING_APPROVAL', 'REJECTED', 'PUBLISH_REQUESTED', 'SCHEDULED', 'FAILED');
    perform app_private.log_marketing_event(organization, group_row.id, null, null, 'edited', null, '{}'::jsonb);
  end if;

  -- One row per platform: update the one there, add new ones, cancel the ones taken out.
  for post_input in select value from jsonb_array_elements(posts) loop
    platform_value := upper(btrim(coalesce(post_input ->> 'platform', '')));
    if platform_value not in ('FACEBOOK', 'INSTAGRAM', 'LINKEDIN', 'YOUTUBE', 'X', 'GOOGLE_BUSINESS_PROFILE')
       or platform_value = any(platforms)
       or char_length(btrim(coalesce(post_input ->> 'content', ''))) not between 1 and 5000 then
      raise exception using errcode = '22023', message = 'INVALID_POST_GROUP_PLATFORM';
    end if;
    platforms := platforms || platform_value;
    select id into post_id from public.social_posts
    where group_id = group_row.id and platform = platform_value and deleted_at is null and status <> 'CANCELLED'
    limit 1;
    if post_id is null then
      insert into public.social_posts (organization_id, branch_id, platform, content, status, created_by, group_id,
        connected_account_id, asset_id)
      values (organization, branch_value, platform_value, btrim(post_input ->> 'content'), 'DRAFT', group_row.created_by,
        group_row.id, nullif(post_input ->> 'connected_account_id', '')::uuid, asset_value)
      returning id into post_id;
    else
      update public.social_posts set content = btrim(post_input ->> 'content'), branch_id = branch_value,
        connected_account_id = nullif(post_input ->> 'connected_account_id', '')::uuid, asset_id = asset_value,
        version = version + 1, updated_at = now()
      where id = post_id;
    end if;
    post_id := null;
  end loop;
  update public.social_posts set status = 'CANCELLED', next_attempt_at = null, version = version + 1, updated_at = now()
  where group_id = group_row.id and deleted_at is null and status not in ('PUBLISHED', 'CANCELLED')
    and platform <> all(platforms);

  if requested_action = 'SUBMIT' then
    -- Each platform post is checked by the publish request itself (account, image, video,
    -- text length, Business Profile location), so the rules live in one place.
    for post_id in select id from public.social_posts
                   where group_id = group_row.id and deleted_at is null and status = 'DRAFT' loop
      if (select connected_account_id from public.social_posts where id = post_id) is null then
        raise exception using errcode = '22023', message = 'SOCIAL_CONNECTION_NOT_AVAILABLE';
      end if;
      outcome := public.request_social_post_publish(post_id,
        (select connected_account_id from public.social_posts where id = post_id), asset_value,
        coalesce(scheduled_value, now()), gen_random_uuid());
      if outcome ->> 'status' = 'PENDING_APPROVAL' then
        pending := pending + 1;
      end if;
    end loop;
    if pending > 0 then
      update public.social_post_groups set status = 'PENDING_APPROVAL', submitted_at = now(),
        scheduled_for = coalesce(scheduled_value, now()), version = version + 1, updated_at = now()
      where id = group_row.id returning * into group_row;
      perform app_private.request_marketing_approval(organization, group_row.branch_id, 'POST_GROUP', group_row.id,
        group_row.title, target_group ->> 'note');
    else
      update public.social_post_groups set status = 'APPROVED', submitted_at = now(), approved_by = auth.uid(),
        approved_at = now(), scheduled_for = coalesce(scheduled_value, now()), version = version + 1, updated_at = now()
      where id = group_row.id returning * into group_row;
      perform app_private.log_marketing_event(organization, group_row.id, null, null, 'scheduled', null,
        jsonb_build_object('at', group_row.scheduled_for));
    end if;
  end if;

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, request_id,
    metadata)
  values (organization, auth.uid(), 'social_post_group.saved', 'social_post_group', group_row.id::text,
    group_row.branch_id, target_request_id,
    jsonb_build_object('action', requested_action, 'status', group_row.status, 'platforms', to_jsonb(platforms)));
  return public.get_post_group_detail(group_row.id) || jsonb_build_object('replayed', false);
end;
$$;
revoke all on function public.save_post_group(uuid, bigint, jsonb, text, uuid) from public, anon;
grant execute on function public.save_post_group(uuid, bigint, jsonb, text, uuid) to authenticated;

-- Calendar drag. An Executive moving an approved post asks the Manager again.
create or replace function public.reschedule_post_group(target_group_id uuid, expected_version bigint,
  target_scheduled_for timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.social.manage');
  is_lead boolean := app_private.is_marketing_lead(organization);
  group_row public.social_post_groups%rowtype;
  view_status text;
begin
  if target_scheduled_for is null or target_scheduled_for < now() - interval '5 minutes'
     or target_scheduled_for > now() + interval '400 days' then
    raise exception using errcode = '22023', message = 'INVALID_POST_SCHEDULE';
  end if;
  group_row := app_private.lock_post_group(target_group_id, expected_version, organization);
  if not is_lead and group_row.created_by <> auth.uid() then
    raise exception using errcode = '42501', message = 'POST_GROUP_NOT_YOURS';
  end if;
  view_status := app_private.post_group_view_status(group_row.id);
  if group_row.status in ('CANCELLED', 'REJECTED') or view_status in ('PUBLISHED', 'PARTLY_PUBLISHED', 'PUBLISHING') then
    raise exception using errcode = '22023', message = 'POST_GROUP_NOT_RESCHEDULABLE';
  end if;
  if group_row.status = 'APPROVED' and not is_lead then
    update public.social_post_groups set scheduled_for = target_scheduled_for, status = 'PENDING_APPROVAL',
      approved_by = null, approved_at = null, version = version + 1, updated_at = now()
    where id = group_row.id returning * into group_row;
    update public.social_posts set status = 'PENDING_APPROVAL', scheduled_for = target_scheduled_for,
      next_attempt_at = null, approved_by = null, approved_at = null, version = version + 1, updated_at = now()
    where group_id = group_row.id and deleted_at is null and status = 'PUBLISH_REQUESTED';
    perform app_private.request_marketing_approval(organization, group_row.branch_id, 'POST_GROUP', group_row.id,
      group_row.title, 'Moved to ' || to_char(target_scheduled_for at time zone 'Asia/Kolkata', 'DD Mon HH24:MI'));
  else
    update public.social_post_groups set scheduled_for = target_scheduled_for, version = version + 1, updated_at = now()
    where id = group_row.id returning * into group_row;
    update public.social_posts set scheduled_for = case when status = 'DRAFT' then null else target_scheduled_for end,
      next_attempt_at = case when status = 'PUBLISH_REQUESTED' then target_scheduled_for else next_attempt_at end,
      version = version + 1, updated_at = now()
    where group_id = group_row.id and deleted_at is null and status in ('DRAFT', 'PENDING_APPROVAL', 'PUBLISH_REQUESTED');
  end if;
  perform app_private.log_marketing_event(organization, group_row.id, null, null, 'rescheduled', null,
    jsonb_build_object('at', target_scheduled_for));
  perform app_private.marketing_audit(organization, group_row.branch_id, 'social_post_group.rescheduled',
    'social_post_group', group_row.id, jsonb_build_object('scheduled_for', target_scheduled_for));
  return public.get_post_group_detail(group_row.id);
end;
$$;
revoke all on function public.reschedule_post_group(uuid, bigint, timestamptz) from public, anon;
grant execute on function public.reschedule_post_group(uuid, bigint, timestamptz) to authenticated;

create or replace function public.cancel_post_group(target_group_id uuid, expected_version bigint, target_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.social.manage');
  group_row public.social_post_groups%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
begin
  group_row := app_private.lock_post_group(target_group_id, expected_version, organization);
  if not app_private.is_marketing_lead(organization)
     and (group_row.created_by <> auth.uid() or group_row.status = 'APPROVED') then
    raise exception using errcode = '42501', message = 'MARKETING_LEAD_REQUIRED';
  end if;
  if group_row.status = 'CANCELLED' then
    return public.get_post_group_detail(group_row.id) || jsonb_build_object('replayed', true);
  end if;
  if char_length(coalesce(reason, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_REASON';
  end if;
  update public.social_posts set status = 'CANCELLED', next_attempt_at = null, version = version + 1, updated_at = now()
  where group_id = group_row.id and deleted_at is null and status not in ('PUBLISHED', 'CANCELLED');
  update public.marketing_approval_requests set status = 'WITHDRAWN', decided_at = now(), decided_by = auth.uid()
  where kind = 'POST_GROUP' and resource_id = group_row.id and status = 'PENDING';
  update public.social_post_groups set status = 'CANCELLED', version = version + 1, updated_at = now()
  where id = group_row.id;
  perform app_private.log_marketing_event(organization, group_row.id, null, null, 'cancelled', reason, '{}'::jsonb);
  perform app_private.marketing_audit(organization, group_row.branch_id, 'social_post_group.cancelled',
    'social_post_group', group_row.id, jsonb_build_object('reason', reason));
  return public.get_post_group_detail(group_row.id);
end;
$$;
revoke all on function public.cancel_post_group(uuid, bigint, text) from public, anon;
grant execute on function public.cancel_post_group(uuid, bigint, text) to authenticated;

-- ------------------------------------------------------------------ 4. bulk campaigns
-- create_bulk_campaign learns a send time; an Executive's campaign waits for the Manager;
-- a customer with a DORMANT lead is never a recipient (AGENTS §9.7).
do $patch$
declare
  old_signature regprocedure := to_regprocedure('public.create_bulk_campaign(text,text,uuid,jsonb,uuid,uuid,jsonb,uuid)');
  definition text;
  anchors text[] := array[
    $a$target_audience_filter jsonb, target_request_id uuid)$a$,
    $a$    filter_input, 'QUEUED', auth.uid()$a$,
    $a$    and customer_row.deleted_at is null
    and (target_branch_id is null or lead_row.branch_id = target_branch_id)$a$,
    $a$        'id', campaign_id, 'recipient_count', inserted, 'status', 'QUEUED'$a$,
    $a$    'id', campaign_id, 'recipient_count', inserted, 'status', 'QUEUED', 'replayed', false$a$];
  replacements text[] := array[
    $r$target_audience_filter jsonb, target_request_id uuid,
  target_scheduled_for timestamp with time zone DEFAULT NULL::timestamp with time zone)$r$,
    $r$    filter_input,
    case when app_private.is_marketing_lead(current_organization_id) then 'QUEUED' else 'PENDING_APPROVAL' end,
    auth.uid()$r$,
    $r$    and customer_row.deleted_at is null
    -- AGENTS §9.7: a customer with a DORMANT lead asked not to be contacted.
    and app_private.customer_marketing_rank(customer_row.id) is not null
    and (target_branch_id is null or lead_row.branch_id = target_branch_id)$r$,
    $r$        'id', campaign_id, 'recipient_count', inserted,
        'status', (select status from public.bulk_campaigns where id = campaign_id)$r$,
    $r$    'id', campaign_id, 'recipient_count', inserted,
    'status', (select status from public.bulk_campaigns where id = campaign_id), 'replayed', false$r$];
  index integer;
begin
  -- Already replaced by the version with a send time.
  if old_signature is null then
    return;
  end if;
  definition := pg_get_functiondef(old_signature);
  for index in 1 .. array_length(anchors, 1) loop
    if array_length(string_to_array(definition, anchors[index]), 1) <> 2 then
      raise exception 'create_bulk_campaign anchor % not found once', index;
    end if;
    definition := replace(definition, anchors[index], replacements[index]);
  end loop;
  -- The schedule and the approval are recorded right after the campaign row.
  definition := replace(definition, $a$  update public.bulk_campaigns set recipient_count = inserted, updated_at = now()
  where id = campaign_id;$a$, $r$  update public.bulk_campaigns set recipient_count = inserted, updated_at = now(),
    scheduled_for = case when target_scheduled_for > now() then target_scheduled_for end,
    approved_by = case when status = 'QUEUED' then auth.uid() end,
    approved_at = case when status = 'QUEUED' then now() end
  where id = campaign_id;
  if (select status from public.bulk_campaigns where id = campaign_id) = 'PENDING_APPROVAL' then
    perform app_private.request_marketing_approval(current_organization_id, target_branch_id, 'BULK_CAMPAIGN',
      campaign_id, normalized_name || ' · ' || normalized_channel || ' · ' || inserted || ' people', null);
  else
    perform app_private.log_marketing_event(current_organization_id, null, campaign_id, null, 'approved', null,
      jsonb_build_object('by_creator', true));
  end if;$r$);
  if position('request_marketing_approval' in definition) = 0 then
    raise exception 'create_bulk_campaign recipient-count anchor not found';
  end if;
  drop function public.create_bulk_campaign(text, text, uuid, jsonb, uuid, uuid, jsonb, uuid);
  execute definition;
end;
$patch$;
revoke all on function public.create_bulk_campaign(text, text, uuid, jsonb, uuid, uuid, jsonb, uuid, timestamptz)
  from public, anon;
grant execute on function public.create_bulk_campaign(text, text, uuid, jsonb, uuid, uuid, jsonb, uuid, timestamptz)
  to authenticated;

-- The sender claims only approved campaigns whose time has come, HOT first, and drops anyone
-- whose lead turned DORMANT after the campaign was created.
do $patch$
declare
  definition text := pg_get_functiondef('public.claim_due_bulk_messages(text,integer)'::regprocedure);
  anchors text[] := array[
    $a$  return query
  with candidates as ($a$,
    $a$      and campaign_row.status in ('QUEUED', 'RUNNING')
      and campaign_row.deleted_at is null
    order by recipient_row.next_attempt_at, recipient_row.id$a$];
  replacements text[] := array[
    $r$  -- AGENTS §9.7: a customer re-rated DORMANT after the campaign was created is not sent to.
  update public.bulk_campaign_recipients recipient_row
  set status = 'CANCELLED', safe_error_code = 'LEAD_IS_DORMANT', updated_at = now()
  from public.bulk_campaigns campaign_row
  where campaign_row.id = recipient_row.campaign_id
    and recipient_row.status = 'QUEUED' and recipient_row.next_attempt_at <= now()
    and campaign_row.status in ('QUEUED', 'RUNNING') and campaign_row.deleted_at is null
    and (campaign_row.scheduled_for is null or campaign_row.scheduled_for <= now())
    and recipient_row.customer_id is not null
    and app_private.customer_marketing_rank(recipient_row.customer_id) is null;

  return query
  with candidates as ($r$,
    $r$      and campaign_row.status in ('QUEUED', 'RUNNING')
      and campaign_row.deleted_at is null
      and (campaign_row.scheduled_for is null or campaign_row.scheduled_for <= now())
    -- HOT first, then WARM, then COLD, at the moment of sending (AGENTS §9.7).
    order by app_private.customer_marketing_rank(recipient_row.customer_id) nulls last,
      recipient_row.next_attempt_at, recipient_row.id$r$];
  index integer;
begin
  if position('customer_marketing_rank' in definition) > 0 then
    return;
  end if;
  for index in 1 .. array_length(anchors, 1) loop
    if array_length(string_to_array(definition, anchors[index]), 1) <> 2 then
      raise exception 'claim_due_bulk_messages anchor % not found once', index;
    end if;
    definition := replace(definition, anchors[index], replacements[index]);
  end loop;
  execute definition;
end;
$patch$;

-- ------------------------------------------------------------------ 5. drip and automations
do $patch$
declare
  definition text := pg_get_functiondef('public.set_marketing_drip_campaign_status(uuid,text,bigint)'::regprocedure);
  anchor constant text := $a$  if normalized_status = 'ACTIVE' then$a$;
begin
  if position('is_marketing_lead' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, anchor), 1) < 2 then
    raise exception 'set_marketing_drip_campaign_status anchor not found';
  end if;
  -- Only the first occurrence: the Executive's switch-on asks the Manager instead.
  definition := overlay(definition placing $r$  if normalized_status = 'ACTIVE' and not app_private.is_marketing_lead(current_organization_id) then
    perform app_private.request_marketing_approval(current_organization_id, campaign_row.branch_id, 'DRIP_CAMPAIGN',
      campaign_row.id, 'Switch on drip campaign: ' || campaign_row.name, null);
    return jsonb_build_object('id', campaign_row.id, 'status', campaign_row.status, 'version', campaign_row.version,
      'approval', 'PENDING', 'replayed', false);
  end if;
$r$ || anchor from position(anchor in definition) for char_length(anchor));
  execute definition;
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.set_marketing_automation_state(uuid,text,bigint)'::regprocedure);
  anchor constant text := $a$  if normalized_state = 'ENABLED' then$a$;
begin
  if position('is_marketing_lead' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, anchor), 1) < 2 then
    raise exception 'set_marketing_automation_state anchor not found';
  end if;
  definition := overlay(definition placing $r$  if normalized_state = 'ENABLED' and not app_private.is_marketing_lead(current_organization_id) then
    perform app_private.request_marketing_approval(current_organization_id, rule_row.branch_id, 'AUTOMATION',
      rule_row.id, 'Switch on automation: ' || rule_row.name, null);
    return jsonb_build_object('id', rule_row.id, 'enabled', rule_row.enabled, 'version', rule_row.version,
      'approval', 'PENDING', 'replayed', false);
  end if;
$r$ || anchor from position(anchor in definition) for char_length(anchor));
  execute definition;
end;
$patch$;

-- ------------------------------------------------------------------ 6. the Manager decides
create or replace function public.decide_marketing_item(target_approval_id uuid, target_approve boolean,
  target_note text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  approval_row public.marketing_approval_requests%rowtype;
  note_value text := nullif(btrim(coalesce(target_note, '')), '');
  group_row public.social_post_groups%rowtype;
  outcome jsonb := '{}'::jsonb;
begin
  if not app_private.is_marketing_lead(organization) then
    raise exception using errcode = '42501', message = 'MARKETING_LEAD_REQUIRED';
  end if;
  if target_approve is null or char_length(coalesce(note_value, '')) > 500
     or (not target_approve and char_length(coalesce(note_value, '')) < 3) then
    raise exception using errcode = '22023', message = 'MARKETING_DECISION_INVALID';
  end if;
  select * into approval_row from public.marketing_approval_requests
  where id = target_approval_id and organization_id = organization for update;
  if not found or (approval_row.branch_id is not null and not app_private.can_access_branch(organization, approval_row.branch_id)) then
    raise exception using errcode = 'P0002', message = 'MARKETING_APPROVAL_NOT_FOUND';
  end if;
  if approval_row.status <> 'PENDING' then
    raise exception using errcode = 'PT409', message = 'MARKETING_APPROVAL_ALREADY_DECIDED';
  end if;

  if approval_row.kind = 'POST_GROUP' then
    group_row := app_private.lock_post_group(approval_row.resource_id, null, organization);
    if target_approve then
      update public.social_posts set status = 'PUBLISH_REQUESTED',
        scheduled_for = greatest(coalesce(scheduled_for, now()), now()),
        next_attempt_at = greatest(coalesce(scheduled_for, now()), now()),
        approved_by = auth.uid(), approved_at = now(), attempts = 0, lease_token = null, safe_error_code = null,
        version = version + 1, updated_at = now()
      where group_id = group_row.id and deleted_at is null and status = 'PENDING_APPROVAL';
      update public.social_post_groups set status = 'APPROVED', approved_by = auth.uid(), approved_at = now(),
        scheduled_for = greatest(coalesce(scheduled_for, now()), now()), version = version + 1, updated_at = now()
      where id = group_row.id;
    else
      update public.social_posts set status = 'REJECTED', next_attempt_at = null, rejection_reason = note_value,
        version = version + 1, updated_at = now()
      where group_id = group_row.id and deleted_at is null and status = 'PENDING_APPROVAL';
      update public.social_post_groups set status = 'REJECTED', rejected_by = auth.uid(), rejection_reason = note_value,
        version = version + 1, updated_at = now()
      where id = group_row.id;
    end if;
  elsif approval_row.kind = 'BULK_CAMPAIGN' then
    if target_approve then
      update public.bulk_campaigns set status = 'QUEUED', approved_by = auth.uid(), approved_at = now(),
        version = version + 1, updated_at = now()
      where id = approval_row.resource_id and status = 'PENDING_APPROVAL';
    else
      update public.bulk_campaigns set status = 'REJECTED', rejected_by = auth.uid(), rejection_reason = note_value,
        cancelled_at = now(), version = version + 1, updated_at = now()
      where id = approval_row.resource_id and status = 'PENDING_APPROVAL';
      update public.bulk_campaign_recipients set status = 'CANCELLED', safe_error_code = 'CAMPAIGN_REJECTED',
        updated_at = now()
      where campaign_id = approval_row.resource_id and status = 'QUEUED';
    end if;
    if not found then
      raise exception using errcode = 'PT409', message = 'BULK_CAMPAIGN_NOT_WAITING';
    end if;
  elsif approval_row.kind = 'DRIP_CAMPAIGN' and target_approve then
    outcome := public.set_marketing_drip_campaign_status(approval_row.resource_id, 'ACTIVE',
      (select version from public.marketing_drip_campaigns where id = approval_row.resource_id));
  elsif approval_row.kind = 'AUTOMATION' and target_approve then
    outcome := public.set_marketing_automation_state(approval_row.resource_id, 'ENABLED',
      (select version from public.automation_rules where id = approval_row.resource_id));
  end if;

  update public.marketing_approval_requests set status = case when target_approve then 'APPROVED' else 'REJECTED' end,
    decided_by = auth.uid(), decided_at = now(), decision_note = note_value
  where id = approval_row.id;
  perform app_private.log_marketing_event(organization,
    case when approval_row.kind = 'POST_GROUP' then approval_row.resource_id end,
    case when approval_row.kind = 'BULK_CAMPAIGN' then approval_row.resource_id end,
    approval_row.id, case when target_approve then 'approved' else 'rejected' end, note_value,
    jsonb_build_object('kind', approval_row.kind));
  perform app_private.marketing_audit(organization, approval_row.branch_id,
    'marketing_approval.' || case when target_approve then 'approved' else 'rejected' end,
    'marketing_approval', approval_row.id,
    jsonb_build_object('kind', approval_row.kind, 'resource_id', approval_row.resource_id, 'note', note_value));
  perform app_private.notify_marketing(organization, array[approval_row.requested_by],
    case when target_approve then 'approved' else 'rejected' end,
    case when target_approve then 'Approved: ' else 'Not approved: ' end || left(approval_row.title, 120),
    case when target_approve then 'It goes out as planned.' else 'Reason: ' || note_value end,
    case approval_row.kind when 'POST_GROUP' then 'social_post_group' else 'marketing_approval' end,
    case approval_row.kind when 'POST_GROUP' then approval_row.resource_id else approval_row.id end,
    case when target_approve then 'approved' else 'rejected' end);
  return jsonb_build_object('id', approval_row.id, 'kind', approval_row.kind, 'resource_id', approval_row.resource_id,
    'status', case when target_approve then 'APPROVED' else 'REJECTED' end, 'outcome', outcome);
end;
$$;
revoke all on function public.decide_marketing_item(uuid, boolean, text) from public, anon;
grant execute on function public.decide_marketing_item(uuid, boolean, text) to authenticated;

-- The person who asked takes a waiting request back; the item returns to a draft.
create or replace function public.withdraw_marketing_approval(target_approval_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  approval_row public.marketing_approval_requests%rowtype;
begin
  select * into approval_row from public.marketing_approval_requests
  where id = target_approval_id and organization_id = organization for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'MARKETING_APPROVAL_NOT_FOUND';
  end if;
  if approval_row.requested_by <> auth.uid() and not app_private.is_marketing_lead(organization) then
    raise exception using errcode = '42501', message = 'MARKETING_APPROVAL_NOT_YOURS';
  end if;
  if approval_row.status <> 'PENDING' then
    raise exception using errcode = 'PT409', message = 'MARKETING_APPROVAL_ALREADY_DECIDED';
  end if;
  update public.marketing_approval_requests set status = 'WITHDRAWN', decided_by = auth.uid(), decided_at = now()
  where id = approval_row.id;
  if approval_row.kind = 'POST_GROUP' then
    update public.social_posts set status = 'DRAFT', scheduled_for = null, next_attempt_at = null,
      version = version + 1, updated_at = now()
    where group_id = approval_row.resource_id and status = 'PENDING_APPROVAL';
    update public.social_post_groups set status = 'DRAFT', version = version + 1, updated_at = now()
    where id = approval_row.resource_id;
  elsif approval_row.kind = 'BULK_CAMPAIGN' then
    update public.bulk_campaigns set status = 'CANCELLED', cancelled_at = now(), version = version + 1, updated_at = now()
    where id = approval_row.resource_id and status = 'PENDING_APPROVAL';
    update public.bulk_campaign_recipients set status = 'CANCELLED', safe_error_code = 'CAMPAIGN_WITHDRAWN',
      updated_at = now()
    where campaign_id = approval_row.resource_id and status = 'QUEUED';
  end if;
  perform app_private.log_marketing_event(organization,
    case when approval_row.kind = 'POST_GROUP' then approval_row.resource_id end,
    case when approval_row.kind = 'BULK_CAMPAIGN' then approval_row.resource_id end,
    approval_row.id, 'withdrawn', null, '{}'::jsonb);
  return jsonb_build_object('id', approval_row.id, 'status', 'WITHDRAWN');
end;
$$;
revoke all on function public.withdraw_marketing_approval(uuid) from public, anon;
grant execute on function public.withdraw_marketing_approval(uuid) to authenticated;

-- Bulk campaign send time (an Executive's change goes back to the Manager).
create or replace function public.reschedule_bulk_campaign(target_campaign_id uuid, expected_version bigint,
  target_scheduled_for timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.automation.manage');
  is_lead boolean := app_private.is_marketing_lead(organization);
  campaign_row public.bulk_campaigns%rowtype;
begin
  if target_scheduled_for is null or target_scheduled_for < now() - interval '5 minutes'
     or target_scheduled_for > now() + interval '400 days' then
    raise exception using errcode = '22023', message = 'INVALID_BULK_SCHEDULE';
  end if;
  select * into campaign_row from public.bulk_campaigns
  where id = target_campaign_id and organization_id = organization and deleted_at is null for update;
  if not found or (campaign_row.branch_id is not null and not app_private.can_access_branch(organization, campaign_row.branch_id)) then
    raise exception using errcode = 'P0002', message = 'BULK_CAMPAIGN_NOT_FOUND';
  end if;
  if campaign_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'BULK_CAMPAIGN_VERSION_CONFLICT';
  end if;
  if not is_lead and campaign_row.created_by <> auth.uid() then
    raise exception using errcode = '42501', message = 'BULK_CAMPAIGN_NOT_YOURS';
  end if;
  if campaign_row.status not in ('PENDING_APPROVAL', 'QUEUED')
     or (campaign_row.status = 'QUEUED' and exists (select 1 from public.bulk_campaign_recipients
         where campaign_id = campaign_row.id and status in ('SENDING', 'SENT'))) then
    raise exception using errcode = '22023', message = 'BULK_CAMPAIGN_ALREADY_SENDING';
  end if;
  update public.bulk_campaigns set scheduled_for = target_scheduled_for,
    status = case when is_lead then status else 'PENDING_APPROVAL' end,
    approved_by = case when is_lead then approved_by end, approved_at = case when is_lead then approved_at end,
    version = version + 1, updated_at = now()
  where id = campaign_row.id returning * into campaign_row;
  if campaign_row.status = 'PENDING_APPROVAL' then
    perform app_private.request_marketing_approval(organization, campaign_row.branch_id, 'BULK_CAMPAIGN',
      campaign_row.id, campaign_row.name || ' · ' || campaign_row.channel || ' · ' || campaign_row.recipient_count || ' people',
      'Moved to ' || to_char(target_scheduled_for at time zone 'Asia/Kolkata', 'DD Mon HH24:MI'));
  end if;
  perform app_private.log_marketing_event(organization, null, campaign_row.id, null, 'rescheduled', null,
    jsonb_build_object('at', target_scheduled_for));
  return jsonb_build_object('id', campaign_row.id, 'status', campaign_row.status, 'version', campaign_row.version,
    'scheduled_for', campaign_row.scheduled_for);
end;
$$;
revoke all on function public.reschedule_bulk_campaign(uuid, bigint, timestamptz) from public, anon;
grant execute on function public.reschedule_bulk_campaign(uuid, bigint, timestamptz) to authenticated;

-- ------------------------------------------------------------------ 7. settings and occasions
create or replace function public.save_marketing_settings(expected_version bigint, target_settings jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  settings_row public.marketing_settings%rowtype;
begin
  if not app_private.is_marketing_lead(organization) then
    raise exception using errcode = '42501', message = 'MARKETING_LEAD_REQUIRED';
  end if;
  perform app_private.ensure_marketing_defaults(organization);
  select * into settings_row from public.marketing_settings where organization_id = organization for update;
  if settings_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'MARKETING_SETTINGS_VERSION_CONFLICT';
  end if;
  begin
    update public.marketing_settings set
      quiet_source_hours = coalesce((target_settings ->> 'quiet_source_hours')::integer, quiet_source_hours),
      quiet_source_min_daily = coalesce((target_settings ->> 'quiet_source_min_daily')::numeric, quiet_source_min_daily),
      quiet_source_alerts = coalesce((target_settings ->> 'quiet_source_alerts')::boolean, quiet_source_alerts),
      approval_reminder_hours = coalesce((target_settings ->> 'approval_reminder_hours')::integer, approval_reminder_hours),
      show_festivals = coalesce((target_settings ->> 'show_festivals')::boolean, show_festivals),
      version = version + 1, updated_by = auth.uid(), updated_at = now()
    where organization_id = organization;
  exception when check_violation or invalid_text_representation then
    raise exception using errcode = '22023', message = 'INVALID_MARKETING_SETTINGS';
  end;
  perform app_private.marketing_audit(organization, null, 'marketing.settings_saved', 'marketing_settings',
    organization, target_settings);
  return public.get_marketing_settings();
end;
$$;
revoke all on function public.save_marketing_settings(bigint, jsonb) from public, anon;
grant execute on function public.save_marketing_settings(bigint, jsonb) to authenticated;

create or replace function public.save_marketing_occasion(target_occasion_id uuid, expected_version bigint,
  target_occasion jsonb, target_remove boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  occasion_row public.marketing_occasions%rowtype;
  branch_value uuid := nullif(target_occasion ->> 'branch_id', '')::uuid;
  name_value text := btrim(coalesce(target_occasion ->> 'name', ''));
  kind_value text := upper(btrim(coalesce(target_occasion ->> 'kind', 'EVENT')));
  idea_value text := nullif(btrim(coalesce(target_occasion ->> 'idea', '')), '');
  date_value date;
begin
  if not app_private.is_marketing_lead(organization) then
    raise exception using errcode = '42501', message = 'MARKETING_LEAD_REQUIRED';
  end if;
  if target_occasion_id is not null then
    select * into occasion_row from public.marketing_occasions
    where id = target_occasion_id and organization_id = organization and deleted_at is null for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'MARKETING_OCCASION_NOT_FOUND';
    end if;
    if occasion_row.version <> expected_version then
      raise exception using errcode = 'PT409', message = 'MARKETING_OCCASION_VERSION_CONFLICT';
    end if;
    if coalesce(target_remove, false) then
      update public.marketing_occasions set deleted_at = now(), version = version + 1, updated_at = now()
      where id = occasion_row.id;
      perform app_private.marketing_audit(organization, occasion_row.branch_id, 'marketing.occasion_removed',
        'marketing_occasion', occasion_row.id, jsonb_build_object('name', occasion_row.name));
      return public.get_marketing_settings();
    end if;
  end if;
  begin
    date_value := (target_occasion ->> 'date')::date;
  exception when others then
    date_value := null;
  end;
  if date_value is null or char_length(name_value) not between 2 and 120
     or kind_value not in ('FESTIVAL', 'NATIONAL', 'LAUNCH', 'EVENT', 'OFFER')
     or char_length(coalesce(idea_value, '')) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_MARKETING_OCCASION';
  end if;
  if branch_value is not null and not app_private.can_access_branch(organization, branch_value) then
    raise exception using errcode = '42501', message = 'MARKETING_SCOPE_DENIED';
  end if;
  if target_occasion_id is null then
    insert into public.marketing_occasions (organization_id, branch_id, occasion_date, name, kind, idea, created_by)
    values (organization, branch_value, date_value, name_value, kind_value, idea_value, auth.uid())
    returning * into occasion_row;
  else
    update public.marketing_occasions set branch_id = branch_value, occasion_date = date_value, name = name_value,
      kind = kind_value, idea = idea_value, version = version + 1, updated_at = now()
    where id = occasion_row.id returning * into occasion_row;
  end if;
  perform app_private.marketing_audit(organization, branch_value, 'marketing.occasion_saved', 'marketing_occasion',
    occasion_row.id, jsonb_build_object('name', name_value, 'date', date_value, 'kind', kind_value));
  return public.get_marketing_settings();
end;
$$;
revoke all on function public.save_marketing_occasion(uuid, bigint, jsonb, boolean) from public, anon;
grant execute on function public.save_marketing_occasion(uuid, bigint, jsonb, boolean) to authenticated;

-- "Sync now" on the Ads page: the worker picks it up on its next pass.
create or replace function public.request_ad_sync(target_connected_account_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  account_row public.connected_accounts%rowtype;
begin
  if not app_private.is_marketing_desk(organization) then
    raise exception using errcode = '42501', message = 'MARKETING_DESK_REQUIRED';
  end if;
  select * into account_row from public.connected_accounts
  where id = target_connected_account_id and organization_id = organization and deleted_at is null
    and provider_key in ('google_ads', 'meta_ads');
  if not found then
    raise exception using errcode = 'P0002', message = 'AD_CONNECTION_NOT_FOUND';
  end if;
  insert into public.marketing_ad_syncs (connected_account_id, organization_id, provider, sync_requested_at)
  values (account_row.id, organization, case account_row.provider_key when 'google_ads' then 'GOOGLE_ADS' else 'META' end, now())
  on conflict (connected_account_id) do update set sync_requested_at = now(), updated_at = now();
  return jsonb_build_object('id', account_row.id, 'sync_requested_at', now());
end;
$$;
revoke all on function public.request_ad_sync(uuid) from public, anon;
grant execute on function public.request_ad_sync(uuid) to authenticated;

-- ------------------------------------------------------------------ 8. AI captions
-- Called as the person by the ai-caption function before it reserves the Credit: proves they
-- may write posts and returns the facts the model may use (no customer data).
create or replace function public.begin_marketing_caption()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.social.manage');
begin
  return jsonb_build_object(
    'organization_id', organization,
    'dealership', (select name from public.organizations where id = organization),
    'models', coalesce((select jsonb_agg(distinct model_row.name order by model_row.name)
      from public.vehicle_models model_row
      where model_row.organization_id = organization and model_row.active), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.begin_marketing_caption() from public, anon;
grant execute on function public.begin_marketing_caption() to authenticated;

-- ------------------------------------------------------------------ 9. bulk list shows the plan
do $patch$
declare
  definition text := pg_get_functiondef('public.get_bulk_campaign_workspace(integer,integer)'::regprocedure);
  edits text[][] := array[
    array[$o$        'created_at', campaign_row.created_at,$o$,
          $n$        'created_at', campaign_row.created_at,
        'scheduled_for', campaign_row.scheduled_for, 'version', campaign_row.version,
        'created_by', campaign_row.created_by,
        'created_by_name', (select full_name from public.profiles where id = campaign_row.created_by),
        'approved_by_name', (select full_name from public.profiles where id = campaign_row.approved_by),
        'rejection_reason', campaign_row.rejection_reason,
        'approval_id', (select approval_row.id from public.marketing_approval_requests approval_row
                        where approval_row.kind = 'BULK_CAMPAIGN' and approval_row.resource_id = campaign_row.id
                          and approval_row.status = 'PENDING'),$n$],
    array[$o$  return jsonb_build_object(
    'records', coalesce(($o$,
          $n$  return jsonb_build_object(
    'is_lead', app_private.is_marketing_lead(current_organization_id),
    'viewer_id', auth.uid(),
    'records', coalesce(($n$]];
  edit text[];
begin
  if position('approval_id' in definition) > 0 then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if array_length(string_to_array(definition, edit[1]), 1) <> 2 then
      raise exception 'get_bulk_campaign_workspace anchor not found once: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  execute definition;
end;
$patch$;

-- ------------------------------------------------------------------ a campaign with nothing left closes
-- Only a successful send used to close a campaign, so one whose last message failed for good (or
-- whose last customers went DORMANT) stayed "Approved to send" for ever. The worker's claim now
-- closes any due campaign with nothing left to try, every tick.
do $patch$
declare
  definition text := pg_get_functiondef('public.claim_due_bulk_messages(text,integer)'::regprocedure);
  anchor constant text := $a$    and app_private.customer_marketing_rank(recipient_row.customer_id) is null;
$a$;
  addition constant text := $b$
  -- Nothing left to try (sent, failed for good or skipped): the campaign is finished.
  update public.bulk_campaigns campaign_row
  set status = 'COMPLETED', completed_at = now(), updated_at = now()
  where campaign_row.status in ('QUEUED', 'RUNNING') and campaign_row.deleted_at is null
    and (campaign_row.scheduled_for is null or campaign_row.scheduled_for <= now())
    and not exists (select 1 from public.bulk_campaign_recipients open_row
      where open_row.campaign_id = campaign_row.id and open_row.status in ('QUEUED', 'SENDING'));
$b$;
begin
  if position('Nothing left to try (sent, failed for good or skipped)' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, anchor), 1) <> 2 then
    raise exception 'claim_due_bulk_messages close anchor not found once';
  end if;
  execute replace(definition, anchor, anchor || addition);
end;
$patch$;

-- ------------------------------------------------------------------ bulk audience in one pass
-- can_access_branch ran once per lead row (about 1.6 ms each), so a campaign over a dealership's
-- leads ran past the statement timeout (13,800 leads: 22 s). The caller's branches are resolved
-- once, and the DORMANT rule is an inline check instead of a function call per customer.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.create_bulk_campaign(text,text,uuid,jsonb,uuid,uuid,jsonb,uuid,timestamptz)'::regprocedure);
  pairs text[][] := array[
    array[$a$  replay_result jsonb;
begin$a$, $b$  replay_result jsonb;
  branch_scope uuid[];
begin$b$],
    array[$a$  -- One statement for the whole audience.$a$,
          $b$  branch_scope := app_private.marketing_branch_scope(current_organization_id, null);
  -- One statement for the whole audience.$b$],
    array[$a$    and app_private.customer_marketing_rank(customer_row.id) is not null
$a$, $b$    and not exists (select 1 from public.leads dormant_row
      where dormant_row.customer_id = customer_row.id and dormant_row.deleted_at is null
        and dormant_row.temperature::text = 'DORMANT')
$b$],
    array[$a$    and app_private.can_access_branch(current_organization_id, lead_row.branch_id)
$a$, $b$    and (lead_row.branch_id = any(branch_scope)
      or (lead_row.branch_id is null and array_position(branch_scope, null::uuid) is not null))
$b$]];
  index integer;
begin
  if position('branch_scope := app_private.marketing_branch_scope' in definition) > 0 then
    return;
  end if;
  for index in 1 .. array_length(pairs, 1) loop
    if array_length(string_to_array(definition, pairs[index][1]), 1) <> 2 then
      raise exception 'create_bulk_campaign audience anchor % not found once', index;
    end if;
    definition := replace(definition, pairs[index][1], pairs[index][2]);
  end loop;
  execute definition;
end;
$patch$;
