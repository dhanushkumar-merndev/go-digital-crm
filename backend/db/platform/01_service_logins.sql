-- Login roles for the Rust services. Run with psql variables:
--   psql -v crm_api_password=... -v crm_worker_password=... -v crm_whatsapp_password=...
--        -v voice_password=... -f 01_service_logins.sql
--
-- Each login owns nothing and has no table rights of its own (NOINHERIT). Per
-- transaction it switches to the one role that request needs:
--   anon / authenticated / service_role   CRM requests, exactly as PostgREST did
--   supabase_auth_admin                   the auth service (owner of auth.* tables)
-- so a bug in one handler cannot use another handler's rights by accident.

select format('create role crm_api login noinherit password %L', :'crm_api_password')
where not exists (select 1 from pg_roles where rolname = 'crm_api') \gexec
select format('alter role crm_api password %L', :'crm_api_password') \gexec

select format('create role crm_worker login noinherit password %L', :'crm_worker_password')
where not exists (select 1 from pg_roles where rolname = 'crm_worker') \gexec
select format('alter role crm_worker password %L', :'crm_worker_password') \gexec

select format('create role crm_whatsapp login noinherit password %L', :'crm_whatsapp_password')
where not exists (select 1 from pg_roles where rolname = 'crm_whatsapp') \gexec
select format('alter role crm_whatsapp password %L', :'crm_whatsapp_password') \gexec

select format('create role voice_server login noinherit password %L', :'voice_password')
where not exists (select 1 from pg_roles where rolname = 'voice_server') \gexec
select format('alter role voice_server password %L', :'voice_password') \gexec

grant anon, authenticated, service_role, supabase_auth_admin to crm_api;
grant anon, authenticated, service_role to crm_worker;
grant service_role to crm_whatsapp;

-- The job queue lives in schema jobs (92_jobs.sql). Both API (enqueue) and worker
-- (claim/complete) use it through service_role.

-- Monitoring (postgres-exporter on the server): read-only statistics through pg_monitor,
-- no table data. Only created where a password is passed (-v metrics_password=...).
\if :{?metrics_password}
select format('create role crm_metrics login noinherit password %L', :'metrics_password')
where not exists (select 1 from pg_roles where rolname = 'crm_metrics') \gexec
select format('alter role crm_metrics password %L', :'metrics_password') \gexec
alter role crm_metrics set default_transaction_read_only = on;
grant pg_monitor to crm_metrics;
\endif
