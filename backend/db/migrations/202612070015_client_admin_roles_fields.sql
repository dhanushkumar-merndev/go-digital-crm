-- Client Admin, phase 3: Roles & Permissions (§54.6 §24) and Custom Fields (§54.6 §33-35).
--
-- Roles: a custom role can be archived ("Disable custom role"). An archived role keeps its
-- history and permissions but cannot be given to anyone, and it is refused while any user
-- still holds it. Cloning is a client-side copy into the existing save_delegated_role.
--
-- Custom fields: help text, display order and the roles that may see / edit each field.
-- An empty role list means everyone with access to the record. Client Admin, Business Owner
-- and System Administrator always see and edit. The Customer 360 readers hide fields the
-- caller may not see; update_customer_360 skips writes to fields the caller may not edit, so
-- a form that sends every field back cannot overwrite one it only displays.

alter table public.roles add column if not exists archived_at timestamptz;
alter table public.custom_field_definitions
  add column if not exists help_text text,
  add column if not exists sort_order integer not null default 0,
  add column if not exists visible_role_keys text[] not null default '{}',
  add column if not exists editable_role_keys text[] not null default '{}';
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'custom_field_definitions_help_text_length'
  ) then
    alter table public.custom_field_definitions
      add constraint custom_field_definitions_help_text_length
      check (help_text is null or char_length(help_text) <= 300);
  end if;
end;
$$;

-- ---------------------------------------------------------------------------------------
-- Roles
-- ---------------------------------------------------------------------------------------

create or replace function public.set_custom_role_archived(
  target_role_id uuid,
  target_archived boolean,
  target_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor_organization_id uuid := app_private.current_tenant_organization();
  actor_authority integer;
  role_row public.roles%rowtype;
  normalized_reason text := btrim(coalesce(target_reason, ''));
begin
  if auth.uid() is null
    or actor_organization_id is null
    or not app_private.mfa_policy_satisfied(actor_organization_id)
    or not app_private.has_permission(actor_organization_id, 'role.manage')
  then
    raise exception using errcode = '42501', message = 'ROLE_ADMINISTRATION_ACCESS_REQUIRED';
  end if;
  if char_length(normalized_reason) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'REASON_REQUIRED';
  end if;
  select max(actor_role.authority_level) into actor_authority
  from public.user_role_assignments assignment_row
  join public.roles actor_role on actor_role.id = assignment_row.role_id
  where assignment_row.user_id = auth.uid() and assignment_row.active;

  select * into role_row from public.roles
  where id = target_role_id and organization_id = actor_organization_id
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'ROLE_NOT_FOUND';
  end if;
  if role_row.system_role or role_row.authority_level >= coalesce(actor_authority, 0) then
    raise exception using errcode = '42501', message = 'SYSTEM_ROLE_IMMUTABLE';
  end if;
  if target_archived and exists (
    select 1 from public.user_role_assignments assignment_row
    where assignment_row.role_id = role_row.id and assignment_row.active
  ) then
    raise exception using errcode = 'PT409', message = 'ROLE_STILL_ASSIGNED';
  end if;
  update public.roles
  set archived_at = case when target_archived then coalesce(archived_at, now()) end,
      updated_at = now()
  where id = role_row.id
  returning * into role_row;
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    actor_organization_id, auth.uid(),
    case when target_archived then 'role.archived' else 'role.restored' end,
    'role', role_row.id::text,
    jsonb_build_object('role_key', role_row.role_key, 'reason', normalized_reason)
  );
  return jsonb_build_object('id', role_row.id, 'archived', role_row.archived_at is not null,
    'updated_at', role_row.updated_at);
end;
$$;
revoke all on function public.set_custom_role_archived(uuid, boolean, text) from public, anon;
grant execute on function public.set_custom_role_archived(uuid, boolean, text) to authenticated;

do $patch$
declare
  definition text;
begin
  -- The role catalog shows whether a role is archived.
  definition := pg_get_functiondef(
    'public.get_role_administration_page(text,text,integer,integer,text)'::regprocedure);
  if position('archived_at' in definition) = 0 then
    if position($a$      role_row.mfa_required,
      role_row.created_at,$a$ in definition) = 0
      or position($a$          'mfa_required', page_row.mfa_required,$a$ in definition) = 0 then
      raise exception 'get_role_administration_page anchor not found';
    end if;
    definition := replace(definition, $a$      role_row.mfa_required,
      role_row.created_at,$a$, $r$      role_row.mfa_required,
      role_row.archived_at,
      role_row.created_at,$r$);
    definition := replace(definition, $a$          'mfa_required', page_row.mfa_required,$a$,
      $r$          'mfa_required', page_row.mfa_required,
          'archived', page_row.archived_at is not null,$r$);
    execute definition;
  end if;

  -- An archived role is not offered when adding or editing a user ...
  definition := pg_get_functiondef('public.get_tenant_user_admin_options(text)'::regprocedure);
  if position('archived_at' in definition) = 0 then
    if position($a$      from public.roles role_row
      where role_row.organization_id = actor_organization_id
        and role_row.authority_level < actor_authority$a$ in definition) = 0 then
      raise exception 'get_tenant_user_admin_options anchor not found';
    end if;
    definition := replace(definition, $a$      from public.roles role_row
      where role_row.organization_id = actor_organization_id
        and role_row.authority_level < actor_authority$a$, $r$      from public.roles role_row
      where role_row.organization_id = actor_organization_id
        and role_row.archived_at is null
        and role_row.authority_level < actor_authority$r$);
    execute definition;
  end if;

  -- ... and refused if a stale form still sends it.
  definition := pg_get_functiondef(
    'app_private.assert_tenant_user_assignment(uuid,uuid,data_scope,uuid,uuid[],uuid[],text,uuid)'::regprocedure);
  if position('archived_at' in definition) = 0 then
    if position($a$  from public.roles role_row
  where role_row.id = target_role_id
    and role_row.organization_id = actor_organization_id;$a$ in definition) = 0 then
      raise exception 'assert_tenant_user_assignment anchor not found';
    end if;
    definition := replace(definition, $a$  from public.roles role_row
  where role_row.id = target_role_id
    and role_row.organization_id = actor_organization_id;$a$, $r$  from public.roles role_row
  where role_row.id = target_role_id
    and role_row.organization_id = actor_organization_id
    and role_row.archived_at is null;$r$);
    execute definition;
  end if;
end;
$patch$;

-- ---------------------------------------------------------------------------------------
-- Custom fields
-- ---------------------------------------------------------------------------------------

-- Whether the caller holds one of the listed roles; administrators always do.
create or replace function app_private.custom_field_role_allowed(target_role_keys text[])
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(cardinality(target_role_keys), 0) = 0
    or exists (
      select 1
      from public.user_role_assignments assignment_row
      join public.roles role_row on role_row.id = assignment_row.role_id
      where assignment_row.user_id = auth.uid()
        and assignment_row.active
        and (
          role_row.role_key = any(target_role_keys)
          or role_row.role_key in ('client_admin', 'business_owner', 'system_administrator')
        )
    );
$$;
revoke all on function app_private.custom_field_role_allowed(text[]) from public, anon;
grant execute on function app_private.custom_field_role_allowed(text[]) to authenticated;

create or replace function app_private.assert_custom_field_manager()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null
    or current_organization_id is null
    or not app_private.has_organization_wide_scope(current_organization_id)
    or not app_private.has_permission(current_organization_id, 'role.manage')
  then
    raise exception using errcode = '42501', message = 'CUSTOM_FIELD_MANAGE_PERMISSION_REQUIRED';
  end if;
  return current_organization_id;
end;
$$;
revoke all on function app_private.assert_custom_field_manager() from public, anon, authenticated;

create or replace function public.update_custom_field_definition(
  target_definition_id uuid,
  expected_version bigint,
  target_label text,
  target_help_text text,
  target_options jsonb,
  target_required boolean,
  target_visible_role_keys text[],
  target_editable_role_keys text[]
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid := app_private.assert_custom_field_manager();
  definition_row public.custom_field_definitions%rowtype;
  normalized_label text := btrim(coalesce(target_label, ''));
  normalized_help text := nullif(btrim(coalesce(target_help_text, '')), '');
  normalized_options jsonb := coalesce(target_options, '[]'::jsonb);
  visible_keys text[];
  editable_keys text[];
begin
  select coalesce(array_agg(distinct key order by key), '{}') into visible_keys
  from unnest(coalesce(target_visible_role_keys, '{}')) key where btrim(key) <> '';
  select coalesce(array_agg(distinct key order by key), '{}') into editable_keys
  from unnest(coalesce(target_editable_role_keys, '{}')) key where btrim(key) <> '';
  select * into definition_row from public.custom_field_definitions
  where id = target_definition_id and organization_id = current_organization_id
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'CUSTOM_FIELD_NOT_FOUND';
  end if;
  if definition_row.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'STALE_CUSTOM_FIELD_VERSION';
  end if;
  if char_length(normalized_label) not between 2 and 120
    or char_length(coalesce(normalized_help, '')) > 300
    or jsonb_typeof(normalized_options) <> 'array'
    or jsonb_array_length(normalized_options) > 100
    or (definition_row.field_type in ('SELECT', 'MULTI_SELECT') and jsonb_array_length(normalized_options) = 0)
    or (definition_row.field_type not in ('SELECT', 'MULTI_SELECT') and jsonb_array_length(normalized_options) <> 0)
    or cardinality(visible_keys) > 30 or cardinality(editable_keys) > 30
    -- Someone who cannot see a field cannot edit it.
    or (cardinality(visible_keys) > 0 and not editable_keys <@ visible_keys)
    or exists (
      select 1 from unnest(visible_keys || editable_keys) key
      where not exists (
        select 1 from public.roles role_row
        where role_row.organization_id = current_organization_id and role_row.role_key = key
      )
    )
  then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOM_FIELD_INPUT';
  end if;
  update public.custom_field_definitions
  set label = normalized_label,
      help_text = normalized_help,
      options = normalized_options,
      required = coalesce(target_required, false),
      visible_role_keys = visible_keys,
      editable_role_keys = editable_keys,
      version = version + 1
  where id = definition_row.id
  returning * into definition_row;
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    current_organization_id, auth.uid(), 'custom_field.updated', 'custom_field_definition',
    definition_row.id::text, jsonb_build_object(
      'label', normalized_label, 'required', definition_row.required,
      'visible_role_keys', visible_keys, 'editable_role_keys', editable_keys)
  );
  return jsonb_build_object('id', definition_row.id, 'version', definition_row.version);
end;
$$;
revoke all on function public.update_custom_field_definition(uuid, bigint, text, text, jsonb, boolean, text[], text[]) from public, anon;
grant execute on function public.update_custom_field_definition(uuid, bigint, text, text, jsonb, boolean, text[], text[]) to authenticated;

create or replace function public.reorder_custom_fields(
  target_module text,
  target_definition_ids uuid[]
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid := app_private.assert_custom_field_manager();
  normalized_module text := upper(btrim(coalesce(target_module, '')));
  module_count integer;
begin
  select count(*) into module_count from public.custom_field_definitions
  where organization_id = current_organization_id and upper(module) = normalized_module;
  if coalesce(cardinality(target_definition_ids), 0) <> module_count
    or module_count = 0
    or (select count(distinct requested.definition_id)
        from unnest(target_definition_ids) as requested(definition_id)) <> module_count
    or exists (
      select 1 from unnest(target_definition_ids) as requested(definition_id)
      where not exists (
        select 1 from public.custom_field_definitions definition_row
        where definition_row.id = requested.definition_id
          and definition_row.organization_id = current_organization_id
          and upper(definition_row.module) = normalized_module
      )
    )
  then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOM_FIELD_ORDER';
  end if;
  update public.custom_field_definitions definition_row
  set sort_order = ordered.position * 10
  from unnest(target_definition_ids) with ordinality as ordered(id, position)
  where definition_row.id = ordered.id
    and definition_row.organization_id = current_organization_id;
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    current_organization_id, auth.uid(), 'custom_field.reordered', 'custom_field_definition',
    normalized_module, jsonb_build_object('module', normalized_module, 'count', module_count)
  );
  return jsonb_build_object('module', normalized_module, 'count', module_count);
end;
$$;
revoke all on function public.reorder_custom_fields(text, uuid[]) from public, anon;
grant execute on function public.reorder_custom_fields(text, uuid[]) to authenticated;

do $patch$
declare
  definition text;
begin
  -- Administration page: the new columns, listed in display order.
  definition := pg_get_functiondef(
    'public.get_custom_field_administration_page(text,text,integer,integer)'::regprocedure);
  if position('sort_order' in definition) = 0 then
    if position($a$      order by module, label, id$a$ in definition) = 0
      or position($a$'annual_reminder', row.annual_reminder
      ) order by row.module, row.label, row.id)$a$ in definition) = 0 then
      raise exception 'get_custom_field_administration_page anchor not found';
    end if;
    definition := replace(definition, $a$      order by module, label, id$a$,
      $r$      order by module, sort_order, label, id$r$);
    definition := replace(definition, $a$'annual_reminder', row.annual_reminder
      ) order by row.module, row.label, row.id)$a$,
      $r$'annual_reminder', row.annual_reminder,
        'help_text', row.help_text, 'sort_order', row.sort_order,
        'visible_role_keys', to_jsonb(row.visible_role_keys),
        'editable_role_keys', to_jsonb(row.editable_role_keys)
      ) order by row.module, row.sort_order, row.label, row.id)$r$);
    execute definition;
  end if;

  -- Customer 360 edit form: visible fields only, with help text and whether each is editable.
  definition := pg_get_functiondef('public.get_customer_360_edit_data(uuid)'::regprocedure);
  if position('custom_field_role_allowed' in definition) = 0 then
    if position($a$        'required', definition_row.required,
        'value', value_row.value
      ) order by definition_row.label, definition_row.id)$a$ in definition) = 0
      or position($a$        and upper(definition_row.module) = 'CUSTOMERS'
        and definition_row.active
    ), '[]'::jsonb)$a$ in definition) = 0 then
      raise exception 'get_customer_360_edit_data anchor not found';
    end if;
    definition := replace(definition, $a$        'required', definition_row.required,
        'value', value_row.value
      ) order by definition_row.label, definition_row.id)$a$, $r$        'required', definition_row.required,
        'help_text', definition_row.help_text,
        'editable', app_private.custom_field_role_allowed(definition_row.editable_role_keys),
        'value', value_row.value
      ) order by definition_row.sort_order, definition_row.label, definition_row.id)$r$);
    definition := replace(definition, $a$        and upper(definition_row.module) = 'CUSTOMERS'
        and definition_row.active
    ), '[]'::jsonb)$a$, $r$        and upper(definition_row.module) = 'CUSTOMERS'
        and definition_row.active
        and app_private.custom_field_role_allowed(definition_row.visible_role_keys)
    ), '[]'::jsonb)$r$);
    execute definition;
  end if;

  -- Customer 360 overview.
  definition := pg_get_functiondef(
    'public.get_sales_consultant_customer_360_core(uuid)'::regprocedure);
  if position('custom_field_role_allowed' in definition) = 0 then
    if position($a$      and upper(definition_row.module) = 'CUSTOMERS'
      and definition_row.active
    order by definition_row.label, definition_row.id$a$ in definition) = 0 then
      raise exception 'get_sales_consultant_customer_360_core anchor not found';
    end if;
    definition := replace(definition, $a$      and upper(definition_row.module) = 'CUSTOMERS'
      and definition_row.active
    order by definition_row.label, definition_row.id$a$, $r$      and upper(definition_row.module) = 'CUSTOMERS'
      and definition_row.active
      and app_private.custom_field_role_allowed(definition_row.visible_role_keys)
    order by definition_row.sort_order, definition_row.label, definition_row.id$r$);
    execute definition;
  end if;

  -- Saving the edit form: a field the caller may not edit is left as it was.
  definition := pg_get_functiondef(
    'public.update_customer_360(uuid,timestamp with time zone,jsonb,uuid)'::regprocedure);
  if position('custom_field_role_allowed' in definition) = 0 then
    if position($a$    if not found then
      raise exception using errcode = '42501', message = 'CUSTOMER_CUSTOM_FIELD_SCOPE_DENIED';
    end if;$a$ in definition) = 0 then
      raise exception 'update_customer_360 anchor not found';
    end if;
    definition := replace(definition, $a$    if not found then
      raise exception using errcode = '42501', message = 'CUSTOMER_CUSTOM_FIELD_SCOPE_DENIED';
    end if;$a$, $r$    if not found then
      raise exception using errcode = '42501', message = 'CUSTOMER_CUSTOM_FIELD_SCOPE_DENIED';
    end if;
    if not app_private.custom_field_role_allowed(definition_row.editable_role_keys) then
      continue;
    end if;$r$);
    execute definition;
  end if;
end;
$patch$;
