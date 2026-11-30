-- Browser push (Firebase Cloud Messaging) for every notification-centre alert.
--
-- A browser registers its FCM token with register_push_device. crm-worker claims new
-- notifications each minute (claim_push_notifications), sends one push per device of the
-- user, and revokes tokens FCM reports as unregistered. A user can mute any notification
-- type; muted types stay in the notification centre and are only left out of push.

create table public.push_devices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid references public.organizations (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  token text not null unique
    check (char_length(token) between 20 and 4096 and token ~ '^[A-Za-z0-9:_-]+$'),
  user_agent text check (user_agent is null or char_length(user_agent) <= 300),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_reason text check (revoked_reason is null or revoked_reason ~ '^[A-Z_]{3,40}$')
);
create index push_devices_user_active_idx
  on public.push_devices (user_id, last_seen_at desc) where revoked_at is null;
create index push_devices_organization_idx on public.push_devices (organization_id);
alter table public.push_devices enable row level security;
revoke all on public.push_devices from public, anon, authenticated;
grant all on public.push_devices to service_role;

create table public.notification_mutes (
  user_id uuid not null references auth.users (id) on delete cascade,
  event_type text not null check (event_type ~ '^[A-Za-z0-9_.]{2,80}$'),
  created_at timestamptz not null default now(),
  primary key (user_id, event_type)
);
alter table public.notification_mutes enable row level security;
revoke all on public.notification_mutes from public, anon, authenticated;
grant all on public.notification_mutes to service_role;

insert into app_private.retention_table_allowlist (table_name, disposition, delete_order)
values ('push_devices', 'DELETE', 819)
on conflict do nothing;

-- Existing alerts are history, not news: only rows created from now on are pushed.
alter table public.notifications add column push_attempted_at timestamptz;
update public.notifications set push_attempted_at = created_at where push_attempted_at is null;
create index notifications_push_pending_idx
  on public.notifications (created_at) where push_attempted_at is null;

-- Registers (or re-registers) this browser for the signed-in user. A token moves to the
-- new user when someone else signs in on the same browser. At most 10 active devices per
-- user; the least recently seen is dropped.
create or replace function public.register_push_device(
  target_token text,
  target_user_agent text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  device_id uuid;
begin
  if uid is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if target_token is null or char_length(target_token) not between 20 and 4096
    or target_token !~ '^[A-Za-z0-9:_-]+$' then
    raise exception using errcode = '22023', message = 'INVALID_PUSH_TOKEN';
  end if;
  insert into public.push_devices as device (organization_id, user_id, token, user_agent)
  values (app_private.current_tenant_organization(), uid, target_token,
    left(nullif(btrim(target_user_agent), ''), 300))
  on conflict (token) do update
  set user_id = excluded.user_id,
    organization_id = excluded.organization_id,
    user_agent = excluded.user_agent,
    last_seen_at = now(),
    revoked_at = null,
    revoked_reason = null
  returning device.id into device_id;

  update public.push_devices
  set revoked_at = now(), revoked_reason = 'DEVICE_LIMIT'
  where id in (
    select id from public.push_devices
    where user_id = uid and revoked_at is null
    order by last_seen_at desc
    offset 10
  );
  return jsonb_build_object('id', device_id);
end;
$$;
revoke all on function public.register_push_device(text, text) from public, anon;
grant execute on function public.register_push_device(text, text) to authenticated;

-- Turns push off for this browser (the token itself is the proof of the device).
create or replace function public.unregister_push_device(target_token text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  update public.push_devices
  set revoked_at = now(), revoked_reason = 'USER_TURNED_OFF'
  where token = target_token and user_id = auth.uid() and revoked_at is null;
end;
$$;
revoke all on function public.unregister_push_device(text) from public, anon;
grant execute on function public.unregister_push_device(text) to authenticated;

-- The caller's muted types, the types they have received lately and their device count.
create or replace function public.get_notification_preferences()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  return jsonb_build_object(
    'muted', coalesce((
      select jsonb_agg(event_type order by event_type)
      from public.notification_mutes where user_id = uid
    ), '[]'::jsonb),
    'received', coalesce((
      select jsonb_agg(event_type order by event_type)
      from (
        select distinct notification_row.event_type
        from public.notifications notification_row
        where notification_row.user_id = uid
          and notification_row.created_at > now() - interval '90 days'
        limit 60
      ) recent
    ), '[]'::jsonb),
    'devices', (
      select count(*) from public.push_devices
      where user_id = uid and revoked_at is null
    )
  );
end;
$$;
revoke all on function public.get_notification_preferences() from public, anon;
grant execute on function public.get_notification_preferences() to authenticated;

create or replace function public.set_notification_mute(
  target_event_type text,
  target_muted boolean
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if target_event_type is null or target_event_type !~ '^[A-Za-z0-9_.]{2,80}$'
    or target_muted is null then
    raise exception using errcode = '22023', message = 'INVALID_NOTIFICATION_TYPE';
  end if;
  if target_muted then
    if (select count(*) from public.notification_mutes where user_id = auth.uid()) >= 100 then
      raise exception using errcode = '22023', message = 'TOO_MANY_NOTIFICATION_MUTES';
    end if;
    insert into public.notification_mutes (user_id, event_type)
    values (auth.uid(), target_event_type)
    on conflict do nothing;
  else
    delete from public.notification_mutes
    where user_id = auth.uid() and event_type = target_event_type;
  end if;
end;
$$;
revoke all on function public.set_notification_mute(text, boolean) from public, anon;
grant execute on function public.set_notification_mute(text, boolean) to authenticated;

-- New alerts to push: created in the last 15 minutes, not muted, for an active user with
-- at least one registered browser. Every claimed row is stamped first, so a crash never
-- pushes twice; alerts that missed the window are stamped and dropped.
create or replace function public.claim_push_notifications(target_batch_size integer default 200)
returns table (
  id uuid, user_id uuid, event_type text, title text, body text,
  resource_type text, resource_id uuid, tokens text[]
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if target_batch_size not between 1 and 500 then
    raise exception using errcode = '22023', message = 'INVALID_PUSH_CLAIM';
  end if;
  update public.notifications stale
  set push_attempted_at = now()
  where stale.id in (
    select old_row.id from public.notifications old_row
    where old_row.push_attempted_at is null
      and old_row.created_at <= now() - interval '15 minutes'
    limit 2000
  );
  return query
  with due as (
    select notification_row.id from public.notifications notification_row
    where notification_row.push_attempted_at is null
      and notification_row.created_at > now() - interval '15 minutes'
    order by notification_row.created_at
    for update skip locked
    limit target_batch_size
  ), stamped as (
    update public.notifications notification_row
    set push_attempted_at = now()
    from due where notification_row.id = due.id
    returning notification_row.*
  )
  select stamped.id, stamped.user_id, stamped.event_type, stamped.title, stamped.body,
    stamped.resource_type, stamped.resource_id, devices.tokens
  from stamped
  join lateral (
    select array_agg(device.token order by device.last_seen_at desc) as tokens
    from public.push_devices device
    where device.user_id = stamped.user_id and device.revoked_at is null
  ) devices on devices.tokens is not null
  where not exists (
      select 1 from public.notification_mutes mute
      where mute.user_id = stamped.user_id and mute.event_type = stamped.event_type
    )
    and exists (
      select 1 from public.profiles profile_row
      where profile_row.id = stamped.user_id
        and profile_row.active and profile_row.deleted_at is null
    );
end;
$$;
revoke all on function public.claim_push_notifications(integer) from public, anon, authenticated;
grant execute on function public.claim_push_notifications(integer) to service_role;

-- Tokens FCM reported as unregistered.
create or replace function public.revoke_push_tokens(target_tokens text[], target_reason text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  changed integer;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if coalesce(cardinality(target_tokens), 0) > 500 or target_reason !~ '^[A-Z_]{3,40}$' then
    raise exception using errcode = '22023', message = 'INVALID_PUSH_REVOKE';
  end if;
  update public.push_devices
  set revoked_at = now(), revoked_reason = target_reason
  where token = any(target_tokens) and revoked_at is null;
  get diagnostics changed = row_count;
  return changed;
end;
$$;
revoke all on function public.revoke_push_tokens(text[], text) from public, anon, authenticated;
grant execute on function public.revoke_push_tokens(text[], text) to service_role;
