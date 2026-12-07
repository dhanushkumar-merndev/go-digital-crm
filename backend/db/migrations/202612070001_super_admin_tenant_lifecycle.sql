-- Super Admin, part 1: tenant lifecycle.
--
-- * app_private.require_platform_admin(): one guard for every platform RPC (Super Admin role
--   with PLATFORM scope, and a satisfied MFA policy).
-- * The ONBOARDING access context now carries organization_id, so an onboarding Business
--   Owner can upload and re-read their company documents (crm-api checks it).
-- * Backup RPCs now require Super Admin MFA like every other platform action.
-- * Dealerships carry contact, address, dealer and plan details captured at creation.
-- * provision_tenant_owner takes an initial plan (its modules become entitlements) and the
--   optional details; a taken slug is reported as ORGANIZATION_SLUG_TAKEN.
-- * set_tenant_status suspends and reactivates a tenant, and reopens a rejected one.
-- * get_platform_dealership_page / _kpis / _admin_summary feed the Dealerships pages.

create or replace function app_private.require_platform_admin()
 returns void
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
begin
  if auth.uid() is null or not app_private.is_platform_admin() then
    raise exception using errcode = '42501', message = 'PLATFORM_ADMIN_REQUIRED';
  end if;
  if not app_private.mfa_policy_satisfied(null) then
    raise exception using errcode = '42501', message = 'PLATFORM_MFA_REQUIRED';
  end if;
end;
$function$;
revoke all on function app_private.require_platform_admin() from public;
grant execute on function app_private.require_platform_admin() to authenticated, service_role;

CREATE OR REPLACE FUNCTION app_private.get_access_context_with_legacy_policy()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET plan_cache_mode TO 'force_generic_plan'
AS $function$
declare
  profile_row public.profiles%rowtype;
  organization_row public.organizations%rowtype;
  role_row public.roles%rowtype;
  assignment_row public.user_role_assignments%rowtype;
  aal text;
  support_controller boolean := false;
  route_role_key text;
  mfa_required boolean;
  session_expires_at timestamptz;
  session_policy text;
begin
  if auth.uid() is null then
    return jsonb_build_object('authenticated', false, 'destination', 'LOGIN');
  end if;

  select * into profile_row from public.profiles where id = auth.uid();
  if not found or not profile_row.active or profile_row.deleted_at is not null then
    return jsonb_build_object('authenticated', true, 'destination', 'ACCOUNT_LOCKED');
  end if;

  aal := coalesce(auth.jwt()->>'aal', 'aal1');
  if profile_row.organization_id is null and app_private.is_platform_admin() then
    mfa_required := true;
    session_policy := 'SENSITIVE_5_HOURS';
    session_expires_at := app_private.current_session_expires_at(null);
    if session_expires_at is null or session_expires_at <= now() then
      return jsonb_build_object(
        'authenticated', true,
        'destination', 'LOGIN',
        'reason', 'SESSION_EXPIRED'
      );
    end if;
    if aal <> 'aal2' then
      return jsonb_build_object(
        'authenticated', true,
        'destination', 'MFA',
        'role_key', 'super-admin',
        'tenant_status', null,
        'mfa_required', true,
        'mfa_satisfied', false,
        'session_expires_at', session_expires_at,
        'session_policy', session_policy
      );
    end if;
    return jsonb_build_object(
      'authenticated', true,
      'destination', 'CRM',
      'user_id', profile_row.id,
      'role_key', 'super-admin',
      'tenant_status', null,
      'mfa_required', true,
      'mfa_satisfied', true,
      'session_expires_at', session_expires_at,
      'session_policy', session_policy
    );
  end if;

  select * into organization_row
  from public.organizations
  where id = profile_row.organization_id;
  if not found or organization_row.status in ('SUSPENDED', 'REJECTED', 'SOFT_DELETED') or organization_row.deleted_at is not null then
    return jsonb_build_object('authenticated', true, 'destination', 'ACCOUNT_LOCKED');
  end if;

  select assignment_source.* into assignment_row
  from public.user_role_assignments assignment_source
  join public.roles role_source
    on role_source.id = assignment_source.role_id
   and role_source.organization_id = assignment_source.organization_id
  where assignment_source.user_id = auth.uid()
    and assignment_source.organization_id = profile_row.organization_id
    and assignment_source.active
  order by role_source.authority_level desc
  limit 1;
  if not found then
    return jsonb_build_object('authenticated', true, 'destination', 'NO_ROLE');
  end if;
  select * into role_row
  from public.roles
  where id = assignment_row.role_id
    and organization_id = assignment_row.organization_id;

  route_role_key := case role_row.role_key
    when 'telecaller_bdc' then 'telecaller'
    when 'inventory_manager' then 'inventory'
    when 'finance_manager' then 'finance'
    when 'insurance_manager' then 'insurance'
    when 'rto_manager' then 'rto'
    when 'exchange_manager' then 'exchange'
    when 'delivery_manager' then 'delivery'
    when 'customer_relationship_manager' then 'customer-care'
    when 'digital_marketing_manager' then 'digital-marketing'
    when 'digital_marketing_executive' then 'digital-marketing'
    else replace(role_row.role_key, '_', '-')
  end;

  mfa_required := app_private.requires_mfa(profile_row.organization_id);
  session_policy := case
    when mfa_required then 'SENSITIVE_5_HOURS'
    else 'STANDARD_7_DAYS'
  end;
  session_expires_at := app_private.current_session_expires_at(profile_row.organization_id);
  if session_expires_at is null or session_expires_at <= now() then
    return jsonb_build_object(
      'authenticated', true,
      'destination', 'LOGIN',
      'reason', 'SESSION_EXPIRED'
    );
  end if;

  if mfa_required and aal <> 'aal2' then
    return jsonb_build_object(
      'authenticated', true,
      'destination', 'MFA',
      'role_key', route_role_key,
      'mfa_required', true,
      'mfa_satisfied', false,
      'session_expires_at', session_expires_at,
      'session_policy', session_policy
    );
  end if;

  if organization_row.status in ('ONBOARDING', 'UNDER_REVIEW', 'CHANGES_REQUIRED') then
    return jsonb_build_object(
      'authenticated', true,
      'destination', 'ONBOARDING',
      'organization_id', organization_row.id,
      'tenant_status', organization_row.status,
      'role_key', route_role_key,
      'mfa_required', mfa_required,
      'mfa_satisfied', aal = 'aal2',
      'session_expires_at', session_expires_at,
      'session_policy', session_policy
    );
  end if;

  if organization_row.status = 'SUPPORT_MAINTENANCE' then
    support_controller := app_private.is_tenant_support_controller(organization_row.id);
    if not support_controller then
      return jsonb_build_object(
        'authenticated', true,
        'destination', 'MAINTENANCE',
        'tenant_status', organization_row.status,
        'role_key', route_role_key,
        'session_expires_at', session_expires_at,
        'session_policy', session_policy
      );
    end if;
  elsif organization_row.status <> 'ACTIVE' then
    return jsonb_build_object('authenticated', true, 'destination', 'ACCOUNT_LOCKED');
  end if;

  return jsonb_build_object(
    'authenticated', true,
    'destination', 'CRM',
    'user_id', profile_row.id,
    'organization_id', organization_row.id,
    'tenant_status', organization_row.status,
    'role_key', route_role_key,
    'data_scope', assignment_row.data_scope,
    'mfa_required', mfa_required,
    'mfa_satisfied', aal = 'aal2',
    'support_controller', support_controller,
    'session_expires_at', session_expires_at,
    'session_policy', session_policy
  );
end;
$function$
;

CREATE OR REPLACE FUNCTION public.get_backup_overview()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform app_private.require_platform_admin();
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
$function$
;

CREATE OR REPLACE FUNCTION public.request_backup_run()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare run_id uuid;
begin
  perform app_private.require_platform_admin();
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
$function$
;

CREATE OR REPLACE FUNCTION public.request_database_restore(target_reason text, target_restore_to timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare request_id uuid;
begin
  perform app_private.require_platform_admin();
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
$function$
;

CREATE OR REPLACE FUNCTION public.resolve_restore_request(target_request_id uuid, target_status text, target_note text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform app_private.require_platform_admin();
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
$function$
;

-- ------------------------------------------------------------------ dealership details

alter table public.organizations
  add column if not exists primary_phone text,
  add column if not exists contact_email text,
  add column if not exists country text,
  add column if not exists state text,
  add column if not exists city text,
  add column if not exists dealer_oem text,
  add column if not exists dealer_code text,
  add column if not exists sales_contact text,
  add column if not exists platform_notes text,
  add column if not exists plan_id uuid references public.subscription_plans (id);

alter table public.organizations
  add constraint organizations_platform_details_check check (
    (primary_phone is null or char_length(primary_phone) <= 20)
    and (contact_email is null or char_length(contact_email) <= 254)
    and (country is null or char_length(country) <= 80)
    and (state is null or char_length(state) <= 80)
    and (city is null or char_length(city) <= 80)
    and (dealer_oem is null or char_length(dealer_oem) <= 120)
    and (dealer_code is null or char_length(dealer_code) <= 60)
    and (sales_contact is null or char_length(sales_contact) <= 160)
    and (platform_notes is null or char_length(platform_notes) <= 1000)
  );

create index if not exists organizations_plan_idx
  on public.organizations (plan_id) where plan_id is not null;
create index if not exists organizations_status_created_idx
  on public.organizations (status, created_at desc, id);

-- ------------------------------------------------------------------ provisioning v2

drop function if exists public.provision_tenant_owner(uuid, uuid, text, text, text, text, text, text, uuid);

create or replace function public.provision_tenant_owner(
  target_actor_id uuid,
  target_owner_user_id uuid,
  target_owner_email text,
  target_owner_name text,
  target_organization_name text,
  target_organization_slug text,
  target_legal_name text,
  target_gst_number text,
  target_request_id uuid,
  target_plan_id uuid default null,
  target_details jsonb default '{}'::jsonb
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare created_organization_id uuid;
declare business_owner_role_id uuid;
declare normalized_owner_email text;
declare normalized_gst_number text;
declare details jsonb := coalesce(target_details, '{}'::jsonb);
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if not exists (
    select 1
    from public.profiles actor_profile
    join public.user_role_assignments actor_assignment
      on actor_assignment.user_id = actor_profile.id
     and actor_assignment.active
     and actor_assignment.data_scope = 'PLATFORM'
    join public.roles actor_role
      on actor_role.id = actor_assignment.role_id
     and actor_role.organization_id is null
     and actor_role.role_key = 'super_admin'
    where actor_profile.id = target_actor_id
      and actor_profile.organization_id is null
      and actor_profile.active
      and actor_profile.deleted_at is null
  ) then
    raise exception using errcode = '42501', message = 'SUPER_ADMIN_REQUIRED';
  end if;
  if char_length(btrim(coalesce(target_organization_name, ''))) not between 2 and 160
    or target_organization_slug !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'
    or char_length(target_organization_slug) not between 3 and 63
    or char_length(btrim(coalesce(target_owner_name, ''))) not between 2 and 160
    or jsonb_typeof(details) <> 'object'
  then
    raise exception using errcode = '22023', message = 'INVALID_TENANT_IDENTITY';
  end if;
  normalized_owner_email := lower(btrim(coalesce(target_owner_email, '')));
  if char_length(normalized_owner_email) > 254
    or normalized_owner_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
  then
    raise exception using errcode = '22023', message = 'INVALID_OWNER_EMAIL';
  end if;
  normalized_gst_number := nullif(upper(btrim(coalesce(target_gst_number, ''))), '');
  if normalized_gst_number is not null
    and normalized_gst_number !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'
  then
    raise exception using errcode = '22023', message = 'INVALID_GST_NUMBER';
  end if;
  if target_plan_id is not null and not exists (
    select 1 from public.subscription_plans plan_row
    where plan_row.id = target_plan_id and plan_row.active
  ) then
    raise exception using errcode = '22023', message = 'PLAN_NOT_FOUND';
  end if;
  if not exists (
    select 1
    from auth.users auth_user
    where auth_user.id = target_owner_user_id
      and lower(auth_user.email) = normalized_owner_email
  ) or exists (
    select 1 from public.profiles profile_row where profile_row.id = target_owner_user_id
  ) then
    raise exception using errcode = '23505', message = 'OWNER_IDENTITY_ALREADY_PROVISIONED';
  end if;
  if exists (
    select 1 from public.organizations organization_row
    where organization_row.slug = target_organization_slug
  ) then
    raise exception using errcode = '23505', message = 'ORGANIZATION_SLUG_TAKEN';
  end if;

  insert into public.organizations (
    name, slug, legal_name, gst_number, status, plan_id,
    primary_phone, contact_email, country, state, city,
    dealer_oem, dealer_code, sales_contact, platform_notes
  ) values (
    btrim(target_organization_name),
    target_organization_slug,
    nullif(btrim(coalesce(target_legal_name, '')), ''),
    normalized_gst_number,
    'ONBOARDING',
    target_plan_id,
    nullif(btrim(details->>'primary_phone'), ''),
    nullif(lower(btrim(details->>'contact_email')), ''),
    nullif(btrim(details->>'country'), ''),
    nullif(btrim(details->>'state'), ''),
    nullif(btrim(details->>'city'), ''),
    nullif(btrim(details->>'dealer_oem'), ''),
    nullif(btrim(details->>'dealer_code'), ''),
    nullif(btrim(details->>'sales_contact'), ''),
    nullif(btrim(details->>'notes'), '')
  ) returning id into created_organization_id;

  insert into public.profiles (
    id, organization_id, full_name, email, phone, active, mfa_required
  ) values (
    target_owner_user_id,
    created_organization_id,
    btrim(target_owner_name),
    normalized_owner_email,
    nullif(btrim(details->>'owner_phone'), ''),
    true,
    true
  );
  update public.organizations
  set primary_owner_id = target_owner_user_id, updated_at = now()
  where id = created_organization_id;

  perform public.provision_default_roles(created_organization_id);
  select role_row.id into business_owner_role_id
  from public.roles role_row
  where role_row.organization_id = created_organization_id
    and role_row.role_key = 'business_owner';
  if business_owner_role_id is null then
    raise exception using errcode = 'P0002', message = 'BUSINESS_OWNER_ROLE_NOT_PROVISIONED';
  end if;
  insert into public.user_role_assignments (
    organization_id, user_id, role_id, data_scope, selected_branch_ids, active, granted_by
  ) values (
    created_organization_id, target_owner_user_id, business_owner_role_id,
    'ORGANIZATION', '{}'::uuid[], true, target_actor_id
  );

  -- The plan's modules become the tenant's starting entitlements.
  if target_plan_id is not null then
    insert into public.organization_module_entitlements (organization_id, module_id, enabled, limits)
    select created_organization_id, plan_module.module_id, true, plan_module.limits
    from public.plan_modules plan_module
    join public.modules module_row on module_row.id = plan_module.module_id
    where plan_module.plan_id = target_plan_id
    on conflict (organization_id, module_id) do nothing;
  end if;

  insert into public.tenant_status_history (
    organization_id, from_status, to_status, changed_by, reason
  ) values (
    created_organization_id, null, 'ONBOARDING', target_actor_id,
    'Tenant and initial Business Owner securely provisioned'
  );
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    created_organization_id, target_actor_id, 'tenant.owner_provisioned',
    'organization', created_organization_id::text, target_request_id,
    jsonb_build_object(
      'owner_id', target_owner_user_id,
      'owner_email', normalized_owner_email,
      'plan_id', target_plan_id,
      'platform', true
    )
  );
  return jsonb_build_object(
    'organization_id', created_organization_id,
    'owner_user_id', target_owner_user_id,
    'status', 'ONBOARDING'
  );
end;
$function$;
revoke all on function public.provision_tenant_owner(uuid, uuid, text, text, text, text, text, text, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.provision_tenant_owner(uuid, uuid, text, text, text, text, text, text, uuid, uuid, jsonb) to service_role;

-- ------------------------------------------------------------------ suspend / reactivate

create or replace function public.set_tenant_status(
  target_organization_id uuid,
  target_status public.tenant_status,
  target_reason text,
  target_request_id uuid default null
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare organization_row public.organizations%rowtype;
declare next_status public.tenant_status;
declare revoked_sessions integer := 0;
declare normalized_reason text := btrim(coalesce(target_reason, ''));
begin
  perform app_private.require_platform_admin();
  if char_length(normalized_reason) not between 5 and 1000 then
    raise exception using errcode = '22023', message = 'REASON_REQUIRED';
  end if;
  select * into organization_row
  from public.organizations
  where id = target_organization_id
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'PLATFORM_DEALERSHIP_NOT_FOUND';
  end if;
  if organization_row.deleted_at is not null or organization_row.status = 'SOFT_DELETED' then
    raise exception using errcode = 'PT409', message = 'TENANT_SOFT_DELETED';
  end if;
  if organization_row.status = 'SUPPORT_MAINTENANCE' then
    raise exception using errcode = 'PT409', message = 'END_SUPPORT_SESSION_FIRST';
  end if;

  if target_status = 'SUSPENDED' then
    if organization_row.status = 'SUSPENDED' then
      raise exception using errcode = 'PT409', message = 'TENANT_ALREADY_SUSPENDED';
    end if;
    next_status := 'SUSPENDED';
  elsif target_status = 'ACTIVE' then
    if organization_row.status <> 'SUSPENDED' then
      raise exception using errcode = 'PT409', message = 'TENANT_NOT_SUSPENDED';
    end if;
    -- Reactivation returns the tenant to where it was before the suspension, so a
    -- dealership suspended mid-onboarding is not skipped past review.
    select history_row.from_status into next_status
    from public.tenant_status_history history_row
    where history_row.organization_id = target_organization_id
      and history_row.to_status = 'SUSPENDED'
      and history_row.from_status is not null
      and history_row.from_status not in ('SUSPENDED', 'SOFT_DELETED', 'SUPPORT_MAINTENANCE')
    order by history_row.created_at desc
    limit 1;
    next_status := coalesce(next_status, 'ACTIVE');
  elsif target_status = 'CHANGES_REQUIRED' then
    if organization_row.status <> 'REJECTED' then
      raise exception using errcode = 'PT409', message = 'ONLY_REJECTED_TENANTS_REOPEN';
    end if;
    next_status := 'CHANGES_REQUIRED';
  else
    raise exception using errcode = '22023', message = 'TENANT_STATUS_CHANGE_NOT_ALLOWED';
  end if;

  update public.organizations
  set status = next_status, updated_at = now()
  where id = target_organization_id;

  if next_status = 'SUSPENDED' then
    -- Signed-in staff lose their sessions now instead of at the next access check.
    with removed as (
      delete from auth.sessions session_row
      using public.profiles profile_row
      where profile_row.organization_id = target_organization_id
        and session_row.user_id = profile_row.id
      returning 1
    )
    select count(*)::integer into revoked_sessions from removed;
  end if;

  insert into public.tenant_status_history (
    organization_id, from_status, to_status, changed_by, reason
  ) values (
    target_organization_id, organization_row.status, next_status, auth.uid(), normalized_reason
  );
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    target_organization_id, auth.uid(),
    case next_status
      when 'SUSPENDED' then 'tenant.suspended'
      when 'CHANGES_REQUIRED' then 'tenant.reopened'
      else 'tenant.reactivated'
    end,
    'organization', target_organization_id::text, target_request_id,
    jsonb_build_object(
      'from_status', organization_row.status,
      'to_status', next_status,
      'reason', normalized_reason,
      'revoked_sessions', revoked_sessions,
      'platform', true
    )
  );
  return jsonb_build_object(
    'organization_id', target_organization_id,
    'from_status', organization_row.status,
    'status', next_status,
    'revoked_sessions', revoked_sessions
  );
end;
$function$;
revoke all on function public.set_tenant_status(uuid, public.tenant_status, text, uuid) from public, anon;
grant execute on function public.set_tenant_status(uuid, public.tenant_status, text, uuid) to authenticated, service_role;

-- ------------------------------------------------------------------ dealership list

drop function if exists public.get_platform_dealership_kpis();
create or replace function public.get_platform_dealership_kpis()
 returns table(
   total bigint, active bigint, onboarding bigint, attention bigint,
   under_review bigint, suspended bigint, soft_deleted bigint, rejected bigint
 )
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
#variable_conflict use_column
begin
  perform app_private.require_platform_admin();
  return query
  select
    count(*)::bigint,
    count(*) filter (where status = 'ACTIVE')::bigint,
    count(*) filter (where status in ('ONBOARDING', 'UNDER_REVIEW', 'CHANGES_REQUIRED'))::bigint,
    count(*) filter (where status in ('SUSPENDED', 'REJECTED', 'SOFT_DELETED'))::bigint,
    count(*) filter (where status = 'UNDER_REVIEW')::bigint,
    count(*) filter (where status = 'SUSPENDED')::bigint,
    count(*) filter (where status = 'SOFT_DELETED' or deleted_at is not null)::bigint,
    count(*) filter (where status = 'REJECTED')::bigint
  from public.organizations;
end;
$function$;
revoke all on function public.get_platform_dealership_kpis() from public, anon;
grant execute on function public.get_platform_dealership_kpis() to authenticated, service_role;

create or replace function public.get_platform_dealership_page(
  target_search text default null,
  target_status text default null,
  target_plan_id uuid default null,
  target_state text default null,
  target_created_from date default null,
  target_created_to date default null,
  target_sort text default 'created_desc',
  target_page integer default 1,
  target_page_size integer default 25
)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare page_size integer := case when target_page_size in (25, 50, 100) then target_page_size else 25 end;
declare page_number integer := greatest(coalesce(target_page, 1), 1);
declare search_text text := nullif(btrim(coalesce(target_search, '')), '');
declare status_filter text := nullif(upper(btrim(coalesce(target_status, ''))), '');
declare sort_key text := coalesce(target_sort, 'created_desc');
declare total_count bigint;
declare rows_data jsonb;
begin
  perform app_private.require_platform_admin();
  if status_filter = 'ALL' then status_filter := null; end if;
  if sort_key not in ('created_desc', 'created_asc', 'name_asc', 'name_desc', 'activity_desc') then
    raise exception using errcode = '22023', message = 'INVALID_SORT';
  end if;

  with filtered as materialized (
    select organization_row.*
    from public.organizations organization_row
    where (status_filter is null or organization_row.status::text = status_filter)
      -- Soft-deleted tenants appear only when asked for, so the list and the KPI agree.
      and (status_filter = 'SOFT_DELETED' or organization_row.deleted_at is null)
      and (target_plan_id is null or organization_row.plan_id = target_plan_id)
      and (target_state is null or organization_row.state ilike btrim(target_state))
      and (target_created_from is null
        or organization_row.created_at >= timezone('Asia/Kolkata', target_created_from::timestamp))
      and (target_created_to is null
        or organization_row.created_at < timezone('Asia/Kolkata', (target_created_to + 1)::timestamp))
      and (
        search_text is null
        or organization_row.name ilike '%' || search_text || '%'
        or organization_row.slug ilike '%' || search_text || '%'
        or organization_row.legal_name ilike '%' || search_text || '%'
        or organization_row.id::text = lower(search_text)
        or exists (
          select 1 from public.profiles owner_row
          where owner_row.id = organization_row.primary_owner_id
            and (owner_row.email ilike '%' || search_text || '%'
              or owner_row.phone ilike '%' || search_text || '%')
        )
      )
  ), counted as (
    select count(*) as n from filtered
  ), page_rows as materialized (
    select filtered.*,
      (select max(audit_row.created_at) from public.audit_logs audit_row
        where audit_row.organization_id = filtered.id) as last_activity_at
    from filtered
    order by
      case when sort_key = 'name_asc' then filtered.name end asc,
      case when sort_key = 'name_desc' then filtered.name end desc,
      case when sort_key = 'created_asc' then filtered.created_at end asc,
      case when sort_key in ('created_desc', 'activity_desc') then filtered.created_at end desc,
      filtered.id
    limit page_size offset (page_number - 1) * page_size
  )
  select
    (select n from counted),
    coalesce(jsonb_agg(jsonb_build_object(
      'id', page_rows.id,
      'name', page_rows.name,
      'slug', page_rows.slug,
      'legal_name', page_rows.legal_name,
      'status', page_rows.status,
      'created_at', page_rows.created_at,
      'deleted_at', page_rows.deleted_at,
      'primary_phone', page_rows.primary_phone,
      'contact_email', page_rows.contact_email,
      'state', page_rows.state,
      'city', page_rows.city,
      'owner', (
        select jsonb_build_object('id', owner_row.id, 'full_name', owner_row.full_name,
          'email', owner_row.email, 'phone', owner_row.phone)
        from public.profiles owner_row where owner_row.id = page_rows.primary_owner_id
      ),
      'plan', (
        select jsonb_build_object('id', plan_row.id, 'name', plan_row.name)
        from public.subscription_plans plan_row where plan_row.id = page_rows.plan_id
      ),
      'branch_count', (
        select count(*) from public.branches branch_row
        where branch_row.organization_id = page_rows.id and branch_row.active and branch_row.deleted_at is null
      ),
      'user_count', (
        select count(*) from public.profiles profile_row
        where profile_row.organization_id = page_rows.id and profile_row.active and profile_row.deleted_at is null
      ),
      'module_count', (
        select count(*) from public.organization_module_entitlements entitlement_row
        where entitlement_row.organization_id = page_rows.id and entitlement_row.enabled
          and (entitlement_row.valid_until is null or entitlement_row.valid_until > now())
      ),
      'credit_balance', coalesce((
        select balance_row.balance from public.credit_balances balance_row
        where balance_row.organization_id = page_rows.id and balance_row.ledger_kind = 'AI'
      ), 0),
      'last_activity_at', page_rows.last_activity_at
    ) order by
      case when sort_key = 'activity_desc' then page_rows.last_activity_at end desc nulls last,
      case when sort_key = 'name_asc' then page_rows.name end asc,
      case when sort_key = 'name_desc' then page_rows.name end desc,
      case when sort_key = 'created_asc' then page_rows.created_at end asc,
      case when sort_key in ('created_desc', 'activity_desc') then page_rows.created_at end desc,
      page_rows.id), '[]'::jsonb)
  into total_count, rows_data
  from page_rows;

  return jsonb_build_object('rows', rows_data, 'total', coalesce(total_count, 0));
end;
$function$;
revoke all on function public.get_platform_dealership_page(text, text, uuid, text, date, date, text, integer, integer) from public, anon;
grant execute on function public.get_platform_dealership_page(text, text, uuid, text, date, date, text, integer, integer) to authenticated, service_role;

-- What the dealership detail page adds on top of get_platform_dealership_detail: the
-- platform-side record (contacts, plan, modules, credits, status history, integrations).
create or replace function public.get_platform_dealership_admin_summary(target_organization_id uuid)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare organization_row public.organizations%rowtype;
begin
  perform app_private.require_platform_admin();
  select * into organization_row from public.organizations where id = target_organization_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'PLATFORM_DEALERSHIP_NOT_FOUND';
  end if;
  return jsonb_build_object(
    'organization', jsonb_build_object(
      'id', organization_row.id,
      'name', organization_row.name,
      'slug', organization_row.slug,
      'status', organization_row.status,
      'deleted_at', organization_row.deleted_at,
      'primary_phone', organization_row.primary_phone,
      'contact_email', organization_row.contact_email,
      'country', organization_row.country,
      'state', organization_row.state,
      'city', organization_row.city,
      'dealer_oem', organization_row.dealer_oem,
      'dealer_code', organization_row.dealer_code,
      'sales_contact', organization_row.sales_contact,
      'platform_notes', organization_row.platform_notes
    ),
    'plan', (
      select jsonb_build_object('id', plan_row.id, 'name', plan_row.name, 'active', plan_row.active)
      from public.subscription_plans plan_row where plan_row.id = organization_row.plan_id
    ),
    'modules', coalesce((
      select jsonb_agg(jsonb_build_object(
        'module_id', module_row.id,
        'module_key', module_row.module_key,
        'name', module_row.name,
        'enabled', entitlement_row.enabled,
        'valid_until', entitlement_row.valid_until
      ) order by module_row.name)
      from public.organization_module_entitlements entitlement_row
      join public.modules module_row on module_row.id = entitlement_row.module_id
      where entitlement_row.organization_id = target_organization_id
    ), '[]'::jsonb),
    'credit_balance', coalesce((
      select balance_row.balance from public.credit_balances balance_row
      where balance_row.organization_id = target_organization_id and balance_row.ledger_kind = 'AI'
    ), 0),
    'status_history', coalesce((
      select jsonb_agg(item order by item->>'created_at' desc)
      from (
        select jsonb_build_object(
          'id', history_row.id,
          'from_status', history_row.from_status,
          'to_status', history_row.to_status,
          'reason', history_row.reason,
          'created_at', history_row.created_at,
          'changed_by', actor_row.full_name
        ) as item
        from public.tenant_status_history history_row
        left join public.profiles actor_row on actor_row.id = history_row.changed_by
        where history_row.organization_id = target_organization_id
        order by history_row.created_at desc
        limit 20
      ) recent
    ), '[]'::jsonb),
    'integrations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'provider', grouped.provider,
        'connections', grouped.connections,
        'failing', grouped.failing
      ) order by grouped.provider)
      from (
        select account_row.provider_key as provider,
          count(*)::integer as connections,
          count(*) filter (where account_row.status = 'ERROR')::integer as failing
        from public.connected_accounts account_row
        where account_row.organization_id = target_organization_id
          and account_row.deleted_at is null
        group by account_row.provider_key
      ) grouped
    ), '[]'::jsonb),
    'support', (
      select jsonb_build_object('id', session_row.id, 'expires_at', session_row.expires_at)
      from public.support_sessions session_row
      where session_row.organization_id = target_organization_id
        and session_row.ended_at is null and session_row.expires_at > now()
      limit 1
    )
  );
end;
$function$;
revoke all on function public.get_platform_dealership_admin_summary(uuid) from public, anon;
grant execute on function public.get_platform_dealership_admin_summary(uuid) to authenticated, service_role;

-- Platform fields a Super Admin may correct after creation.
create or replace function public.update_platform_dealership(
  target_organization_id uuid,
  target_details jsonb,
  target_request_id uuid default null
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare details jsonb := coalesce(target_details, '{}'::jsonb);
declare before_row jsonb;
begin
  perform app_private.require_platform_admin();
  if jsonb_typeof(details) <> 'object' then
    raise exception using errcode = '22023', message = 'INVALID_DETAILS';
  end if;
  select to_jsonb(organization_row) - 'google_review_url' into before_row
  from public.organizations organization_row
  where organization_row.id = target_organization_id
  for update;
  if before_row is null then
    raise exception using errcode = 'P0002', message = 'PLATFORM_DEALERSHIP_NOT_FOUND';
  end if;
  if details ? 'name' and char_length(btrim(details->>'name')) not between 2 and 160 then
    raise exception using errcode = '22023', message = 'INVALID_TENANT_IDENTITY';
  end if;
  update public.organizations organization_row set
    name = case when details ? 'name' then btrim(details->>'name') else organization_row.name end,
    primary_phone = case when details ? 'primary_phone' then nullif(btrim(details->>'primary_phone'), '') else organization_row.primary_phone end,
    contact_email = case when details ? 'contact_email' then nullif(lower(btrim(details->>'contact_email')), '') else organization_row.contact_email end,
    country = case when details ? 'country' then nullif(btrim(details->>'country'), '') else organization_row.country end,
    state = case when details ? 'state' then nullif(btrim(details->>'state'), '') else organization_row.state end,
    city = case when details ? 'city' then nullif(btrim(details->>'city'), '') else organization_row.city end,
    dealer_oem = case when details ? 'dealer_oem' then nullif(btrim(details->>'dealer_oem'), '') else organization_row.dealer_oem end,
    dealer_code = case when details ? 'dealer_code' then nullif(btrim(details->>'dealer_code'), '') else organization_row.dealer_code end,
    sales_contact = case when details ? 'sales_contact' then nullif(btrim(details->>'sales_contact'), '') else organization_row.sales_contact end,
    platform_notes = case when details ? 'notes' then nullif(btrim(details->>'notes'), '') else organization_row.platform_notes end,
    updated_at = now()
  where organization_row.id = target_organization_id;
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    target_organization_id, auth.uid(), 'tenant.platform_details_updated', 'organization',
    target_organization_id::text, target_request_id,
    jsonb_build_object('changed', details, 'platform', true)
  );
  return jsonb_build_object('organization_id', target_organization_id);
end;
$function$;
revoke all on function public.update_platform_dealership(uuid, jsonb, uuid) from public, anon;
grant execute on function public.update_platform_dealership(uuid, jsonb, uuid) to authenticated, service_role;
