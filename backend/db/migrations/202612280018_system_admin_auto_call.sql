-- A System Administrator manages integrations like the Client Admin (AGENTS.md 24.7), but the Auto call
-- connection and its scripts asked for the Client Admin role by name and refused them. The permission
-- (integration.manage) and the branches decide now, as for every other connection.
select app_private.patch_function('public.authorize_telecmi_management_scope(uuid,branch_scope_mode,uuid[])',
$a$  select app_private.is_client_admin(target_organization_id)
    and app_private.mfa_policy_satisfied(target_organization_id)$a$,
$b$  select app_private.mfa_policy_satisfied(target_organization_id)$b$);
select app_private.patch_function('public.get_ai_voice_agent_settings()',
$a$    or not app_private.is_client_admin(current_organization_id)
$a$, '');
select app_private.patch_function(p.oid::regprocedure,
$a$    or not app_private.is_client_admin(current_organization_id)
$a$, '') from pg_proc p where p.proname = 'upsert_ai_voice_agent' and p.pronamespace = 'public'::regnamespace;
