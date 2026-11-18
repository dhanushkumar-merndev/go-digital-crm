-- Calls on the built-in voice server, copied into the CRM's call history.
--
-- AI agent calls placed by the CRM's own dialer already report back (signed, to
-- provider-ai-agent-result and provider-voice-ai-event) and carry voice.calls.crm_call_id,
-- so they are left alone here. Everything else -- a staff member's click-to-call, a
-- customer calling the dealership number through the IVR, a voicemail, an AI agent
-- answering an incoming call -- is read from schema voice by crm-worker each minute and
-- becomes a public.calls row, so it shows on Calls, the lead, Customer 360 and
-- performance like any other call.
--
-- The voice server's code is not changed for this: it is the same database, so the CRM
-- reads what the voice server already wrote. A voice person's ID is their CRM profile ID
-- (voice.crm_link_session and voice.crm_sync_staff), and a voice tenant's ID is the CRM
-- organisation's ID.
--
-- The lead is linked when the customer's number matches one (latest enquiry first, a Lost
-- one only when nothing else matches), exactly as TeleCMI incoming calls were. Nothing is
-- created or merged: an unknown number gives a call with no lead, which the existing
-- "Create lead from call" action handles. A missed incoming call opens the same callback
-- follow-up a TeleCMI missed call did.

-- One CRM call per voice call. Voice calls have no CRM connection, so the provider unique
-- index (which needs connection_id) does not cover them; this one does.
create unique index if not exists calls_voice_server_call_idx
  on public.calls (organization_id, provider_call_id)
  where connection_id is null and provider_call_id like 'voice:%';

-- What was said on the call (voice.call_turns) becomes the call's transcript, so call
-- detail shows it like any other. One per call: written only when the call row is new.
alter table public.call_transcripts drop constraint if exists call_transcripts_source_check;
alter table public.call_transcripts add constraint call_transcripts_source_check
  check (source = any (array['AI'::text, 'TELECMI'::text, 'AI_AGENT'::text, 'VOICE_SERVER'::text]));

create or replace function public.sync_voice_server_calls(target_limit integer default 200)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  voice_call record;
  batch_limit integer := least(greatest(coalesce(target_limit, 200), 1), 500);
  customer_phone text;
  phone_digits text;
  lead_row public.leads%rowtype;
  owner_id uuid;
  owner_branch_id uuid;
  owner_team_id uuid;
  call_outcome text;
  new_call_id uuid;
  synced integer := 0;
  skipped integer := 0;
  callbacks integer := 0;
  transcripts integer := 0;
  turns jsonb;
begin
  -- Where the voice server has never started, its tables do not exist yet.
  if to_regclass('voice.calls') is null then
    return jsonb_build_object('synced', 0, 'skipped', 0, 'voice_server', false);
  end if;

  for voice_call in
    select v.*
    from voice.calls v
    join public.organizations org on org.id = v.tenant_id
    where v.ended_at is not null
      and v.ended_at > now() - interval '2 days'
      and v.status in ('completed', 'failed', 'no_answer', 'busy')
      and v.crm_call_id is null
      and not exists (
        select 1 from public.calls c
        where c.organization_id = v.tenant_id
          and c.connection_id is null
          and c.provider_call_id = 'voice:' || v.id::text
      )
    order by v.ended_at, v.id
    limit batch_limit
  loop
    lead_row := null;
    owner_id := null;
    owner_branch_id := null;
    owner_team_id := null;

    phone_digits := app_private.telecmi_mapping_phone(voice_call.to_number);
    customer_phone := case when phone_digits ~ '^[0-9]{8,15}$' then '+' || phone_digits end;
    if customer_phone is not null then
      select * into lead_row from public.leads
      where id = app_private.telecmi_inbound_lead_match(voice_call.tenant_id, customer_phone);
    end if;

    -- Who the call belongs to: the person on it, else the lead's owner, else someone in
    -- the voice team the call was queued for.
    select p.id into owner_id from public.profiles p
    where p.organization_id = voice_call.tenant_id and p.id = voice_call.user_id;
    if owner_id is null and lead_row.id is not null then
      select p.id into owner_id from public.profiles p
      where p.organization_id = voice_call.tenant_id and p.id = lead_row.assigned_user_id
        and p.active and p.deleted_at is null;
    end if;
    if owner_id is null and voice_call.team_id is not null then
      select p.id into owner_id
      from voice.team_members m
      join public.profiles p on p.id = m.user_id and p.organization_id = voice_call.tenant_id
      where m.team_id = voice_call.team_id and p.active and p.deleted_at is null
      order by p.id
      limit 1;
    end if;
    if owner_id is null then
      -- No one to file it under (an IVR call before any staff exist): tried again next
      -- minute, for two days.
      skipped := skipped + 1;
      continue;
    end if;

    if lead_row.id is not null then
      owner_branch_id := lead_row.branch_id;
      owner_team_id := lead_row.team_id;
    end if;
    if owner_branch_id is null then
      select team_row.branch_id, team_row.id into owner_branch_id, owner_team_id
      from public.team_members member_row
      join public.teams team_row
        on team_row.id = member_row.team_id and team_row.organization_id = member_row.organization_id
      where member_row.organization_id = voice_call.tenant_id
        and member_row.user_id = owner_id and member_row.active and team_row.active
      order by team_row.created_at, team_row.id
      limit 1;
    end if;
    if owner_branch_id is null then
      select coalesce(a.scope_branch_id, a.selected_branch_ids[1]) into owner_branch_id
      from public.user_role_assignments a
      where a.organization_id = voice_call.tenant_id and a.user_id = owner_id and a.active
      order by a.created_at
      limit 1;
    end if;
    if owner_branch_id is null then
      select id into owner_branch_id from public.branches
      where organization_id = voice_call.tenant_id and active and deleted_at is null
      order by created_at, id
      limit 1;
    end if;
    if owner_branch_id is null then
      skipped := skipped + 1;
      continue;
    end if;

    call_outcome := case voice_call.status
      when 'no_answer' then 'NO_ANSWER'
      when 'busy' then 'BUSY'
      when 'failed' then 'FAILED'
      -- An incoming call that only reached menus, a message or voicemail: nobody spoke
      -- with the customer, so it is a missed call to return.
      when 'completed' then case
        when voice_call.direction = 'inbound' and voice_call.handled_by = 'ivr' then 'MISSED'
        when voice_call.handled_by = 'staff' and voice_call.connected_at is null
          and voice_call.answered_at is null then 'NO_ANSWER'
        else 'CONNECTED' end
      else 'FAILED'
    end;

    insert into public.calls (
      organization_id, branch_id, team_id, lead_id, customer_id, assigned_user_id,
      provider_call_id, direction, call_source, call_mode, status, outcome,
      started_at, answered_at, ended_at, duration_seconds,
      caller_phone, normalized_caller_phone, notes, finalized_at, updated_at
    ) values (
      voice_call.tenant_id, owner_branch_id, owner_team_id, lead_row.id, lead_row.customer_id,
      owner_id, 'voice:' || voice_call.id::text,
      case when voice_call.direction = 'inbound' then 'INBOUND' else 'OUTBOUND' end,
      'PROVIDER',
      case when voice_call.handled_by = 'ai' then 'AI_AGENT' else 'HUMAN' end,
      'COMPLETED', call_outcome,
      coalesce(voice_call.started_at, voice_call.queued_at, voice_call.created_at),
      coalesce(voice_call.connected_at, voice_call.answered_at),
      greatest(voice_call.ended_at,
               coalesce(voice_call.started_at, voice_call.queued_at, voice_call.created_at)),
      greatest(coalesce(voice_call.duration_secs, 0), 0),
      left(voice_call.to_number, 32), customer_phone,
      nullif(left(btrim(coalesce(voice_call.review ->> 'summary', '')), 4000), ''),
      now(), now()
    )
    on conflict (organization_id, provider_call_id)
      where connection_id is null and provider_call_id like 'voice:%'
    do nothing
    returning id into new_call_id;

    if new_call_id is null then
      continue;
    end if;
    synced := synced + 1;

    insert into public.audit_logs (
      organization_id, branch_id, actor_id, action, resource_type, resource_id, metadata
    ) values (
      voice_call.tenant_id, owner_branch_id, null, 'call.voice_server_logged', 'call',
      new_call_id::text,
      jsonb_build_object(
        'voice_call_id', voice_call.id,
        'direction', voice_call.direction,
        'handled_by', voice_call.handled_by,
        'lead_linked', lead_row.id is not null
      )
    );

    -- The customer is `user`; the AI agent or the staff member is the dealership side.
    select coalesce(jsonb_agg(jsonb_build_object(
             'speaker', case when t.role = 'user' then 'CUSTOMER' else 'AGENT' end,
             'text', left(t.text, 4000)) order by t.seq), '[]'::jsonb)
      into turns
    from voice.call_turns t
    where t.call_id = voice_call.id and t.role in ('user', 'assistant', 'staff')
      and btrim(coalesce(t.text, '')) <> '';
    if jsonb_array_length(turns) > 0 then
      insert into public.call_transcripts (
        organization_id, call_id, transcript_text, language, provider_reference, status,
        speaker_turns, speaker_separation_method, source, updated_at
      ) values (
        voice_call.tenant_id, new_call_id,
        left((select string_agg(
          case when turn ->> 'speaker' = 'CUSTOMER' then 'Customer: ' else 'Dealership: ' end
            || (turn ->> 'text'), E'\n') from jsonb_array_elements(turns) turn), 100000),
        nullif(coalesce(voice_call.detected_language, voice_call.language), 'auto'),
        voice_call.id::text, 'COMPLETED', turns, 'PROVIDER_CHANNEL', 'VOICE_SERVER', now()
      );
      transcripts := transcripts + 1;
    end if;

    if voice_call.direction = 'inbound' and call_outcome in ('MISSED', 'NO_ANSWER') then
      if app_private.open_missed_call_callback(new_call_id) is not null then
        callbacks := callbacks + 1;
      end if;
    end if;
  end loop;

  return jsonb_build_object(
    'synced', synced, 'skipped', skipped, 'callbacks', callbacks,
    'transcripts', transcripts, 'voice_server', true
  );
end
$$;

revoke all on function public.sync_voice_server_calls(integer) from public, anon, authenticated;
grant execute on function public.sync_voice_server_calls(integer) to service_role;

-- The scan above reads the last two days of finished calls.
do $$
begin
  if to_regclass('voice.calls') is not null then
    create index if not exists crm_sync_calls_ended_idx
      on voice.calls (ended_at, id) where ended_at is not null;
  end if;
end
$$;
