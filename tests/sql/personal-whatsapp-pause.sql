-- Personal WhatsApp pause (migration 202612100052): a send the gateway refused before
-- dispatch is stored as failed but never pauses the number; three failures WhatsApp itself
-- reports in ten minutes still pause it for 30 minutes. Rolled back; run locally:
--   docker exec -i gdm-local-db-1 psql -X -U postgres -q < tests/sql/personal-whatsapp-pause.sql
begin;
create function pg_temp.expect(ok boolean, label text) returns void language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
end;
$$;

create temp table ctx as
select c.id as conversation, c.connection_id as connection, c.organization_id as org
from public.personal_whatsapp_conversations c
join public.personal_whatsapp_sessions s on s.connection_id = c.connection_id
order by c.created_at limit 1;
select pg_temp.expect((select count(*) from ctx) = 1, 'a personal WhatsApp conversation exists');

-- A clean slate for this connection inside the transaction.
update public.personal_whatsapp_sessions set paused_until = null
where connection_id = (select connection from ctx);
update public.personal_whatsapp_messages set failed_at = null
where connection_id = (select connection from ctx);

-- Only one send may be pending per number, so each check inserts one and reports it at once.
update public.personal_whatsapp_messages set delivery_status = 'FAILED'
where connection_id = (select connection from ctx) and origin = 'CRM'
  and delivery_status in ('PENDING', 'SENDING', 'UNKNOWN');
create temp table sent (n int, id uuid);
create function pg_temp.send(n int, status text) returns void language plpgsql as $$
declare message uuid := gen_random_uuid();
begin
  insert into public.personal_whatsapp_messages
    (id, organization_id, conversation_id, connection_id, application_message_id, direction, body,
     delivery_status, origin, sent_at)
  select message, ctx.org, ctx.conversation, ctx.connection, gen_random_uuid(), 'OUTBOUND',
    'pause check ' || n, 'PENDING', 'CRM', now()
  from ctx;
  insert into sent values (n, message);
  perform public.personal_whatsapp_send_result((select connection from ctx), message, status);
end;
$$;

select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- Three refusals before dispatch: stored as failed, no pause.
select pg_temp.send(n, 'REJECTED') from generate_series(1, 3) n;
select pg_temp.expect((select count(*) from public.personal_whatsapp_messages m join sent on sent.id = m.id
    where sent.n <= 3 and m.delivery_status = 'FAILED'
      and m.safe_error_code = 'PERSONAL_WHATSAPP_SEND_REJECTED' and m.failed_at is not null) = 3,
  'a rejected send is stored as FAILED with code PERSONAL_WHATSAPP_SEND_REJECTED');
select pg_temp.expect((select paused_until from public.personal_whatsapp_sessions
    where connection_id = (select connection from ctx)) is null,
  'three rejected sends do not pause the number');

-- Two real failures: still no pause (the rejected ones do not add up).
select pg_temp.send(n, 'FAILED') from generate_series(4, 5) n;
select pg_temp.expect((select paused_until from public.personal_whatsapp_sessions
    where connection_id = (select connection from ctx)) is null,
  'two real failures plus three rejections do not pause');

-- The third real failure pauses for 30 minutes.
select pg_temp.send(6, 'UNKNOWN');
select pg_temp.expect((select paused_until from public.personal_whatsapp_sessions
    where connection_id = (select connection from ctx))
    between now() + interval '29 minutes' and now() + interval '31 minutes',
  'three real failures in ten minutes pause the number for 30 minutes');

-- An unknown status is still refused.
do $$
begin
  perform public.personal_whatsapp_send_result((select connection from ctx),
    (select id from sent where n = 1), 'BOGUS');
  raise exception 'FAILED: an invalid status was accepted';
exception when others then
  if position('INVALID_SEND_STATUS' in sqlerrm) = 0 then raise; end if;
end
$$;

do $$ begin raise notice 'personal whatsapp pause: all passed'; end $$;
rollback;
