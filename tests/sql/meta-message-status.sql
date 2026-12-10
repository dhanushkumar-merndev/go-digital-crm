-- apply_meta_message_status (migration 202612100054). Rolled back; run locally:
--   docker exec -i gdm-local-db-1 psql -X -U postgres -q < tests/sql/meta-message-status.sql
begin;
create function pg_temp.expect(ok boolean, label text) returns void language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
end;
$$;

create temp table ctx as
select account_row.organization_id as org, account_row.id as connection,
  gen_random_uuid() as thread,
  (select branch_row.id from public.branches branch_row
   where branch_row.organization_id = account_row.organization_id limit 1) as branch
from public.connected_accounts account_row
where account_row.provider_key = 'meta' and account_row.deleted_at is null
order by account_row.created_at limit 1;
select pg_temp.expect((select count(*) from ctx) = 1, 'a Meta connection exists');

set local session_replication_role = replica;
insert into public.conversations (id, organization_id, branch_id, channel, connection_id, external_thread_id, status)
select thread, org, branch, 'FACEBOOK_MESSENGER', connection, 'fb:990000000001', 'OPEN' from ctx;
insert into public.conversation_messages
  (organization_id, conversation_id, provider_message_id, direction, body, delivery_status, sent_at)
select ctx.org, ctx.thread, message.mid, message.direction, message.mid, message.status,
  now() - message.age
from ctx, (values
  ('m1', 'OUTBOUND', 'SENT', interval '3 minutes'),
  ('m2', 'OUTBOUND', 'SENT', interval '2 minutes'),
  ('m3', 'OUTBOUND', 'SENT', interval '1 minute'),
  ('in1', 'INBOUND', 'RECEIVED', interval '150 seconds')) as message(mid, direction, status, age);
set local session_replication_role = origin;

create function pg_temp.status_of(mid text) returns text language sql as $$
  select delivery_status from public.conversation_messages
  where conversation_id = (select thread from ctx) and provider_message_id = mid;
$$;
create function pg_temp.apply(status text, mids text[], watermark timestamptz) returns jsonb
language sql as $$
  select public.apply_meta_message_status((select org from ctx), (select connection from ctx),
    'FACEBOOK_MESSENGER', '990000000001', status, mids, watermark);
$$;

-- Only the backend may apply receipts.
do $$
begin
  perform set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  perform pg_temp.apply('DELIVERED', array['m1'], null);
  raise exception 'FAILED: an authenticated user applied a receipt';
exception when others then
  if position('SERVICE_ROLE_REQUIRED' in sqlerrm) = 0 then raise; end if;
end
$$;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- Delivery by message id.
select pg_temp.apply('DELIVERED', array['m1'], null);
select pg_temp.expect(pg_temp.status_of('m1') = 'DELIVERED' and pg_temp.status_of('m2') = 'SENT',
  'delivery marks only the named message');

-- Read watermark: everything the Page sent up to it is read.
select pg_temp.apply('READ', null, now() - interval '90 seconds');
select pg_temp.expect(pg_temp.status_of('m1') = 'READ' and pg_temp.status_of('m2') = 'READ'
    and pg_temp.status_of('m3') = 'SENT',
  'a read watermark marks the earlier replies read, not the later one');
select pg_temp.expect(pg_temp.status_of('in1') = 'RECEIVED', 'customer messages are untouched');

-- A late delivery never moves a read message back.
select pg_temp.apply('DELIVERED', null, now());
select pg_temp.expect(pg_temp.status_of('m1') = 'READ' and pg_temp.status_of('m3') = 'DELIVERED',
  'delivery never downgrades a read message');

-- Instagram-style read of one message id: it and everything before it are read.
select pg_temp.apply('READ', array['m3'], null);
select pg_temp.expect(pg_temp.status_of('m3') = 'READ', 'a read by message id marks it read');

-- An unknown thread is reported, not an error.
select pg_temp.expect((public.apply_meta_message_status((select org from ctx), (select connection from ctx),
    'FACEBOOK_MESSENGER', '990000000099', 'READ', null, now())->>'thread_found')::boolean = false,
  'an unknown thread is reported as not found');

do $$ begin raise notice 'meta message status: all passed'; end $$;
rollback;
