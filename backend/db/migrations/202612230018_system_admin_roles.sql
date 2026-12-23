-- System Administrator as a full helper for the Client Admin (product decision 2026-12-23).
--
--  * Client Admin and an all-branches System Administrator manage roles, including the built-in
--    ones, for their own dealership; a branch System Administrator only reads them.
--  * A change to a built-in role is kept as a difference from the default, so it can be reset and
--    a later default still reaches a customised role.
--  * One System Administrator per branch, plus one for all branches.
--  * An all-branches System Administrator manages Client Admin users. The last active Client Admin
--    of a dealership cannot be disabled or moved to another role.
--
-- Big functions are patched from their deployed text, never re-emitted.

-- ------------------------------------------------------------------ patch helper
create function pg_temp.patch(target regprocedure, old_text text, new_text text, done_marker text default null)
returns void language plpgsql as $$
declare
  definition text := pg_get_functiondef(target);
  hits integer;
begin
  if position(coalesce(done_marker, new_text) in definition) > 0 then
    return;
  end if;
  hits := (length(definition) - length(replace(definition, old_text, ''))) / length(old_text);
  if hits <> 1 then
    raise exception 'patch of % expected its text once, found % times', target, hits;
  end if;
  execute replace(definition, old_text, new_text);
end;
$$;

-- ------------------------------------------------------------------ who may do what
create or replace function app_private.can_manage_roles(target_organization_id uuid)
returns boolean
language plpgsql
stable security definer
set search_path to ''
as $$
begin
  return auth.uid() is not null
    and target_organization_id is not null
    and app_private.mfa_policy_satisfied(target_organization_id)
    and app_private.has_permission(target_organization_id, 'role.manage')
    and exists (
      -- Roles are shared by every branch: the same assignment must reach all of them.
      select 1
      from public.user_role_assignments assignment_row
      join public.role_permissions role_permission_row
        on role_permission_row.role_id = assignment_row.role_id
      join public.permissions permission_row
        on permission_row.id = role_permission_row.permission_id
       and permission_row.permission_key = 'role.manage'
      where assignment_row.organization_id = target_organization_id
        and assignment_row.user_id = auth.uid()
        and assignment_row.active
        and assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
    );
end;
$$;
revoke all on function app_private.can_manage_roles(uuid) from public, anon, authenticated;

create or replace function app_private.is_full_system_admin(target_user_id uuid, target_organization_id uuid)
returns boolean
language plpgsql
stable security definer
set search_path to ''
as $$
begin
  return exists (
    select 1
    from public.user_role_assignments assignment_row
    join public.roles role_row
      on role_row.id = assignment_row.role_id
     and role_row.organization_id = assignment_row.organization_id
     and role_row.role_key = 'system_administrator'
    join public.profiles profile_row
      on profile_row.id = assignment_row.user_id
     and profile_row.active
     and profile_row.deleted_at is null
    join public.role_permissions role_permission_row on role_permission_row.role_id = role_row.id
    join public.permissions permission_row
      on permission_row.id = role_permission_row.permission_id
     and permission_row.permission_key = 'user.manage'
    where assignment_row.organization_id = target_organization_id
      and assignment_row.user_id = target_user_id
      and assignment_row.active
      and assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
  );
end;
$$;
revoke all on function app_private.is_full_system_admin(uuid, uuid) from public, anon, authenticated;

-- ------------------------------------------------------------------ differences from the default
create table if not exists public.role_permission_overrides (
  role_id uuid not null references public.roles(id) on delete cascade,
  permission_id uuid not null references public.permissions(id) on delete cascade,
  organization_id uuid not null references public.organizations(id),
  change text not null check (change in ('GRANTED', 'REVOKED')),
  changed_by uuid references public.profiles(id),
  changed_at timestamptz not null default now(),
  primary key (role_id, permission_id)
);
create index if not exists role_permission_overrides_org_idx
  on public.role_permission_overrides (organization_id, role_id);
alter table public.role_permission_overrides enable row level security;
alter table public.role_permission_overrides force row level security;
revoke all on public.role_permission_overrides from public, anon, authenticated;
comment on table public.role_permission_overrides is
  'How a dealership''s built-in role differs from the default. Written only by the role RPCs.';

-- A default grant (provisioning, role triggers, a later migration) never undoes the dealership's choice.
create or replace function app_private.respect_role_permission_overrides()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  existing_change text;
begin
  if coalesce(current_setting('app.builtin_role_write', true), '') = new.role_id::text then
    return new;
  end if;
  select override_row.change into existing_change
  from public.role_permission_overrides override_row
  where override_row.role_id = new.role_id and override_row.permission_id = new.permission_id;
  if existing_change = 'REVOKED' then
    return null;
  elsif existing_change = 'GRANTED' then
    -- It has become a default, so a reset must keep it.
    delete from public.role_permission_overrides
    where role_id = new.role_id and permission_id = new.permission_id;
  end if;
  return new;
end;
$$;
revoke all on function app_private.respect_role_permission_overrides() from public, anon, authenticated;
drop trigger if exists b_respect_role_permission_overrides on public.role_permissions;
create trigger b_respect_role_permission_overrides
  before insert on public.role_permissions
  for each row execute function app_private.respect_role_permission_overrides();

-- Applies a checked change to one built-in role and keeps the difference table in step.
create or replace function app_private.apply_builtin_role_change(
  target_role_id uuid, added_ids uuid[], removed_ids uuid[])
returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  target_organization_id uuid;
begin
  select organization_id into target_organization_id from public.roles where id = target_role_id;
  perform set_config('app.builtin_role_write', target_role_id::text, true);

  delete from public.role_permissions
  where role_id = target_role_id and permission_id = any(removed_ids);
  insert into public.role_permissions (role_id, permission_id)
  select target_role_id, added.id from unnest(added_ids) added(id)
  on conflict do nothing;

  -- Going back to the default removes the difference; anything else records one.
  with undone as (
    delete from public.role_permission_overrides override_row
    where override_row.role_id = target_role_id
      and ((override_row.change = 'REVOKED' and override_row.permission_id = any(added_ids))
        or (override_row.change = 'GRANTED' and override_row.permission_id = any(removed_ids)))
    returning override_row.permission_id
  )
  insert into public.role_permission_overrides (role_id, permission_id, organization_id, change, changed_by)
  select target_role_id, changed.id, target_organization_id, changed.change, auth.uid()
  from (
    select added.id, 'GRANTED' as change from unnest(added_ids) added(id)
    union all
    select removed.id, 'REVOKED' from unnest(removed_ids) removed(id)
  ) changed
  where changed.id not in (select undone.permission_id from undone);

  -- clock_timestamp: two saves in one transaction still get different versions.
  update public.roles set updated_at = clock_timestamp() where id = target_role_id;
  perform set_config('app.builtin_role_write', '', true);
end;
$$;
revoke all on function app_private.apply_builtin_role_change(uuid, uuid[], uuid[]) from public, anon, authenticated;

-- Locks the role and checks that the caller may change it.
create or replace function app_private.lock_builtin_role(
  target_role_id uuid, expected_updated_at timestamptz, target_reason text)
returns public.roles
language plpgsql
security definer
set search_path to ''
as $$
declare
  current_organization_id uuid := app_private.current_tenant_organization();
  actor_authority integer;
  role_row public.roles%rowtype;
begin
  if not app_private.can_manage_roles(current_organization_id) then
    raise exception using errcode = '42501', message = 'ROLE_ADMINISTRATION_ACCESS_REQUIRED';
  end if;
  if char_length(btrim(coalesce(target_reason, ''))) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'REASON_REQUIRED';
  end if;
  select * into role_row from public.roles
  where id = target_role_id and organization_id = current_organization_id
  for update;
  if not found or not role_row.system_role then
    raise exception using errcode = 'P0002', message = 'ROLE_NOT_FOUND';
  end if;
  select max(actor_role.authority_level) into actor_authority
  from public.user_role_assignments assignment_row
  join public.roles actor_role on actor_role.id = assignment_row.role_id
  where assignment_row.user_id = auth.uid()
    and assignment_row.organization_id = current_organization_id
    and assignment_row.active
    and assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION');
  if role_row.role_key in ('business_owner', 'client_admin', 'super_admin')
    or role_row.authority_level >= coalesce(actor_authority, 0)
  then
    raise exception using errcode = '42501', message = 'BUILTIN_ROLE_LOCKED';
  end if;
  if expected_updated_at is null or role_row.updated_at <> expected_updated_at then
    raise exception using errcode = 'PT409', message = 'ROLE_VERSION_CONFLICT';
  end if;
  return role_row;
end;
$$;
revoke all on function app_private.lock_builtin_role(uuid, timestamptz, text) from public, anon, authenticated;

create or replace function app_private.actor_holds_permissions(target_organization_id uuid, wanted_ids uuid[])
returns boolean
language sql
stable security definer
set search_path to ''
as $$
  select not exists (
    select 1 from unnest(coalesce(wanted_ids, '{}')) wanted(id)
    where not exists (
      select 1
      from public.user_role_assignments assignment_row
      join public.role_permissions role_permission_row
        on role_permission_row.role_id = assignment_row.role_id
      where assignment_row.organization_id = target_organization_id
        and assignment_row.user_id = auth.uid()
        and assignment_row.active
        and role_permission_row.permission_id = wanted.id
    )
  );
$$;
revoke all on function app_private.actor_holds_permissions(uuid, uuid[]) from public, anon, authenticated;

create or replace function public.save_builtin_role_permissions(
  target_role_id uuid, expected_updated_at timestamptz, target_permission_keys text[], target_reason text)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  role_row public.roles%rowtype;
  wanted_ids uuid[];
  current_ids uuid[];
  added_ids uuid[];
  removed_ids uuid[];
begin
  role_row := app_private.lock_builtin_role(target_role_id, expected_updated_at, target_reason);
  if exists (
    select 1 from unnest(coalesce(target_permission_keys, '{}')) wanted(key)
    where not exists (select 1 from public.permissions where permission_key = wanted.key)
  ) then
    raise exception using errcode = '22023', message = 'UNKNOWN_PERMISSION';
  end if;
  select coalesce(array_agg(id), '{}') into wanted_ids
  from public.permissions where permission_key = any(target_permission_keys);
  select coalesce(array_agg(permission_id), '{}') into current_ids
  from public.role_permissions where role_id = role_row.id;
  added_ids := array(select unnest(wanted_ids) except select unnest(current_ids));
  -- What the caller does not hold is not theirs to take away: it stays as it was.
  removed_ids := array(
    select removed.id from (select unnest(current_ids) as id except select unnest(wanted_ids)) removed
    where app_private.actor_holds_permissions(role_row.organization_id, array[removed.id]));
  if not app_private.actor_holds_permissions(role_row.organization_id, added_ids) then
    raise exception using errcode = '42501', message = 'PERMISSION_DELEGATION_CEILING_EXCEEDED';
  end if;
  if cardinality(current_ids) + cardinality(added_ids) - cardinality(removed_ids) < 1 then
    raise exception using errcode = '22023', message = 'ROLE_NEEDS_ONE_PERMISSION';
  end if;
  if cardinality(added_ids) + cardinality(removed_ids) > 0 then
    perform app_private.apply_builtin_role_change(role_row.id, added_ids, removed_ids);
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
    values (role_row.organization_id, auth.uid(), 'role.builtin_changed', 'role', role_row.id::text,
      jsonb_build_object('role_key', role_row.role_key, 'reason', btrim(target_reason),
        'added', (select coalesce(jsonb_agg(permission_key order by permission_key), '[]')
          from public.permissions where id = any(added_ids)),
        'removed', (select coalesce(jsonb_agg(permission_key order by permission_key), '[]')
          from public.permissions where id = any(removed_ids))));
  end if;
  return (select jsonb_build_object('id', id, 'updated_at', updated_at,
      'added', cardinality(added_ids), 'removed', cardinality(removed_ids))
    from public.roles where id = role_row.id);
end;
$$;

create or replace function public.reset_builtin_role_permissions(
  target_role_id uuid, expected_updated_at timestamptz, target_reason text)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  role_row public.roles%rowtype;
  added_ids uuid[];
  removed_ids uuid[];
begin
  role_row := app_private.lock_builtin_role(target_role_id, expected_updated_at, target_reason);
  select coalesce(array_agg(permission_id) filter (where change = 'REVOKED'), '{}'),
         coalesce(array_agg(permission_id) filter (where change = 'GRANTED'), '{}')
  into added_ids, removed_ids
  from public.role_permission_overrides where role_id = role_row.id;
  if not app_private.actor_holds_permissions(role_row.organization_id, added_ids || removed_ids) then
    raise exception using errcode = '42501', message = 'PERMISSION_DELEGATION_CEILING_EXCEEDED';
  end if;
  if cardinality(added_ids) + cardinality(removed_ids) > 0 then
    perform app_private.apply_builtin_role_change(role_row.id, added_ids, removed_ids);
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
    values (role_row.organization_id, auth.uid(), 'role.builtin_reset', 'role', role_row.id::text,
      jsonb_build_object('role_key', role_row.role_key, 'reason', btrim(target_reason),
        'added', (select coalesce(jsonb_agg(permission_key order by permission_key), '[]')
          from public.permissions where id = any(added_ids)),
        'removed', (select coalesce(jsonb_agg(permission_key order by permission_key), '[]')
          from public.permissions where id = any(removed_ids))));
  end if;
  return (select jsonb_build_object('id', id, 'updated_at', updated_at,
      'added', cardinality(added_ids), 'removed', cardinality(removed_ids))
    from public.roles where id = role_row.id);
end;
$$;
revoke all on function public.save_builtin_role_permissions(uuid, timestamptz, text[], text) from public, anon;
revoke all on function public.reset_builtin_role_permissions(uuid, timestamptz, text) from public, anon;
grant execute on function public.save_builtin_role_permissions(uuid, timestamptz, text[], text) to authenticated;
grant execute on function public.reset_builtin_role_permissions(uuid, timestamptz, text) to authenticated;

-- ------------------------------------------------------------------ role guards
do $patch$
begin
  -- Built-in roles change only through the RPCs above, and only their permissions.
  perform pg_temp.patch('app_private.validate_role_write()',
$a$    or old.system_role
    or new.system_role
  ) then$a$,
$b$    or old.system_role <> new.system_role
    or (old.system_role and (
      coalesce(current_setting('app.builtin_role_write', true), '') <> old.id::text
      or new.name is distinct from old.name
      or new.role_key is distinct from old.role_key
      or new.authority_level is distinct from old.authority_level
      or new.mfa_required is distinct from old.mfa_required
      or new.archived_at is distinct from old.archived_at
    ))
  ) then$b$);
  perform pg_temp.patch('app_private.validate_role_write()',
    $a$not app_private.has_permission(new.organization_id, 'role.manage')$a$,
    $b$not app_private.can_manage_roles(new.organization_id)$b$);

  perform pg_temp.patch('app_private.validate_role_permission_write()',
    $a$  if target_system_role then$a$,
    $b$  if target_system_role
    and coalesce(current_setting('app.builtin_role_write', true), '') <> new.role_id::text
  then$b$);
  perform pg_temp.patch('app_private.validate_role_permission_write()',
    $a$not app_private.has_permission(target_organization_id, 'role.manage')$a$,
    $b$not app_private.can_manage_roles(target_organization_id)$b$);

  perform pg_temp.patch('public.revoke_role_permission(uuid,uuid)',
    $a$not app_private.has_permission(target_organization_id, 'role.manage')$a$,
    $b$not app_private.can_manage_roles(target_organization_id)$b$);
  perform pg_temp.patch('public.set_custom_role_archived(uuid,boolean,text)',
    $a$not app_private.has_permission(actor_organization_id, 'role.manage')$a$,
    $b$not app_private.can_manage_roles(actor_organization_id)$b$);
  perform pg_temp.patch('public.save_delegated_role(uuid,timestamptz,text,text,integer,boolean,text[])',
    $a$not app_private.has_permission(actor_organization_id, 'role.manage')$a$,
    $b$not app_private.can_manage_roles(actor_organization_id)$b$);
  -- A copy of a built-in role can hold more than 50 permissions.
  perform pg_temp.patch('public.save_delegated_role(uuid,timestamptz,text,text,integer,boolean,text[])',
    'not between 1 and 50', 'not between 1 and 200');

  perform pg_temp.patch('public.get_role_administration_page(text,text,integer,integer,text)',
    $a$      (not role_row.system_role and role_row.authority_level < actor_authority) as can_edit$a$,
    $b$      (app_private.can_manage_roles(actor_organization_id)
        and role_row.authority_level < actor_authority
        and role_row.role_key not in ('business_owner', 'client_admin', 'super_admin')) as can_edit,
      coalesce((
        select jsonb_object_agg(permission_row.permission_key, override_row.change)
        from public.role_permission_overrides override_row
        join public.permissions permission_row on permission_row.id = override_row.permission_id
        where override_row.role_id = role_row.id
      ), '{}'::jsonb) as overrides$b$);
  perform pg_temp.patch('public.get_role_administration_page(text,text,integer,integer,text)',
    $a$          'can_edit', page_row.can_edit,$a$,
    $b$          'can_edit', page_row.can_edit,
          'overrides', page_row.overrides,$b$);
  perform pg_temp.patch('public.get_role_administration_page(text,text,integer,integer,text)',
    $a$      'can_manage', true$a$,
    $b$      'can_manage', app_private.can_manage_roles(actor_organization_id)$b$);

  -- Modules & Access changes built-in roles through the same path.
  perform pg_temp.patch('public.set_role_module_access(uuid,text,text,text)',
$a$  if role_row.system_role then
    raise exception using errcode = '42501', message = 'SYSTEM_ROLE_PERMISSIONS_IMMUTABLE';
  end if;
$a$, '', 'apply_builtin_role_change');
  perform pg_temp.patch('public.set_role_module_access(uuid,text,text,text)',
$a$  delete from public.role_permissions
  where role_id = role_row.id$a$,
$b$  if role_row.system_role then
    perform app_private.apply_builtin_role_change(role_row.id,
      array(select unnest(wanted_ids) except select unnest(current_ids)),
      array(select unnest(current_ids) except select unnest(wanted_ids)));
  end if;
  delete from public.role_permissions
  where role_id = role_row.id$b$);
  perform pg_temp.patch('public.set_role_module_access(uuid,text,text,text)',
    $a$  update public.roles set updated_at = now() where id = role_row.id;$a$,
    $b$  if not role_row.system_role then
    update public.roles set updated_at = now() where id = role_row.id;
  end if;$b$);
  -- After the built-in path ran, nothing is left to insert; the default guard must not see it.
  perform pg_temp.patch('public.set_role_module_access(uuid,text,text,text)',
$a$  select role_row.id, wanted.id from unnest(wanted_ids) wanted(id)
  on conflict do nothing;$a$,
$b$  select role_row.id, wanted.id from unnest(wanted_ids) wanted(id)
  where not role_row.system_role
  on conflict do nothing;$b$);
  perform pg_temp.patch('public.get_tenant_module_access()',
$a$
          and not role_row.system_role
          and role_row.role_key not in$a$,
$b$
          and role_row.role_key not in$b$);
end
$patch$;

-- ------------------------------------------------------------------ one System Administrator per branch
create or replace function app_private.system_admin_coverage(target_organization_id uuid)
returns table (user_id uuid, full_name text, all_branches boolean, branch_id uuid)
language sql
stable security definer
set search_path to ''
as $$
  select profile_row.id, profile_row.full_name,
    assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION'),
    covered.branch_id
  from public.user_role_assignments assignment_row
  join public.roles role_row
    on role_row.id = assignment_row.role_id
   and role_row.organization_id = target_organization_id
   and role_row.role_key = 'system_administrator'
  join public.profiles profile_row
    on profile_row.id = assignment_row.user_id
   and profile_row.active
   and profile_row.deleted_at is null
  left join lateral unnest(case assignment_row.data_scope
    when 'ONE_BRANCH' then array[assignment_row.scope_branch_id]
    when 'SELECTED_BRANCHES' then assignment_row.selected_branch_ids
    else '{}'::uuid[] end) covered(branch_id) on true
  where assignment_row.organization_id = target_organization_id
    and assignment_row.active;
$$;
revoke all on function app_private.system_admin_coverage(uuid) from public, anon, authenticated;

-- The sentence to show when this coverage is taken by someone else, or null when it is free.
create or replace function app_private.system_admin_coverage_conflict(
  target_organization_id uuid, target_all_branches boolean, target_branch_ids uuid[], except_user_id uuid)
returns text
language sql
stable security definer
set search_path to ''
as $$
  select case
    when coverage_row.all_branches then
      format('%s is already the System Administrator for all branches.', coverage_row.full_name)
    else format('%s already has a System Administrator: %s.', branch_row.name, coverage_row.full_name)
  end
  from app_private.system_admin_coverage(target_organization_id) coverage_row
  left join public.branches branch_row on branch_row.id = coverage_row.branch_id
  where coverage_row.user_id is distinct from except_user_id
    and case when target_all_branches then coverage_row.all_branches
      else not coverage_row.all_branches
        and coverage_row.branch_id = any(coalesce(target_branch_ids, '{}')) end
  order by branch_row.name nulls first
  limit 1;
$$;
revoke all on function app_private.system_admin_coverage_conflict(uuid, boolean, uuid[], uuid)
  from public, anon, authenticated;

create or replace function app_private.assert_system_admin_coverage(target_organization_id uuid, target_user_id uuid)
returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  mine record;
  conflict text;
begin
  select bool_or(coverage_row.all_branches) as all_branches,
    array_agg(coverage_row.branch_id) filter (where coverage_row.branch_id is not null) as branch_ids
  into mine
  from app_private.system_admin_coverage(target_organization_id) coverage_row
  where coverage_row.user_id = target_user_id;
  if mine.all_branches is null then
    return;
  end if;
  -- Same lock as the seat limits: two invitations cannot both take the last place.
  perform pg_advisory_xact_lock(hashtextextended('role-seats:' || target_organization_id::text, 0));
  conflict := app_private.system_admin_coverage_conflict(
    target_organization_id, mine.all_branches, mine.branch_ids, target_user_id);
  if conflict is not null then
    raise exception using errcode = 'P0001', message = 'SYSTEM_ADMIN_BRANCH_TAKEN', detail = conflict;
  end if;
end;
$$;
revoke all on function app_private.assert_system_admin_coverage(uuid, uuid) from public, anon, authenticated;

create or replace function app_private.assert_client_admin_remains(target_organization_id uuid)
returns void
language plpgsql
security definer
set search_path to ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('role-seats:' || target_organization_id::text, 0));
  if not exists (
    select 1
    from public.user_role_assignments assignment_row
    join public.roles role_row
      on role_row.id = assignment_row.role_id
     and role_row.organization_id = target_organization_id
     and role_row.role_key = 'client_admin'
    join public.profiles profile_row
      on profile_row.id = assignment_row.user_id
     and profile_row.active
     and profile_row.deleted_at is null
    where assignment_row.organization_id = target_organization_id
      and assignment_row.active
  ) then
    raise exception using errcode = 'P0001', message = 'LAST_CLIENT_ADMIN';
  end if;
end;
$$;
revoke all on function app_private.assert_client_admin_remains(uuid) from public, anon, authenticated;

do $patch$
declare
  assert_assignment constant regprocedure :=
    'app_private.assert_tenant_user_assignment(uuid,uuid,public.data_scope,uuid,uuid[],uuid[],text,uuid)';
  update_user constant regprocedure :=
    'public.update_tenant_user_administration(uuid,uuid,bigint,text,text,text,uuid,public.data_scope,uuid,uuid[],uuid[],boolean,boolean,uuid,text)';
  options constant regprocedure := 'public.get_tenant_user_admin_options(text)';
  directory regprocedure;
begin
  select oid::regprocedure into strict directory from pg_proc where proname = 'get_tenant_user_workspace';

  perform pg_temp.patch('app_private.enforce_role_seats_on_assignment()',
    $a$  perform app_private.assert_role_seats(new.organization_id, new.user_id);$a$,
    $b$  perform app_private.assert_role_seats(new.organization_id, new.user_id);
  perform app_private.assert_system_admin_coverage(new.organization_id, new.user_id);$b$);
  perform pg_temp.patch('app_private.enforce_role_seats_on_profile()',
    $a$  perform app_private.assert_role_seats(new.organization_id, new.id);$a$,
    $b$  perform app_private.assert_role_seats(new.organization_id, new.id);
  perform app_private.assert_system_admin_coverage(new.organization_id, new.id);$b$);

  -- Asked before an invitation goes out.
  perform pg_temp.patch('public.check_role_seat_available(uuid,uuid,text,uuid,uuid[],uuid[],uuid)',
$a$  select * into seat from app_private.role_seat_limit(target_organization_id, role_record.role_key);$a$,
$b$  if role_record.role_key = 'system_administrator' then
    select app_private.system_admin_coverage_conflict(
      target_organization_id,
      target_data_scope in ('ALL_BRANCHES', 'ORGANIZATION'),
      case target_data_scope when 'ONE_BRANCH' then array[target_scope_branch_id]
        else target_selected_branch_ids end,
      target_existing_user_id) as message into full_branch;
    if full_branch.message is not null then
      return jsonb_build_object('available', false, 'code', 'SYSTEM_ADMIN_BRANCH_TAKEN',
        'message', full_branch.message);
    end if;
  end if;
  select * into seat from app_private.role_seat_limit(target_organization_id, role_record.role_key);$b$);

  -- An all-branches System Administrator gives and manages the Client Admin role.
  perform pg_temp.patch(assert_assignment,
$a$declare required_mfa boolean;
begin$a$,
$b$declare required_mfa boolean;
declare manages_client_admin boolean := false;
begin$b$);
  perform pg_temp.patch(assert_assignment,
$a$  if target_authority >= actor_authority
    or app_private.scope_rank(target_data_scope) > app_private.scope_rank(actor_scope)
  then$a$,
$b$  manages_client_admin := target_mode = 'USER_ADMIN'
    and target_role_key = 'client_admin'
    and app_private.is_full_system_admin(target_actor_id, actor_organization_id);
  if manages_client_admin and target_data_scope not in ('ORGANIZATION', 'ALL_BRANCHES') then
    raise exception using errcode = '22023', message = 'CLIENT_ADMIN_NEEDS_ALL_BRANCHES';
  end if;
  if target_role_key = 'system_administrator'
    and target_data_scope not in ('ONE_BRANCH', 'SELECTED_BRANCHES', 'ALL_BRANCHES', 'ORGANIZATION')
  then
    raise exception using errcode = '22023', message = 'SYSTEM_ADMIN_NEEDS_BRANCHES';
  end if;
  if not manages_client_admin and (
    target_authority >= actor_authority
    or app_private.scope_rank(target_data_scope) > app_private.scope_rank(actor_scope))
  then$b$);
  perform pg_temp.patch(assert_assignment,
    $a$  elsif target_role_key in ('business_owner', 'client_admin', 'super_admin') then$a$,
    $b$  elsif target_role_key in ('business_owner', 'client_admin', 'super_admin')
    and not manages_client_admin
  then$b$);
  perform pg_temp.patch(assert_assignment,
    $a$  if target_mode = 'USER_ADMIN' and exists ($a$,
    $b$  if target_mode = 'USER_ADMIN' and not manages_client_admin and exists ($b$);

  perform pg_temp.patch('app_private.can_administer_tenant_user(uuid,uuid,text)',
    $a$  if actor_authority is null then return false; end if;
$a$,
$b$  if actor_authority is null then return false; end if;

  -- An all-branches System Administrator manages users whose only role is Client Admin.
  if target_mode = 'USER_ADMIN'
    and app_private.is_full_system_admin(target_actor_id, actor_organization_id)
    and exists (
      select 1 from public.profiles profile_row
      where profile_row.id = target_user_id
        and profile_row.organization_id = actor_organization_id
        and profile_row.deleted_at is null)
    and (
      select coalesce(bool_and(role_row.role_key = 'client_admin'), false)
      from public.user_role_assignments assignment_row
      join public.roles role_row on role_row.id = assignment_row.role_id
      where assignment_row.organization_id = actor_organization_id
        and assignment_row.user_id = target_user_id
        and assignment_row.active)
  then
    return true;
  end if;
$b$, 'is_full_system_admin');

  perform pg_temp.patch(options,
$a$        and role_row.authority_level < actor_authority
        and ($a$,
$b$        and (role_row.authority_level < actor_authority
          or (role_row.role_key = 'client_admin' and target_mode = 'USER_ADMIN'
            and app_private.is_full_system_admin(actor_id, actor_organization_id)))
        and (
          (target_mode = 'USER_ADMIN' and role_row.role_key = 'client_admin'
            and app_private.is_full_system_admin(actor_id, actor_organization_id)) or$b$);
  perform pg_temp.patch(options,
$a$      where app_private.scope_rank(scope_option.scope_value) <= app_private.scope_rank(actor_scope)
    ), '[]'::jsonb)$a$,
$b$      where app_private.scope_rank(scope_option.scope_value) <= app_private.scope_rank(actor_scope)
    ), '[]'::jsonb),
    'system_admin_coverage', coalesce((
      select jsonb_agg(jsonb_build_object(
        'user_id', coverage_row.user_id, 'full_name', coverage_row.full_name,
        'all_branches', coverage_row.all_branches, 'branch_id', coverage_row.branch_id))
      from app_private.system_admin_coverage(actor_organization_id) coverage_row
      where exists (
        -- Only the Client Admin gives this role.
        select 1 from public.user_role_assignments assignment_row
        join public.roles role_row on role_row.id = assignment_row.role_id
        where assignment_row.user_id = actor_id and assignment_row.active
          and assignment_row.organization_id = actor_organization_id
          and role_row.role_key = 'client_admin')
    ), '[]'::jsonb)$b$);

  perform pg_temp.patch(directory,
$a$      and role_row.authority_level < actor_authority
      and ($a$,
$b$      and (role_row.authority_level < actor_authority
        or (role_row.role_key = 'client_admin' and target_mode = 'USER_ADMIN'
          and app_private.is_full_system_admin(actor_id, actor_organization_id)))
      and (
        (target_mode = 'USER_ADMIN' and role_row.role_key = 'client_admin'
          and app_private.is_full_system_admin(actor_id, actor_organization_id)) or$b$);
  perform pg_temp.patch(directory,
$a$      and app_private.scope_rank(assignment_row.data_scope)
        <= app_private.scope_rank(actor_scope)$a$,
$b$      and (app_private.scope_rank(assignment_row.data_scope)
          <= app_private.scope_rank(actor_scope)
        or (role_row.role_key = 'client_admin'
          and actor_scope in ('ALL_BRANCHES', 'ORGANIZATION')))$b$);

  perform pg_temp.patch(update_user,
$a$  result_payload := jsonb_build_object(
    'user_id', target_user_id,$a$,
$b$  if exists (
    select 1 from public.roles role_row
    where role_row.id = current_assignment.role_id and role_row.role_key = 'client_admin'
  ) and (not target_active or target_role_key <> 'client_admin') then
    perform app_private.assert_client_admin_remains(target_organization_id);
  end if;

  result_payload := jsonb_build_object(
    'user_id', target_user_id,$b$);
end
$patch$;

-- ------------------------------------------------------------------ Client Admin pages for System Administrator
do $patch$
declare
  save_competitor regprocedure;
  review_report regprocedure;
  handoff_summary regprocedure;
  target_report regprocedure;
begin
  select oid::regprocedure into strict save_competitor from pg_proc where proname = 'save_competitor_vehicle_profile';
  select oid::regprocedure into strict review_report from pg_proc where proname = 'get_staff_review_performance';
  select oid::regprocedure into strict handoff_summary from pg_proc where proname = 'get_sales_handoff_summary';
  select oid::regprocedure into strict target_report from pg_proc where proname = 'get_staff_target_report';

  -- These already require a scope over all branches.
  perform pg_temp.patch('app_private.approval_rule_admin_allowed(uuid,boolean)',
    $a$(role_row.role_key = 'client_admin'$a$,
    $b$(role_row.role_key in ('client_admin', 'system_administrator')$b$);
  perform pg_temp.patch('app_private.model_target_organization(boolean)',
    $a$((r.role_key='client_admin'$a$,
    $b$((r.role_key in ('client_admin','system_administrator')$b$);
  perform pg_temp.patch('public.get_tenant_company_compliance_workspace()',
    $a$(role_row.role_key = 'client_admin'$a$,
    $b$(role_row.role_key in ('client_admin', 'system_administrator')$b$);
  perform pg_temp.patch('public.list_competitor_vehicle_profiles()',
    $a$role_row.role_key = 'client_admin'$a$,
    $b$role_row.role_key in ('client_admin', 'system_administrator')$b$);
  perform pg_temp.patch(save_competitor,
    $a$role_row.role_key = 'client_admin'$a$,
    $b$role_row.role_key in ('client_admin', 'system_administrator')$b$);

  -- These did not, so the scope is asked for here.
  perform pg_temp.patch('app_private.comparison_organization(boolean)',
    $a$          or (r.role_key='client_admin' and app_private.has_permission(org,'user.manage')))))$a$,
    $b$          or (r.role_key='client_admin' and app_private.has_permission(org,'user.manage'))
          or (r.role_key='system_administrator' and a.data_scope in ('ORGANIZATION','ALL_BRANCHES')
            and app_private.has_permission(org,'user.manage')))))$b$);
  perform pg_temp.patch('app_private.report_email_actor(boolean)',
    $a$and role_row.role_key = 'client_admin') then$a$,
    $b$and (role_row.role_key = 'client_admin'
        or (role_row.role_key = 'system_administrator'
          and assignment_row.data_scope in ('ORGANIZATION', 'ALL_BRANCHES')))) then$b$);
  perform pg_temp.patch('public.get_report_email_settings()',
    $a$and role_row.role_key = 'client_admin');$a$,
    $b$and (role_row.role_key = 'client_admin'
        or (role_row.role_key = 'system_administrator'
          and assignment_row.data_scope in ('ORGANIZATION', 'ALL_BRANCHES'))));$b$);

  -- These answer for the caller's own branches.
  perform pg_temp.patch('app_private.staff_target_team_ids(uuid,uuid,text)',
    $a$'client-admin', 'business-owner'$a$, $b$'client-admin', 'system-administrator', 'business-owner'$b$);
  perform pg_temp.patch('app_private.sales_handoff_scope()',
    $a$'client-admin', 'business-owner'$a$, $b$'client-admin', 'system-administrator', 'business-owner'$b$);
  perform pg_temp.patch(target_report,
    $a$'client-admin', 'business-owner'$a$, $b$'client-admin', 'system-administrator', 'business-owner'$b$);
  perform pg_temp.patch(handoff_summary,
    $a$'client-admin', 'business-owner'$a$, $b$'client-admin', 'system-administrator', 'business-owner'$b$);
  perform pg_temp.patch(review_report,
    $a$'showroom-manager', 'client-admin')$a$, $b$'showroom-manager', 'client-admin', 'system-administrator')$b$);
end
$patch$;
