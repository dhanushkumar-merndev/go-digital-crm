-- Runs after baseline.sql.
--
-- Replaces the two Supabase Realtime functions the CRM calls. CRM triggers call
-- realtime.send(...) inside their own transaction; here that becomes a NOTIFY, which
-- Postgres delivers only when the transaction commits, so a rolled-back write never
-- reaches a browser. Every crm-api copy LISTENs on the channel and passes the event to
-- the sockets that joined the topic.
--
-- NOTIFY payloads are limited to 8000 bytes. CRM broadcasts carry IDs and a resource
-- name only (the browser refetches), so oversized payloads are trimmed to the routing
-- fields rather than failing the business write.

create schema if not exists realtime;
alter schema realtime owner to supabase_realtime_admin;
grant usage on schema realtime to postgres, anon, authenticated, service_role;

create or replace function realtime.topic()
returns text
language sql
stable
as $$
  select nullif(current_setting('realtime.topic', true), '')::text;
$$;

create or replace function realtime.send(
  payload jsonb,
  event text,
  topic text,
  private boolean default true
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  message jsonb;
  body text;
begin
  message := jsonb_build_object(
    'topic', topic,
    'event', event,
    'private', private,
    'payload', case when payload ? 'id' then payload
                    else payload || jsonb_build_object('id', gen_random_uuid()) end
  );
  body := message::text;
  if octet_length(body) > 7900 then
    message := jsonb_build_object(
      'topic', topic,
      'event', event,
      'private', private,
      'payload', jsonb_build_object('id', gen_random_uuid(), 'truncated', true)
    );
    body := message::text;
  end if;
  perform pg_notify('crm_realtime', body);
exception
  when others then
    -- Same contract as Supabase: a failed broadcast never fails the business write.
    raise warning 'WarnSendingBroadcastMessage: %', sqlerrm;
end;
$$;

alter function realtime.topic() owner to supabase_realtime_admin;
alter function realtime.send(jsonb, text, text, boolean) owner to supabase_realtime_admin;
grant execute on function realtime.topic() to postgres, anon, authenticated, service_role;
grant execute on function realtime.send(jsonb, text, text, boolean)
  to postgres, authenticated, service_role;

-- Called by crm-api when a socket joins a private channel, with the joining user's role
-- and JWT claims already set. Evaluates the same two functions the hosted
-- realtime.messages policies used. SECURITY DEFINER only for name resolution: stored
-- policies never needed USAGE on app_private, but a plpgsql body is parsed at run time.
-- The functions decide from auth.uid() and the claims, which are unchanged.
create or replace function realtime.can_join(topic_name text)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform set_config('realtime.topic', topic_name, true);
  return coalesce(app_private.crm_tenant_broadcast_read_allowed('broadcast'), false)
      or coalesce(app_private.crm_platform_broadcast_read_allowed('broadcast'), false);
end;
$$;

alter function realtime.can_join(text) owner to postgres;
revoke all on function realtime.can_join(text) from public;
grant execute on function realtime.can_join(text) to authenticated;
