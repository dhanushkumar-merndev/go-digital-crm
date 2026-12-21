-- The Digital Marketing Executive demo user for every demo organization that has a Digital Marketing
-- Manager demo user (owner plan 2026-12-17). The login is the Manager's: same password hash, so the
-- demo password stays the same. Safe to run again; an existing user is left alone.
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/demo-digital-marketing-executive-users.sql

begin;

-- Role assignments are checked against the caller's authority; this runs as the platform.
select set_config('request.jwt.claims', '{"role":"service_role"}', true) is not null as platform;

create temp table people on commit drop as
select executive.id as executive_id, gen_random_uuid() as id,
  replace(executive.email, 'digital-marketing-manager@', 'digital-marketing-executive@') as email,
  executive.organization_id, assignment_row.data_scope, assignment_row.scope_branch_id,
  assignment_row.selected_branch_ids,
  (select manager_role.id from public.roles manager_role where manager_role.organization_id = executive.organization_id
     and manager_role.role_key = 'digital_marketing_executive') as role_id
from public.profiles executive
join public.user_role_assignments assignment_row on assignment_row.user_id = executive.id and assignment_row.active
join public.roles executive_role on executive_role.id = assignment_row.role_id
  and executive_role.role_key = 'digital_marketing_manager'
where executive.email like 'digital-marketing-manager@%demo.go-digital.invalid'
  and executive.active and executive.deleted_at is null
  and not exists (select 1 from public.profiles existing
                  where existing.email = replace(executive.email, 'digital-marketing-manager@', 'digital-marketing-executive@'));

do $check$
begin
  if exists (select 1 from people where role_id is null) then
    raise exception 'Digital Marketing Executive role missing';
  end if;
end;
$check$;

insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, created_at, updated_at, is_sso_user, is_anonymous)
select user_row.instance_id, people.id, user_row.aud, user_row.role, people.email, user_row.encrypted_password,
  now(), user_row.raw_app_meta_data,
  coalesce(user_row.raw_user_meta_data, '{}'::jsonb) || jsonb_build_object('full_name', 'Demo Digital Marketing Executive'),
  user_row.is_super_admin, now(), now(), user_row.is_sso_user, user_row.is_anonymous
from people
join auth.users user_row on user_row.id = people.executive_id;

insert into public.profiles (id, organization_id, full_name, email, active, mfa_required)
select people.id, people.organization_id, 'Demo Digital Marketing Executive', people.email, true, false
from people;

insert into public.user_role_assignments (organization_id, user_id, role_id, data_scope, scope_branch_id,
  selected_branch_ids, active)
select people.organization_id, people.id, people.role_id, people.data_scope, people.scope_branch_id,
  people.selected_branch_ids, true
from people;

insert into public.user_branch_access (organization_id, user_id, branch_id, active)
select access_row.organization_id, people.id, access_row.branch_id, true
from people
join public.user_branch_access access_row on access_row.user_id = people.executive_id and access_row.active;

select email as created from people order by email;

commit;
