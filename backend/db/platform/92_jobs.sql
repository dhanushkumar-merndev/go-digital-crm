-- Runs after baseline.sql. Safe to run again (every statement is idempotent).
--
-- The background job queue that replaces Trigger.dev. One table, claimed with
-- FOR UPDATE SKIP LOCKED so any number of crm-worker copies can run side by side
-- without two of them taking the same job.
--
--   jobs.enqueue(...)    add a job; an idempotency key returns the existing job instead
--   jobs.claim(...)      take ready jobs for one task, up to a limit, with a lease
--   jobs.complete(...)   record success
--   jobs.fail(...)       record a failure; retried with backoff until max_attempts
--
-- A worker that dies mid-job leaves its lease to expire; the next claim takes the
-- job again and counts it as an attempt. NOTIFY crm_jobs wakes idle workers at once.

create schema if not exists jobs;
revoke all on schema jobs from public;
grant usage on schema jobs to service_role;

create table if not exists jobs.jobs (
  id uuid primary key default gen_random_uuid(),
  task text not null check (task ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  payload jsonb not null default '{}'::jsonb,
  idempotency_key text check (idempotency_key is null or length(idempotency_key) <= 256),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  attempts integer not null default 0,
  max_attempts integer not null default 5 check (max_attempts between 1 and 50),
  run_after timestamptz not null default now(),
  -- A queued job not started by then is cancelled instead of run late (Trigger's ttl).
  expires_at timestamptz,
  locked_by text,
  locked_until timestamptz,
  last_error text,
  result jsonb,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);

-- Idempotency: one job per (task, key). Finished jobs are pruned after 30 days, which
-- is also Trigger.dev's default idempotency window.
create unique index if not exists jobs_task_idempotency_key
  on jobs.jobs (task, idempotency_key) where idempotency_key is not null;
create index if not exists jobs_ready
  on jobs.jobs (task, run_after) where status = 'queued';
create index if not exists jobs_lease
  on jobs.jobs (task, locked_until) where status = 'running';
create index if not exists jobs_finished
  on jobs.jobs (finished_at) where status in ('succeeded', 'failed', 'cancelled');

revoke all on jobs.jobs from public, anon, authenticated;
grant select on jobs.jobs to service_role;

create or replace function jobs.enqueue(
  target_task text,
  target_payload jsonb default '{}'::jsonb,
  target_idempotency_key text default null,
  target_run_after timestamptz default null,
  target_max_attempts integer default 5,
  target_ttl_seconds integer default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
  run_at timestamptz := coalesce(target_run_after, now());
begin
  insert into jobs.jobs (task, payload, idempotency_key, run_after, max_attempts, expires_at)
  values (
    target_task,
    coalesce(target_payload, '{}'::jsonb),
    nullif(target_idempotency_key, ''),
    run_at,
    coalesce(target_max_attempts, 5),
    case when target_ttl_seconds is null then null
         else run_at + make_interval(secs => target_ttl_seconds) end
  )
  on conflict (task, idempotency_key) where idempotency_key is not null do nothing
  returning id into new_id;

  if new_id is null then
    select id into new_id
    from jobs.jobs
    where task = target_task and idempotency_key = target_idempotency_key;
    return new_id;
  end if;

  perform pg_notify('crm_jobs', target_task);
  return new_id;
end;
$$;

create or replace function jobs.claim(
  target_task text,
  target_worker text,
  target_limit integer,
  target_lease_seconds integer
)
returns setof jobs.jobs
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Queued jobs whose start window passed are cancelled, not run late.
  update jobs.jobs
  set status = 'cancelled', finished_at = now(), last_error = 'EXPIRED_BEFORE_START'
  where task = target_task and status = 'queued' and expires_at is not null
    and expires_at < now();

  -- A lease that ran out on its last attempt ends the job: the worker died running it.
  update jobs.jobs
  set status = 'failed', finished_at = now(), locked_by = null, locked_until = null,
      last_error = coalesce(last_error, 'LEASE_EXPIRED')
  where task = target_task and status = 'running' and locked_until < now()
    and attempts >= max_attempts;

  return query
  with picked as (
    select id
    from jobs.jobs
    where task = target_task
      and (
        (status = 'queued' and run_after <= now())
        or (status = 'running' and locked_until < now())
      )
    order by run_after, created_at
    limit greatest(target_limit, 0)
    for update skip locked
  )
  update jobs.jobs j
  set status = 'running',
      attempts = j.attempts + 1,
      locked_by = target_worker,
      locked_until = now() + make_interval(secs => target_lease_seconds),
      started_at = now()
  from picked
  where j.id = picked.id
  returning j.*;
end;
$$;

create or replace function jobs.complete(
  target_job_id uuid,
  target_worker text,
  target_result jsonb default null
)
returns boolean
language sql
security definer
set search_path = ''
as $$
  with done as (
    update jobs.jobs
    set status = 'succeeded', result = target_result, finished_at = now(),
        locked_by = null, locked_until = null, last_error = null
    where id = target_job_id and status = 'running' and locked_by = target_worker
    returning 1
  )
  select exists (select 1 from done);
$$;

-- target_retry_seconds null means do not retry (a permanent error).
create or replace function jobs.fail(
  target_job_id uuid,
  target_worker text,
  target_error text,
  target_retry_seconds integer default null
)
returns text
language sql
security definer
set search_path = ''
as $$
  with done as (
    update jobs.jobs
    set status = case
          when target_retry_seconds is not null and attempts < max_attempts then 'queued'
          else 'failed' end,
        run_after = case
          when target_retry_seconds is not null and attempts < max_attempts
          then now() + make_interval(secs => target_retry_seconds)
          else run_after end,
        finished_at = case
          when target_retry_seconds is not null and attempts < max_attempts then null
          else now() end,
        locked_by = null,
        locked_until = null,
        last_error = left(target_error, 1000)
    where id = target_job_id and status = 'running' and locked_by = target_worker
    returning status
  )
  select status from done;
$$;

-- Long jobs extend their lease while they run.
create or replace function jobs.heartbeat(
  target_job_id uuid,
  target_worker text,
  target_lease_seconds integer
)
returns boolean
language sql
security definer
set search_path = ''
as $$
  with done as (
    update jobs.jobs
    set locked_until = now() + make_interval(secs => target_lease_seconds)
    where id = target_job_id and status = 'running' and locked_by = target_worker
    returning 1
  )
  select exists (select 1 from done);
$$;

create or replace function jobs.prune(target_older_than interval default interval '30 days')
returns integer
language sql
security definer
set search_path = ''
as $$
  with gone as (
    delete from jobs.jobs
    where status in ('succeeded', 'failed', 'cancelled')
      and finished_at < now() - target_older_than
    returning 1
  )
  select count(*)::integer from gone;
$$;

revoke all on function jobs.enqueue(text, jsonb, text, timestamptz, integer, integer) from public;
revoke all on function jobs.claim(text, text, integer, integer) from public;
revoke all on function jobs.complete(uuid, text, jsonb) from public;
revoke all on function jobs.fail(uuid, text, text, integer) from public;
revoke all on function jobs.heartbeat(uuid, text, integer) from public;
revoke all on function jobs.prune(interval) from public;
grant execute on function jobs.enqueue(text, jsonb, text, timestamptz, integer, integer) to service_role;
grant execute on function jobs.claim(text, text, integer, integer) to service_role;
grant execute on function jobs.complete(uuid, text, jsonb) to service_role;
grant execute on function jobs.fail(uuid, text, text, integer) to service_role;
grant execute on function jobs.heartbeat(uuid, text, integer) to service_role;
grant execute on function jobs.prune(interval) to service_role;
