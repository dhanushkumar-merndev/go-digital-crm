-- The voice server (backend/voice) lives in the same database, in its own schema.
--
-- Its tables have names the CRM already uses (calls, teams, users, appointments), so it
-- runs with search_path = voice, extensions and owns only schema voice. Its own sqlx
-- migrations create the tables there on first start; nothing here depends on them
-- existing yet.
--
-- The CRM signs people into the voice server without a second password:
-- voice.crm_link_session creates the organisation and the person on first use and stores
-- a session token hash, exactly like the server's own POST /v1/auth/login. The token is
-- made by crm-api and only its SHA-256 reaches the database. A linked person has an
-- unusable password hash, so a voice-server password sign-in can never succeed for them.

create schema if not exists voice authorization voice_server;
grant usage on schema extensions to voice_server;
alter role voice_server set search_path = voice, extensions;

create or replace function voice.crm_link_session(
  target_tenant uuid,
  tenant_name text,
  target_user uuid,
  user_name text,
  target_role text,
  target_phone text,
  target_token_hash text,
  target_expires timestamptz
)
returns void
language plpgsql
security definer
set search_path = voice, pg_temp
as $$
begin
  if target_role not in ('super_admin', 'org_admin', 'staff') then
    raise exception 'VOICE_ROLE_INVALID' using errcode = '22023';
  end if;
  if target_role <> 'super_admin' and target_tenant is null then
    raise exception 'VOICE_TENANT_REQUIRED' using errcode = '22023';
  end if;
  if target_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'VOICE_TOKEN_HASH_INVALID' using errcode = '22023';
  end if;

  if target_tenant is not null then
    insert into tenants (id, name, slug)
    values (target_tenant, left(coalesce(nullif(btrim(tenant_name), ''), 'Organisation'), 200),
            target_tenant::text)
    on conflict (id) do update set name = excluded.name, updated_at = now()
      where tenants.name is distinct from excluded.name;
  end if;

  insert into users (id, tenant_id, username, display_name, password_hash, role, phone)
  values (
    target_user,
    case when target_role = 'super_admin' then null else target_tenant end,
    target_user::text,
    left(coalesce(nullif(btrim(user_name), ''), 'CRM user'), 100),
    '!crm-linked',
    target_role,
    target_phone
  )
  on conflict (id) do update set
    tenant_id = excluded.tenant_id,
    display_name = excluded.display_name,
    role = excluded.role,
    -- A number the person set themselves (PUT /v1/me/phone) wins over the CRM profile.
    phone = coalesce(users.phone, excluded.phone),
    active = true,
    updated_at = now();

  delete from auth_sessions where user_id = target_user and expires_at < now();
  insert into auth_sessions (id, user_id, token_hash, device, expires_at)
  values (gen_random_uuid(), target_user, target_token_hash, 'web', target_expires);
end
$$;

alter function voice.crm_link_session(uuid, text, uuid, text, text, text, text, timestamptz)
  owner to voice_server;
revoke all on function voice.crm_link_session(uuid, text, uuid, text, text, text, text, timestamptz)
  from public;
grant usage on schema voice to service_role;
grant execute on function voice.crm_link_session(uuid, text, uuid, text, text, text, text, timestamptz)
  to service_role;

-- The people who can take calls, made known to the voice server before anyone has opened
-- calling, so a Client Admin can put them in a call team. Each entry of `people` is
-- {id, name, phone}. Linked staff of this tenant who are no longer in the list (left,
-- disabled, moved to another role) are made inactive, never deleted: past calls name them.
create or replace function voice.crm_sync_staff(
  target_tenant uuid,
  tenant_name text,
  people jsonb
)
returns integer
language plpgsql
security definer
set search_path = voice, pg_temp
as $$
declare
  synced integer;
begin
  if target_tenant is null or jsonb_typeof(people) <> 'array' then
    raise exception 'VOICE_SYNC_INVALID' using errcode = '22023';
  end if;

  insert into tenants (id, name, slug)
  values (target_tenant, left(coalesce(nullif(btrim(tenant_name), ''), 'Organisation'), 200),
          target_tenant::text)
  on conflict (id) do update set name = excluded.name, updated_at = now()
    where tenants.name is distinct from excluded.name;

  insert into users (id, tenant_id, username, display_name, password_hash, role, phone)
  select (p ->> 'id')::uuid, target_tenant, p ->> 'id',
         left(coalesce(nullif(btrim(p ->> 'name'), ''), 'CRM user'), 100),
         '!crm-linked', 'staff', nullif(p ->> 'phone', '')
  from jsonb_array_elements(people) p
  on conflict (id) do update set
    tenant_id = excluded.tenant_id,
    display_name = excluded.display_name,
    phone = coalesce(users.phone, excluded.phone),
    active = true,
    updated_at = now()
  -- An admin linked through the bridge keeps their org_admin role.
  where users.role = 'staff';
  get diagnostics synced = row_count;

  update users set active = false, updated_at = now()
  where tenant_id = target_tenant
    and role = 'staff'
    and password_hash = '!crm-linked'
    and active
    and id not in (select (p ->> 'id')::uuid from jsonb_array_elements(people) p);

  return synced;
end
$$;

alter function voice.crm_sync_staff(uuid, text, jsonb) owner to voice_server;
revoke all on function voice.crm_sync_staff(uuid, text, jsonb) from public;
grant execute on function voice.crm_sync_staff(uuid, text, jsonb) to service_role;

-- Active dealerships, made known to the voice server so a Super Admin can turn calling on
-- (numbers, credits, features) before anyone there has opened it. A new tenant starts
-- prepaid at zero balance, so it cannot place a charged call until it is credited.
create or replace function voice.crm_sync_tenants(organizations jsonb)
returns integer
language plpgsql
security definer
set search_path = voice, pg_temp
as $$
declare
  synced integer;
begin
  if jsonb_typeof(organizations) <> 'array' then
    raise exception 'VOICE_SYNC_INVALID' using errcode = '22023';
  end if;
  insert into tenants (id, name, slug)
  select (o ->> 'id')::uuid,
         left(coalesce(nullif(btrim(o ->> 'name'), ''), 'Organisation'), 200),
         o ->> 'id'
  from jsonb_array_elements(organizations) o
  on conflict (id) do update set name = excluded.name, updated_at = now()
    where tenants.name is distinct from excluded.name;
  get diagnostics synced = row_count;
  return synced;
end
$$;

alter function voice.crm_sync_tenants(jsonb) owner to voice_server;
revoke all on function voice.crm_sync_tenants(jsonb) from public;
grant execute on function voice.crm_sync_tenants(jsonb) to service_role;
