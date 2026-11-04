-- AI agent calls move to our own voice server (product decision 2026-11-04).
--
-- The AI_AGENT auto-call mode stops using TeleCMI PIOPIY. Calls go out through
-- the voice server (Plivo for the line, Sarvam for speech and language), which
-- is a platform service like Brevo: its keys are Edge secrets, not tenant
-- credentials. A dealership's `voice_ai` connection therefore holds no secret.
-- It says which branches may use AI calling and, optionally, which caller ID.
--
-- Human calling and the keypad IVR are unchanged and stay on TeleCMI.
--
-- * The prompt is built in the dispatcher from the same call context, so nothing
--   about a call is marked answered at dial time. The voice server reports
--   "answered" when the customer actually picks up.
-- * Reports carry the per-call context token, exactly like the existing result
--   endpoint, so a leaked service signature still reaches only an open call.
-- * Nothing here changes how a result is applied: record_auto_ai_call_result
--   stays the only writer of outcomes and suggestions.

begin;

-- -------------------------------------------------------------- connection

create function app_private.auto_call_connection_for_mode(
  target_organization_id uuid,
  target_branch_id uuid,
  target_mode text
)
returns uuid
language sql
stable
security definer
set search_path to ''
as $$
  select connection_row.id
  from public.connected_accounts connection_row
  where connection_row.organization_id = target_organization_id
    and connection_row.provider_key =
      case when target_mode = 'AI_AGENT' then 'voice_ai' else 'telecmi_piopiy' end
    and connection_row.status = 'CONNECTED'
    and connection_row.deleted_at is null
    and (
      connection_row.scope_mode = 'ALL_BRANCHES'
      or exists (
        select 1 from public.integration_branch_mappings mapping_row
        where mapping_row.organization_id = connection_row.organization_id
          and mapping_row.connected_account_id = connection_row.id
          and mapping_row.branch_id = target_branch_id
          and mapping_row.external_resource_type = 'CONNECTION_SCOPE'
          and mapping_row.deleted_at is null
      )
    )
  order by connection_row.created_at, connection_row.id
  limit 1;
$$;

create function public.save_voice_ai_connection(
  target_organization_id uuid,
  target_connection_id uuid,
  target_display_name text,
  target_scope_mode public.branch_scope_mode,
  target_branch_ids uuid[],
  target_caller_id text
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  connection_row public.connected_accounts%rowtype;
  normalized_branch_ids uuid[] := coalesce(target_branch_ids, '{}'::uuid[]);
  caller_id text := nullif(btrim(coalesce(target_caller_id, '')), '');
  config jsonb;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'UNAUTHENTICATED';
  end if;
  if target_organization_id is null
    or char_length(btrim(coalesce(target_display_name, ''))) not between 2 and 120
    or (caller_id is not null and caller_id !~ '^\+[1-9][0-9]{7,14}$') then
    raise exception using errcode = '22023', message = 'INVALID_VOICE_AI_CONNECTION';
  end if;
  if (target_scope_mode = 'ALL_BRANCHES' and cardinality(normalized_branch_ids) <> 0)
    or (target_scope_mode = 'ONE_BRANCH' and cardinality(normalized_branch_ids) <> 1)
    or (target_scope_mode = 'SELECTED_BRANCHES'
      and cardinality(normalized_branch_ids) not between 1 and 100)
    or exists (
      select 1 from unnest(normalized_branch_ids) requested(branch_id)
      where not exists (
        select 1 from public.branches branch_row
        where branch_row.id = requested.branch_id
          and branch_row.organization_id = target_organization_id
          and branch_row.active and branch_row.deleted_at is null
      )
    ) then
    raise exception using errcode = '22023', message = 'INVALID_VOICE_AI_BRANCH_SCOPE';
  end if;
  if not public.authorize_telecmi_management_scope(
      target_organization_id, target_scope_mode, normalized_branch_ids)
    or not app_private.actor_has_tenant_operation_context(
      auth.uid(), target_organization_id, 'integration.manage') then
    raise exception using errcode = '42501', message = 'BRANCH_SCOPE_DENIED';
  end if;

  config := jsonb_build_object(
    'connection_type', 'AUTO_CALL_PROVIDER',
    'capabilities', jsonb_build_array('AI_AGENT_CALL', 'CALL_RECORDING'),
    'caller_id_label', caller_id
  );

  if target_connection_id is not null then
    update public.connected_accounts set
      display_name = btrim(target_display_name),
      scope_mode = target_scope_mode,
      status = 'CONNECTED',
      connection_config = config,
      connected_at = now(),
      last_error_code = null,
      updated_at = now()
    where id = target_connection_id and organization_id = target_organization_id
      and provider_key = 'voice_ai' and deleted_at is null
    returning * into connection_row;
    if not found then
      raise exception using errcode = 'P0002', message = 'VOICE_AI_CONNECTION_NOT_FOUND';
    end if;
  else
    insert into public.connected_accounts (
      organization_id, provider_key, display_name, scope_mode, status, auth_type,
      credential_version, connection_config, connected_at, created_by
    ) values (
      target_organization_id, 'voice_ai', btrim(target_display_name), target_scope_mode,
      'CONNECTED', 'API_KEY', 1, config, now(), auth.uid()
    ) returning * into connection_row;
  end if;

  update public.integration_branch_mappings set deleted_at = now()
  where organization_id = target_organization_id
    and connected_account_id = connection_row.id
    and external_resource_type = 'CONNECTION_SCOPE'
    and deleted_at is null;
  if target_scope_mode <> 'ALL_BRANCHES' then
    insert into public.integration_branch_mappings (
      organization_id, connected_account_id, branch_id,
      external_resource_type, external_resource_id, deleted_at
    )
    select target_organization_id, connection_row.id, branch_id,
      'CONNECTION_SCOPE', branch_id::text, null
    from unnest(normalized_branch_ids) branch_id
    on conflict (connected_account_id, branch_id, external_resource_type, external_resource_id)
    do update set organization_id = excluded.organization_id, deleted_at = null;
  end if;

  update public.auto_call_dialers set paused_reason = null, consecutive_failures = 0, updated_at = now()
  where organization_id = target_organization_id
    and paused_reason in ('VOICE_AI_NOT_CONNECTED', 'VOICE_AI_NOT_CONFIGURED',
      'VOICE_AI_AUTH_FAILED', 'PROVIDER_FAILING');

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    target_organization_id, auth.uid(), 'integration.voice_ai_saved',
    'connected_account', connection_row.id::text,
    jsonb_build_object('provider_key', 'voice_ai', 'scope_mode', target_scope_mode,
      'caller_id', caller_id)
  );
  return jsonb_build_object('connection_id', connection_row.id);
end;
$$;

-- -------------------------------------------------------------- dispatch

-- What the dispatcher needs to brief the voice server. Valid only for the worker
-- holding the job's lease, and it changes nothing: a dial is not an answer.
create function public.get_auto_ai_call_dispatch_context(
  target_job_id uuid,
  target_lease_token uuid
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  job_row public.auto_call_jobs%rowtype;
  lead_row public.leads%rowtype;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  select * into job_row from public.auto_call_jobs
  where id = target_job_id and mode = 'AI_AGENT' and status = 'DIALING'
    and lease_token = target_lease_token;
  if not found then
    raise exception using errcode = 'P0002', message = 'AUTO_CALL_NOT_FOUND';
  end if;
  select * into lead_row from public.leads
  where id = job_row.lead_id and organization_id = job_row.organization_id;
  return jsonb_build_object(
    'language', job_row.language,
    'script', job_row.ai_script,
    'dealership_name', (select organization_row.name from public.organizations organization_row
      where organization_row.id = job_row.organization_id),
    'branch_name', (select branch_row.name from public.branches branch_row
      where branch_row.id = job_row.branch_id),
    'customer_first_name', nullif(split_part(btrim(coalesce(lead_row.customer_name, '')), ' ', 1), ''),
    'interested_model', lead_row.interested_model,
    'source', lead_row.source,
    'executive_first_name', (select nullif(split_part(btrim(profile_row.full_name), ' ', 1), '')
      from public.profiles profile_row where profile_row.id = job_row.assigned_user_id),
    'caller_id', (select connection_row.connection_config->>'caller_id_label'
      from public.connected_accounts connection_row
      where connection_row.id = job_row.connection_id)
  );
end;
$$;

-- -------------------------------------------------------------- reports

-- Call progress from the voice server. The result itself still goes through
-- record_auto_ai_call_result. A replayed report is harmless: answered keeps the
-- first time, and finalizing is idempotent.
create function public.apply_voice_ai_call_event(
  target_call_id uuid,
  target_context_token text,
  target_event text,
  target_status text,
  target_duration_seconds integer,
  target_recording_ref text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  call_row public.calls%rowtype;
  job_row public.auto_call_jobs%rowtype;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if target_event not in ('answered', 'ended', 'recording') then
    raise exception using errcode = '22023', message = 'AI_CALL_RESULT_INVALID';
  end if;
  if target_call_id is null or coalesce(target_context_token, '') !~ '^[a-f0-9]{64}$' then
    raise exception using errcode = '42501', message = 'AI_CALL_TOKEN_INVALID';
  end if;
  select * into call_row from public.calls
  where id = target_call_id and call_mode = 'AUTO_AI' for update;
  if found then
    select * into job_row from public.auto_call_jobs
    where call_id = call_row.id and organization_id = call_row.organization_id for update;
  end if;
  if job_row.id is null
    or job_row.context_token_hash is distinct from
      encode(sha256(convert_to(target_context_token, 'UTF8')), 'hex') then
    raise exception using errcode = '42501', message = 'AI_CALL_TOKEN_INVALID';
  end if;

  if target_event = 'answered' then
    if job_row.status in ('DIALING', 'IN_CALL') and call_row.answered_at is null then
      update public.calls set answered_at = now(),
        status = case when status in ('PENDING', 'RINGING') then 'IN_PROGRESS' else status end,
        version = version + 1, updated_at = now()
      where id = call_row.id;
    end if;
    return jsonb_build_object('call_id', call_row.id, 'applied', true);
  end if;

  -- A recording can land before the result. IN_PROGRESS keeps the call open for
  -- that result; once the result is in, it only attaches the recording.
  return app_private.finalize_auto_ai_call_internal(
    call_row.id,
    case when target_event = 'recording' then 'IN_PROGRESS' else target_status end,
    target_duration_seconds, target_recording_ref, null, false);
end;
$$;

-- -------------------------------------------------------------- patches

create or replace function pg_temp.patch_function(
  target regprocedure,
  marker text,
  anchors text[],
  replacements text[]
)
returns void
language plpgsql
as $$
declare
  definition text := pg_get_functiondef(target);
  i integer;
begin
  if position(marker in definition) > 0 then
    raise exception '% already patched', target;
  end if;
  for i in 1 .. array_length(anchors, 1) loop
    if (length(definition) - length(replace(definition, anchors[i], ''))) / length(anchors[i]) <> 1 then
      raise exception '% anchor % not found exactly once', target, i;
    end if;
    definition := replace(definition, anchors[i], replacements[i]);
  end loop;
  execute definition;
  if position(marker in pg_get_functiondef(target)) = 0 then
    raise exception '% patch did not land', target;
  end if;
end;
$$;

-- The dialer picks the connection for the mode, so an AI call never needs PIOPIY.
-- The voice server refuses calls outside 9 AM to 9 PM IST, and a dial it refuses
-- costs the lead an attempt, so a wider calling window is narrowed here for AI
-- calls rather than discovered as failures.
select pg_temp.patch_function(
  'public.claim_auto_call_jobs(text, integer)'::regprocedure,
  'auto_call_connection_for_mode',
  array[$anchor$      and local_now < settings_row.calling_window_end
      and not exists ($anchor$, $anchor$connection_id := app_private.auto_call_connection_for_branch(
      dialer_row.organization_id, lead_row.branch_id);
    if connection_id is null then
      update public.auto_call_dialers set paused_reason = 'PIOPIY_NOT_CONNECTED'$anchor$],
  array[$patch$      and local_now < settings_row.calling_window_end
      and (settings_row.mode <> 'AI_AGENT'
        or (local_now >= time '09:00' and local_now < time '21:00'))
      and not exists ($patch$, $patch$connection_id := app_private.auto_call_connection_for_mode(
      dialer_row.organization_id, lead_row.branch_id, dialer_row.mode);
    if connection_id is null then
      update public.auto_call_dialers set paused_reason = case dialer_row.mode
        when 'AI_AGENT' then 'VOICE_AI_NOT_CONNECTED' else 'PIOPIY_NOT_CONNECTED' end$patch$]
);

select pg_temp.patch_function(
  'public.set_my_auto_call(boolean)'::regprocedure,
  'VOICE_AI_NOT_CONNECTED',
  array[$anchor$        and connection_row.provider_key = 'telecmi_piopiy'
        and connection_row.status = 'CONNECTED' and connection_row.deleted_at is null
    ) then
      raise exception using errcode = '22023', message = 'PIOPIY_NOT_CONNECTED';$anchor$],
  array[$patch$        and connection_row.provider_key =
          case when settings_row.mode = 'AI_AGENT' then 'voice_ai' else 'telecmi_piopiy' end
        and connection_row.status = 'CONNECTED' and connection_row.deleted_at is null
    ) then
      raise exception using errcode = '22023', message =
        case when settings_row.mode = 'AI_AGENT' then 'VOICE_AI_NOT_CONNECTED'
          else 'PIOPIY_NOT_CONNECTED' end;$patch$]
);

select pg_temp.patch_function(
  'public.get_my_auto_call_status()'::regprocedure,
  'VOICE_AI_NOT_CONNECTED',
  array[$anchor$    when not exists (
      select 1 from public.connected_accounts connection_row
      where connection_row.organization_id = current_organization_id
        and connection_row.provider_key = 'telecmi_piopiy'
        and connection_row.status = 'CONNECTED' and connection_row.deleted_at is null
    ) then 'PIOPIY_NOT_CONNECTED'$anchor$, $anchor$      and local_now < settings_row.calling_window_end,$anchor$],
  array[$patch$    when settings_row.mode = 'AI_AGENT' and not exists (
      select 1 from public.connected_accounts connection_row
      where connection_row.organization_id = current_organization_id
        and connection_row.provider_key = 'voice_ai'
        and connection_row.status = 'CONNECTED' and connection_row.deleted_at is null
    ) then 'VOICE_AI_NOT_CONNECTED'
    when coalesce(settings_row.mode, 'KEYPAD_IVR') = 'KEYPAD_IVR' and not exists (
      select 1 from public.connected_accounts connection_row
      where connection_row.organization_id = current_organization_id
        and connection_row.provider_key = 'telecmi_piopiy'
        and connection_row.status = 'CONNECTED' and connection_row.deleted_at is null
    ) then 'PIOPIY_NOT_CONNECTED'$patch$, $patch$      and local_now < settings_row.calling_window_end
      and (settings_row.mode <> 'AI_AGENT'
        or (local_now >= time '09:00' and local_now < time '21:00')),$patch$]
);

select pg_temp.patch_function(
  'public.get_auto_call_admin_workspace()'::regprocedure,
  'voice_connections',
  array[$anchor$    'connections', coalesce(($anchor$],
  array[$patch$    'voice_connections', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', connection_row.id,
        'display_name', connection_row.display_name,
        'status', connection_row.status,
        'scope_mode', connection_row.scope_mode,
        'caller_id_label', connection_row.connection_config->>'caller_id_label',
        'last_error_code', connection_row.last_error_code,
        'updated_at', connection_row.updated_at
      ) order by connection_row.created_at)
      from public.connected_accounts connection_row
      where connection_row.organization_id = current_organization_id
        and connection_row.provider_key = 'voice_ai'
        and connection_row.deleted_at is null
    ), '[]'::jsonb),
    'connections', coalesce(($patch$]
);

-- -------------------------------------------------------------- grants

revoke all on function app_private.auto_call_connection_for_mode(uuid, uuid, text) from public, anon, authenticated;
grant execute on function app_private.auto_call_connection_for_mode(uuid, uuid, text) to service_role;

revoke all on function public.save_voice_ai_connection(uuid, uuid, text, public.branch_scope_mode, uuid[], text) from public, anon;
grant execute on function public.save_voice_ai_connection(uuid, uuid, text, public.branch_scope_mode, uuid[], text) to authenticated;

revoke all on function public.get_auto_ai_call_dispatch_context(uuid, uuid) from public, anon, authenticated;
grant execute on function public.get_auto_ai_call_dispatch_context(uuid, uuid) to service_role;

revoke all on function public.apply_voice_ai_call_event(uuid, text, text, text, integer, text) from public, anon, authenticated;
grant execute on function public.apply_voice_ai_call_event(uuid, text, text, text, integer, text) to service_role;

commit;
