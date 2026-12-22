-- Drips that can never send (owner review 2026-12-21). Three demo drips were switched on in
-- the old format: steps with typed text and no channel template, which the sender skips, so
-- every person was cancelled as "No reachable channel". Now:
-- 1. switching on needs a template on every active step, not only on one;
-- 2. a drip already on with such a step is paused, audited;
-- 3. the cancellation says what is really wrong.
-- Both functions are the deployed bodies from pg_get_functiondef, patched.

CREATE OR REPLACE FUNCTION public.set_marketing_drip_campaign_status(target_campaign_id uuid, target_status text, target_expected_version bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  current_organization_id uuid := app_private.current_tenant_organization();
  campaign_row public.marketing_drip_campaigns%rowtype;
  normalized_status text := upper(btrim(coalesce(target_status, '')));
  missing_channel text;
  result jsonb;
begin
  if auth.uid() is null or current_organization_id is null
    or not app_private.has_permission(current_organization_id, 'marketing.automation.manage') then
    raise exception using errcode = '42501', message = 'MARKETING_AUTOMATION_MANAGE_PERMISSION_REQUIRED';
  end if;
  if normalized_status not in ('ACTIVE', 'PAUSED', 'ARCHIVED') then
    raise exception using errcode = '22023', message = 'INVALID_DRIP_CAMPAIGN_STATUS';
  end if;
  select * into campaign_row
  from public.marketing_drip_campaigns
  where id = target_campaign_id and organization_id = current_organization_id and deleted_at is null
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'MARKETING_DRIP_CAMPAIGN_NOT_FOUND';
  end if;
  if (campaign_row.branch_id is null and not app_private.has_organization_wide_scope(current_organization_id))
    or (campaign_row.branch_id is not null and not app_private.can_access_branch(current_organization_id, campaign_row.branch_id)) then
    raise exception using errcode = '42501', message = 'MARKETING_AUTOMATION_SCOPE_DENIED';
  end if;
  if target_expected_version is distinct from campaign_row.version then
    raise exception using errcode = 'PT409', message = 'MARKETING_DRIP_CAMPAIGN_VERSION_CONFLICT';
  end if;
  if campaign_row.status = normalized_status then
    return jsonb_build_object('id', campaign_row.id, 'status', campaign_row.status,
      'version', campaign_row.version, 'replayed', true);
  end if;
  if campaign_row.status = 'ARCHIVED'
    or (normalized_status = 'PAUSED' and campaign_row.status <> 'ACTIVE') then
    raise exception using errcode = '22023', message = 'INVALID_DRIP_CAMPAIGN_TRANSITION';
  end if;

  if normalized_status = 'ACTIVE' and not app_private.is_marketing_lead(current_organization_id) then
    perform app_private.request_marketing_approval(current_organization_id, campaign_row.branch_id, 'DRIP_CAMPAIGN',
      campaign_row.id, 'Switch on drip campaign: ' || campaign_row.name, null);
    return jsonb_build_object('id', campaign_row.id, 'status', campaign_row.status, 'version', campaign_row.version,
      'approval', 'PENDING', 'replayed', false);
  end if;
  if normalized_status = 'ACTIVE' then

    if not exists (
      select 1 from public.marketing_drip_steps step_row
      join public.marketing_drip_step_channels channel_row on channel_row.step_id = step_row.id
      where step_row.campaign_id = campaign_row.id and step_row.active
    ) then
      raise exception using errcode = '22023', message = 'DRIP_CAMPAIGN_HAS_NO_STEPS';
    end if;
    -- Every active step needs a channel with a template; a step with only typed text
    -- (the old format) would be skipped silently for every person.
    if exists (
      select 1 from public.marketing_drip_steps step_row
      where step_row.campaign_id = campaign_row.id and step_row.active
        and not exists (
          select 1 from public.marketing_drip_step_channels channel_row
          where channel_row.step_id = step_row.id)
    ) then
      raise exception using errcode = '22023', message = 'DRIP_CAMPAIGN_TEMPLATE_NOT_APPROVED';
    end if;
    if exists (
      select 1
      from public.marketing_drip_steps step_row
      join public.marketing_drip_step_channels channel_row on channel_row.step_id = step_row.id
      left join public.templates template_row
        on template_row.id = channel_row.template_id and template_row.deleted_at is null
      where step_row.campaign_id = campaign_row.id and step_row.active
        and (
          template_row.id is null
          or upper(template_row.status) <> 'APPROVED'
          or template_row.provider_template_id is null
          or exists (
            select 1 from jsonb_array_elements_text(template_row.placeholders) placeholder
            where not (channel_row.variable_map ? placeholder)
          )
        )
    ) then
      raise exception using errcode = '22023', message = 'DRIP_CAMPAIGN_TEMPLATE_NOT_APPROVED';
    end if;
    select channel_row.channel into missing_channel
    from public.marketing_drip_steps step_row
    join public.marketing_drip_step_channels channel_row on channel_row.step_id = step_row.id
    where step_row.campaign_id = campaign_row.id and step_row.active
      and not app_private.drip_channel_connected(current_organization_id, campaign_row.branch_id, channel_row.channel)
    limit 1;
    if missing_channel is not null then
      raise exception using errcode = '22023',
        message = 'DRIP_CHANNEL_NOT_CONNECTED', detail = missing_channel;
    end if;
  end if;

  update public.marketing_drip_campaigns
  set status = normalized_status,
    -- Only events after (re)activation fire, so a resume does not replay the
    -- leads that arrived while it was paused.
    activated_at = case when normalized_status = 'ACTIVE' then now() else activated_at end,
    starts_at = case when normalized_status = 'ACTIVE' then coalesce(starts_at, now()) else starts_at end,
    paused_at = case when normalized_status = 'PAUSED' then now() when normalized_status = 'ACTIVE' then null else paused_at end,
    version = version + 1,
    updated_at = now()
  where id = campaign_row.id
  returning jsonb_build_object('id', id, 'status', status, 'version', version, 'replayed', false)
  into result;

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata
  ) values (
    current_organization_id, auth.uid(), 'marketing_automation.drip_status_changed',
    'marketing_drip_campaign', campaign_row.id::text, campaign_row.branch_id,
    jsonb_build_object('from', campaign_row.status, 'to', normalized_status)
  );
  return result;
end;
$function$;

CREATE OR REPLACE FUNCTION public.run_event_drip_matches(target_limit integer DEFAULT 500)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  pass_at timestamptz := now();
  today_ist date := (now() at time zone 'Asia/Kolkata')::date;
  new_ids uuid[];
  queued integer := 0;
  cancelled integer := 0;
  automation_outcome jsonb;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if target_limit not between 1 and 5000 then
    raise exception using errcode = '22023', message = 'INVALID_EVENT_MATCH_LIMIT';
  end if;

  -- A failing automation must not stop the drips: its error is reported, and
  -- its events are retried on the next pass because no run row was written.
  begin
    automation_outcome := public.run_marketing_automations(target_limit);
  exception when others then
    automation_outcome := jsonb_build_object('failed', left(sqlerrm, 200));
  end;

  with campaign as materialized (
    select campaign_row.id, campaign_row.organization_id, campaign_row.branch_id,
      campaign_row.name, campaign_row.created_by, campaign_row.trigger_type,
      campaign_row.activated_at, campaign_row.trigger_conditions as conditions,
      least(30, greatest(0, coalesce((campaign_row.trigger_conditions ->> 'days_before')::integer, 0))) as days_before,
      least(23, greatest(0, coalesce((campaign_row.trigger_conditions ->> 'send_hour')::integer, 10))) as send_hour
    from public.marketing_drip_campaigns campaign_row
    where campaign_row.status = 'ACTIVE'
      and campaign_row.deleted_at is null
      and campaign_row.trigger_type <> 'AUDIENCE'
      and campaign_row.activated_at is not null
  ), lead_match as (
    select campaign.id as campaign_id, lead_row.organization_id, lead_row.customer_id,
      lead_row.id as lead_id, lead_row.branch_id, lead_row.id as resource_id,
      'lead:' || lead_row.id as occurrence_key
    from campaign
    join public.leads lead_row on lead_row.organization_id = campaign.organization_id
    where campaign.trigger_type = 'LEAD_CREATED'
      and lead_row.deleted_at is null
      and lead_row.created_at >= campaign.activated_at
      and lead_row.created_at >= pass_at - interval '3 days'
      and app_private.drip_email_presence_matches(
        lead_row.organization_id, lead_row.customer_id, lead_row.email,
        campaign.conditions ->> 'email_presence'
      )
  
      and (campaign.branch_id is null or lead_row.branch_id = campaign.branch_id)
      and (
        coalesce(jsonb_array_length(campaign.conditions -> 'sources'), 0) = 0
        or lead_row.source in (select jsonb_array_elements_text(campaign.conditions -> 'sources'))
      )
      and (
        coalesce(jsonb_array_length(campaign.conditions -> 'models'), 0) = 0
        or lower(btrim(lead_row.interested_model)) in (
          select lower(btrim(model_name))
          from jsonb_array_elements_text(campaign.conditions -> 'models') model_name
        )
      )
  ), date_match as (
    select campaign.id as campaign_id, customer_row.organization_id,
      customer_row.id as customer_id, latest.lead_id, latest.branch_id,
      customer_row.id as resource_id,
      lower(campaign.trigger_type) || ':' || customer_row.id || ':'
        || extract(year from target.event_day)::integer as occurrence_key
    from campaign
    cross join lateral (select today_ist + campaign.days_before as event_day) target
    join public.custom_field_definitions definition_row
      on definition_row.organization_id = campaign.organization_id
     and definition_row.module = 'CUSTOMERS'
     and definition_row.field_type = 'DATE'
     and definition_row.active
     and definition_row.field_key = case campaign.trigger_type
       when 'BIRTHDAY' then 'date_of_birth' else 'wedding_anniversary' end
    join public.custom_field_values value_row
      on value_row.organization_id = campaign.organization_id
     and value_row.definition_id = definition_row.id
     and value_row.resource_type = 'CUSTOMER'
     and jsonb_typeof(value_row.value) = 'string'
     and (
       substring(value_row.value #>> '{}' from 6 for 5) = to_char(target.event_day, 'MM-DD')
       -- 29 February is celebrated on the 28th in other years.
       or (
         to_char(target.event_day, 'MM-DD') = '02-28'
         and substring(value_row.value #>> '{}' from 6 for 5) = '02-29'
         and extract(day from (date_trunc('year', target.event_day) + interval '2 months' - interval '1 day')) = 28
       )
     )
    join public.customers customer_row
      on customer_row.id = value_row.resource_id
     and customer_row.organization_id = campaign.organization_id
     and customer_row.deleted_at is null
    cross join lateral (
      select lead_row.id as lead_id, lead_row.branch_id
      from public.leads lead_row
      where lead_row.organization_id = customer_row.organization_id
        and lead_row.customer_id = customer_row.id
        and lead_row.deleted_at is null
        and (campaign.branch_id is null or lead_row.branch_id = campaign.branch_id)
      order by lead_row.updated_at desc, lead_row.id desc
      limit 1
    ) latest
    where campaign.trigger_type in ('BIRTHDAY', 'ANNIVERSARY')
  ), booking_match as (
    select campaign.id as campaign_id, booking_row.organization_id, booking_row.customer_id,
      booking_row.lead_id, booking_row.branch_id, booking_row.id as resource_id,
      'booking:' || booking_row.id as occurrence_key
    from campaign
    join public.bookings booking_row on booking_row.organization_id = campaign.organization_id
    where campaign.trigger_type = 'BOOKING_CONFIRMED'
      and booking_row.deleted_at is null
      and booking_row.status <> 'CANCELLED'
      and booking_row.created_at >= campaign.activated_at
      and booking_row.created_at >= pass_at - interval '3 days'
      and (campaign.branch_id is null or booking_row.branch_id = campaign.branch_id)
  ), delivery_match as (
    select campaign.id as campaign_id, delivery_row.organization_id, delivery_row.customer_id,
      booking_row.lead_id, delivery_row.branch_id, delivery_row.id as resource_id,
      case campaign.trigger_type
        when 'VEHICLE_DELIVERED' then 'delivery:' || delivery_row.id
        else 'delivery-anniversary:' || delivery_row.id || ':'
          || extract(year from today_ist + campaign.days_before)::integer
      end as occurrence_key
    from campaign
    join public.delivery_cases delivery_row
      on delivery_row.organization_id = campaign.organization_id
     and delivery_row.deleted_at is null
     and delivery_row.status = 'DELIVERED'
     and delivery_row.delivered_at is not null
    left join public.bookings booking_row
      on booking_row.organization_id = delivery_row.organization_id
     and booking_row.id = delivery_row.booking_id
    where (campaign.branch_id is null or delivery_row.branch_id = campaign.branch_id)
      and (
        (
          campaign.trigger_type = 'VEHICLE_DELIVERED'
          and delivery_row.delivered_at >= campaign.activated_at
          and delivery_row.delivered_at >= pass_at - interval '3 days'
        )
        or (
          campaign.trigger_type = 'DELIVERY_ANNIVERSARY'
          and to_char(timezone('Asia/Kolkata', delivery_row.delivered_at), 'MM-DD')
            = to_char(today_ist + campaign.days_before, 'MM-DD')
          and extract(year from timezone('Asia/Kolkata', delivery_row.delivered_at))
            < extract(year from today_ist + campaign.days_before)
        )
      )
  ), automation_match as (
    select campaign.id as campaign_id, run_row.organization_id, run_row.customer_id,
      run_row.lead_id, run_row.branch_id, run_row.id as resource_id,
      left('automation:' || run_row.rule_id || ':' || run_row.occurrence_key, 200) as occurrence_key
    from campaign
    join public.automation_runs run_row
      on run_row.drip_campaign_id = campaign.id
     and run_row.organization_id = campaign.organization_id
     and run_row.started_at >= campaign.activated_at
     and run_row.started_at >= pass_at - interval '3 days'
    where campaign.trigger_type = 'AUTOMATION'
      and (campaign.branch_id is null or run_row.branch_id = campaign.branch_id)
  ), all_match as (
    select * from lead_match
    union all select * from date_match
    union all select * from booking_match
    union all select * from delivery_match
    union all select * from automation_match
  ), matched as (
    select all_match.*
    from all_match
    where (all_match.customer_id is not null or all_match.lead_id is not null)
      and all_match.branch_id is not null
      and not exists (
        select 1 from public.customer_drip_enrollments enrollment_row
        where enrollment_row.organization_id = all_match.organization_id
          and enrollment_row.source_campaign_id = all_match.campaign_id
          and enrollment_row.occurrence_key = all_match.occurrence_key
      )
      -- Do not disturb: the lead itself, or any lead of the same customer.
      and not exists (
        select 1 from public.leads dormant_row
        where dormant_row.organization_id = all_match.organization_id
          and dormant_row.deleted_at is null
          and dormant_row.temperature = 'DORMANT'
          and (
            dormant_row.id = all_match.lead_id
            or (all_match.customer_id is not null and dormant_row.customer_id = all_match.customer_id)
          )
      )
    order by all_match.campaign_id, all_match.occurrence_key
    limit target_limit
  ), new_enrollments as (
    insert into public.customer_drip_enrollments (
      organization_id, branch_id, customer_id, lead_id, source_campaign_id, source_name,
      status, enrolled_by, trigger_type, trigger_resource_id, occurrence_key,
      created_at, updated_at
    )
    select matched.organization_id, matched.branch_id, matched.customer_id, matched.lead_id,
      campaign.id, campaign.name, 'ACTIVE', campaign.created_by, campaign.trigger_type,
      matched.resource_id, matched.occurrence_key, pass_at, pass_at
    from matched
    join campaign on campaign.id = matched.campaign_id
    on conflict (organization_id, source_campaign_id, occurrence_key)
      where occurrence_key is not null
      do nothing
    returning id, organization_id, source_campaign_id, customer_id, lead_id, branch_id,
      trigger_type, trigger_resource_id
  ), enrollment_context as (
    select enrollment_row.id as enrollment_id, enrollment_row.organization_id,
      enrollment_row.source_campaign_id as campaign_id, enrollment_row.customer_id,
      jsonb_build_object(
        'customer_name', coalesce(customer_row.full_name, lead_row.customer_name),
        'customer_first_name',
          split_part(btrim(coalesce(customer_row.full_name, lead_row.customer_name, '')), ' ', 1),
        'interested_model', lead_row.interested_model,
        'vehicle_model', lead_row.interested_model,
        'lead_source', lead_row.source,
        'branch_name', branch_row.name,
        'branch_phone', branch_row.contact_phone,
        'consultant_name', owner_row.full_name,
        'booking_number', booking_row.booking_number,
        'delivery_date', to_char(
          timezone('Asia/Kolkata', coalesce(delivery_row.delivered_at, booking_row.expected_delivery_date::timestamptz)),
          'DD Mon YYYY'
        )
      ) as context,
      coalesce(nullif(btrim(customer_row.whatsapp_phone), ''), nullif(btrim(customer_row.primary_phone), ''),
        nullif(btrim(lead_row.phone), '')) as whatsapp_to,
      coalesce(nullif(btrim(customer_row.primary_phone), ''), nullif(btrim(lead_row.phone), '')) as sms_to,
      coalesce(nullif(btrim(customer_row.primary_email), ''), nullif(btrim(lead_row.email), '')) as email_to
    from new_enrollments enrollment_row
    left join public.customers customer_row
      on customer_row.id = enrollment_row.customer_id
     and customer_row.organization_id = enrollment_row.organization_id
     and customer_row.deleted_at is null
    left join public.leads lead_row
      on lead_row.id = enrollment_row.lead_id
     and lead_row.organization_id = enrollment_row.organization_id
    left join public.branches branch_row on branch_row.id = enrollment_row.branch_id
    left join public.delivery_cases delivery_row
      on enrollment_row.trigger_type in ('VEHICLE_DELIVERED', 'DELIVERY_ANNIVERSARY')
     and delivery_row.id = enrollment_row.trigger_resource_id
    left join public.bookings booking_row
      on booking_row.organization_id = enrollment_row.organization_id
     and booking_row.id = case
       when enrollment_row.trigger_type = 'BOOKING_CONFIRMED' then enrollment_row.trigger_resource_id
       else delivery_row.booking_id
     end
    left join public.profiles owner_row
      on owner_row.id = coalesce(booking_row.assigned_user_id, lead_row.assigned_user_id)
  ), step_timing as (
    select step_row.id as step_id, step_row.campaign_id, step_row.step_order,
      sum(step_row.delay_hours) over (
        partition by step_row.campaign_id order by step_row.step_order
        rows between unbounded preceding and current row
      ) as cumulative_hours
    from public.marketing_drip_steps step_row
    where step_row.active and step_row.campaign_id in (select campaign.id from campaign)
  ), step_channel as (
    select step_timing.*, channel_row.channel, channel_row.template_id, channel_row.variable_map,
      template_row.content ->> 'body' as body
    from step_timing
    join public.marketing_drip_step_channels channel_row on channel_row.step_id = step_timing.step_id
    join public.templates template_row
      on template_row.id = channel_row.template_id
     and template_row.deleted_at is null
     and upper(template_row.status) = 'APPROVED'
  ), queued_messages as (
    insert into public.customer_drip_messages (
      organization_id, enrollment_id, step_order, channel, message_body, scheduled_for,
      next_attempt_at, status, template_id, template_variables
    )
    select enrollment_context.organization_id, enrollment_context.enrollment_id,
      step_channel.step_order, step_channel.channel,
      app_private.render_drip_body(step_channel.body, rendered.variables),
      send_base.starts_at + make_interval(hours => step_channel.cumulative_hours::integer),
      send_base.starts_at + make_interval(hours => step_channel.cumulative_hours::integer),
      'QUEUED', step_channel.template_id, rendered.variables
    from enrollment_context
    join campaign on campaign.id = enrollment_context.campaign_id
    join step_channel on step_channel.campaign_id = enrollment_context.campaign_id
    cross join lateral (
      select app_private.render_drip_variables(step_channel.variable_map, enrollment_context.context) as variables
    ) rendered
    cross join lateral (
      -- Wishes go out at the campaign's send hour; events go out now.
      select case
        when campaign.trigger_type in ('BIRTHDAY', 'ANNIVERSARY', 'DELIVERY_ANNIVERSARY')
          then greatest(pass_at, timezone('Asia/Kolkata', today_ist + make_time(campaign.send_hour, 0, 0)))
        else pass_at
      end as starts_at
    ) send_base
    where case step_channel.channel
        when 'WHATSAPP' then enrollment_context.whatsapp_to
        when 'SMS' then enrollment_context.sms_to
        else enrollment_context.email_to
      end is not null
      and not exists (
        select 1 from public.customer_marketing_opt_outs opt_out_row
        where opt_out_row.organization_id = enrollment_context.organization_id
          and opt_out_row.customer_id = enrollment_context.customer_id
          and opt_out_row.channel = step_channel.channel
          and opt_out_row.revoked_at is null
      )
    returning enrollment_id
  )
  select coalesce((select array_agg(new_enrollments.id) from new_enrollments), '{}'::uuid[]),
    (select count(*)::integer from queued_messages)
  into new_ids, queued;

  if cardinality(new_ids) = 0 then
    return jsonb_build_object('automations', automation_outcome) || jsonb_build_object('enrolled', 0, 'messages', 0, 'cancelled', 0);
  end if;

  -- Nobody to send to on any of the campaign's channels: close it, visibly.
  update public.customer_drip_enrollments enrollment_row
  set status = 'CANCELLED', cancelled_at = pass_at, updated_at = pass_at,
    cancellation_reason = case
      when not exists (
        select 1 from public.marketing_drip_steps step_row
        join public.marketing_drip_step_channels channel_row on channel_row.step_id = step_row.id
        where step_row.campaign_id = enrollment_row.source_campaign_id and step_row.active)
        then 'The drip has no steps with an approved template'
      else 'No reachable channel for this customer'
    end
  where enrollment_row.id = any(new_ids)
    and enrollment_row.status = 'ACTIVE'
    and not exists (
      select 1 from public.customer_drip_messages message_row
      where message_row.enrollment_id = enrollment_row.id
    );
  get diagnostics cancelled = row_count;

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  )
  select enrollment_row.organization_id, campaign_row.created_by, 'drip_campaign.event_matched',
    'marketing_drip_campaign', campaign_row.id::text,
    jsonb_build_object('trigger_type', campaign_row.trigger_type, 'enrolled', count(*))
  from public.customer_drip_enrollments enrollment_row
  join public.marketing_drip_campaigns campaign_row on campaign_row.id = enrollment_row.source_campaign_id
  where enrollment_row.id = any(new_ids)
  group by enrollment_row.organization_id, campaign_row.created_by, campaign_row.id, campaign_row.trigger_type;

  return jsonb_build_object('automations', automation_outcome) || jsonb_build_object(
    'enrolled', cardinality(new_ids), 'messages', queued, 'cancelled', cancelled
  );
end;
$function$;

with broken as (
  update public.marketing_drip_campaigns campaign_row
  set status = 'PAUSED', paused_at = now(), version = version + 1, updated_at = now()
  where campaign_row.status = 'ACTIVE' and campaign_row.deleted_at is null
    and exists (
      select 1 from public.marketing_drip_steps step_row
      where step_row.campaign_id = campaign_row.id and step_row.active
        and not exists (
          select 1 from public.marketing_drip_step_channels channel_row
          where channel_row.step_id = step_row.id))
  returning campaign_row.id, campaign_row.organization_id, campaign_row.branch_id
)
insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
select organization_id, null, 'marketing_automation.drip_status_changed', 'marketing_drip_campaign',
  id::text, branch_id,
  jsonb_build_object('from', 'ACTIVE', 'to', 'PAUSED', 'reason', 'A step has no approved template')
from broken;
