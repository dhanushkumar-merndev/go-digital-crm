-- Sign-in protection that holds when the server is on the internet.
--
-- 1. Failed sign-ins are counted per account (the email as typed, hashed), across every
--    address. Five failures in 15 minutes lock that email for 15 minutes; a second lock
--    within a day lasts an hour, a third 24 hours. An unknown email locks exactly like a
--    real one, so the reply never reveals which emails have accounts.
-- 2. MFA: a wrong code counts against the challenge (five and it is gone) and against the
--    user (ten in an hour lock MFA for 30 minutes). A code that worked once is refused
--    if sent again inside its 30-second window.
-- 3. Failures and locks on real accounts are written to audit_logs
--    (security.login_failed, security.login_locked, security.mfa_failed,
--    security.mfa_locked), so the Security pages have real numbers.
-- 4. public.unlock_user_login lets an administrator with user.manage clear a lock.

-- 1 -----------------------------------------------------------------------------------
create table if not exists auth.login_failures (
  id bigint generated always as identity primary key,
  -- sha256 hex of the lower-cased email for kind 'password'; the user id for 'mfa'.
  subject text not null,
  kind text not null check (kind in ('password', 'mfa')),
  ip inet,
  created_at timestamptz not null default now()
);
create index if not exists login_failures_subject_idx
  on auth.login_failures (subject, kind, created_at desc);
create index if not exists login_failures_created_idx on auth.login_failures (created_at);

create table if not exists auth.login_lockouts (
  subject text not null,
  kind text not null check (kind in ('password', 'mfa')),
  level integer not null default 1,
  locked_until timestamptz not null,
  updated_at timestamptz not null default now(),
  primary key (subject, kind)
);

alter table auth.login_failures owner to supabase_auth_admin;
alter table auth.login_lockouts owner to supabase_auth_admin;
revoke all on auth.login_failures, auth.login_lockouts from public, anon, authenticated;

-- 2 -----------------------------------------------------------------------------------
alter table auth.mfa_challenges add column if not exists failed_attempts integer not null default 0;
alter table auth.mfa_factors add column if not exists last_used_step bigint;

-- Seconds left on a lock, or 0.
create or replace function auth.login_lock_seconds(target_subject text, target_kind text)
returns integer
language sql
stable
security definer
set search_path to ''
as $function$
  select coalesce(max(ceil(extract(epoch from lockout_row.locked_until - now()))::integer), 0)
  from auth.login_lockouts lockout_row
  where lockout_row.subject = target_subject
    and lockout_row.kind = target_kind
    and lockout_row.locked_until > now();
$function$;

-- Records one failure and locks the subject when the window fills. Serialised per subject,
-- so parallel guesses cannot all slip under the count.
create or replace function auth.record_login_failure(
  target_subject text,
  target_kind text,
  target_ip inet,
  max_failures integer,
  window_seconds integer
)
returns table (lock_seconds integer, newly_locked boolean)
language plpgsql
security definer
set search_path to ''
as $function$
declare
  lockout_row auth.login_lockouts%rowtype;
  had_lock boolean;
  recent integer;
  next_level integer;
  lock_for interval;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(target_kind || ':' || target_subject, 0)
  );
  select * into lockout_row
  from auth.login_lockouts
  where subject = target_subject and kind = target_kind;
  had_lock := found;
  if had_lock and lockout_row.locked_until > now() then
    return query select ceil(extract(epoch from lockout_row.locked_until - now()))::integer, false;
    return;
  end if;

  insert into auth.login_failures (subject, kind, ip) values (target_subject, target_kind, target_ip);
  -- A little cleanup on every failure keeps the table to about 30 days without a job.
  delete from auth.login_failures
  where id in (
    select old_row.id from auth.login_failures old_row
    where old_row.created_at < now() - interval '30 days'
    order by old_row.created_at
    limit 100
  );

  select count(*) into recent
  from auth.login_failures failure_row
  where failure_row.subject = target_subject
    and failure_row.kind = target_kind
    and failure_row.created_at > greatest(
      now() - make_interval(secs => window_seconds),
      case when had_lock then lockout_row.locked_until else '-infinity'::timestamptz end
    );
  if recent < max_failures then
    return query select 0, false;
    return;
  end if;

  next_level := case
    when had_lock and lockout_row.locked_until > now() - interval '24 hours'
      then least(lockout_row.level + 1, 3)
    else 1
  end;
  lock_for := case
    when target_kind = 'mfa' then interval '30 minutes'
    when next_level = 1 then interval '15 minutes'
    when next_level = 2 then interval '1 hour'
    else interval '24 hours'
  end;
  insert into auth.login_lockouts as existing (subject, kind, level, locked_until, updated_at)
  values (target_subject, target_kind, next_level, now() + lock_for, now())
  on conflict (subject, kind) do update
    set level = excluded.level, locked_until = excluded.locked_until, updated_at = now();
  return query select ceil(extract(epoch from lock_for))::integer, true;
end;
$function$;

-- A successful sign-in clears the failure count (a lock that already passed keeps its
-- level, so a repeat offender still escalates within the day).
create or replace function auth.clear_login_failures(target_subject text, target_kind text)
returns void
language sql
security definer
set search_path to ''
as $function$
  delete from auth.login_failures where subject = target_subject and kind = target_kind;
$function$;

-- 3 -----------------------------------------------------------------------------------
create or replace function auth.audit_login_event(
  target_user_id uuid,
  target_action text,
  target_ip text,
  target_metadata jsonb
)
returns void
language plpgsql
security definer
set search_path to ''
as $function$
declare
  profile_row record;
begin
  if target_action not in (
    'security.login_failed', 'security.login_locked', 'security.mfa_failed', 'security.mfa_locked'
  ) then
    raise exception using errcode = '22023', message = 'UNKNOWN_SECURITY_EVENT';
  end if;
  select id, organization_id into profile_row from public.profiles where id = target_user_id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata, ip_hash)
  values (
    profile_row.organization_id,
    profile_row.id,
    target_action,
    'auth_user',
    target_user_id,
    coalesce(target_metadata, '{}'::jsonb),
    case when target_ip is null or target_ip = '' then null
      else encode(pg_catalog.sha256(convert_to(target_ip, 'UTF8')), 'hex') end
  );
end;
$function$;

revoke all on function auth.login_lock_seconds(text, text) from public;
revoke all on function auth.record_login_failure(text, text, inet, integer, integer) from public;
revoke all on function auth.clear_login_failures(text, text) from public;
revoke all on function auth.audit_login_event(uuid, text, text, jsonb) from public;
grant execute on function auth.login_lock_seconds(text, text) to supabase_auth_admin;
grant execute on function auth.record_login_failure(text, text, inet, integer, integer) to supabase_auth_admin;
grant execute on function auth.clear_login_failures(text, text) to supabase_auth_admin;
grant execute on function auth.audit_login_event(uuid, text, text, jsonb) to supabase_auth_admin;

-- 4 -----------------------------------------------------------------------------------
create or replace function public.unlock_user_login(target_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  target_org uuid;
  target_email text;
  cleared integer;
begin
  select profile_row.organization_id, lower(user_row.email)
    into target_org, target_email
  from auth.users user_row
  left join public.profiles profile_row on profile_row.id = user_row.id
  where user_row.id = target_user_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'USER_NOT_FOUND';
  end if;
  if not app_private.has_permission(target_org, 'user.manage') then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  with gone as (
    delete from auth.login_lockouts
    where (kind = 'password' and subject = encode(pg_catalog.sha256(convert_to(coalesce(target_email, ''), 'UTF8')), 'hex'))
       or (kind = 'mfa' and subject = target_user_id::text)
    returning 1
  )
  select count(*) into cleared from gone;
  delete from auth.login_failures
  where (kind = 'password' and subject = encode(pg_catalog.sha256(convert_to(coalesce(target_email, ''), 'UTF8')), 'hex'))
     or (kind = 'mfa' and subject = target_user_id::text);
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (target_org, auth.uid(), 'security.login_unlocked', 'auth_user', target_user_id,
    jsonb_build_object('locks_cleared', cleared));
  return jsonb_build_object('unlocked', cleared > 0, 'locks_cleared', cleared);
end;
$function$;

revoke all on function public.unlock_user_login(uuid) from public, anon;
grant execute on function public.unlock_user_login(uuid) to authenticated;
