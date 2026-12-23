-- System Administrator and Client Admin: roles, users and one System Administrator per branch, as the
-- real demo users, inside one transaction that is rolled back (nothing is kept).
--
--   npm run test:system-admin:sql
--
-- Each check prints "ok <what>"; the first failure stops the run with "FAILED: <what>".

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;

create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
  return 'ok  ' || label;
end;
$$;
create function pg_temp.expect_error(statement text, message text, label text) returns text language plpgsql as $$
begin
  begin
    execute statement;
  exception when others then
    if sqlerrm = message then return 'ok  ' || label; end if;
    raise exception 'FAILED: % (got %)', label, sqlerrm;
  end;
  raise exception 'FAILED: % (no error)', label;
end;
$$;
create function pg_temp.act_as(user_id uuid, level text default 'aal2') returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', level, 'session_id', (select s.id from auth.sessions s where s.user_id = act_as.user_id
      and s.aal::text = 'aal2' order by s.created_at desc limit 1))::text, true);
$$;
create function pg_temp.as_service() returns void language sql as $$
  select set_config('request.jwt.claims', '{"role":"service_role"}', true);
$$;
create function pg_temp.keys(role_id uuid) returns text[] language sql as $$
  select array_agg(p.permission_key order by p.permission_key) from public.role_permissions rp
  join public.permissions p on p.id = rp.permission_id where rp.role_id = keys.role_id;
$$;
create function pg_temp.ver(role_id uuid) returns timestamptz language sql as $$
  select updated_at from public.roles where id = role_id;
$$;

-- ------------------------------------------------------------------ setup
select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)' \gset
select id as ca from public.profiles where email = 'client-admin@demo.go-digital.invalid' \gset
select id as sa from public.profiles where email = 'system-administrator@demo.go-digital.invalid' \gset
select id as tc from public.profiles where email = 'telecaller-bdc-2@demo.go-digital.invalid' \gset
select id as r_ca from public.roles where organization_id = :'org' and role_key = 'client_admin' \gset
select id as r_bo from public.roles where organization_id = :'org' and role_key = 'business_owner' \gset
select id as r_sa from public.roles where organization_id = :'org' and role_key = 'system_administrator' \gset
select id as r_tc from public.roles where organization_id = :'org' and role_key = 'telecaller_bdc' \gset
select id as r_fin from public.roles where organization_id = :'org' and role_key = 'finance_manager' \gset
select id as r_acc from public.roles where organization_id = :'org' and role_key = 'accessories_executive' \gset
select (array_agg(id order by name))[1] as b1, (array_agg(id order by name))[2] as b2,
  (array_agg(id order by name))[3] as b3
from public.branches where organization_id = :'org' and active and deleted_at is null \gset
insert into auth.sessions (id, user_id, aal, created_at, updated_at) values
  (gen_random_uuid(), :'ca', 'aal2', now(), now()), (gen_random_uuid(), :'sa', 'aal2', now(), now()),
  (gen_random_uuid(), :'tc', 'aal2', now(), now());
-- Anyone added by hand would take a branch or stand in as another Client Admin.
select pg_temp.as_service();
update public.profiles p set active = false
from public.user_role_assignments a join public.roles r on r.id = a.role_id
where a.user_id = p.id and a.active and a.organization_id = :'org' and p.active
  and r.role_key in ('system_administrator', 'client_admin') and p.id not in (:'sa', :'ca');
select pg_temp.expect(:'ca' <> '' and :'sa' <> '' and :'b3' <> '', 'the demo admins and three branches exist');

-- New people, provisioned exactly as crm-api does it.
create function pg_temp.add_user(actor uuid, email text, role_id uuid, scope public.data_scope,
  branch uuid default null, branches uuid[] default '{}', mode text default 'USER_ADMIN')
returns uuid language plpgsql as $$
declare new_id uuid := gen_random_uuid();
begin
  perform pg_temp.as_service();
  insert into auth.users (id, email) values (new_id, add_user.email);
  perform public.provision_tenant_user(actor, new_id, add_user.email, split_part(add_user.email, '@', 1),
    null, null, role_id, scope, branch, branches, '{}', true, false, gen_random_uuid(), mode);
  return new_id;
end;
$$;
create function pg_temp.change_user(actor uuid, person uuid, role_id uuid, scope public.data_scope,
  branch uuid, branches uuid[], is_active boolean, mode text default 'USER_ADMIN')
returns jsonb language plpgsql as $$
begin
  perform pg_temp.as_service();
  return public.update_tenant_user_administration(actor, person,
    (select version from public.profiles where id = person), (select full_name from public.profiles where id = person),
    null, null, role_id, scope, branch, branches, '{}', is_active, true, gen_random_uuid(), mode);
end;
$$;

-- ------------------------------------------------------------------ one System Administrator per branch
select pg_temp.add_user(:'ca', 'sa-one@test.invalid', :'r_sa', 'ONE_BRANCH', :'b1') as sa1 \gset
select pg_temp.expect(:'sa1' <> '', 'Client Admin adds a branch System Admin beside the all-branches one');
select pg_temp.expect_error(format($$select pg_temp.add_user(%L, 'sa-two@test.invalid', %L, 'ONE_BRANCH', %L)$$, :'ca', :'r_sa', :'b1'),
  'SYSTEM_ADMIN_BRANCH_TAKEN', 'a second System Admin on that branch is refused');
select pg_temp.expect_error(format($$select pg_temp.add_user(%L, 'sa-two@test.invalid', %L, 'SELECTED_BRANCHES', null, array[%L,%L]::uuid[])$$, :'ca', :'r_sa', :'b1', :'b2'),
  'SYSTEM_ADMIN_BRANCH_TAKEN', 'selected branches that include a taken one are refused');
select pg_temp.expect_error(format($$select pg_temp.add_user(%L, 'sa-two@test.invalid', %L, 'ALL_BRANCHES')$$, :'ca', :'r_sa'),
  'SYSTEM_ADMIN_BRANCH_TAKEN', 'a second all-branches System Admin is refused');
select pg_temp.add_user(:'ca', 'sa-sel@test.invalid', :'r_sa', 'SELECTED_BRANCHES', null, array[:'b2',:'b3']::uuid[]) as sa2 \gset
select pg_temp.expect(:'sa2' <> '', 'selected free branches are accepted');
select pg_temp.expect(public.check_role_seat_available(:'org', :'r_sa', 'ONE_BRANCH', :'b2', '{}', '{}') ->> 'code'
  = 'SYSTEM_ADMIN_BRANCH_TAKEN', 'the check before an invitation says the branch is taken');
select pg_temp.expect(public.check_role_seat_available(:'org', :'r_sa', 'ONE_BRANCH', :'b2', '{}', '{}') ->> 'message'
  like '%already has a System Administrator: sa-sel.', 'and names the branch and the person');
select pg_temp.expect((public.check_role_seat_available(:'org', :'r_sa', 'SELECTED_BRANCHES', null, array[:'b2',:'b3']::uuid[], '{}', :'sa2')
  ->> 'available')::boolean, 'a System Admin keeps their own branches when edited');
select pg_temp.expect((pg_temp.change_user(:'ca', :'sa1', :'r_sa', 'ONE_BRANCH', :'b1', '{}', false) ->> 'active') = 'false',
  'Client Admin disables a System Admin');
select pg_temp.add_user(:'ca', 'sa-three@test.invalid', :'r_sa', 'ONE_BRANCH', :'b1') as sa3 \gset
select pg_temp.expect(:'sa3' <> '', 'the branch of a disabled System Admin is free again');
select pg_temp.expect_error(format($$select pg_temp.change_user(%L, %L, %L, 'ONE_BRANCH', %L, '{}', true)$$, :'ca', :'sa1', :'r_sa', :'b1'),
  'SYSTEM_ADMIN_BRANCH_TAKEN', 're-enabling the first one is refused while the branch is taken');
select pg_temp.expect_error(format($$select pg_temp.add_user(%L, 'x@test.invalid', %L, 'OWN_RECORDS')$$, :'ca', :'r_sa'),
  'SYSTEM_ADMIN_NEEDS_BRANCHES', 'a System Admin always has branches');

-- ------------------------------------------------------------------ who creates whom
select pg_temp.expect_error(format($$select pg_temp.add_user(%L, 'x@test.invalid', %L, 'ONE_BRANCH', %L)$$, :'sa', :'r_sa', :'b1'),
  'DELEGATION_CEILING_EXCEEDED', 'a System Admin cannot create a System Admin');
select pg_temp.add_user(:'sa', 'ca-two@test.invalid', :'r_ca', 'ALL_BRANCHES') as ca2 \gset
select pg_temp.expect(:'ca2' <> '', 'an all-branches System Admin creates a Client Admin');
select pg_temp.expect_error(format($$select pg_temp.add_user(%L, 'x@test.invalid', %L, 'ONE_BRANCH', %L)$$, :'sa', :'r_ca', :'b1'),
  'CLIENT_ADMIN_NEEDS_ALL_BRANCHES', 'a Client Admin is never limited to a branch from here');
select pg_temp.expect_error(format($$select pg_temp.add_user(%L, 'x@test.invalid', %L, 'ORGANIZATION')$$, :'sa', :'r_bo'),
  'DELEGATION_CEILING_EXCEEDED', 'a System Admin cannot create a Business Owner');
select pg_temp.expect_error(format($$select pg_temp.add_user(%L, 'x@test.invalid', %L, 'ALL_BRANCHES')$$, :'sa3', :'r_ca'),
  'DELEGATION_CEILING_EXCEEDED', 'a branch System Admin cannot create a Client Admin');
select pg_temp.expect_error(format($$select pg_temp.add_user(%L, 'x@test.invalid', %L, 'ALL_BRANCHES')$$, :'ca', :'r_ca'),
  'DELEGATION_CEILING_EXCEEDED', 'a Client Admin does not create another Client Admin');
select pg_temp.act_as(:'sa');
select pg_temp.expect(app_private.can_administer_tenant_user(:'sa', :'ca'), 'System Admin manages a Client Admin');
select pg_temp.expect(public.get_user_sessions(:'ca') is not null, 'and sees their signed-in devices');
select pg_temp.expect(not app_private.can_administer_tenant_user(:'sa', :'sa3'), 'but not another System Admin');
select pg_temp.expect(not app_private.can_administer_tenant_user(:'sa', :'sa'), 'and not themselves');
select pg_temp.expect((select count(*) from jsonb_array_elements(public.get_tenant_user_admin_options() -> 'roles') r
  where r ->> 'role_key' = 'client_admin') = 1, 'Client Admin is in the System Admin''s role list');
select pg_temp.expect(public.get_tenant_user_admin_options() -> 'system_admin_coverage' = '[]', 'coverage is only for who can use it');
select pg_temp.expect(exists (select 1 from jsonb_array_elements(public.get_tenant_user_workspace(target_page_size => 100) -> 'records') r
  where r ->> 'id' = :'ca'), 'Client Admins are in the System Admin''s user list');
select pg_temp.act_as(:'ca');
select pg_temp.expect((select count(*) from jsonb_array_elements(public.get_tenant_user_admin_options() -> 'system_admin_coverage') c
  where c ->> 'branch_id' in (:'b1', :'b2', :'b3')) = 3, 'the form knows the three taken branches');
select pg_temp.expect(app_private.can_administer_tenant_user(:'ca', :'sa'), 'Client Admin still manages System Admins');

select pg_temp.expect(not exists (
  select 1 from public.roles admin_role
  join public.roles lower_role on lower_role.organization_id = admin_role.organization_id
    and lower_role.system_role and lower_role.authority_level < admin_role.authority_level
    and lower_role.role_key <> 'system_administrator'
  join public.role_permissions held on held.role_id = lower_role.id
  where admin_role.role_key in ('client_admin', 'system_administrator')
    and not exists (select 1 from public.role_permission_overrides o where o.role_id = lower_role.id)
    and not exists (select 1 from public.role_permissions mine
      where mine.role_id = admin_role.id and mine.permission_id = held.permission_id)),
  'both admin roles can give every role below them, in every dealership');

-- ------------------------------------------------------------------ the last Client Admin
select pg_temp.change_user(:'sa', :'ca2', :'r_ca', 'ALL_BRANCHES', null, '{}', false) \g /dev/null
select pg_temp.expect_error(format($$select pg_temp.change_user(%L, %L, %L, 'ORGANIZATION', null, '{}', false)$$, :'sa', :'ca', :'r_ca'),
  'LAST_CLIENT_ADMIN', 'the last Client Admin cannot be disabled');
select pg_temp.expect_error(format($$select pg_temp.change_user(%L, %L, %L, 'ONE_BRANCH', %L, '{}', true)$$, :'sa', :'ca', :'r_acc', :'b1'),
  'LAST_CLIENT_ADMIN', 'or moved to another role');
select pg_temp.expect((select active from public.profiles where id = :'ca'), 'and stays active');

-- ------------------------------------------------------------------ built-in roles
select pg_temp.keys(:'r_tc') as tc_before, pg_temp.ver(:'r_tc') as tc_ver \gset
select pg_temp.act_as(:'tc');
select pg_temp.expect(app_private.has_permission(:'org', 'lead.create') and not app_private.has_permission(:'org', 'audit.view'),
  'a telecaller starts with the default permissions');
select pg_temp.act_as(:'sa');
select pg_temp.expect((public.save_builtin_role_permissions(:'r_tc', :'tc_ver',
  array_append(array_remove(:'tc_before'::text[], 'lead.create'), 'audit.view'), 'Telecallers no longer add leads')
  - 'id' - 'updated_at') = '{"added":1,"removed":1}', 'System Admin changes a built-in role');
select pg_temp.expect_error(format($$select public.save_builtin_role_permissions(%L, %L, %L, 'Stale save here')$$, :'r_tc', :'tc_ver', :'tc_before'),
  'ROLE_VERSION_CONFLICT', 'a stale copy is refused');
select pg_temp.act_as(:'tc');
select pg_temp.expect(not app_private.has_permission(:'org', 'lead.create') and app_private.has_permission(:'org', 'audit.view'),
  'the telecaller feels both changes');
select pg_temp.expect((select count(*) from public.roles r where r.role_key = 'telecaller_bdc' and r.organization_id <> :'org'
  and 'audit.view' = any(pg_temp.keys(r.id))) = 0, 'other dealerships are untouched');
select pg_temp.as_service();
select public.provision_default_roles(:'org') \g /dev/null
select pg_temp.expect(not ('lead.create' = any(pg_temp.keys(:'r_tc'))), 'running the defaults again does not bring it back');
insert into public.role_permissions (role_id, permission_id)
select :'r_tc', id from public.permissions where permission_key = 'lead.create' on conflict do nothing;
select pg_temp.expect(not ('lead.create' = any(pg_temp.keys(:'r_tc'))), 'nor does a direct default grant');
select pg_temp.act_as(:'ca');
select pg_temp.expect((select r -> 'overrides' from jsonb_array_elements(public.get_role_administration_page(page_size => 100) -> 'records') r
  where r ->> 'id' = :'r_tc') = '{"audit.view":"GRANTED","lead.create":"REVOKED"}', 'the page shows what differs from the default');
select public.reset_builtin_role_permissions(:'r_tc', pg_temp.ver(:'r_tc'), 'Back to the default') \g /dev/null
select pg_temp.expect(pg_temp.keys(:'r_tc') = :'tc_before'::text[], 'reset restores the exact earlier set');
select pg_temp.expect(not exists (select 1 from public.role_permission_overrides where role_id = :'r_tc'), 'and nothing is left as different');
select pg_temp.expect((select count(*) from public.audit_logs where resource_id = :'r_tc'
  and action in ('role.builtin_changed', 'role.builtin_reset') and metadata ->> 'reason' is not null) >= 2, 'both are audited with the reason');

-- Modules & Access takes the same path.
select pg_temp.keys(:'r_fin') as fin_before \gset
select pg_temp.expect((select bool_and((r ->> 'can_edit')::boolean = (r ->> 'name' not in ('Client Admin', 'Business Owner')))
  from jsonb_array_elements(public.get_tenant_module_access() -> 'roles') r), 'Modules & Access offers every role but the locked ones');
select public.set_role_module_access(:'r_fin', 'finance', 'NONE', 'Closed for a test') \g /dev/null
select pg_temp.expect(not exists (select 1 from unnest(pg_temp.keys(:'r_fin')) k join public.permissions p on p.permission_key = k
  where p.module = 'finance') and exists (select 1 from public.role_permission_overrides where role_id = :'r_fin'),
  'module access changes a built-in role and is remembered');
select public.reset_builtin_role_permissions(:'r_fin', pg_temp.ver(:'r_fin'), 'Back to the default') \g /dev/null
select pg_temp.expect(pg_temp.keys(:'r_fin') = :'fin_before'::text[], 'and resets too');

-- ------------------------------------------------------------------ locked roles
select pg_temp.expect_error(format($$select public.save_builtin_role_permissions(%L, pg_temp.ver(%L), array['lead.view'], 'Trying this')$$, r, r),
  'BUILTIN_ROLE_LOCKED', 'Client Admin cannot change ' || k)
from (values (:'r_ca'::uuid, 'the Client Admin role'), (:'r_bo'::uuid, 'the Business Owner role')) t(r, k);
select (public.save_builtin_role_permissions(:'r_sa', pg_temp.ver(:'r_sa'),
  array_remove(pg_temp.keys(:'r_sa'), 'audit.view'), 'Audit is for the Client Admin') ->> 'removed') = '1' as sa_changed \gset
select pg_temp.expect(:'sa_changed', 'Client Admin changes the System Admin role');
select public.reset_builtin_role_permissions(:'r_sa', pg_temp.ver(:'r_sa'), 'Back to the default') \g /dev/null
select pg_temp.act_as(:'sa');
select pg_temp.expect_error(format($$select public.save_builtin_role_permissions(%L, pg_temp.ver(%L), array['lead.view'], 'Trying this')$$, r, r),
  'BUILTIN_ROLE_LOCKED', 'System Admin cannot change ' || k)
from (values (:'r_ca'::uuid, 'the Client Admin role'), (:'r_bo'::uuid, 'the Business Owner role'), (:'r_sa'::uuid, 'their own role')) t(r, k);
-- Taken from the System Admin role as the Client Admin, then tried by the System Admin.
select pg_temp.act_as(:'ca');
select public.save_builtin_role_permissions(:'r_sa', pg_temp.ver(:'r_sa'),
  array_remove(pg_temp.keys(:'r_sa'), 'credit.view'), 'Credits are for the Client Admin') \g /dev/null
select pg_temp.act_as(:'sa');
select pg_temp.expect_error(format($$select public.save_builtin_role_permissions(%L, pg_temp.ver(%L), array_append(pg_temp.keys(%L), 'credit.view'), 'Trying this')$$, :'r_fin', :'r_fin', :'r_fin'),
  'PERMISSION_DELEGATION_CEILING_EXCEEDED', 'nobody grants what they do not hold');
select pg_temp.act_as(:'ca');
select public.reset_builtin_role_permissions(:'r_sa', pg_temp.ver(:'r_sa'), 'Back to the default') \g /dev/null
select pg_temp.act_as(:'sa');
select pg_temp.expect_error(format($$select public.save_builtin_role_permissions(%L, pg_temp.ver(%L), '{}', 'Trying this')$$, :'r_fin', :'r_fin'),
  'ROLE_NEEDS_ONE_PERMISSION', 'a role keeps at least one permission');
select pg_temp.expect_error(format($$update public.roles set name = 'Renamed' where id = %L$$, :'r_tc'),
  'SYSTEM_ROLE_IMMUTABLE', 'a built-in role cannot be renamed directly');
select pg_temp.expect_error(format($$insert into public.role_permissions select %L, id from public.permissions where permission_key = 'audit.view'$$, :'r_tc'),
  'SYSTEM_ROLE_PERMISSIONS_IMMUTABLE', 'nor granted to directly');

-- ------------------------------------------------------------------ custom roles and the branch System Admin
select (public.save_delegated_role(null, null, 'Lead reviewer', 'custom_lead_reviewer', 200, false, array['lead.view']) ->> 'id') as custom \gset
select pg_temp.expect(:'custom' <> '', 'System Admin creates a custom role');
insert into auth.sessions (id, user_id, aal, created_at, updated_at) values (gen_random_uuid(), :'sa3', 'aal2', now(), now());
select pg_temp.act_as(:'sa3');
select pg_temp.expect((public.get_role_administration_page() -> 'viewer' ->> 'can_manage') = 'false'
  and not exists (select 1 from jsonb_array_elements(public.get_role_administration_page(page_size => 100) -> 'records') r where (r ->> 'can_edit')::boolean),
  'a branch System Admin sees roles but edits none');
select pg_temp.expect_error($$select public.save_delegated_role(null, null, 'Mine', 'custom_mine', 200, false, array['lead.view'])$$,
  'ROLE_ADMINISTRATION_ACCESS_REQUIRED', 'cannot create one');
select pg_temp.expect_error(format($$select public.save_builtin_role_permissions(%L, pg_temp.ver(%L), array['lead.view'], 'Trying this')$$, :'r_tc', :'r_tc'),
  'ROLE_ADMINISTRATION_ACCESS_REQUIRED', 'cannot change a built-in one');
select pg_temp.expect_error(format($$select public.set_custom_role_archived(%L, true, 'Trying this')$$, :'custom'),
  'ROLE_ADMINISTRATION_ACCESS_REQUIRED', 'cannot archive one');
select pg_temp.expect_error(format($$insert into public.role_permissions select %L, id from public.permissions where permission_key = 'audit.view'$$, :'custom'),
  'ROLE_MANAGE_PERMISSION_REQUIRED', 'nor write past the page');
select pg_temp.add_user(:'sa3', 'fin@test.invalid', :'r_acc', 'ONE_BRANCH', :'b1') as fin \gset
select pg_temp.expect(:'fin' <> '', 'a branch System Admin still adds users in their branch');
select pg_temp.add_user(:'ca', 'acc-b2@test.invalid', :'r_acc', 'ONE_BRANCH', :'b2') as far \gset
select pg_temp.act_as(:'sa3');
select pg_temp.expect(public.get_user_sessions(:'fin') is not null, 'sees the devices of a user in the branch');
select pg_temp.expect_error(format('select public.get_user_sessions(%L)', :'far'), 'PERMISSION_DENIED', 'not of a user in another branch');
select pg_temp.expect_error(format($$select pg_temp.add_user(%L, 'x@test.invalid', %L, 'ONE_BRANCH', %L)$$, :'sa3', :'r_acc', :'b2'),
  'BRANCH_SCOPE_CEILING_EXCEEDED', 'and not in another');

-- ------------------------------------------------------------------ pages opened to the System Admin
select pg_temp.act_as(:'sa');
select pg_temp.expect(public.get_tenant_company_compliance_workspace() is not null, 'Company & Compliance opens');
select pg_temp.expect(public.list_competitor_vehicle_profiles() is not null, 'Competitor Catalog opens');
select pg_temp.expect(app_private.model_target_organization(true) = :'org'::uuid, 'targets can be set');
select pg_temp.expect(app_private.approval_rule_admin_allowed(:'org', false), 'approval rules can be set');
select pg_temp.expect(app_private.comparison_organization() = :'org'::uuid, 'vehicle comparison opens');
select pg_temp.expect((public.get_report_email_settings() ->> 'can_edit')::boolean, 'report emails can be set');
select pg_temp.expect((select role_key from app_private.sales_handoff_scope()) = 'system-administrator', 'the handoff report opens');
select pg_temp.expect(public.get_staff_target_report() is not null, 'staff targets open');
select pg_temp.expect(public.get_tenant_module_access() is not null, 'Modules & Access opens');
select pg_temp.expect(public.get_tenant_ai_usage(30) is not null, 'Credits & Usage opens');
select pg_temp.act_as(:'sa3');
select pg_temp.expect_error('select public.get_tenant_company_compliance_workspace()', 'COMPANY_COMPLIANCE_VIEW_PERMISSION_REQUIRED', 'a branch System Admin does not see compliance');
select pg_temp.expect_error('select app_private.model_target_organization(true)', 'TENANT_TARGET_CONFIGURATION_REQUIRED', 'nor sets dealership targets');
select pg_temp.expect_error('select app_private.comparison_organization()', 'VEHICLE_COMPARISON_ACCESS_REQUIRED', 'nor compares competitors');
select pg_temp.expect((public.get_report_email_settings() ->> 'can_edit') = 'false', 'nor sets report emails');

-- ------------------------------------------------------------------ MFA
-- These checks are about the code being asked, so the platform switch is on whatever it is set to here.
update public.platform_settings set value = 'true' where key = 'authenticator_code_enforced';
select pg_temp.act_as(:'sa', 'aal1');
select pg_temp.expect_error(format($$select public.save_builtin_role_permissions(%L, pg_temp.ver(%L), array['lead.view'], 'Trying this')$$, :'r_tc', :'r_tc'),
  'ROLE_ADMINISTRATION_ACCESS_REQUIRED', 'without the authenticator code nothing changes');

rollback;
