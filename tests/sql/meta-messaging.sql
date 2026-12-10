-- Messenger and Instagram Direct in the Inbox (migration 202612100050). Rolled back; run
-- against the local database:
--   docker exec -i gdm-local-db-1 psql -X -U postgres -q < tests/sql/meta-messaging.sql
begin;
create function pg_temp.expect(ok boolean, label text) returns void language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
end;
$$;
create function pg_temp.expect_error(statement text, fragment text, label text) returns void language plpgsql as $$
begin
  begin
    execute statement;
  exception when others then
    if position(fragment in sqlerrm) > 0 then return; end if;
    raise exception 'FAILED: % (got %)', label, sqlerrm;
  end;
  raise exception 'FAILED: % (no error)', label;
end;
$$;
create function pg_temp.act_as(user_id uuid, session_id uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', session_id)::text, true);
$$;

create temp table ctx as
select organization_row.id as org,
  (select profile_row.id from public.profiles profile_row
   join public.user_role_assignments assignment_row on assignment_row.user_id = profile_row.id and assignment_row.active
   join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'client_admin'
   where profile_row.organization_id = organization_row.id order by profile_row.email limit 1) as admin,
  (select lead_row.branch_id from public.leads lead_row
   where lead_row.organization_id = organization_row.id and lead_row.deleted_at is null
     and lead_row.customer_id is not null
   order by lead_row.created_at desc limit 1) as branch,
  null::uuid as connection
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx where admin is not null and branch is not null) = 1,
  'demo organization, admin and a branch with leads exist');

-- Setup rows skip the connection triggers (they require a signed-in integration manager).
set local session_replication_role = replica;
insert into public.connected_accounts (organization_id, provider_key, display_name, scope_mode, status,
  auth_type, external_account_id, connection_config)
select org, 'meta', 'Messaging test page', 'ALL_BRANCHES', 'CONNECTED', 'API_KEY', '900000000111',
  jsonb_build_object('connection_type', 'META_DIRECT', 'capabilities', jsonb_build_array('LEAD_INGEST', 'MESSENGER', 'INSTAGRAM_DM'))
from ctx;
update ctx set connection = (select id from public.connected_accounts where external_account_id = '900000000111' and provider_key = 'meta');
insert into public.integration_branch_mappings (organization_id, connected_account_id, branch_id,
  external_resource_type, external_resource_id)
select org, connection, branch, 'META_PAGE', '900000000111' from ctx union all
select org, connection, branch, 'INSTAGRAM_ACCOUNT', '900000000222' from ctx;
set local session_replication_role = origin;

create temp table t(k text primary key, v jsonb);
grant select on ctx to authenticated, service_role;
grant all on t to authenticated, service_role;

-- ------------------------------------------------------------------ ingest (service role)
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
insert into t select 'fb1', public.ingest_meta_inbound_message(org, connection, branch, 'FACEBOOK_MESSENGER',
  '900000000111', '7001', 'Ravi Kumar', 'm_test_1', now() - interval '1 minute', 'text',
  'Is the Elevate available?', '{"sender":{"id":"7001"}}'::jsonb) from ctx;
insert into t select 'fb1-again', public.ingest_meta_inbound_message(org, connection, branch, 'FACEBOOK_MESSENGER',
  '900000000111', '7001', null, 'm_test_1', now() - interval '1 minute', 'text',
  'Is the Elevate available?', '{"sender":{"id":"7001"}}'::jsonb) from ctx;
select pg_temp.expect((select (v ->> 'duplicate')::boolean from t where k = 'fb1') = false
    and (select (v ->> 'duplicate')::boolean from t where k = 'fb1-again')
    and (select v ->> 'conversation_id' from t where k = 'fb1') = (select v ->> 'conversation_id' from t where k = 'fb1-again'),
  'a Messenger message is saved once; a repeat delivery is a duplicate');
insert into t select 'ig1', public.ingest_meta_inbound_message(org, connection, branch, 'INSTAGRAM_MESSAGING',
  '900000000222', '7001', '@ravi', 'ig_test_1', now(), 'image', '[image]', '{}'::jsonb) from ctx;
select pg_temp.expect((select v ->> 'conversation_id' from t where k = 'ig1') <> (select v ->> 'conversation_id' from t where k = 'fb1'),
  'the same numeric sender on Instagram is a separate thread');
select pg_temp.expect_error($s$select public.ingest_meta_inbound_message(org, connection, branch, 'FACEBOOK_MESSENGER',
  '900000000999', '7001', null, 'm_x', now(), 'text', 'x', '{}'::jsonb) from ctx$s$,
  'META_ACCOUNT_NOT_MAPPED', 'a Page this connection does not map is refused');
select pg_temp.expect_error($s$select public.ingest_meta_inbound_message(org, connection, branch, 'WHATSAPP_BUSINESS',
  '900000000111', '7001', null, 'm_y', now(), 'text', 'x', '{}'::jsonb) from ctx$s$,
  'INVALID_META_INBOUND_MESSAGE', 'only Messenger and Instagram channels are accepted');
reset role;

select pg_temp.expect((select external_thread_id = 'fb:7001' and external_contact = 'Ravi Kumar'
    and normalized_contact is null and service_window_expires_at > now() + interval '23 hours'
    and channel = 'FACEBOOK_MESSENGER' and lead_id is null
  from public.conversations where id = (select (v ->> 'conversation_id')::uuid from t where k = 'fb1')),
  'thread keeps the name, no phone, and a 24-hour reply window');
select pg_temp.expect((select external_contact from public.conversations
  where id = (select (v ->> 'conversation_id')::uuid from t where k = 'fb1')) = 'Ravi Kumar',
  'a later message without a name keeps the known name');

-- ------------------------------------------------------------------ inbox (telecaller)
-- An unlinked chat is a fresh enquiry: an active Telecaller in a team of its branch sees it.
create temp table tc as
select member_row.user_id as id, '00000000-0000-4000-8000-00000000f502'::uuid as session
from public.team_members member_row
join public.teams team_row on team_row.id = member_row.team_id and team_row.active
where team_row.branch_id = (select branch from ctx) and member_row.active
  and member_row.member_type = 'TELECALLER_BDC'
limit 1;
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select session, id, now(), now(), 'aal2'::auth.aal_level from tc;
grant select on tc to authenticated;
set local role authenticated;
select pg_temp.act_as((select id from tc), (select session from tc)) where exists (select 1 from tc);
select pg_temp.expect(not exists (select 1 from tc)
    or (public.get_context_inbox_page(null, null, '', 'FACEBOOK_MESSENGER', 1, 25) ->> 'total')::int >= 1,
  'a Telecaller of the branch sees the unlinked Messenger chat');
reset role;

-- ------------------------------------------------------------------ inbox (client admin)
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select '00000000-0000-4000-8000-00000000f501'::uuid, admin, now(), now(), 'aal2'::auth.aal_level from ctx;
set local role authenticated;
select pg_temp.act_as((select admin from ctx), '00000000-0000-4000-8000-00000000f501');
insert into t select 'page', public.get_context_inbox_page(null, null, '', 'FACEBOOK_MESSENGER', 1, 25);
select pg_temp.expect(exists (select 1 from t, jsonb_array_elements(v -> 'records') r
    where k = 'page' and r ->> 'id' = (select v ->> 'conversation_id' from t where k = 'fb1')
      and r ->> 'customer_name' = 'Ravi Kumar' and r -> 'phone' = 'null'::jsonb
      and (r ->> 'reply_window_expires_at')::timestamptz > now()),
  'the Inbox row shows the name, no phone, and the reply window');
insert into t select 'options', public.get_inbox_lead_options((select (v ->> 'conversation_id')::uuid from t where k = 'fb1'), '');
select pg_temp.expect(jsonb_array_length((select v from t where k = 'options')) >= 1,
  'a Messenger thread offers the branch''s leads to link');
insert into t select 'lead', (select v -> 0 from t where k = 'options');
select public.set_inbox_working_lead((select (v ->> 'conversation_id')::uuid from t where k = 'fb1'),
  (select (v ->> 'id')::uuid from t where k = 'lead'), null);
reset role;
select pg_temp.expect((select lead_id = (select (v ->> 'id')::uuid from t where k = 'lead')
    and customer_id is not distinct from (select (v ->> 'customer_id')::uuid from t where k = 'lead')
  from public.conversations where id = (select (v ->> 'conversation_id')::uuid from t where k = 'fb1')),
  'linking the thread sets its lead and that lead''s customer');

do $$ begin raise notice 'meta messaging: all passed'; end $$;
rollback;
