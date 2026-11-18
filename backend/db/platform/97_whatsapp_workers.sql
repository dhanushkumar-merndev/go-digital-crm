-- Runs after baseline.sql. Safe to run again (every statement is idempotent).
--
-- Several crm-whatsapp copies (one per app server) sit behind one address. A number's socket
-- lives on whichever copy holds its lease (personal_whatsapp_sessions.lease_owner), so a send
-- that lands on another copy is forwarded there. Each copy announces the private address it
-- answers on every 10 seconds; a copy that stops simply ages out.
--
-- UNLOGGED: after a crash every copy re-announces within 10 seconds, so the list need not
-- survive one, and the heartbeat writes stay off the replication stream.

create unlogged table if not exists app_private.personal_whatsapp_workers (
  worker_id uuid primary key,
  url text not null check (url ~ '^https?://[^/?#]+$' and length(url) <= 200),
  seen_at timestamptz not null default now()
);

revoke all on app_private.personal_whatsapp_workers from public, anon, authenticated, service_role;

create or replace function public.personal_whatsapp_worker_beat(target_worker uuid, target_url text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  insert into app_private.personal_whatsapp_workers (worker_id, url, seen_at)
  values (target_worker, target_url, now())
  on conflict (worker_id) do update set url = excluded.url, seen_at = excluded.seen_at;
  delete from app_private.personal_whatsapp_workers where seen_at < now() - interval '10 minutes';
end
$$;

-- The address of the other copy that holds this number right now, or null when the number is
-- free, held by the caller, or held by a copy that has stopped announcing itself. A disabled
-- number still counts while its lease runs: crm-api disables a number before asking the
-- gateway to close it, and that close must reach the copy with the socket.
create or replace function public.personal_whatsapp_owner_url(target_connection uuid, target_worker uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare owner_url text;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  select w.url into owner_url
  from public.personal_whatsapp_sessions s
  join app_private.personal_whatsapp_workers w on w.worker_id = s.lease_owner
  where s.connection_id = target_connection
    and s.lease_until > now()
    and s.lease_owner is distinct from target_worker
    and w.seen_at > now() - interval '30 seconds';
  return owner_url;
end
$$;

revoke all on function public.personal_whatsapp_worker_beat(uuid, text) from public, anon, authenticated;
revoke all on function public.personal_whatsapp_owner_url(uuid, uuid) from public, anon, authenticated;
grant execute on function public.personal_whatsapp_worker_beat(uuid, text) to service_role;
grant execute on function public.personal_whatsapp_owner_url(uuid, uuid) to service_role;
