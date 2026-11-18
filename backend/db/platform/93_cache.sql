-- Runs after baseline.sql. Safe to run again (every statement is idempotent).
--
-- The shared cache that replaces Upstash Redis for the Edge functions' workspace cache
-- (`supabase/functions/_shared/workspace-cache.ts`). Every crm-api copy reads the same
-- entries, rebuild locks and refresh windows, so the "rebuild at most once a minute" and
-- "three manual refreshes per 30 minutes" rules hold across copies.
--
-- UNLOGGED: a cache that is emptied by a crash costs one rebuild per key, and skipping
-- the write-ahead log keeps cache writes off the replication stream.
--
--   cache.get(key)                         value, or null when absent or expired
--   cache.put(key, value, ttl_seconds)     SET key value EX ttl
--   cache.del(key)                         DEL key
--   cache.try_lock(key, token, ttl_ms)     SET key token NX PX ttl
--   cache.unlock(key, token)               delete only when the token still holds it
--   cache.consume_window(key, window_ms)   INCR with PEXPIRE on the first hit; count and
--                                          milliseconds left in the window
--   cache.peek_window(key)                 the count and time left without consuming

create schema if not exists cache;
revoke all on schema cache from public;
grant usage on schema cache to service_role;

create unlogged table if not exists cache.entries (
  key text primary key check (length(key) <= 512),
  value jsonb not null,
  expires_at timestamptz not null
);
create index if not exists entries_expires_at on cache.entries (expires_at);
revoke all on cache.entries from public;

create or replace function cache.prune_some()
returns void
language sql
security definer
set search_path = ''
as $$
  delete from cache.entries
  where key in (
    select key from cache.entries where expires_at <= now() order by expires_at limit 200
  );
$$;

create or replace function cache.get(target_key text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select value from cache.entries where key = target_key and expires_at > now();
$$;

create or replace function cache.put(target_key text, target_value jsonb, ttl_seconds integer)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into cache.entries (key, value, expires_at)
  values (target_key, target_value, now() + make_interval(secs => greatest(ttl_seconds, 1)))
  on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at;
  -- Expired keys are removed a few at a time on writes; no separate sweeper is needed.
  if random() < 0.02 then
    perform cache.prune_some();
  end if;
end;
$$;

create or replace function cache.del(target_key text)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from cache.entries where key = target_key;
$$;

create or replace function cache.try_lock(target_key text, target_token text, ttl_ms integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  taken integer;
begin
  insert into cache.entries (key, value, expires_at)
  values (target_key, to_jsonb(target_token), now() + make_interval(secs => ttl_ms / 1000.0))
  on conflict (key) do update
    set value = excluded.value, expires_at = excluded.expires_at
    where cache.entries.expires_at <= now();
  get diagnostics taken = row_count;
  return taken = 1;
end;
$$;

create or replace function cache.unlock(target_key text, target_token text)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from cache.entries where key = target_key and value = to_jsonb(target_token);
$$;

create or replace function cache.consume_window(target_key text, window_ms integer)
returns table (used integer, retry_after_ms bigint)
language sql
security definer
set search_path = ''
as $$
  insert into cache.entries as e (key, value, expires_at)
  values (target_key, '1'::jsonb, now() + make_interval(secs => window_ms / 1000.0))
  on conflict (key) do update
    set value = case when e.expires_at <= now() then '1'::jsonb
                     else to_jsonb((e.value #>> '{}')::integer + 1) end,
        expires_at = case when e.expires_at <= now() then excluded.expires_at
                          else e.expires_at end
  returning (value #>> '{}')::integer,
            greatest(0, floor(extract(epoch from (expires_at - now())) * 1000))::bigint;
$$;

create or replace function cache.peek_window(target_key text)
returns table (used integer, retry_after_ms bigint)
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select (value #>> '{}')::integer from cache.entries
                   where key = target_key and expires_at > now()), 0),
         coalesce((select greatest(0, floor(extract(epoch from (expires_at - now())) * 1000))::bigint
                   from cache.entries where key = target_key and expires_at > now()), 0);
$$;

grant execute on function cache.get(text) to service_role;
grant execute on function cache.put(text, jsonb, integer) to service_role;
grant execute on function cache.del(text) to service_role;
grant execute on function cache.try_lock(text, text, integer) to service_role;
grant execute on function cache.unlock(text, text) to service_role;
grant execute on function cache.consume_window(text, integer) to service_role;
grant execute on function cache.peek_window(text) to service_role;
revoke execute on function cache.prune_some() from public;
