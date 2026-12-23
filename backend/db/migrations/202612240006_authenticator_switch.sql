-- One platform switch for authenticator codes (owner decision 2026-12-23): off for every role while
-- clients test, on again from Super Admin -> Platform Settings. Off means nobody is asked for a code;
-- authenticators already set up are kept, and the sign-in lengths do not change.

-- A missing setting means on, so losing the row can never open the gate.
create or replace function app_private.mfa_enforced()
returns boolean language sql stable security definer set search_path to '' as $$
  select coalesce((select s.value <> 'false'::jsonb from public.platform_settings s
    where s.key = 'authenticator_code_enforced'), true);
$$;
revoke all on function app_private.mfa_enforced() from public, anon;
grant execute on function app_private.mfa_enforced() to authenticated, service_role;

create or replace function pg_temp.patch(target regprocedure, old_text text, new_text text, expected integer default 1)
returns void language plpgsql as $$
declare
  body text := pg_get_functiondef(target);
  found integer := (length(body) - length(replace(body, old_text, ''))) / length(old_text);
begin
  if found <> expected then
    raise exception '% anchor found % times, expected %: %', target, found, expected, old_text;
  end if;
  execute replace(body, old_text, new_text);
end;
$$;

do $$
begin
  if pg_get_functiondef('app_private.requires_mfa(uuid)'::regprocedure) like '%mfa_enforced%' then
    return;
  end if;
  perform pg_temp.patch('app_private.requires_mfa(uuid)',
    '  if app_private.sensitive_session(target_organization_id) then',
    E'  if not app_private.mfa_enforced() then\n    return false;\n  end if;\n  if app_private.sensitive_session(target_organization_id) then');

  -- Super Admin has its own branch here. "Satisfied" also covers the switch being off, because the
  -- API checks it before admin actions.
  perform pg_temp.patch('app_private.get_access_context_with_legacy_policy()',
    'mfa_required := true;', 'mfa_required := app_private.mfa_enforced();');
  perform pg_temp.patch('app_private.get_access_context_with_legacy_policy()',
    E'    if aal <> ''aal2'' then', E'    if mfa_required and aal <> ''aal2'' then');
  perform pg_temp.patch('app_private.get_access_context_with_legacy_policy()',
    E'      ''mfa_required'', true,\n      ''mfa_satisfied'', true,',
    E'      ''mfa_required'', mfa_required,\n      ''mfa_satisfied'', true,');
  perform pg_temp.patch('app_private.get_access_context_with_legacy_policy()',
    '''mfa_satisfied'', aal = ''aal2'',',
    '''mfa_satisfied'', aal = ''aal2'' or not app_private.mfa_enforced(),', 2);

  -- Nobody is "missing" a code that is not asked for.
  perform pg_temp.patch('public.get_tenant_security_overview(text,text,integer,integer)',
    '(enriched.active and enriched.mfa_required and not enriched.mfa_enrolled)',
    '(enriched.active and enriched.mfa_required and not enriched.mfa_enrolled and app_private.mfa_enforced())');
  perform pg_temp.patch((select p.oid::regprocedure from pg_proc p where p.proname = 'admin_overview_extras'
      and p.pronamespace = 'app_private'::regnamespace),
    'and (profile_row.mfa_required or role_row.mfa_required or app_private.mfa_role_chosen(role_row.organization_id, role_row.role_key))',
    'and app_private.mfa_enforced() and (profile_row.mfa_required or role_row.mfa_required or app_private.mfa_role_chosen(role_row.organization_id, role_row.role_key))');
  perform pg_temp.patch('public.get_sign_in_rules()',
    '''can_edit'', app_private.has_organization_wide_scope(org),',
    '''can_edit'', app_private.has_organization_wide_scope(org), ''code_enforced'', app_private.mfa_enforced(),');
  perform pg_temp.patch('app_private.valid_platform_setting(text,jsonb)',
    E'    else false\n', E'    when ''authenticator_code_enforced'' then jsonb_typeof(target_value) = ''boolean''\n    else false\n');
end;
$$;

insert into public.platform_settings (key, value) values ('authenticator_code_enforced', 'false')
on conflict (key) do nothing;
insert into public.audit_logs (action, resource_type, resource_id, metadata)
values ('platform.setting_changed', 'platform_setting', 'authenticator_code_enforced',
  '{"platform": true, "before": true, "after": false, "reason": "Off for all roles while clients test (owner decision 2026-12-23)"}');
