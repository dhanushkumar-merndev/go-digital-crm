-- Digital Marketing desk, UI and flow pass (owner review 2026-12-17).
--   * lists show the picture and the first line of a post, so nobody approves blind;
--   * the Dashboard has the Executive's own numbers (drafts, waiting, sent back);
--   * a bulk send shows "About N people" before it is created, from the same audience query;
--   * Review Results: read-only stars and Google hand-offs from the Customer Relationship desk;
--   * the Manager can hide a festival from the calendar; AI image guidance is the Manager's.
-- Deployed functions are patched from their live text (pg_get_functiondef), never re-emitted.

-- ------------------------------------------------------------------ 1. hidden festivals
create table if not exists public.marketing_occasion_hides (
  organization_id uuid not null references public.organizations (id),
  occasion_id uuid not null references public.marketing_occasions (id),
  hidden_by uuid not null references public.profiles (id),
  hidden_at timestamptz not null default now(),
  primary key (organization_id, occasion_id)
);
alter table public.marketing_occasion_hides enable row level security;
revoke all on table public.marketing_occasion_hides from anon, authenticated;

create or replace function public.set_marketing_occasion_hidden(target_occasion_id uuid, target_hidden boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
begin
  if not app_private.is_marketing_lead(organization) then
    raise exception using errcode = '42501', message = 'MARKETING_LEAD_REQUIRED';
  end if;
  if not exists (select 1 from public.marketing_occasions
                 where id = target_occasion_id and organization_id is null and deleted_at is null) then
    raise exception using errcode = '22023', message = 'OCCASION_NOT_FOUND';
  end if;
  if coalesce(target_hidden, false) then
    insert into public.marketing_occasion_hides (organization_id, occasion_id, hidden_by)
    values (organization, target_occasion_id, auth.uid()) on conflict do nothing;
  else
    delete from public.marketing_occasion_hides
    where organization_id = organization and occasion_id = target_occasion_id;
  end if;
  perform app_private.marketing_audit(organization, null,
    case when target_hidden then 'marketing.occasion_hidden' else 'marketing.occasion_shown' end,
    'marketing_occasion', target_occasion_id, '{}'::jsonb);
  return jsonb_build_object('id', target_occasion_id, 'hidden', coalesce(target_hidden, false));
end;
$$;
revoke all on function public.set_marketing_occasion_hidden(uuid, boolean) from public, anon;
grant execute on function public.set_marketing_occasion_hidden(uuid, boolean) to authenticated;

-- ------------------------------------------------------------------ 2. one bulk audience query
-- create_bulk_campaign and count_bulk_audience read the same people, so the count shown before
-- creating is the count created. One row per customer; DORMANT never (AGENTS §9.7).
create or replace function app_private.bulk_audience(organization uuid, target_channel text,
  target_branch_id uuid, filter_input jsonb, branch_scope uuid[])
returns table (customer_id uuid, recipient text)
language sql
stable
security definer
set search_path = ''
as $$
  select distinct on (customer_row.id) customer_row.id,
    case when target_channel = 'EMAIL' then customer_row.primary_email else customer_row.primary_phone end
  from public.customers customer_row
  join public.leads lead_row
    on lead_row.customer_id = customer_row.id
   and lead_row.organization_id = customer_row.organization_id
   and lead_row.deleted_at is null
  where customer_row.organization_id = organization
    and customer_row.deleted_at is null
    and not exists (select 1 from public.leads dormant_row
      where dormant_row.customer_id = customer_row.id and dormant_row.deleted_at is null
        and dormant_row.temperature::text = 'DORMANT')
    and (target_branch_id is null or lead_row.branch_id = target_branch_id)
    and (lead_row.branch_id = any(branch_scope)
      or (lead_row.branch_id is null and array_position(branch_scope, null::uuid) is not null))
    and nullif(btrim(case when target_channel = 'EMAIL'
      then customer_row.primary_email else customer_row.primary_phone end), '') is not null
    and (not filter_input ? 'lifecycle_status'
      or lead_row.lifecycle_status::text in (select jsonb_array_elements_text(filter_input -> 'lifecycle_status')))
    and (not filter_input ? 'temperature'
      or lead_row.temperature::text in (select jsonb_array_elements_text(filter_input -> 'temperature')))
    and (not filter_input ? 'source'
      or lead_row.source in (select jsonb_array_elements_text(filter_input -> 'source')))
    and (not filter_input ? 'created_within_days'
      or lead_row.created_at >= now() - make_interval(
        days => greatest(1, least(3650, (filter_input ->> 'created_within_days')::integer))))
  order by customer_row.id, lead_row.updated_at desc, lead_row.id desc;
$$;
revoke all on function app_private.bulk_audience(uuid, text, uuid, jsonb, uuid[]) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.create_bulk_campaign(text,text,uuid,jsonb,uuid,uuid,jsonb,uuid,timestamptz)'::regprocedure);
  start_anchor constant text := '  insert into public.bulk_campaign_recipients (';
  end_anchor constant text := 'order by customer_row.id, lead_row.updated_at desc, lead_row.id desc;';
  start_at integer;
  end_at integer;
begin
  if position('app_private.bulk_audience(' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, start_anchor), 1) <> 2
    or array_length(string_to_array(definition, end_anchor), 1) <> 2 then
    raise exception 'create_bulk_campaign audience block not found once';
  end if;
  start_at := position(start_anchor in definition);
  end_at := position(end_anchor in definition) + length(end_anchor);
  definition := left(definition, start_at - 1) || $new$  insert into public.bulk_campaign_recipients (
    organization_id, campaign_id, customer_id, recipient
  )
  select current_organization_id, campaign_id, audience_row.customer_id, audience_row.recipient
  from app_private.bulk_audience(current_organization_id, normalized_channel, target_branch_id,
    filter_input, branch_scope) audience_row;$new$ || substr(definition, end_at);
  execute definition;
end;
$patch$;

create or replace function public.count_bulk_audience(target_channel text, target_branch_id uuid,
  target_audience_filter jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  normalized_channel text := upper(btrim(coalesce(target_channel, '')));
  filter_input jsonb := coalesce(target_audience_filter, '{}'::jsonb);
begin
  if auth.uid() is null or organization is null
    or not app_private.has_permission(organization, 'marketing.automation.manage')
  then
    raise exception using errcode = '42501', message = 'MARKETING_AUTOMATION_PERMISSION_REQUIRED';
  end if;
  if normalized_channel not in ('WHATSAPP', 'SMS', 'EMAIL') or jsonb_typeof(filter_input) <> 'object' then
    raise exception using errcode = '22023', message = 'INVALID_BULK_CAMPAIGN_INPUT';
  end if;
  return jsonb_build_object('people', (select count(*) from app_private.bulk_audience(organization,
    normalized_channel, target_branch_id, filter_input,
    app_private.marketing_branch_scope(organization, target_branch_id))));
end;
$$;
revoke all on function public.count_bulk_audience(text, uuid, jsonb) from public, anon;
grant execute on function public.count_bulk_audience(text, uuid, jsonb) to authenticated;

-- ------------------------------------------------------------------ 3. pictures and first lines on lists
-- The picture of a post group, as the stored file (for a short-lived preview link): its own, else
-- the first platform post's.
create or replace function app_private.post_group_picture(target_group_id uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select asset_row.object_file_id
  from public.marketing_assets asset_row
  where asset_row.id = coalesce(
    (select asset_id from public.social_post_groups where id = target_group_id),
    (select asset_id from public.social_posts where group_id = target_group_id and asset_id is not null
       and deleted_at is null order by platform limit 1));
$$;
revoke all on function app_private.post_group_picture(uuid) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_marketing_approvals(text)'::regprocedure);
  pairs text[][] := array[
    array[$a$then (select jsonb_build_object('platforms', coalesce(jsonb_agg(platform order by platform), '[]'::jsonb))$a$,
          $b$then (select jsonb_build_object('platforms', coalesce(jsonb_agg(platform order by platform), '[]'::jsonb),
                                    'picture_file_id', app_private.post_group_picture(approval_row.resource_id),
                                    'text', (array_agg(left(content, 300) order by platform))[1])$b$],
    array[$a$then (select jsonb_build_object('channel', channel, 'recipients', recipient_count)$a$,
          $b$then (select jsonb_build_object('channel', channel, 'recipients', recipient_count,
                                     'audience', audience_filter,
                                     'picture_file_id', (select object_file_id from public.marketing_assets
                                                         where id = bulk_campaigns.asset_id))$b$],
    array[$a$    'is_lead', app_private.is_marketing_lead(organization),
    'rows',$a$, $b$    'is_lead', app_private.is_marketing_lead(organization),
    'counts', (select jsonb_build_object(
        'PENDING', count(*) filter (where counted.status = 'PENDING'),
        'DECIDED', count(*) filter (where counted.status in ('APPROVED', 'REJECTED')),
        'MINE', count(*) filter (where counted.requested_by = auth.uid()),
        'ALL', count(*))
      from public.marketing_approval_requests counted
      where counted.organization_id = organization
        and (counted.branch_id = any(scope) or (counted.branch_id is null and array_position(scope, null::uuid) is not null))),
    'rows',$b$]];
  index integer;
begin
  if position('app_private.post_group_picture(' in definition) > 0 then
    return;
  end if;
  for index in 1 .. array_length(pairs, 1) loop
    if array_length(string_to_array(definition, pairs[index][1]), 1) <> 2 then
      raise exception 'get_marketing_approvals anchor % not found once', index;
    end if;
    definition := replace(definition, pairs[index][1], pairs[index][2]);
  end loop;
  execute definition;
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_content_calendar(date,date,uuid)'::regprocedure);
  pairs text[][] := array[
    array[$a$        'branch', branch_row.name, 'version', group_row.version) as item$a$,
          $b$        'branch', branch_row.name, 'version', group_row.version,
        'picture_file_id', app_private.post_group_picture(group_row.id),
        'rejection_reason', group_row.rejection_reason) as item$b$],
    array[$a$        'created_by_name', profile_row.full_name, 'branch', branch_row.name, 'version', post_row.version)$a$,
          $b$        'created_by_name', profile_row.full_name, 'branch', branch_row.name, 'version', post_row.version,
        'picture_file_id', (select object_file_id from public.marketing_assets where id = post_row.asset_id))$b$],
    array[$a$      where occasion_row.deleted_at is null and occasion_row.occasion_date between target_from and target_to
        and ((occasion_row.organization_id is null and coalesce(settings_row.show_festivals, true))$a$,
          $b$      where occasion_row.deleted_at is null and occasion_row.occasion_date between target_from and target_to
        and ((occasion_row.organization_id is null and coalesce(settings_row.show_festivals, true)
              and not exists (select 1 from public.marketing_occasion_hides hide_row
                              where hide_row.organization_id = organization and hide_row.occasion_id = occasion_row.id))$b$],
    array[$a$    'viewer_id', auth.uid(),$a$, $b$    'viewer_id', auth.uid(),
    'sent_back', (select count(*) from public.social_post_groups mine
      where mine.organization_id = organization and mine.deleted_at is null and mine.status = 'REJECTED'
        and mine.created_by = auth.uid()),$b$]];
  index integer;
begin
  if position('app_private.post_group_picture(' in definition) > 0 then
    return;
  end if;
  for index in 1 .. array_length(pairs, 1) loop
    if array_length(string_to_array(definition, pairs[index][1]), 1) <> 2 then
      raise exception 'get_content_calendar anchor % not found once', index;
    end if;
    definition := replace(definition, pairs[index][1], pairs[index][2]);
  end loop;
  execute definition;
end;
$patch$;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_post_group_detail(uuid)'::regprocedure);
  old_text constant text := $a$    'scheduled_for', group_row.scheduled_for, 'asset_id', group_row.asset_id,$a$;
  new_text constant text := $b$    'scheduled_for', group_row.scheduled_for, 'asset_id', group_row.asset_id,
    'picture_file_id', app_private.post_group_picture(group_row.id),$b$;
begin
  if position('app_private.post_group_picture(' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_post_group_detail anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ 4. the Executive's own numbers
do $patch$
declare
  definition text := pg_get_functiondef('public.get_marketing_dashboard(uuid)'::regprocedure);
  pairs text[][] := array[
    array[$a$      'quiet_sources', (select count(*) from quiet)
    ),$a$, $b$      'quiet_sources', (select count(*) from quiet),
      'my_drafts', (select count(*) from public.social_post_groups mine
        where mine.organization_id = organization and mine.deleted_at is null
          and mine.status = 'DRAFT' and mine.created_by = auth.uid()),
      'my_waiting', (select count(*) from public.marketing_approval_requests mine
        where mine.organization_id = organization and mine.status = 'PENDING' and mine.requested_by = auth.uid()),
      'sent_back', (select count(*) from public.social_post_groups mine
        where mine.organization_id = organization and mine.deleted_at is null
          and mine.status = 'REJECTED' and mine.created_by = auth.uid()),
      'my_next_7_days', (select count(*) from public.social_post_groups mine
        where mine.organization_id = organization and mine.deleted_at is null
          and mine.status in ('APPROVED', 'PENDING_APPROVAL') and mine.created_by = auth.uid()
          and mine.scheduled_for >= now() and mine.scheduled_for < now() + interval '7 days')
    ),$b$],
    array[$a$          'label', 'Waiting for approval') as item$a$,
          $b$          'label', 'Waiting for approval',
          'picture_file_id', case when kind = 'POST_GROUP' then app_private.post_group_picture(resource_id) end) as item$b$],
    array[$a$'label', 'Rejected: ' || coalesce(rejection_reason, ''))$a$,
          $b$'label', 'Sent back: ' || coalesce(rejection_reason, ''))$b$],
    array[$a$    'spend_vs_leads', coalesce(($a$, $b$    'source_share_30d', coalesce((
      select jsonb_agg(jsonb_build_object('name', source, 'value', leads) order by leads desc)
      from (select lead_row.source, count(*) as leads from public.leads lead_row
            where lead_row.organization_id = organization and lead_row.deleted_at is null
              and lead_row.created_at >= now() - interval '30 days'
              and (lead_row.branch_id = any(scope) or (lead_row.branch_id is null and array_position(scope, null::uuid) is not null))
            group by lead_row.source) share), '[]'::jsonb),
    'spend_vs_leads', coalesce(($b$]];
  index integer;
begin
  if position('''my_drafts''' in definition) > 0 then
    return;
  end if;
  for index in 1 .. array_length(pairs, 1) loop
    if array_length(string_to_array(definition, pairs[index][1]), 1) <> 2 then
      raise exception 'get_marketing_dashboard anchor % not found once', index;
    end if;
    definition := replace(definition, pairs[index][1], pairs[index][2]);
  end loop;
  execute definition;
end;
$patch$;

-- ------------------------------------------------------------------ 5. settings: hidden festivals, AI guidance
do $patch$
declare
  definition text := pg_get_functiondef('public.get_marketing_settings()'::regprocedure);
  old_text constant text := $a$        'own', occasion_row.organization_id is not null) order by occasion_row.occasion_date)$a$;
  new_text constant text := $b$        'own', occasion_row.organization_id is not null,
        'hidden', exists (select 1 from public.marketing_occasion_hides hide_row
                          where hide_row.organization_id = organization and hide_row.occasion_id = occasion_row.id))
        order by occasion_row.occasion_date)$b$;
begin
  if position('marketing_occasion_hides' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_marketing_settings anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- The prompt guidance shapes every AI image of the dealership: the Manager's (or an admin's).
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.save_ai_image_prompt_settings(text,text,text,uuid)'::regprocedure);
  old_text constant text := $a$    raise exception using errcode = '42501', message = 'MARKETING_SOCIAL_PERMISSION_REQUIRED';
  end if;$a$;
  new_text constant text := $b$    raise exception using errcode = '42501', message = 'MARKETING_SOCIAL_PERMISSION_REQUIRED';
  end if;
  if not app_private.is_marketing_lead(current_organization_id) then
    raise exception using errcode = '42501', message = 'MARKETING_LEAD_REQUIRED';
  end if;$b$;
begin
  if position('MARKETING_LEAD_REQUIRED' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'save_ai_image_prompt_settings anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;

-- ------------------------------------------------------------------ 6. review results (read-only)
-- Stars and Google hand-offs from the feedback the Customer Relationship desk and Sales collect.
-- The marketing desk reads them; it never sends a request (AGENTS §25).
create or replace function public.get_review_results(target_from date, target_to date, target_branch_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  scope uuid[];
  range_start timestamptz;
  range_end timestamptz;
begin
  if target_from is null or target_to is null or target_to < target_from or target_to - target_from > 400 then
    raise exception using errcode = '22023', message = 'INVALID_REVIEW_PERIOD';
  end if;
  scope := app_private.marketing_branch_scope(organization, target_branch_id);
  range_start := target_from::timestamp at time zone 'Asia/Kolkata';
  range_end := (target_to + 1)::timestamp at time zone 'Asia/Kolkata';
  return (
    with rated as (
      select feedback_row.id, feedback_row.rating, feedback_row.comments, feedback_row.branch_id,
        coalesce(feedback_row.submitted_at, feedback_row.completed_at) as rated_at,
        feedback_row.review_redirected_at, feedback_row.lead_id, feedback_row.booking_id,
        coalesce(customer_row.full_name, lead_row.customer_name) as customer_name
      from public.feedback_requests feedback_row
      left join public.customers customer_row on customer_row.id = feedback_row.customer_id
      left join public.leads lead_row on lead_row.id = feedback_row.lead_id
      where feedback_row.organization_id = organization and feedback_row.rating is not null
        and coalesce(feedback_row.submitted_at, feedback_row.completed_at) >= range_start
        and coalesce(feedback_row.submitted_at, feedback_row.completed_at) < range_end
        and (feedback_row.branch_id = any(scope)
             or (feedback_row.branch_id is null and array_position(scope, null::uuid) is not null))
    )
    select jsonb_build_object(
      'from', target_from, 'to', target_to,
      'kpis', jsonb_build_object(
        'reviews', (select count(*) from rated),
        'average', (select round(avg(rating)::numeric, 2) from rated),
        'five_star', (select count(*) from rated where rating = 5),
        'sent_to_google', (select count(*) from rated where review_redirected_at is not null),
        'low', (select count(*) from rated where rating <= 3)),
      'stars', (select jsonb_agg(jsonb_build_object('stars', stars,
          'count', (select count(*) from rated where rating = stars)) order by stars desc)
        from generate_series(1, 5) stars),
      'by_branch', coalesce((select jsonb_agg(jsonb_build_object('name', coalesce(branch_row.name, 'No showroom'),
          'reviews', grouped.reviews, 'average', grouped.average, 'sent_to_google', grouped.sent)
          order by grouped.reviews desc)
        from (select branch_id, count(*) as reviews, round(avg(rating)::numeric, 2) as average,
                count(review_redirected_at) as sent from rated group by branch_id) grouped
        left join public.branches branch_row on branch_row.id = grouped.branch_id), '[]'::jsonb),
      'by_month', coalesce((select jsonb_agg(jsonb_build_object('month', month_key, 'reviews', reviews,
          'average', average) order by month_key)
        from (select to_char(rated_at at time zone 'Asia/Kolkata', 'YYYY-MM') as month_key, count(*) as reviews,
                round(avg(rating)::numeric, 2) as average from rated group by 1) months), '[]'::jsonb),
      'latest', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'rating', rating,
          'comments', left(comments, 400), 'rated_at', rated_at, 'customer', customer_name,
          'branch', branch_name, 'sent_to_google', review_redirected_at is not null)
          order by rated_at desc)
        from (select rated.*, branch_row.name as branch_name from rated
              left join public.branches branch_row on branch_row.id = rated.branch_id
              order by rated_at desc limit 50) latest_rows), '[]'::jsonb)));
end;
$$;
revoke all on function public.get_review_results(date, date, uuid) from public, anon;
grant execute on function public.get_review_results(date, date, uuid) to authenticated;

-- ------------------------------------------------------------------ 7. Bulk Campaigns: tabs, numbers, one campaign
-- Tabs Waiting · Scheduled · Sending · Finished · All with counts, the month's numbers, and a sheet
-- for one campaign (recipients by status, failures by reason). Progress is counted only for the
-- page's campaigns.
create or replace function app_private.bulk_view_matches(status text, scheduled_for timestamptz, target_view text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select case target_view
    when 'WAITING' then status = 'PENDING_APPROVAL'
    when 'SCHEDULED' then status = 'QUEUED' and scheduled_for > now()
    when 'SENDING' then status = 'RUNNING' or (status = 'QUEUED' and (scheduled_for is null or scheduled_for <= now()))
    when 'FINISHED' then status in ('COMPLETED', 'CANCELLED', 'REJECTED')
    else true end;
$$;
revoke all on function app_private.bulk_view_matches(text, timestamptz, text) from public, anon, authenticated;

create or replace function public.get_bulk_campaigns_page(target_view text default 'ALL',
  target_page integer default 1, target_page_size integer default 25)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  view_name text := upper(btrim(coalesce(target_view, 'ALL')));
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
  scope := app_private.marketing_branch_scope(organization, null);
  return (
    with visible as (
      select campaign_row.* from public.bulk_campaigns campaign_row
      where campaign_row.organization_id = organization and campaign_row.deleted_at is null
        and (campaign_row.branch_id = any(scope)
             or (campaign_row.branch_id is null and array_position(scope, null::uuid) is not null))
    ), page_rows as (
      select * from visible
      where app_private.bulk_view_matches(visible.status, visible.scheduled_for, view_name)
      order by coalesce(visible.scheduled_for, visible.created_at) desc, visible.id desc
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
        'WAITING', (select count(*) from visible where app_private.bulk_view_matches(status, scheduled_for, 'WAITING')),
        'SCHEDULED', (select count(*) from visible where app_private.bulk_view_matches(status, scheduled_for, 'SCHEDULED')),
        'SENDING', (select count(*) from visible where app_private.bulk_view_matches(status, scheduled_for, 'SENDING')),
        'FINISHED', (select count(*) from visible where app_private.bulk_view_matches(status, scheduled_for, 'FINISHED')),
        'ALL', (select count(*) from visible)),
      'kpis', jsonb_build_object(
        'sent_month', (select count(*) from month_sends where status = 'SENT'),
        'people_month', (select count(distinct customer_id) from month_sends where status = 'SENT'),
        'failed_month', (select count(*) from month_sends where status = 'FAILED'),
        'waiting', (select count(*) from visible where status = 'PENDING_APPROVAL')),
      'total', (select count(*) from visible
                where app_private.bulk_view_matches(visible.status, visible.scheduled_for, view_name)),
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
$$;
revoke all on function public.get_bulk_campaigns_page(text, integer, integer) from public, anon;
grant execute on function public.get_bulk_campaigns_page(text, integer, integer) to authenticated;

create or replace function public.get_bulk_campaign_detail(target_campaign_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
  campaign_row public.bulk_campaigns%rowtype;
  scope uuid[];
begin
  if auth.uid() is null or organization is null
    or not app_private.has_permission(organization, 'marketing.automation.view')
  then
    raise exception using errcode = '42501', message = 'MARKETING_AUTOMATION_PERMISSION_REQUIRED';
  end if;
  select * into campaign_row from public.bulk_campaigns
  where id = target_campaign_id and organization_id = organization and deleted_at is null;
  scope := app_private.marketing_branch_scope(organization, null);
  if not found or not (campaign_row.branch_id = any(scope)
                       or (campaign_row.branch_id is null and array_position(scope, null::uuid) is not null)) then
    raise exception using errcode = '42501', message = 'BULK_CAMPAIGN_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'id', campaign_row.id, 'name', campaign_row.name, 'channel', campaign_row.channel,
    'status', campaign_row.status, 'scheduled_for', campaign_row.scheduled_for,
    'created_at', campaign_row.created_at, 'recipient_count', campaign_row.recipient_count,
    'audience', campaign_row.audience_filter, 'rejection_reason', campaign_row.rejection_reason,
    'template', (select name from public.templates where id = campaign_row.template_id),
    'picture_file_id', (select object_file_id from public.marketing_assets where id = campaign_row.asset_id),
    'branch', (select name from public.branches where id = campaign_row.branch_id),
    'created_by_name', (select full_name from public.profiles where id = campaign_row.created_by),
    'approved_by_name', (select full_name from public.profiles where id = campaign_row.approved_by),
    'by_status', coalesce((select jsonb_object_agg(status, people) from (
        select status, count(*) as people from public.bulk_campaign_recipients
        where campaign_id = campaign_row.id group by status) grouped), '{}'::jsonb),
    'failures', coalesce((select jsonb_agg(jsonb_build_object('code', code, 'people', people) order by people desc)
      from (select coalesce(safe_error_code, 'UNKNOWN') as code, count(*) as people
            from public.bulk_campaign_recipients
            where campaign_id = campaign_row.id and status in ('FAILED', 'CANCELLED')
            group by 1) failed), '[]'::jsonb));
end;
$$;
revoke all on function public.get_bulk_campaign_detail(uuid) from public, anon;
grant execute on function public.get_bulk_campaign_detail(uuid) to authenticated;

-- ------------------------------------------------------------------ 8. a send always has a showroom
-- A send with no branch is visible only to people who see every branch, so a one-branch Executive's
-- "every showroom" send vanished from their own list and their Manager's. Someone who does not see
-- every branch gets their one showroom filled in, or must pick one.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.create_bulk_campaign(text,text,uuid,jsonb,uuid,uuid,jsonb,uuid,timestamptz)'::regprocedure);
  anchor constant text := $a$  if target_branch_id is not null
    and not app_private.can_access_branch(current_organization_id, target_branch_id)$a$;
  addition constant text := $b$  if target_branch_id is null
    and not app_private.has_organization_wide_scope(current_organization_id) then
    branch_scope := app_private.marketing_branch_scope(current_organization_id, null);
    if coalesce(array_length(branch_scope, 1), 0) <> 1 then
      raise exception using errcode = '22023', message = 'BULK_CAMPAIGN_BRANCH_REQUIRED';
    end if;
    target_branch_id := branch_scope[1];
  end if;
$b$;
begin
  if position('BULK_CAMPAIGN_BRANCH_REQUIRED' in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, anchor), 1) <> 2 then
    raise exception 'create_bulk_campaign branch anchor not found once';
  end if;
  execute replace(definition, anchor, addition || anchor);
end;
$patch$;
