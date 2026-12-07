-- Super Admin, phase 7: Integrations & Providers at provider level.
--
-- A provider here is an adapter (`connected_accounts.provider_key`): Meta, Brevo, the voice
-- server and so on. The Super Admin sees each one across every dealership, can stop new
-- dealership connections to it (existing ones keep working), reads its failed webhook
-- events and can put a failed event back in the queue. Platform credentials stay in server
-- configuration; nothing here reads or returns a secret.

create table if not exists public.platform_provider_settings (
  provider_key text primary key check (provider_key ~ '^[a-z0-9_]{2,60}$'),
  new_connections_enabled boolean not null default true,
  reason text,
  updated_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now()
);
alter table public.platform_provider_settings enable row level security;
revoke all on public.platform_provider_settings from public, anon, authenticated;

-- The one place every connection is created, whichever save_* path or crm-api handler made
-- it: a provider switched off refuses new rows. Updates and reconnects are not affected.
create or replace function app_private.guard_new_provider_connection()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.platform_provider_settings setting_row
    where setting_row.provider_key = new.provider_key and not setting_row.new_connections_enabled
  ) then
    raise exception using errcode = 'P0001', message = 'PROVIDER_NEW_CONNECTIONS_DISABLED';
  end if;
  return new;
end;
$$;
drop trigger if exists connected_accounts_provider_enabled on public.connected_accounts;
create trigger connected_accounts_provider_enabled
  before insert on public.connected_accounts
  for each row execute function app_private.guard_new_provider_connection();

create index if not exists provider_events_failed_received_idx
  on public.provider_events (received_at desc, id desc) where status = 'FAILED';

create or replace function public.get_platform_provider_page()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  rows jsonb;
begin
  perform app_private.require_platform_admin();
  with keys as (
    select provider_key from public.connected_accounts where deleted_at is null
    union
    select provider_key from public.platform_provider_settings
  ),
  connections as (
    select account_row.provider_key,
           count(*) as connections,
           count(distinct account_row.organization_id) as tenants,
           count(*) filter (where account_row.status in ('ERROR', 'DISCONNECTED')) as failing,
           max(account_row.updated_at) filter (where account_row.last_error_code is not null) as last_error_at,
           (array_agg(account_row.last_error_code order by account_row.updated_at desc)
              filter (where account_row.last_error_code is not null))[1] as last_error_code
    from public.connected_accounts account_row
    join public.organizations organization_row on organization_row.id = account_row.organization_id
    where account_row.deleted_at is null and organization_row.deleted_at is null
    group by account_row.provider_key
  ),
  events as (
    select account_row.provider_key,
           count(*) filter (where event_row.received_at >= date_trunc('day', now())) as events_today,
           count(*) filter (where event_row.status = 'FAILED'
                              and event_row.received_at >= date_trunc('day', now())) as failures_today,
           count(*) filter (where event_row.status = 'FAILED') as failures_30d
    from public.provider_events event_row
    join public.connected_accounts account_row on account_row.id = event_row.connected_account_id
    where event_row.received_at > now() - interval '30 days'
    group by account_row.provider_key
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'provider_key', keys.provider_key,
    'connections', coalesce(connections.connections, 0),
    'tenants', coalesce(connections.tenants, 0),
    'failing', coalesce(connections.failing, 0),
    'events_today', coalesce(events.events_today, 0),
    'failures_today', coalesce(events.failures_today, 0),
    'failures_30d', coalesce(events.failures_30d, 0),
    'last_error_code', connections.last_error_code,
    'last_error_at', connections.last_error_at,
    'new_connections_enabled', coalesce(setting_row.new_connections_enabled, true),
    'disabled_reason', setting_row.reason,
    'status', case
      when coalesce(connections.connections, 0) > 0
           and coalesce(connections.failing, 0) = connections.connections then 'FAILED'
      when coalesce(connections.failing, 0) > 0 or coalesce(events.failures_today, 0) > 0 then 'WARNING'
      when not coalesce(setting_row.new_connections_enabled, true) then 'DISABLED'
      else 'HEALTHY'
    end
  ) order by coalesce(connections.failing, 0) desc, coalesce(connections.connections, 0) desc,
             keys.provider_key), '[]'::jsonb)
  into rows
  from keys
  left join connections on connections.provider_key = keys.provider_key
  left join events on events.provider_key = keys.provider_key
  left join public.platform_provider_settings setting_row on setting_row.provider_key = keys.provider_key;

  return jsonb_build_object(
    'providers', rows,
    'kpis', jsonb_build_object(
      'providers', jsonb_array_length(rows),
      'healthy', (select count(*) from jsonb_array_elements(rows) item where item ->> 'status' = 'HEALTHY'),
      'warning', (select count(*) from jsonb_array_elements(rows) item where item ->> 'status' = 'WARNING'),
      'failed', (select count(*) from jsonb_array_elements(rows) item where item ->> 'status' = 'FAILED'),
      'disabled', (select count(*) from jsonb_array_elements(rows) item
                   where not (item ->> 'new_connections_enabled')::boolean),
      'failures_today', (select coalesce(sum((item ->> 'failures_today')::integer), 0)
                         from jsonb_array_elements(rows) item)
    ),
    'events_14d', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'name', to_char(day_row.day, 'DD Mon'),
        'value', coalesce(daily.processed, 0),
        'secondary', coalesce(daily.failed, 0)
      ) order by day_row.day), '[]'::jsonb)
      from generate_series(date_trunc('day', now()) - interval '13 days', date_trunc('day', now()),
                           interval '1 day') as day_row(day)
      left join (
        select date_trunc('day', received_at) as day,
               count(*) filter (where status <> 'FAILED') as processed,
               count(*) filter (where status = 'FAILED') as failed
        from public.provider_events
        where received_at >= date_trunc('day', now()) - interval '13 days'
        group by 1
      ) daily on daily.day = day_row.day
    )
  );
end;
$$;
revoke all on function public.get_platform_provider_page() from public, anon;
grant execute on function public.get_platform_provider_page() to authenticated;

-- Failed webhook events, newest first, keyset on (received_at, id). Payloads are never
-- returned, only the sanitized error code.
create or replace function public.get_platform_provider_errors(
  target_provider_key text default null,
  target_cursor_received_at timestamptz default null,
  target_cursor_id uuid default null,
  target_page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  page_size integer := least(greatest(coalesce(target_page_size, 25), 1), 100);
begin
  perform app_private.require_platform_admin();
  return jsonb_build_object('rows', coalesce((
    select jsonb_agg(row_data order by received_at desc, id desc)
    from (
      select event_row.received_at, event_row.id, jsonb_build_object(
        'id', event_row.id,
        'received_at', event_row.received_at,
        'processed_at', event_row.processed_at,
        'provider_key', account_row.provider_key,
        'connection_name', account_row.display_name,
        'organization_id', event_row.organization_id,
        'organization_name', organization_row.name,
        'event_type', event_row.event_type,
        'safe_error_code', event_row.safe_error_code,
        'attempt_count', event_row.attempt_count,
        'status', event_row.status
      ) as row_data
      from public.provider_events event_row
      join public.connected_accounts account_row on account_row.id = event_row.connected_account_id
      join public.organizations organization_row on organization_row.id = event_row.organization_id
      where event_row.status = 'FAILED'
        and (target_provider_key is null or account_row.provider_key = target_provider_key)
        and (target_cursor_received_at is null
             or (event_row.received_at, event_row.id) < (target_cursor_received_at, target_cursor_id))
      order by event_row.received_at desc, event_row.id desc
      limit page_size + 1
    ) page_rows
  ), '[]'::jsonb));
end;
$$;
revoke all on function public.get_platform_provider_errors(text, timestamptz, uuid, integer) from public, anon;
grant execute on function public.get_platform_provider_errors(text, timestamptz, uuid, integer) to authenticated;

-- Stop or allow new dealership connections to one provider.
create or replace function public.set_platform_provider_new_connections(
  target_provider_key text,
  target_enabled boolean,
  target_reason text,
  target_request_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  previous boolean;
  clean_reason text := nullif(btrim(coalesce(target_reason, '')), '');
begin
  perform app_private.require_platform_admin();
  if target_provider_key !~ '^[a-z0-9_]{2,60}$' or target_enabled is null
     or clean_reason is null or char_length(clean_reason) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'INVALID_PROVIDER_SETTING';
  end if;
  select new_connections_enabled into previous from public.platform_provider_settings
  where provider_key = target_provider_key for update;
  insert into public.platform_provider_settings (provider_key, new_connections_enabled, reason, updated_by, updated_at)
  values (target_provider_key, target_enabled, clean_reason, auth.uid(), now())
  on conflict (provider_key) do update
    set new_connections_enabled = excluded.new_connections_enabled, reason = excluded.reason,
        updated_by = excluded.updated_by, updated_at = now();
  insert into public.audit_logs (actor_id, action, resource_type, resource_id, request_id, metadata)
  values (auth.uid(),
          case when target_enabled then 'platform.provider_connections_enabled'
               else 'platform.provider_connections_disabled' end,
          'platform_provider', target_provider_key, target_request_id,
          jsonb_build_object('platform', true, 'reason', clean_reason,
                             'before', coalesce(previous, true), 'after', target_enabled));
  return jsonb_build_object('provider_key', target_provider_key, 'new_connections_enabled', target_enabled);
end;
$$;
revoke all on function public.set_platform_provider_new_connections(text, boolean, text, uuid) from public, anon;
grant execute on function public.set_platform_provider_new_connections(text, boolean, text, uuid) to authenticated;

-- Put one failed event back in the queue with a fresh attempt budget. The worker picks it
-- up on its next pass, exactly as a delayed retry; the dealership's audit trail records it.
create or replace function public.retry_platform_provider_event(
  target_event_id uuid,
  target_reason text,
  target_request_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  event_org uuid;
  clean_reason text := nullif(btrim(coalesce(target_reason, '')), '');
begin
  perform app_private.require_platform_admin();
  if clean_reason is null or char_length(clean_reason) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'REASON_REQUIRED';
  end if;
  update public.provider_events
  set status = 'RETRY', attempt_count = 0, next_attempt_at = now(), processed_at = null
  where id = target_event_id and status = 'FAILED'
  returning organization_id into event_org;
  if event_org is null then
    raise exception using errcode = 'PT409', message = 'PROVIDER_EVENT_NOT_FAILED';
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
                                 request_id, metadata)
  values (event_org, auth.uid(), 'platform.provider_event_retried', 'provider_event',
          target_event_id::text, target_request_id,
          jsonb_build_object('platform', true, 'reason', clean_reason));
  return jsonb_build_object('id', target_event_id, 'status', 'RETRY');
end;
$$;
revoke all on function public.retry_platform_provider_event(uuid, text, uuid) from public, anon;
grant execute on function public.retry_platform_provider_event(uuid, text, uuid) to authenticated;
