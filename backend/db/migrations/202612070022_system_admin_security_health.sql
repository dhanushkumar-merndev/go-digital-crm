-- System Administrator (AGENTS.md §54.8): dealership-wide security, background-work health and
-- backup status.
--
-- * get_tenant_security_overview: MFA compliance, locked accounts, failed sign-ins and suspicious
--   accounts for the users the caller may administer (user.manage + MFA, scoped through
--   can_administer_tenant_user), with a filterable list of accounts that need attention.
-- * get_tenant_system_health_extras: background work this dealership caused (provider events,
--   syncs, automation runs, report exports), error logs, storage and the last backup.
-- * get_tenant_backup_status: platform backups cover every dealership, so a tenant admin sees
--   their status and timing only (no file names or error text).
--
-- A failed sign-in is keyed by sha256(lower(email)) for passwords and by the user id for MFA
-- (backend/crates/auth/src/service.rs), the same rule unlock_user_login uses.

create or replace function app_private.caller_tenant_admin_org(target_permissions text[])
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  caller_org uuid;
begin
  select profile_row.organization_id into caller_org
  from public.profiles profile_row
  where profile_row.id = auth.uid() and profile_row.active and profile_row.deleted_at is null;
  if caller_org is null then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  if not app_private.mfa_policy_satisfied(caller_org) then
    raise exception using errcode = '42501', message = 'MFA_REQUIRED';
  end if;
  if not exists (
    select 1 from unnest(target_permissions) permission_key
    where app_private.has_permission(caller_org, permission_key)
  ) then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  return caller_org;
end;
$$;
revoke all on function app_private.caller_tenant_admin_org(text[]) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------
-- Security
-- ---------------------------------------------------------------------------------------
create or replace function public.get_tenant_security_overview(
  target_filter text default 'ATTENTION',
  target_search text default null,
  page_number integer default 1,
  page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  caller_org uuid := app_private.caller_tenant_admin_org(array['user.manage']);
  search_value text := nullif(btrim(coalesce(target_search, '')), '');
  result jsonb;
begin
  if target_filter not in ('ATTENTION', 'LOCKED', 'MFA_MISSING', 'FAILED', 'ALL') then
    raise exception using errcode = '22023', message = 'INVALID_SECURITY_FILTER';
  end if;
  if page_number < 1 or page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_PAGE';
  end if;

  with scoped as (
    select profile_row.id, profile_row.full_name, user_row.email, profile_row.active,
      user_row.last_sign_in_at,
      encode(pg_catalog.sha256(convert_to(lower(coalesce(user_row.email, '')), 'UTF8')), 'hex')
        as password_subject,
      (
        select role_row.name
        from public.user_role_assignments assignment_row
        join public.roles role_row on role_row.id = assignment_row.role_id
        where assignment_row.user_id = profile_row.id and assignment_row.active
          and assignment_row.organization_id = caller_org
        order by role_row.authority_level desc nulls last, role_row.name
        limit 1
      ) as role_name,
      exists (
        select 1
        from public.user_role_assignments assignment_row
        join public.roles role_row on role_row.id = assignment_row.role_id
        where assignment_row.user_id = profile_row.id and assignment_row.active
          and assignment_row.organization_id = caller_org
          and role_row.role_key in ('business_owner', 'client_admin', 'system_administrator')
      ) as admin_account,
      profile_row.mfa_required or exists (
        select 1
        from public.user_role_assignments assignment_row
        join public.roles role_row on role_row.id = assignment_row.role_id
        where assignment_row.user_id = profile_row.id and assignment_row.active
          and assignment_row.organization_id = caller_org
          and (role_row.mfa_required
               or role_row.role_key in ('business_owner', 'client_admin', 'system_administrator',
                                        'gm_sales'))
      ) as mfa_required,
      app_private.tenant_user_mfa_enrolled(profile_row.id) as mfa_enrolled,
      app_private.tenant_user_locked(profile_row.id) as locked
    from public.profiles profile_row
    join auth.users user_row on user_row.id = profile_row.id
    where profile_row.organization_id = caller_org
      and profile_row.deleted_at is null
      and (profile_row.id = auth.uid()
           or app_private.can_administer_tenant_user(auth.uid(), profile_row.id, 'USER_ADMIN'))
  ),
  enriched as (
    select scoped.*,
      (select count(*) from auth.login_failures failure_row
       where failure_row.created_at > now() - interval '24 hours'
         and ((failure_row.kind = 'password' and failure_row.subject = scoped.password_subject)
              or (failure_row.kind = 'mfa' and failure_row.subject = scoped.id::text)))::integer
        as failed_24h,
      (select count(distinct failure_row.ip) from auth.login_failures failure_row
       where failure_row.created_at > now() - interval '24 hours'
         and ((failure_row.kind = 'password' and failure_row.subject = scoped.password_subject)
              or (failure_row.kind = 'mfa' and failure_row.subject = scoped.id::text)))::integer
        as failed_ips_24h,
      (select count(*) from auth.sessions session_row
       where session_row.user_id = scoped.id
         and (session_row.not_after is null or session_row.not_after > now())
         -- Sessions with no expiry linger after a browser is closed; count recent use only.
         and coalesce(session_row.refreshed_at, session_row.updated_at, session_row.created_at)
             > now() - interval '30 days')::integer
        as active_sessions
    from scoped
  ),
  flagged as (
    select enriched.*,
      (enriched.failed_24h >= 5 and enriched.failed_ips_24h >= 2) as suspicious,
      (enriched.active and enriched.mfa_required and not enriched.mfa_enrolled) as mfa_missing
    from enriched
  ),
  filtered as (
    select * from flagged
    where (target_filter = 'ALL'
           or (target_filter = 'LOCKED' and locked)
           or (target_filter = 'MFA_MISSING' and mfa_missing)
           or (target_filter = 'FAILED' and failed_24h > 0)
           or (target_filter = 'ATTENTION' and (locked or mfa_missing or failed_24h > 0)))
      and (search_value is null
           or full_name ilike '%' || search_value || '%'
           or email ilike '%' || search_value || '%')
  )
  select jsonb_build_object(
    'kpis', jsonb_build_object(
      'users', (select count(*) from flagged where active),
      'privileged', (select count(*) from flagged where active and mfa_required),
      'privileged_mfa', (select count(*) from flagged where active and mfa_required and mfa_enrolled),
      'mfa_enrolled', (select count(*) from flagged where active and mfa_enrolled),
      'admin_accounts', (select count(*) from flagged where active and admin_account),
      'locked', (select count(*) from flagged where locked),
      'mfa_missing', (select count(*) from flagged where mfa_missing),
      'failed_24h', (select coalesce(sum(failed_24h), 0) from flagged),
      'accounts_with_failures', (select count(*) from flagged where failed_24h > 0),
      'suspicious', (select count(*) from flagged where suspicious),
      'active_sessions', (select coalesce(sum(active_sessions), 0) from flagged where active)
    ),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object(
        'day', to_char(day, 'DD Mon'),
        'password', (
          select count(*) from auth.login_failures failure_row
          join flagged on failure_row.subject = flagged.password_subject
          where failure_row.kind = 'password'
            and failure_row.created_at >= day and failure_row.created_at < day + interval '1 day'),
        'mfa', (
          select count(*) from auth.login_failures failure_row
          join flagged on failure_row.subject = flagged.id::text
          where failure_row.kind = 'mfa'
            and failure_row.created_at >= day and failure_row.created_at < day + interval '1 day')
      ) order by day)
      from generate_series(date_trunc('day', now()) - interval '13 days', date_trunc('day', now()),
                           interval '1 day') day
    ), '[]'::jsonb),
    'total', (select count(*) from filtered),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', page_row.id,
        'full_name', page_row.full_name,
        'email', page_row.email,
        'role_name', page_row.role_name,
        'active', page_row.active,
        'is_self', page_row.id = auth.uid(),
        'last_sign_in_at', page_row.last_sign_in_at,
        'mfa_required', page_row.mfa_required,
        'mfa_enrolled', page_row.mfa_enrolled,
        'locked', page_row.locked,
        'failed_24h', page_row.failed_24h,
        'suspicious', page_row.suspicious,
        'active_sessions', page_row.active_sessions
      ) order by page_row.sort_rank, page_row.full_name, page_row.id)
      from (
        select filtered.*,
          case when locked then 0 when suspicious then 1 when mfa_missing then 2
               when failed_24h > 0 then 3 else 4 end as sort_rank
        from filtered
        order by sort_rank, full_name, id
        limit page_size offset (page_number - 1) * page_size
      ) page_row
    ), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', event_row.id,
        'created_at', event_row.created_at,
        'action', event_row.action,
        'actor_name', event_row.actor_name,
        'result', app_private.audit_result(event_row.action, event_row.metadata)
      ) order by event_row.created_at desc, event_row.id desc)
      from (
        select audit_row.id, audit_row.created_at, audit_row.action, audit_row.metadata,
          actor.full_name as actor_name
        from public.audit_logs audit_row
        left join public.profiles actor on actor.id = audit_row.actor_id
        where audit_row.organization_id = caller_org
          and (audit_row.action like 'security.%' or audit_row.action like 'tenant_user.%'
               or audit_row.action in ('user.disabled', 'user.enabled', 'user.unlocked'))
        order by audit_row.created_at desc, audit_row.id desc
        limit 12
      ) event_row
    ), '[]'::jsonb)
  ) into result;

  return result;
end;
$$;
revoke all on function public.get_tenant_security_overview(text, text, integer, integer) from public, anon;
grant execute on function public.get_tenant_security_overview(text, text, integer, integer) to authenticated;

-- ---------------------------------------------------------------------------------------
-- System health: background work, errors, storage, last backup
-- ---------------------------------------------------------------------------------------
create or replace function public.get_tenant_system_health_extras()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  caller_org uuid := app_private.caller_tenant_admin_org(array['integration.view', 'audit.view']);
  result jsonb;
begin
  with work as (
    select coalesce(processed_at, received_at) as at,
      case when upper(status) = 'FAILED' then 'FAILED'
           when upper(status) in ('PROCESSED', 'TEST_VALIDATED', 'UNMAPPED', 'IGNORED') then 'DONE'
           else 'WAITING' end as outcome,
      'Provider events' as source
    from public.provider_events where organization_id = caller_org
      and received_at > now() - interval '14 days'
    union all
    select coalesce(completed_at, started_at),
      case when upper(status) in ('FAILED', 'ERROR') then 'FAILED'
           when upper(status) in ('SUCCEEDED', 'SUCCESS', 'COMPLETED') then 'DONE'
           else 'WAITING' end,
      'Provider syncs'
    from public.sync_runs where organization_id = caller_org
      and started_at > now() - interval '14 days'
    union all
    select coalesce(completed_at, started_at),
      case when upper(status) in ('FAILED', 'ERROR') then 'FAILED'
           when upper(status) in ('SUCCEEDED', 'SUCCESS', 'COMPLETED', 'SKIPPED') then 'DONE'
           else 'WAITING' end,
      'Automations'
    from public.automation_runs where organization_id = caller_org
      and started_at > now() - interval '14 days'
    union all
    select coalesce(completed_at, created_at),
      case when upper(status) = 'FAILED' then 'FAILED'
           when upper(status) in ('READY', 'EXPIRED') then 'DONE'
           else 'WAITING' end,
      'Report exports'
    from public.report_exports where organization_id = caller_org
      and created_at > now() - interval '14 days'
  )
  select jsonb_build_object(
    'kpis', jsonb_build_object(
      'work_done_24h', (select count(*) from work where outcome = 'DONE' and at > now() - interval '24 hours'),
      'work_failed_24h', (select count(*) from work where outcome = 'FAILED' and at > now() - interval '24 hours'),
      'queue_backlog', (select count(*) from work where outcome = 'WAITING'),
      'errors_24h', (
        select count(*) from public.error_logs
        where organization_id = caller_org and created_at > now() - interval '24 hours'),
      'storage_bytes', (
        select coalesce(sum(size_bytes), 0) from public.object_files
        where organization_id = caller_org and deleted_at is null),
      'storage_files', (
        select count(*) from public.object_files
        where organization_id = caller_org and deleted_at is null)
    ),
    'backup', (
      select jsonb_build_object(
        'last_success_at', max(finished_at) filter (where status = 'succeeded'),
        'last_status', (select status from public.backup_runs order by requested_at desc limit 1),
        'failed_30d', count(*) filter (where status = 'failed' and requested_at > now() - interval '30 days'))
      from public.backup_runs
    ),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object(
        'day', to_char(day, 'DD Mon'),
        'done', (select count(*) from work where outcome = 'DONE' and at >= day and at < day + interval '1 day'),
        'failed', (select count(*) from work where outcome = 'FAILED' and at >= day and at < day + interval '1 day')
      ) order by day)
      from generate_series(date_trunc('day', now()) - interval '13 days', date_trunc('day', now()),
                           interval '1 day') day
    ), '[]'::jsonb),
    'by_source', coalesce((
      select jsonb_agg(jsonb_build_object('source', source, 'done', done, 'failed', failed, 'waiting', waiting)
                       order by source)
      from (
        select source,
          count(*) filter (where outcome = 'DONE') as done,
          count(*) filter (where outcome = 'FAILED') as failed,
          count(*) filter (where outcome = 'WAITING') as waiting
        from work group by source
      ) grouped
    ), '[]'::jsonb),
    'errors_by_service', coalesce((
      select jsonb_agg(jsonb_build_object('service', service, 'count', error_count) order by error_count desc, service)
      from (
        select service, count(*) as error_count
        from (
          select coalesce(nullif(service, ''), 'other') as service
          from public.error_logs
          where organization_id = caller_org and created_at > now() - interval '7 days'
          union all
          select coalesce(account_row.provider_key, 'provider')
          from public.provider_events event_row
          left join public.connected_accounts account_row on account_row.id = event_row.connected_account_id
          where event_row.organization_id = caller_org and upper(event_row.status) = 'FAILED'
            and event_row.received_at > now() - interval '7 days'
        ) errors
        group by service
        order by error_count desc
        limit 8
      ) top_services
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;
revoke all on function public.get_tenant_system_health_extras() from public, anon;
grant execute on function public.get_tenant_system_health_extras() to authenticated;

-- ---------------------------------------------------------------------------------------
-- Backup status for a dealership administrator
-- ---------------------------------------------------------------------------------------
create or replace function public.get_tenant_backup_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  caller_org uuid := app_private.caller_tenant_admin_org(array['report.export', 'user.manage', 'audit.view']);
begin
  return (
    select jsonb_build_object(
      'last_success_at', max(finished_at) filter (where status = 'succeeded'),
      'last_size_bytes', (
        select size_bytes from public.backup_runs
        where status = 'succeeded' order by finished_at desc nulls last limit 1),
      'succeeded_30d', count(*) filter (where status = 'succeeded' and requested_at > now() - interval '30 days'),
      'failed_30d', count(*) filter (where status = 'failed' and requested_at > now() - interval '30 days'),
      'runs', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', run_row.id, 'kind', run_row.kind, 'trigger', run_row.trigger,
          'status', run_row.status, 'requested_at', run_row.requested_at,
          'finished_at', run_row.finished_at, 'size_bytes', run_row.size_bytes
        ) order by run_row.requested_at desc)
        from (select * from public.backup_runs order by requested_at desc limit 10) run_row
      ), '[]'::jsonb),
      'organization_id', caller_org
    )
    from public.backup_runs
  );
end;
$$;
revoke all on function public.get_tenant_backup_status() from public, anon;
grant execute on function public.get_tenant_backup_status() to authenticated;
