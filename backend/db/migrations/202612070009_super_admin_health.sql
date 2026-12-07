-- Super Admin, phase 7: the database half of Platform Health. Live request and service
-- metrics come from Prometheus through crm-api's `platform-health` function; this returns
-- what only Postgres knows: the job queue, connections, size, stored files and backups.

create or replace function public.get_platform_health_signals()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform app_private.require_platform_admin();
  return jsonb_build_object(
    'generated_at', now(),
    'jobs', (
      select jsonb_build_object(
        'ready', count(*) filter (where status = 'queued' and run_after <= now()),
        'scheduled', count(*) filter (where status = 'queued' and run_after > now()),
        'running', count(*) filter (where status = 'running'),
        'succeeded_24h', count(*) filter (where status = 'succeeded' and finished_at > now() - interval '24 hours'),
        'failed_24h', count(*) filter (where status = 'failed' and finished_at > now() - interval '24 hours'),
        'oldest_ready_seconds', coalesce(extract(epoch from now() - min(run_after)
          filter (where status = 'queued' and run_after <= now()))::bigint, 0)
      )
      from jobs.jobs
      where status in ('queued', 'running') or finished_at > now() - interval '24 hours'
    ),
    'failing_tasks', coalesce((
      select jsonb_agg(jsonb_build_object('task', task, 'failures', failures, 'last_error', last_error,
                                          'last_failed_at', last_failed_at) order by failures desc)
      from (
        select task, count(*) as failures,
               (array_agg(left(last_error, 200) order by finished_at desc))[1] as last_error,
               max(finished_at) as last_failed_at
        from jobs.jobs
        where status = 'failed' and finished_at > now() - interval '24 hours'
        group by task order by count(*) desc limit 8
      ) failing
    ), '[]'::jsonb),
    'database', jsonb_build_object(
      'connections', (select count(*) from pg_catalog.pg_stat_activity where backend_type = 'client backend'),
      'max_connections', current_setting('max_connections')::integer,
      'size_bytes', pg_catalog.pg_database_size(current_database()),
      'longest_query_seconds', coalesce((
        select extract(epoch from max(now() - query_start))::bigint
        from pg_catalog.pg_stat_activity
        where state = 'active' and backend_type = 'client backend' and pid <> pg_catalog.pg_backend_pid()
      ), 0)
    ),
    'storage', (
      select jsonb_build_object('files', count(*), 'bytes', coalesce(sum(size_bytes), 0))
      from public.object_files where deleted_at is null
    ),
    'backup', (
      select jsonb_build_object(
        'last_status', (select status from public.backup_runs order by requested_at desc limit 1),
        'last_finished_at', (select finished_at from public.backup_runs order by requested_at desc limit 1),
        'last_success_at', (select max(finished_at) from public.backup_runs where status = 'SUCCEEDED')
      )
    ),
    'integrations', jsonb_build_object(
      'connections', (select count(*) from public.connected_accounts where deleted_at is null),
      'failing', (select count(*) from public.connected_accounts
                  where deleted_at is null and status in ('ERROR', 'DISCONNECTED')),
      'sync_failures_24h', (select count(*) from public.sync_runs
                            where started_at > now() - interval '24 hours' and upper(status) in ('FAILED', 'ERROR')),
      'errors_24h', (select count(*) from public.error_logs where created_at > now() - interval '24 hours')
    )
  );
end;
$$;
revoke all on function public.get_platform_health_signals() from public, anon;
grant execute on function public.get_platform_health_signals() to authenticated;
