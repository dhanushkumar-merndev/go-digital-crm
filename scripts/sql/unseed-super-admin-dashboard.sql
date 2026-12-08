-- Removes everything scripts/sql/seed-super-admin-dashboard.sql added, and nothing else:
-- dealerships with slug `seed-sa-*`, their rows, `@seed-sa.invalid` users and `(seed)` plans.
-- Audit logs and the Credit ledger refuse deletes by design, so their triggers are paused for
-- this transaction only (session_replication_role = replica). LOCAL / STAGING ONLY.
--
--   docker exec -i gdm-local-db-1 psql -U postgres -v ON_ERROR_STOP=1 < scripts/sql/unseed-super-admin-dashboard.sql

begin;
set local session_replication_role = replica;

create temp table seed_orgs on commit drop as
select id from public.organizations where slug like 'seed-sa-%';

delete from public.audit_logs where organization_id in (select id from seed_orgs);
delete from public.support_access_requests where organization_id in (select id from seed_orgs);
delete from public.tenant_status_history where organization_id in (select id from seed_orgs);
delete from public.credit_ledger where organization_id in (select id from seed_orgs);
delete from public.credit_balances where organization_id in (select id from seed_orgs);
delete from public.connected_accounts where organization_id in (select id from seed_orgs);
delete from public.organization_module_entitlements where organization_id in (select id from seed_orgs);
delete from public.leads where organization_id in (select id from seed_orgs);
update public.organizations set primary_owner_id = null where id in (select id from seed_orgs);
delete from public.profiles where organization_id in (select id from seed_orgs);
delete from auth.users where email like '%@seed-sa.invalid';
delete from public.branches where organization_id in (select id from seed_orgs);
delete from public.organizations where id in (select id from seed_orgs);
delete from public.subscription_plans where name like '%(seed)'
  and not exists (select 1 from public.organizations where plan_id = subscription_plans.id);

select (select count(*) from public.organizations where slug like 'seed-sa-%') as dealerships_left,
       (select count(*) from auth.users where email like '%@seed-sa.invalid') as users_left;
commit;
