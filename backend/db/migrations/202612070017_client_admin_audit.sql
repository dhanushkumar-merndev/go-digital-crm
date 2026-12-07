-- Client Admin, phase 5: Audit Logs (§54.6 §56-57).
--
-- get_tenant_audit_page: keyset on (created_at, id), the same visibility as
-- get_audit_log_page (audit.view in an MFA-satisfied tenant; branch rows only inside the
-- caller's branch scope), plus filters for actor, module, result, branch and date range, and
-- the actor's name and role, branch name, module and result on each row.
-- get_tenant_audit_event: one row with its full metadata for the detail sheet.
--
-- Module is the action's prefix (lead.assigned -> lead). Result is metadata.result when the
-- action recorded one, FAILED for actions named *failed*, otherwise SUCCESS.

create or replace function app_private.tenant_audit_scope(
  out readable_organization_ids uuid[],
  out readable_scope_keys text[]
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  with readable as (
    select profile_row.organization_id
    from public.profiles profile_row
    where profile_row.id = auth.uid()
      and profile_row.organization_id is not null
      and app_private.mfa_policy_satisfied(profile_row.organization_id)
      and app_private.has_permission(profile_row.organization_id, 'audit.view')
  ), scope_keys as (
    select readable.organization_id::text || '/*' as scope_key
    from readable
    where app_private.has_organization_wide_scope(readable.organization_id)
    union all
    select branch_row.organization_id::text || '/' || branch_row.id::text
    from public.branches branch_row
    join readable on readable.organization_id = branch_row.organization_id
    where branch_row.deleted_at is null
      and app_private.can_access_branch(branch_row.organization_id, branch_row.id)
  )
  select
    coalesce((select array_agg(readable.organization_id) from readable), '{}'),
    coalesce((select array_agg(scope_keys.scope_key) from scope_keys), '{}')
  into readable_organization_ids, readable_scope_keys;
end;
$$;
revoke all on function app_private.tenant_audit_scope() from public, anon, authenticated;

create or replace function app_private.audit_result(target_action text, target_metadata jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when upper(coalesce(target_metadata ->> 'result', '')) in ('FAILED', 'FAILURE', 'DENIED', 'ERROR')
      then 'FAILED'
    when target_action ilike '%fail%' or target_action ilike '%denied%' then 'FAILED'
    else 'SUCCESS'
  end;
$$;

create or replace function app_private.audit_actor_role(target_actor_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select role_row.name
  from public.user_role_assignments assignment_row
  join public.roles role_row on role_row.id = assignment_row.role_id
  where assignment_row.user_id = target_actor_id and assignment_row.active
  order by role_row.authority_level desc
  limit 1;
$$;
revoke all on function app_private.audit_actor_role(uuid) from public, anon, authenticated;

create or replace function public.get_tenant_audit_page(
  target_action text default '',
  target_resource text default '',
  target_actor_search text default '',
  target_module text default '',
  target_result text default 'ALL',
  target_branch_id uuid default null,
  target_from timestamptz default null,
  target_to timestamptz default null,
  cursor_created_at timestamptz default null,
  cursor_id bigint default null,
  page_limit integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  scope record;
  action_term text := left(btrim(coalesce(target_action, '')), 80);
  resource_term text := left(btrim(coalesce(target_resource, '')), 80);
  actor_term text := lower(left(btrim(coalesce(target_actor_search, '')), 80));
  module_term text := lower(left(btrim(coalesce(target_module, '')), 40));
  result_term text := upper(btrim(coalesce(target_result, 'ALL')));
  row_limit integer := coalesce(page_limit, 25);
  actor_ids uuid[];
  rows_data jsonb;
  row_count integer;
begin
  if auth.uid() is null then
    raise exception using errcode = '28000', message = 'AUTH_REQUIRED';
  end if;
  if (cursor_created_at is null) <> (cursor_id is null)
    or row_limit not in (25, 50, 100)
    or result_term not in ('ALL', 'SUCCESS', 'FAILED')
    or (target_from is not null and target_to is not null and target_from > target_to)
  then
    raise exception using errcode = '22023', message = 'INVALID_AUDIT_QUERY';
  end if;
  select * into scope from app_private.tenant_audit_scope();
  if cardinality(scope.readable_organization_ids) = 0 then
    raise exception using errcode = '42501', message = 'AUDIT_VIEW_PERMISSION_REQUIRED';
  end if;
  if actor_term <> '' then
    select coalesce(array_agg(profile_row.id), '{}') into actor_ids
    from public.profiles profile_row
    where profile_row.organization_id = any(scope.readable_organization_ids)
      and (
        position(actor_term in lower(profile_row.full_name)) > 0
        or position(actor_term in lower(coalesce(profile_row.email, ''))) > 0
      );
  end if;

  with page as (
    select log_row.*
    from public.audit_logs log_row
    where log_row.organization_id = any(scope.readable_organization_ids)
      and (log_row.organization_id::text || '/' || coalesce(log_row.branch_id::text, '*'))
        = any(scope.readable_scope_keys)
      and (action_term = '' or log_row.action ilike '%' || replace(replace(replace(action_term, '\', '\\'), '%', '\%'), '_', '\_') || '%')
      and (resource_term = '' or log_row.resource_type ilike '%' || replace(replace(replace(resource_term, '\', '\\'), '%', '\%'), '_', '\_') || '%')
      and (actor_term = '' or log_row.actor_id = any(actor_ids))
      and (module_term = '' or split_part(log_row.action, '.', 1) = module_term)
      and (result_term = 'ALL' or app_private.audit_result(log_row.action, log_row.metadata) = result_term)
      and (target_branch_id is null or log_row.branch_id = target_branch_id)
      and (target_from is null or log_row.created_at >= target_from)
      and (target_to is null or log_row.created_at < target_to)
      and (
        cursor_created_at is null
        or log_row.created_at < cursor_created_at
        or (log_row.created_at = cursor_created_at and log_row.id < cursor_id)
      )
    order by log_row.created_at desc, log_row.id desc
    limit row_limit + 1
  )
  select
    coalesce(jsonb_agg(jsonb_build_object(
      'id', page.id,
      'created_at', page.created_at,
      'action', page.action,
      'module', split_part(page.action, '.', 1),
      'result', app_private.audit_result(page.action, page.metadata),
      'resource_type', page.resource_type,
      'resource_id', page.resource_id,
      'actor_id', page.actor_id,
      'actor_name', coalesce(actor_row.full_name, case when page.actor_id is null then 'System' end),
      'actor_role', app_private.audit_actor_role(page.actor_id),
      'branch_id', page.branch_id,
      'branch_name', branch_row.name,
      'support_session_id', page.metadata ->> 'support_session_id',
      'metadata', page.metadata
    ) order by page.created_at desc, page.id desc), '[]'::jsonb),
    count(*)
  into rows_data, row_count
  from page
  left join public.profiles actor_row on actor_row.id = page.actor_id
  left join public.branches branch_row on branch_row.id = page.branch_id;

  if row_count > row_limit then
    rows_data := rows_data - row_limit;
  end if;
  return jsonb_build_object(
    'rows', rows_data,
    'has_more', row_count > row_limit,
    'next_cursor', case when row_count > row_limit then jsonb_build_object(
      'created_at', rows_data -> (row_limit - 1) ->> 'created_at',
      'id', (rows_data -> (row_limit - 1) ->> 'id')::bigint
    ) end
  );
end;
$$;
revoke all on function public.get_tenant_audit_page(text, text, text, text, text, uuid, timestamptz, timestamptz, timestamptz, bigint, integer) from public, anon;
grant execute on function public.get_tenant_audit_page(text, text, text, text, text, uuid, timestamptz, timestamptz, timestamptz, bigint, integer) to authenticated;

create or replace function public.get_tenant_audit_event(target_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  scope record;
  result jsonb;
begin
  if auth.uid() is null then
    raise exception using errcode = '28000', message = 'AUTH_REQUIRED';
  end if;
  select * into scope from app_private.tenant_audit_scope();
  select jsonb_build_object(
    'id', log_row.id,
    'created_at', log_row.created_at,
    'action', log_row.action,
    'module', split_part(log_row.action, '.', 1),
    'result', app_private.audit_result(log_row.action, log_row.metadata),
    'resource_type', log_row.resource_type,
    'resource_id', log_row.resource_id,
    'actor_id', log_row.actor_id,
    'actor_name', coalesce(actor_row.full_name, case when log_row.actor_id is null then 'System' end),
    'actor_email', actor_row.email,
    'actor_role', app_private.audit_actor_role(log_row.actor_id),
    'branch_id', log_row.branch_id,
    'branch_name', branch_row.name,
    'request_id', log_row.request_id,
    -- Whether a client address was recorded; the hash itself is not shown.
    'ip_recorded', log_row.ip_hash is not null,
    'support_session_id', log_row.metadata ->> 'support_session_id',
    'metadata', log_row.metadata
  ) into result
  from public.audit_logs log_row
  left join public.profiles actor_row on actor_row.id = log_row.actor_id
  left join public.branches branch_row on branch_row.id = log_row.branch_id
  where log_row.id = target_id
    and log_row.organization_id = any(scope.readable_organization_ids)
    and (log_row.organization_id::text || '/' || coalesce(log_row.branch_id::text, '*'))
      = any(scope.readable_scope_keys);
  if result is null then
    raise exception using errcode = 'P0002', message = 'AUDIT_EVENT_NOT_FOUND';
  end if;
  return result;
end;
$$;
revoke all on function public.get_tenant_audit_event(bigint) from public, anon;
grant execute on function public.get_tenant_audit_event(bigint) to authenticated;
