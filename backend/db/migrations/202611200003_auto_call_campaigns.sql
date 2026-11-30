-- AI call campaigns: an admin picks CRM leads by filter and the AI agent calls them through
-- the existing auto-call dialer (product decision 2026-11-20: the voice server's own
-- campaigns and contacts are merged into the CRM, not shown as a second list).
--
-- - A campaign copies the organisation's AI script when it starts, so later script edits do
--   not change a campaign already running.
-- - Leads are called HOT, then WARM, then COLD (AGENTS.md 9.7), ordered when a call is
--   claimed, so a lead re-rated after the campaign started is called at its current rating.
--   DORMANT leads are never enrolled and are skipped if they become DORMANT later.
-- - Campaign calls run beside each telecaller's own dialer: they do not take the owner's
--   one-call slot and their failures never pause the owner's dialer.
-- - Tables are read and written only through the functions below (RLS on, no policies).

create table public.auto_call_campaigns (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (char_length(name) between 1 and 80),
  status text not null default 'RUNNING'
    check (status in ('RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED')),
  paused_reason text check (paused_reason is null or paused_reason ~ '^[A-Z0-9_]{3,80}$'),
  filters jsonb not null default '{}'::jsonb,
  ai_script jsonb not null,
  max_parallel smallint not null default 3 check (max_parallel between 1 and 10),
  max_attempts smallint not null default 2 check (max_attempts between 1 and 3),
  total_leads integer not null default 0,
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_dispatch_at timestamptz,
  completed_at timestamptz
);
create index auto_call_campaigns_org_idx
  on public.auto_call_campaigns (organization_id, created_at desc);
create index auto_call_campaigns_running_idx
  on public.auto_call_campaigns (last_dispatch_at nulls first) where status = 'RUNNING';
alter table public.auto_call_campaigns enable row level security;
grant all on table public.auto_call_campaigns to service_role;

create table public.auto_call_campaign_leads (
  campaign_id uuid not null references public.auto_call_campaigns(id),
  organization_id uuid not null references public.organizations(id),
  lead_id uuid not null references public.leads(id),
  status text not null default 'QUEUED'
    check (status in ('QUEUED', 'CALLING', 'DONE', 'SKIPPED')),
  attempts smallint not null default 0,
  last_job_id uuid references public.auto_call_jobs(id),
  -- The last call's result (a job status) or why the lead was skipped.
  outcome text check (outcome is null or outcome ~ '^[A-Z0-9_]{3,80}$'),
  next_attempt_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (campaign_id, lead_id)
);
create index auto_call_campaign_leads_status_idx
  on public.auto_call_campaign_leads (campaign_id, status);
create index auto_call_campaign_leads_lead_idx
  on public.auto_call_campaign_leads (organization_id, lead_id) where status in ('QUEUED', 'CALLING');
alter table public.auto_call_campaign_leads enable row level security;
grant all on table public.auto_call_campaign_leads to service_role;

alter table public.auto_call_jobs add column campaign_id uuid references public.auto_call_campaigns(id);
create index auto_call_jobs_campaign_active_idx
  on public.auto_call_jobs (campaign_id) where status in ('DIALING', 'IN_CALL');

-- The owner's one-call slot is for their own dialer only.
drop index public.auto_call_jobs_one_active_per_user;
create unique index auto_call_jobs_one_active_per_user
  on public.auto_call_jobs (organization_id, assigned_user_id)
  where status in ('DIALING', 'IN_CALL') and campaign_id is null;

-- Which filter keys a campaign accepts, and their shape. Null when valid.
create function app_private.auto_call_campaign_filter_error(filters jsonb)
returns text
language plpgsql
stable
set search_path to ''
as $function$
declare
  key text;
  item text;
begin
  if filters is null or jsonb_typeof(filters) <> 'object' then
    return 'AUTO_CALL_CAMPAIGN_FILTER_INVALID';
  end if;
  for key in select jsonb_object_keys(filters) loop
    if key not in ('branch_ids', 'lifecycle', 'temperatures', 'sources', 'created_from',
        'created_to', 'uncontacted_only') then
      return 'AUTO_CALL_CAMPAIGN_FILTER_INVALID';
    end if;
  end loop;
  foreach key in array array['branch_ids', 'lifecycle', 'temperatures', 'sources'] loop
    if filters ? key and (jsonb_typeof(filters->key) <> 'array'
        or jsonb_array_length(filters->key) not between 1 and 50) then
      return 'AUTO_CALL_CAMPAIGN_FILTER_INVALID';
    end if;
  end loop;
  for item in select jsonb_array_elements_text(coalesce(filters->'branch_ids', '[]')) loop
    if item !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return 'AUTO_CALL_CAMPAIGN_FILTER_INVALID';
    end if;
  end loop;
  for item in select jsonb_array_elements_text(coalesce(filters->'lifecycle', '[]')) loop
    if item not in ('New', 'Contacted', 'Qualified', 'Appointment Scheduled',
        'Transferred to Sales', 'Lost') then
      return 'AUTO_CALL_CAMPAIGN_FILTER_INVALID';
    end if;
  end loop;
  -- DORMANT means "do not contact": it can never be picked.
  for item in select jsonb_array_elements_text(coalesce(filters->'temperatures', '[]')) loop
    if item not in ('HOT', 'WARM', 'COLD') then
      return 'AUTO_CALL_CAMPAIGN_FILTER_INVALID';
    end if;
  end loop;
  for item in select jsonb_array_elements_text(coalesce(filters->'sources', '[]')) loop
    if char_length(item) not between 1 and 80 then
      return 'AUTO_CALL_CAMPAIGN_FILTER_INVALID';
    end if;
  end loop;
  foreach key in array array['created_from', 'created_to'] loop
    if filters ? key and coalesce(filters->>key, '') !~ '^\d{4}-\d{2}-\d{2}$' then
      return 'AUTO_CALL_CAMPAIGN_FILTER_INVALID';
    end if;
  end loop;
  if filters ? 'created_from' and filters ? 'created_to'
      and (filters->>'created_from')::date > (filters->>'created_to')::date then
    return 'AUTO_CALL_CAMPAIGN_FILTER_INVALID';
  end if;
  if filters ? 'uncontacted_only' and jsonb_typeof(filters->'uncontacted_only') <> 'boolean' then
    return 'AUTO_CALL_CAMPAIGN_FILTER_INVALID';
  end if;
  return null;
end;
$function$;

-- Leads a campaign with these filters would call: callable phone, not DORMANT, not deleted,
-- an active branch, Lost only when asked for, and not already waiting in another campaign.
create function app_private.auto_call_campaign_matches(
  target_organization_id uuid, filters jsonb, max_rows integer
)
returns table (lead_id uuid, temperature public.lead_temperature)
language sql
stable
set search_path to ''
as $function$
  select candidate.id, candidate.temperature
  from public.leads candidate
  join public.branches branch_row
    on branch_row.id = candidate.branch_id
   and branch_row.organization_id = candidate.organization_id
   and branch_row.active and branch_row.deleted_at is null
  where candidate.organization_id = target_organization_id
    and candidate.deleted_at is null
    and candidate.temperature is distinct from 'DORMANT'
    and char_length(regexp_replace(coalesce(candidate.phone, ''), '\D', '', 'g')) between 10 and 15
    and (case when filters ? 'lifecycle'
      then candidate.lifecycle_status::text in (
        select jsonb_array_elements_text(filters->'lifecycle'))
      else candidate.lifecycle_status <> 'Lost' end)
    and (not filters ? 'branch_ids' or candidate.branch_id in (
      select value::uuid from jsonb_array_elements_text(filters->'branch_ids')))
    and (not filters ? 'temperatures' or candidate.temperature::text in (
      select jsonb_array_elements_text(filters->'temperatures')))
    and (not filters ? 'sources' or candidate.source in (
      select jsonb_array_elements_text(filters->'sources')))
    and (not filters ? 'created_from' or candidate.created_at >=
      ((filters->>'created_from')::date::timestamp at time zone 'Asia/Kolkata'))
    and (not filters ? 'created_to' or candidate.created_at <
      (((filters->>'created_to')::date + 1)::timestamp at time zone 'Asia/Kolkata'))
    and (not coalesce((filters->>'uncontacted_only')::boolean, false)
      or candidate.first_contacted_at is null)
    and not exists (
      select 1 from public.auto_call_campaign_leads waiting
      join public.auto_call_campaigns other on other.id = waiting.campaign_id
      where waiting.organization_id = candidate.organization_id
        and waiting.lead_id = candidate.id
        and waiting.status in ('QUEUED', 'CALLING')
        and other.status in ('RUNNING', 'PAUSED')
    )
  order by candidate.created_at, candidate.id
  limit max_rows;
$function$;

-- How many leads a campaign with these filters would call, by temperature.
create function public.preview_auto_call_campaign(target_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $function$
declare
  current_organization_id uuid := app_private.current_tenant_organization();
  filter_error text := app_private.auto_call_campaign_filter_error(target_filters);
  result jsonb;
begin
  if not app_private.can_manage_auto_call(current_organization_id) then
    raise exception using errcode = '42501', message = 'AUTO_CALL_MANAGE_PERMISSION_REQUIRED';
  end if;
  if filter_error is not null then
    raise exception using errcode = '22023', message = filter_error;
  end if;
  select jsonb_build_object(
    'matching', least(count(*), 5000),
    'capped', count(*) > 5000,
    'hot', count(*) filter (where matched.temperature = 'HOT'),
    'warm', count(*) filter (where matched.temperature = 'WARM'),
    'cold', count(*) filter (where matched.temperature = 'COLD'),
    'unrated', count(*) filter (where matched.temperature is null)
  ) into result
  from app_private.auto_call_campaign_matches(current_organization_id, target_filters, 5001) matched;
  return result;
end;
$function$;

-- Starts a campaign: up to 5,000 matching leads with the current AI script.
create function public.start_auto_call_campaign(
  target_name text, target_filters jsonb, target_max_parallel integer, target_max_attempts integer
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  current_organization_id uuid := app_private.current_tenant_organization();
  filter_error text := app_private.auto_call_campaign_filter_error(target_filters);
  clean_name text := btrim(coalesce(target_name, ''));
  settings_row public.auto_call_settings%rowtype;
  campaign_row public.auto_call_campaigns%rowtype;
  enrolled integer;
begin
  if not app_private.can_manage_auto_call(current_organization_id) then
    raise exception using errcode = '42501', message = 'AUTO_CALL_MANAGE_PERMISSION_REQUIRED';
  end if;
  if char_length(clean_name) not between 1 and 80
    or target_max_parallel is null or target_max_parallel not between 1 and 10
    or target_max_attempts is null or target_max_attempts not between 1 and 3 then
    raise exception using errcode = '22023', message = 'AUTO_CALL_CAMPAIGN_INVALID';
  end if;
  if filter_error is not null then
    raise exception using errcode = '22023', message = filter_error;
  end if;
  select * into settings_row from public.auto_call_settings
  where organization_id = current_organization_id;
  if not found or app_private.auto_ai_script_error(settings_row.ai_script) is not null then
    raise exception using errcode = '22023', message = 'AI_SCRIPT_MISSING';
  end if;

  insert into public.auto_call_campaigns (
    organization_id, name, filters, ai_script, max_parallel, max_attempts, created_by
  ) values (
    current_organization_id, clean_name, target_filters, settings_row.ai_script,
    target_max_parallel, target_max_attempts, auth.uid()
  ) returning * into campaign_row;

  insert into public.auto_call_campaign_leads (campaign_id, organization_id, lead_id)
  select campaign_row.id, current_organization_id, matched.lead_id
  from app_private.auto_call_campaign_matches(current_organization_id, target_filters, 5000) matched;
  get diagnostics enrolled = row_count;
  if enrolled = 0 then
    raise exception using errcode = '22023', message = 'AUTO_CALL_CAMPAIGN_EMPTY';
  end if;
  update public.auto_call_campaigns set total_leads = enrolled where id = campaign_row.id;

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    current_organization_id, auth.uid(), 'auto_call.campaign_started', 'auto_call_campaign',
    campaign_row.id::text,
    jsonb_build_object('name', clean_name, 'filters', target_filters, 'leads', enrolled,
      'max_parallel', target_max_parallel, 'max_attempts', target_max_attempts)
  );
  return jsonb_build_object('id', campaign_row.id, 'total_leads', enrolled);
end;
$function$;

-- Pause, resume or cancel. Calls already ringing finish; cancelled leads are not called.
create function public.set_auto_call_campaign_status(target_campaign_id uuid, target_action text)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  current_organization_id uuid := app_private.current_tenant_organization();
  campaign_row public.auto_call_campaigns%rowtype;
  next_status text;
begin
  if not app_private.can_manage_auto_call(current_organization_id) then
    raise exception using errcode = '42501', message = 'AUTO_CALL_MANAGE_PERMISSION_REQUIRED';
  end if;
  select * into campaign_row from public.auto_call_campaigns
  where id = target_campaign_id and organization_id = current_organization_id
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'AUTO_CALL_CAMPAIGN_NOT_FOUND';
  end if;
  next_status := case
    when target_action = 'PAUSE' and campaign_row.status = 'RUNNING' then 'PAUSED'
    when target_action = 'RESUME' and campaign_row.status = 'PAUSED' then 'RUNNING'
    when target_action = 'CANCEL' and campaign_row.status in ('RUNNING', 'PAUSED') then 'CANCELLED'
  end;
  if next_status is null then
    raise exception using errcode = 'PT409', message = 'AUTO_CALL_CAMPAIGN_STATUS_CONFLICT';
  end if;
  update public.auto_call_campaigns set
    status = next_status,
    paused_reason = case when next_status = 'PAUSED' then 'PAUSED_BY_USER' end,
    completed_at = case when next_status = 'CANCELLED' then now() end,
    updated_at = now()
  where id = campaign_row.id;
  if next_status = 'CANCELLED' then
    update public.auto_call_campaign_leads set status = 'SKIPPED', outcome = 'CAMPAIGN_CANCELLED',
      updated_at = now()
    where campaign_id = campaign_row.id and status = 'QUEUED';
  end if;
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    current_organization_id, auth.uid(), 'auto_call.campaign_' || lower(next_status),
    'auto_call_campaign', campaign_row.id::text,
    jsonb_build_object('from', campaign_row.status, 'to', next_status)
  );
  return jsonb_build_object('id', campaign_row.id, 'status', next_status);
end;
$function$;

-- The organisation's latest 50 campaigns with their progress.
create function public.get_auto_call_campaigns()
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $function$
declare
  current_organization_id uuid := app_private.current_tenant_organization();
begin
  if not app_private.can_manage_auto_call(current_organization_id) then
    raise exception using errcode = '42501', message = 'AUTO_CALL_MANAGE_PERMISSION_REQUIRED';
  end if;
  return coalesce((
    select jsonb_agg(row_json order by created_at desc)
    from (
      select campaign_row.created_at, jsonb_build_object(
        'id', campaign_row.id,
        'name', campaign_row.name,
        'status', campaign_row.status,
        'paused_reason', campaign_row.paused_reason,
        'filters', campaign_row.filters,
        'max_parallel', campaign_row.max_parallel,
        'max_attempts', campaign_row.max_attempts,
        'total_leads', campaign_row.total_leads,
        'created_by_name', creator.full_name,
        'created_at', campaign_row.created_at,
        'completed_at', campaign_row.completed_at,
        'queued', coalesce(progress.queued, 0),
        'calling', coalesce(progress.calling, 0),
        'done', coalesce(progress.done, 0),
        'skipped', coalesce(progress.skipped, 0),
        'answered', coalesce(progress.answered, 0),
        'no_answer', coalesce(progress.no_answer, 0),
        'failed', coalesce(progress.failed, 0)
      ) as row_json
      from public.auto_call_campaigns campaign_row
      left join public.profiles creator on creator.id = campaign_row.created_by
      left join lateral (
        select
          count(*) filter (where lead_row.status = 'QUEUED') as queued,
          count(*) filter (where lead_row.status = 'CALLING') as calling,
          count(*) filter (where lead_row.status = 'DONE') as done,
          count(*) filter (where lead_row.status = 'SKIPPED') as skipped,
          count(*) filter (where lead_row.status = 'DONE' and lead_row.outcome = 'COMPLETED') as answered,
          count(*) filter (where lead_row.status = 'DONE' and lead_row.outcome = 'NO_ANSWER') as no_answer,
          count(*) filter (where lead_row.status = 'DONE' and lead_row.outcome = 'FAILED') as failed
        from public.auto_call_campaign_leads lead_row
        where lead_row.campaign_id = campaign_row.id
      ) progress on true
      where campaign_row.organization_id = current_organization_id
      order by campaign_row.created_at desc
      limit 50
    ) listed
  ), '[]'::jsonb);
end;
$function$;

revoke all on function app_private.auto_call_campaign_filter_error(jsonb) from public;
revoke all on function app_private.auto_call_campaign_matches(uuid, jsonb, integer) from public;
revoke all on function public.preview_auto_call_campaign(jsonb) from public, anon;
revoke all on function public.start_auto_call_campaign(text, jsonb, integer, integer) from public, anon;
revoke all on function public.set_auto_call_campaign_status(uuid, text) from public, anon;
revoke all on function public.get_auto_call_campaigns() from public, anon;
grant execute on function public.preview_auto_call_campaign(jsonb) to authenticated, service_role;
grant execute on function public.start_auto_call_campaign(text, jsonb, integer, integer)
  to authenticated, service_role;
grant execute on function public.set_auto_call_campaign_status(uuid, text)
  to authenticated, service_role;
grant execute on function public.get_auto_call_campaigns() to authenticated, service_role;

-- Patch the deployed functions in place (AGENTS.md: never re-emit an old body). Each anchor
-- must be found exactly once, or the migration stops.
do $migration$
declare
  patch record;
  definition text;
  at integer;
begin
  for patch in
    select * from (values
      -- 1. A campaign call does not hold the owner's dialer slot.
      ('public.claim_auto_call_jobs(text,integer)'::regprocedure,
       $a$          and active_job.status in ('DIALING', 'IN_CALL')
      )$a$,
       $r$          and active_job.status in ('DIALING', 'IN_CALL')
          and active_job.campaign_id is null
      )$r$),
      -- 2. Campaign failures never pause the owner's dialer; a provider refusal pauses the campaign.
      ('public.fail_auto_call_dispatch(uuid,uuid,text,boolean)'::regprocedure,
       $a$  where organization_id = job_row.organization_id and user_id = job_row.assigned_user_id;$a$,
       $r$  where organization_id = job_row.organization_id and user_id = job_row.assigned_user_id
    and job_row.campaign_id is null;
  if job_row.campaign_id is not null and coalesce(target_pause_dialer, false) then
    update public.auto_call_campaigns set status = 'PAUSED', paused_reason = safe_code,
      updated_at = now()
    where id = job_row.campaign_id and status = 'RUNNING';
  end if;$r$),
      ('public.mark_auto_call_dispatched(uuid,uuid,text)'::regprocedure,
       $a$  where organization_id = job_row.organization_id and user_id = job_row.assigned_user_id;$a$,
       $r$  where organization_id = job_row.organization_id and user_id = job_row.assigned_user_id
    and job_row.campaign_id is null;$r$),
      ('app_private.finalize_auto_ai_call_internal(uuid,text,integer,text,text,boolean)'::regprocedure,
       $a$    where organization_id = call_row.organization_id and user_id = call_row.assigned_user_id;$a$,
       $r$    where organization_id = call_row.organization_id and user_id = call_row.assigned_user_id
      and not exists (
        select 1 from public.auto_call_jobs campaign_job
        where campaign_job.call_id = call_row.id and campaign_job.campaign_id is not null);$r$)
    ) as patches(fn, anchor, replacement)
  loop
    definition := pg_get_functiondef(patch.fn);
    at := position(patch.anchor in definition);
    if at = 0 or position(patch.anchor in substr(definition, at + 1)) > 0 then
      raise exception 'campaign patch: anchor not found exactly once in %', patch.fn;
    end if;
    if position('campaign_id' in definition) > 0 then
      raise exception 'campaign patch: % already patched', patch.fn;
    end if;
    execute replace(definition, patch.anchor, patch.replacement);
  end loop;
end
$migration$;

-- 3. The campaign pass, appended to claim_auto_call_jobs after the dialers: running
-- campaigns in turn, each up to its own number of calls at once.
do $migration$
declare
  definition text := pg_get_functiondef('public.claim_auto_call_jobs(text,integer)'::regprocedure);
  declarations constant text := '  claimed jsonb := ''[]''::jsonb;';
  tail constant text := '  return claimed;
end;';
  campaign_vars constant text := '
  campaign_row record;
  campaign_lead_id uuid;
  campaign_slots integer;
  campaign_owner uuid;';
  campaign_pass constant text := $pass$
  -- Campaigns (AI agent only): leads an admin picked, called HOT, WARM, then COLD.
  for campaign_row in
    select campaign.id, campaign.organization_id, campaign.ai_script, campaign.max_parallel,
      campaign.max_attempts, campaign.created_by, settings_row.ai_credit_cost,
      settings_row.retry_after_minutes, settings_row.ring_timeout_sec,
      settings_row.max_duration_sec
    from public.auto_call_campaigns campaign
    join public.auto_call_settings settings_row
      on settings_row.organization_id = campaign.organization_id and settings_row.enabled
    join public.organizations organization_row
      on organization_row.id = campaign.organization_id
     and organization_row.status = 'ACTIVE' and organization_row.deleted_at is null
    where campaign.status = 'RUNNING'
      and local_now >= settings_row.calling_window_start
      and local_now < settings_row.calling_window_end
      and local_now >= time '09:00' and local_now < time '21:00'
    order by campaign.last_dispatch_at nulls first, campaign.id
    limit batch
    for update of campaign skip locked
  loop
    exit when jsonb_array_length(claimed) >= batch * 2;
    update public.auto_call_campaigns set last_dispatch_at = now() where id = campaign_row.id;

    -- Calls that ended: done, or queued again after a missed call.
    update public.auto_call_campaign_leads lead_state set
      status = case when job.status = 'NO_ANSWER' and lead_state.attempts < campaign_row.max_attempts
        then 'QUEUED' else 'DONE' end,
      outcome = job.status,
      next_attempt_at = case when job.status = 'NO_ANSWER'
        then now() + make_interval(mins => campaign_row.retry_after_minutes) end,
      updated_at = now()
    from public.auto_call_jobs job
    where lead_state.campaign_id = campaign_row.id and lead_state.status = 'CALLING'
      and job.id = lead_state.last_job_id and job.status not in ('DIALING', 'IN_CALL');

    -- Three failed calls in a row: the phone line is failing; stop until someone looks.
    if (select count(*) = 3 and bool_and(recent.status = 'FAILED') from (
          select job.status from public.auto_call_jobs job
          where job.campaign_id = campaign_row.id and job.finished_at is not null
          order by job.finished_at desc limit 3) recent) then
      update public.auto_call_campaigns set status = 'PAUSED', paused_reason = 'PROVIDER_FAILING',
        updated_at = now()
      where id = campaign_row.id;
      continue;
    end if;

    -- Leads that became DORMANT, were deleted or lost their number are not called.
    update public.auto_call_campaign_leads lead_state set status = 'SKIPPED',
      outcome = case when lead_row.deleted_at is not null then 'LEAD_DELETED'
        when lead_row.temperature = 'DORMANT' then 'LEAD_DORMANT' else 'PHONE_INVALID' end,
      updated_at = now()
    from public.leads lead_row
    where lead_state.campaign_id = campaign_row.id and lead_state.status = 'QUEUED'
      and lead_row.id = lead_state.lead_id
      and (lead_row.deleted_at is not null or lead_row.temperature = 'DORMANT'
        or char_length(regexp_replace(coalesce(lead_row.phone, ''), '\D', '', 'g')) not between 10 and 15);

    if not exists (
      select 1 from public.auto_call_campaign_leads lead_state
      where lead_state.campaign_id = campaign_row.id and lead_state.status in ('QUEUED', 'CALLING')
    ) then
      update public.auto_call_campaigns set status = 'COMPLETED', paused_reason = null,
        completed_at = now(), updated_at = now()
      where id = campaign_row.id;
      continue;
    end if;

    if campaign_row.ai_credit_cost > 0 and coalesce((
      select balance_row.balance from public.credit_balances balance_row
      where balance_row.organization_id = campaign_row.organization_id
        and balance_row.ledger_kind = 'AI'
    ), 0) < campaign_row.ai_credit_cost then
      update public.auto_call_campaigns set paused_reason = 'AI_CREDITS_EXHAUSTED'
      where id = campaign_row.id and paused_reason is distinct from 'AI_CREDITS_EXHAUSTED';
      continue;
    end if;
    update public.auto_call_campaigns set paused_reason = null
    where id = campaign_row.id and paused_reason is not null;

    campaign_slots := campaign_row.max_parallel - (
      select count(*) from public.auto_call_campaign_leads lead_state
      where lead_state.campaign_id = campaign_row.id and lead_state.status = 'CALLING');

    while campaign_slots > 0 and jsonb_array_length(claimed) < batch * 2 loop
      campaign_slots := campaign_slots - 1;
      campaign_lead_id := null;
      select lead_state.lead_id into campaign_lead_id
      from public.auto_call_campaign_leads lead_state
      join public.leads candidate on candidate.id = lead_state.lead_id
      where lead_state.campaign_id = campaign_row.id and lead_state.status = 'QUEUED'
        and (lead_state.next_attempt_at is null or lead_state.next_attempt_at <= now())
        and not exists (
          select 1 from public.auto_call_jobs active_job
          where active_job.organization_id = candidate.organization_id
            and active_job.lead_id = candidate.id
            and active_job.status in ('DIALING', 'IN_CALL'))
      order by case candidate.temperature when 'HOT' then 0 when 'WARM' then 1
          when 'COLD' then 2 else 3 end,
        lead_state.created_at, lead_state.lead_id
      limit 1
      for update of lead_state skip locked;
      exit when campaign_lead_id is null;

      select * into lead_row from public.leads where id = campaign_lead_id;
      connection_id := app_private.auto_call_connection_for_mode(
        lead_row.organization_id, lead_row.branch_id, 'AI_AGENT');
      select coalesce(max(previous_job.attempt_no), 0) + 1 into attempt
      from public.auto_call_jobs previous_job
      where previous_job.organization_id = lead_row.organization_id
        and previous_job.lead_id = lead_row.id;
      if connection_id is null or attempt > 5 then
        update public.auto_call_campaign_leads set status = 'SKIPPED',
          outcome = case when connection_id is null then 'VOICE_AI_NOT_CONNECTED'
            else 'ATTEMPT_LIMIT' end,
          updated_at = now()
        where campaign_id = campaign_row.id and lead_id = lead_row.id;
        campaign_slots := campaign_slots + 1;
        continue;
      end if;

      ai_language := case
        when lead_row.call_language is not null
          and (campaign_row.ai_script->'languages') ? lead_row.call_language
          then lead_row.call_language
        else campaign_row.ai_script->>'default_language'
      end;
      ai_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
      campaign_owner := coalesce(lead_row.assigned_user_id, campaign_row.created_by);

      insert into public.calls (
        organization_id, branch_id, team_id, lead_id, customer_id, assigned_user_id,
        connection_id, direction, call_source, started_at, status, call_mode
      ) values (
        lead_row.organization_id, lead_row.branch_id, lead_row.team_id, lead_row.id,
        lead_row.customer_id, campaign_owner, connection_id, 'OUTBOUND', 'PROVIDER',
        now(), 'PENDING', 'AUTO_AI'
      ) returning * into call_row;
      insert into public.auto_call_jobs (
        organization_id, branch_id, team_id, lead_id, assigned_user_id, connection_id,
        call_id, attempt_no, status, lease_token, lease_expires_at,
        mode, ai_script, language, context_token_hash, campaign_id
      ) values (
        lead_row.organization_id, lead_row.branch_id, lead_row.team_id, lead_row.id,
        campaign_owner, connection_id, call_row.id, attempt, 'DIALING', gen_random_uuid(),
        now() + interval '2 minutes', 'AI_AGENT', campaign_row.ai_script, ai_language,
        encode(sha256(convert_to(ai_token, 'UTF8')), 'hex'), campaign_row.id
      ) returning * into job_row;
      update public.auto_call_campaign_leads set status = 'CALLING', attempts = attempts + 1,
        last_job_id = job_row.id, updated_at = now()
      where campaign_id = campaign_row.id and lead_id = lead_row.id;

      claimed := claimed || jsonb_build_array(jsonb_build_object(
        'job_id', job_row.id,
        'lease_token', job_row.lease_token,
        'organization_id', job_row.organization_id,
        'branch_id', job_row.branch_id,
        'call_id', call_row.id,
        'lead_id', lead_row.id,
        'connection_id', connection_id,
        'to_number', regexp_replace(lead_row.phone, '\D', '', 'g'),
        'customer_name', lead_row.customer_name,
        'interested_model', lead_row.interested_model,
        'ring_timeout_sec', campaign_row.ring_timeout_sec,
        'max_duration_sec', campaign_row.max_duration_sec,
        'mode', 'AI_AGENT',
        'context_token', ai_token,
        'language', ai_language,
        'campaign_id', campaign_row.id
      ));
    end loop;
  end loop;
$pass$;
  at integer;
begin
  if position('campaign_row' in definition) > 0 then
    raise exception 'campaign pass: already applied';
  end if;
  foreach at in array array[position(declarations in definition), position(tail in definition)] loop
    if at = 0 then
      raise exception 'campaign pass: claim_auto_call_jobs anchors not found';
    end if;
  end loop;
  if position(tail in substr(definition, position(tail in definition) + 1)) > 0
    or position(declarations in substr(definition, position(declarations in definition) + 1)) > 0 then
    raise exception 'campaign pass: claim_auto_call_jobs anchors not unique';
  end if;
  definition := replace(definition, declarations, declarations || campaign_vars);
  definition := replace(definition, tail, campaign_pass || tail);
  execute definition;
end
$migration$;
