-- Runs once on an empty database, before baseline.sql.
--
-- Creates the roles the hosted schema refers to, so ownership, grants, RLS policies and
-- default privileges in the dump apply unchanged. Login roles used by the Rust services
-- are created in 01_service_logins.sql with passwords from the environment.

do $$
declare
  role_name text;
begin
  -- Request roles. The Rust gateway switches to one of these per request with
  -- SET LOCAL ROLE, exactly like PostgREST did.
  foreach role_name in array array['anon', 'authenticated', 'service_role'] loop
    if not exists (select 1 from pg_roles where rolname = role_name) then
      execute format('create role %I nologin noinherit', role_name);
    end if;
  end loop;

  -- Owners of schema objects in the dump. Nobody logs in as these.
  foreach role_name in array array[
    'supabase_admin', 'supabase_auth_admin', 'supabase_realtime_admin', 'dashboard_user'
  ] loop
    if not exists (select 1 from pg_roles where rolname = role_name) then
      execute format('create role %I nologin', role_name);
    end if;
  end loop;
end
$$;

alter role service_role bypassrls;

-- The baseline creates schema public itself with its grants. An empty database already
-- has one, so it is replaced here, then pg_trgm goes back into it (its operator classes
-- are used by the CRM's trigram indexes).
drop schema if exists public cascade;
create schema public;
alter schema public owner to postgres;
create extension if not exists pg_trgm with schema public;

create schema if not exists extensions;
grant usage on schema extensions to postgres, anon, authenticated, service_role;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;
create extension if not exists pg_stat_statements with schema extensions;
create extension if not exists vector with schema extensions;
