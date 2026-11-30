-- Backups page for Super Admin.
--
-- Backups are WAL-G runs started by infra/scripts/backup.sh on the server (daily full backup,
-- weekly restore check, WAL shipped continuously). This records each run so Super Admin can
-- see history, status and size, and lets them ask for a backup now:
--   backup_runs        one row per full backup or restore check; written by backup.sh
--   restore_requests   an audited request to restore; carried out by an operator with
--                      restore.sh, because a one-click restore could overwrite live data
-- Super Admin reads and requests through RPCs; backup.sh calls the app_private functions as
-- the database owner. Neither table is readable directly from the API.

create table public.backup_runs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('FULL', 'VERIFY')),
  trigger text not null check (trigger in ('SCHEDULE', 'MANUAL')),
  status text not null default 'REQUESTED'
    check (status in ('REQUESTED', 'RUNNING', 'SUCCEEDED', 'FAILED')),
  requested_by uuid references public.profiles(id),
  requested_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  backup_name text,
  size_bytes bigint,
  error text,
  check (status <> 'SUCCEEDED' or finished_at is not null)
);
create index backup_runs_recent_idx on public.backup_runs (requested_at desc);
create unique index backup_runs_one_pending_idx on public.backup_runs (kind)
  where status in ('REQUESTED', 'RUNNING');
alter table public.backup_runs enable row level security;

create table public.restore_requests (
  id uuid primary key default gen_random_uuid(),
  requested_by uuid not null references public.profiles(id),
  reason text not null check (char_length(btrim(reason)) between 10 and 1000),
  restore_to timestamptz,
  status text not null default 'OPEN' check (status in ('OPEN', 'DONE', 'DECLINED')),
  resolved_by uuid references public.profiles(id),
  resolved_at timestamptz,
  resolution_note text,
  created_at timestamptz not null default now()
);
create index restore_requests_recent_idx on public.restore_requests (created_at desc);
alter table public.restore_requests enable row level security;

revoke all on public.backup_runs, public.restore_requests from public, anon, authenticated;

-- backup.sh: record the start of a scheduled run, or claim the oldest manual request.
create function app_private.backup_run_start(target_kind text, target_trigger text)
returns uuid
language plpgsql security definer set search_path to ''
as $$
declare run_id uuid;
begin
  if target_trigger = 'MANUAL' then
    update public.backup_runs set status = 'RUNNING', started_at = now()
    where id = (select id from public.backup_runs
                where status = 'REQUESTED' and kind = target_kind
                order by requested_at limit 1 for update skip locked)
    returning id into run_id;
    return run_id;
  end if;
  -- A scheduled run replaces a manual one still waiting for the same kind.
  update public.backup_runs set status = 'RUNNING', started_at = now(), trigger = 'SCHEDULE'
  where kind = target_kind and status = 'REQUESTED'
  returning id into run_id;
  if run_id is null then
    insert into public.backup_runs (kind, trigger, status, started_at)
    values (target_kind, 'SCHEDULE', 'RUNNING', now())
    returning id into run_id;
  end if;
  return run_id;
end;
$$;

-- backup.sh: record the end. target_backup_list is `wal-g backup-list --json --detail`;
-- the newest entry gives the backup name and compressed size.
create function app_private.backup_run_finish(
  target_run_id uuid, target_ok boolean, target_backup_list jsonb default null,
  target_error text default null
)
returns void
language plpgsql security definer set search_path to ''
as $$
declare newest jsonb;
begin
  select item into newest
  from jsonb_array_elements(coalesce(target_backup_list, '[]'::jsonb)) item
  order by item ->> 'time' desc nulls last limit 1;
  update public.backup_runs set
    status = case when target_ok then 'SUCCEEDED' else 'FAILED' end,
    finished_at = now(),
    backup_name = newest ->> 'backup_name',
    size_bytes = nullif(newest ->> 'compressed_size', '')::bigint,
    error = left(target_error, 500)
  where id = target_run_id;
end;
$$;

-- backup.sh: open restore requests, for the operator alert.
create function app_private.open_restore_request_count()
returns integer
language sql stable security definer set search_path to ''
as $$ select count(*)::integer from public.restore_requests where status = 'OPEN' $$;

create function public.get_backup_overview()
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
begin
  if not app_private.is_platform_admin() then
    raise exception using errcode = '42501', message = 'PLATFORM_ADMIN_REQUIRED';
  end if;
  return jsonb_build_object(
    'last_success', (select max(finished_at) from public.backup_runs
                     where kind = 'FULL' and status = 'SUCCEEDED'),
    'last_verify', (select jsonb_build_object('at', finished_at, 'ok', status = 'SUCCEEDED')
                    from public.backup_runs where kind = 'VERIFY' and finished_at is not null
                    order by finished_at desc limit 1),
    'failed_30d', (select count(*) from public.backup_runs
                   where status = 'FAILED' and requested_at > now() - interval '30 days'),
    'pending', exists (select 1 from public.backup_runs
                       where kind = 'FULL' and status in ('REQUESTED', 'RUNNING')),
    'runs', coalesce((select jsonb_agg(row_data order by requested_at desc) from (
      select r.requested_at, jsonb_build_object(
        'id', r.id, 'kind', r.kind, 'trigger', r.trigger, 'status', r.status,
        'requested_by_name', p.full_name, 'requested_at', r.requested_at,
        'started_at', r.started_at, 'finished_at', r.finished_at,
        'backup_name', r.backup_name, 'size_bytes', r.size_bytes, 'error', r.error) row_data
      from public.backup_runs r left join public.profiles p on p.id = r.requested_by
      order by r.requested_at desc limit 50) runs), '[]'::jsonb),
    'restore_requests', coalesce((select jsonb_agg(row_data order by created_at desc) from (
      select q.created_at, jsonb_build_object(
        'id', q.id, 'requested_by_name', p.full_name, 'reason', q.reason,
        'restore_to', q.restore_to, 'status', q.status, 'created_at', q.created_at,
        'resolved_at', q.resolved_at, 'resolution_note', q.resolution_note) row_data
      from public.restore_requests q join public.profiles p on p.id = q.requested_by
      order by q.created_at desc limit 20) requests), '[]'::jsonb)
  );
end;
$$;

create function public.request_backup_run()
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare run_id uuid;
begin
  if not app_private.is_platform_admin() then
    raise exception using errcode = '42501', message = 'PLATFORM_ADMIN_REQUIRED';
  end if;
  insert into public.backup_runs (kind, trigger, requested_by)
  values ('FULL', 'MANUAL', auth.uid())
  on conflict (kind) where status in ('REQUESTED', 'RUNNING') do nothing
  returning id into run_id;
  if run_id is null then
    raise exception using errcode = 'PT409', message = 'BACKUP_ALREADY_PENDING';
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    metadata)
  values (null, auth.uid(), 'platform.backup_requested', 'backup_run', run_id::text, '{}'::jsonb);
  return jsonb_build_object('id', run_id, 'status', 'REQUESTED');
end;
$$;

create function public.request_database_restore(target_reason text, target_restore_to timestamptz default null)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare request_id uuid;
begin
  if not app_private.is_platform_admin() then
    raise exception using errcode = '42501', message = 'PLATFORM_ADMIN_REQUIRED';
  end if;
  if char_length(btrim(coalesce(target_reason, ''))) not between 10 and 1000 then
    raise exception using errcode = '22023', message = 'RESTORE_REASON_REQUIRED';
  end if;
  if target_restore_to is not null and target_restore_to > now() then
    raise exception using errcode = '22023', message = 'RESTORE_TIME_IN_FUTURE';
  end if;
  insert into public.restore_requests (requested_by, reason, restore_to)
  values (auth.uid(), btrim(target_reason), target_restore_to)
  returning id into request_id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    metadata)
  values (null, auth.uid(), 'platform.restore_requested', 'restore_request', request_id::text,
    jsonb_build_object('restore_to', target_restore_to));
  return jsonb_build_object('id', request_id, 'status', 'OPEN');
end;
$$;

create function public.resolve_restore_request(target_request_id uuid, target_status text,
  target_note text)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
begin
  if not app_private.is_platform_admin() then
    raise exception using errcode = '42501', message = 'PLATFORM_ADMIN_REQUIRED';
  end if;
  if target_status not in ('DONE', 'DECLINED')
    or char_length(btrim(coalesce(target_note, ''))) not between 3 and 1000 then
    raise exception using errcode = '22023', message = 'INVALID_RESTORE_RESOLUTION';
  end if;
  update public.restore_requests set status = target_status, resolved_by = auth.uid(),
    resolved_at = now(), resolution_note = btrim(target_note)
  where id = target_request_id and status = 'OPEN';
  if not found then
    raise exception using errcode = 'PT409', message = 'RESTORE_REQUEST_NOT_OPEN';
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    metadata)
  values (null, auth.uid(), 'platform.restore_request_resolved', 'restore_request',
    target_request_id::text, jsonb_build_object('status', target_status));
  return jsonb_build_object('id', target_request_id, 'status', target_status);
end;
$$;

revoke all on function app_private.backup_run_start(text, text),
  app_private.backup_run_finish(uuid, boolean, jsonb, text),
  app_private.open_restore_request_count() from public, anon, authenticated;
revoke all on function public.get_backup_overview(), public.request_backup_run(),
  public.request_database_restore(text, timestamptz),
  public.resolve_restore_request(uuid, text, text) from public, anon;
grant execute on function public.get_backup_overview(), public.request_backup_run(),
  public.request_database_restore(text, timestamptz),
  public.resolve_restore_request(uuid, text, text) to authenticated, service_role;
