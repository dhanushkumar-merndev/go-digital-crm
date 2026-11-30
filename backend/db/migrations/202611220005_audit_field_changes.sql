-- Audit trail: old and new value of the fields that matter.
--
-- The QA checklist asks the audit log to show who changed what, from which value to which
-- value. Business functions already write their own audit rows (lead.reassigned,
-- booking.payment_recorded, ...), but most only say that something happened. This adds a
-- trigger on the critical tables that writes one audit row per change with
--   metadata.changes = { "<field>": { "from": <old>, "to": <new> } }
-- and only when a watched field really changed, so ordinary saves add nothing.
--
-- The values go in metadata rather than new columns, so get_audit_log_page and every
-- reader keep working unchanged; the audit detail sheet renders `changes` as a table.
--
-- Watched:
--   user_role_assignments  role, scope, branches, active            (access)
--   user_branch_access     active                                   (branch access)
--   role_permissions       grant / revoke                           (permissions)
--   profiles               active, mfa_required                     (user enabled, MFA)
--   leads                  owner, stage, temperature, lost reason
--   quotations             status, approval status, total, owner
--   bookings               status, amount, total, owner
--   approvals              status, approver
-- Secrets and personal data (phone, email, payloads) are never copied into the audit row.

create function app_private.audit_field_changes()
returns trigger
language plpgsql security definer set search_path to ''
as $$
declare
  watched text[] := tg_argv;
  old_row jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  new_row jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  current_row jsonb := coalesce(new_row, old_row);
  changes jsonb := '{}'::jsonb;
  field text;
begin
  foreach field in array watched loop
    if (old_row -> field) is distinct from (new_row -> field) then
      changes := changes || jsonb_build_object(field,
        jsonb_build_object('from', old_row -> field, 'to', new_row -> field));
    end if;
  end loop;
  if changes = '{}'::jsonb or (current_row ->> 'organization_id') is null then
    return null;
  end if;

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    branch_id, metadata)
  values (
    (current_row ->> 'organization_id')::uuid,
    auth.uid(),
    tg_table_name || case tg_op when 'INSERT' then '.created' when 'DELETE' then '.removed'
      else '.changed' end,
    tg_table_name,
    coalesce(current_row ->> 'id', current_row ->> 'user_id'),
    case when current_row ? 'branch_id' then (current_row ->> 'branch_id')::uuid end,
    jsonb_build_object('changes', changes, 'source', 'field_trigger')
  );
  return null;
end;
$$;

-- role_permissions has no organisation column; it is taken from the role.
create function app_private.audit_role_permission_changes()
returns trigger
language plpgsql security definer set search_path to ''
as $$
declare
  role_row public.roles%rowtype;
  key text;
  target_role uuid := coalesce(new.role_id, old.role_id);
  target_permission uuid := coalesce(new.permission_id, old.permission_id);
begin
  -- Default grants made by provisioning and role-preset triggers (no signed-in user) are
  -- not audited one by one; provision_default_roles writes its own summary row.
  if auth.uid() is null then
    return null;
  end if;
  select * into role_row from public.roles where id = target_role;
  if role_row.organization_id is null then
    return null;
  end if;
  select permission_key into key from public.permissions where id = target_permission;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    metadata)
  values (
    role_row.organization_id,
    auth.uid(),
    case tg_op when 'INSERT' then 'role_permission.granted' else 'role_permission.revoked' end,
    'role',
    role_row.id::text,
    jsonb_build_object(
      'role_key', role_row.role_key,
      'source', 'field_trigger',
      'changes', jsonb_build_object(key, jsonb_build_object(
        'from', tg_op = 'DELETE', 'to', tg_op = 'INSERT'))
    )
  );
  return null;
end;
$$;

create trigger audit_user_role_assignment_changes
  after insert or update or delete on public.user_role_assignments
  for each row execute function app_private.audit_field_changes(
    'role_id', 'data_scope', 'scope_branch_id', 'selected_branch_ids', 'active');

create trigger audit_user_branch_access_changes
  after insert or update or delete on public.user_branch_access
  for each row execute function app_private.audit_field_changes('branch_id', 'active');

create trigger audit_profile_changes
  after update on public.profiles
  for each row execute function app_private.audit_field_changes('active', 'mfa_required');

create trigger audit_lead_changes
  after update on public.leads
  for each row execute function app_private.audit_field_changes(
    'assigned_user_id', 'lifecycle_status', 'temperature', 'lost_reason', 'team_id', 'branch_id');

create trigger audit_quotation_changes
  after update on public.quotations
  for each row execute function app_private.audit_field_changes(
    'status', 'approval_status', 'total_amount', 'assigned_user_id');

create trigger audit_booking_changes
  after update on public.bookings
  for each row execute function app_private.audit_field_changes(
    'status', 'booking_amount', 'total_value', 'assigned_user_id');

create trigger audit_approval_changes
  after update on public.approvals
  for each row execute function app_private.audit_field_changes(
    'status', 'current_approver_id');

create trigger audit_role_permission_changes
  after insert or delete on public.role_permissions
  for each row execute function app_private.audit_role_permission_changes();
