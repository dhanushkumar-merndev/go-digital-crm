-- Support tickets (202612300001). Rolled back; nothing stays.
\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;
create temp table check_results (n serial, what text, ok boolean);
grant all on check_results to public; grant all on sequence check_results_n_seq to public;
create function pg_temp.be(who uuid) returns void language plpgsql as $$
declare session uuid := gen_random_uuid();
begin
  if who is null then perform set_config('request.jwt.claims', '{"role":"service_role"}', true); return; end if;
  insert into auth.sessions (id, user_id, created_at, updated_at, aal) values (session, who, now(), now(), 'aal2'::auth.aal_level);
  perform set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated', 'aal', 'aal2', 'session_id', session)::text, true);
end $$;
create function pg_temp.code(q text) returns text language plpgsql as $$ begin execute q; return 'OK'; exception when others then return sqlerrm; end $$;
create function pg_temp.t(what text, ok boolean) returns void language sql as $$ insert into check_results(what, ok) values ($1, coalesce($2, false)) $$;
create function pg_temp.person(org uuid, r text) returns uuid language sql as $$
  select a.user_id from public.user_role_assignments a join public.roles r on r.id = a.role_id join public.profiles p on p.id = a.user_id and p.active and p.deleted_at is null
  where a.organization_id is not distinct from org and a.active and r.role_key = $2 order by a.user_id limit 1 $$;
select set_config('t.org', (select id::text from public.organizations where name = 'Go Digital Demo Motors (Test Only)'), true);
create function pg_temp.org() returns uuid language sql as $$ select current_setting('t.org')::uuid $$;
create temp table who as select pg_temp.person(null, 'super_admin') as boss, pg_temp.person(pg_temp.org(), 'telecaller_bdc') as tele, pg_temp.person(pg_temp.org(), 'sales_consultant') as sc,
  pg_temp.person(pg_temp.org(), 'client_admin') as admin_, pg_temp.person(pg_temp.org(), 'business_owner') as owner_,
  (select pg_temp.person(o.id, 'client_admin') from public.organizations o where o.status = 'ACTIVE' and o.id <> pg_temp.org() and pg_temp.person(o.id, 'client_admin') is not null limit 1) as other_;
grant select on who to public;
select pg_temp.be(null);
update public.profiles set email = 'boss@example.com' where id = (select boss from who);
update public.profiles set email = 'tele@example.com' where id = (select tele from who);
delete from public.support_tickets;

select pg_temp.be((select tele from who));
create temp table tk as select (public.create_support_ticket('Calls do not start', 'I press Call and nothing happens.', 'PROBLEM', true, '/telecaller/calls', '11111111-1111-4111-8111-111111111111') ->> 'id')::uuid as id; grant select on tk to public;
select pg_temp.t('pressing send twice makes one ticket', (public.create_support_ticket('Calls do not start', 'x', 'PROBLEM', true, null, '11111111-1111-4111-8111-111111111111') ->> 'id')::uuid = (select id from tk) and (select count(*) from public.support_tickets) = 1);
select pg_temp.t('an empty message is refused', pg_temp.code($q$select public.create_support_ticket('Hello', '  ', 'PROBLEM', false, null, gen_random_uuid())$q$) = 'INVALID_SUPPORT_TICKET');
select pg_temp.t('an unknown kind is refused', pg_temp.code($q$select public.create_support_ticket('Hello', 'Hi', 'OTHER', false, null, gen_random_uuid())$q$) = 'INVALID_SUPPORT_TICKET');
create temp table t2 as select (public.create_support_ticket('Question', 'Hi', 'QUESTION', false, '/telecaller/leads?q=9876543210', gen_random_uuid()) ->> 'id')::uuid as id; grant select on t2 to public;
select pg_temp.t('a page address with a search is not kept', (select page_path is null from public.support_tickets where id = (select id from t2)));
select pg_temp.t('the Super Admin is told by bell', (select count(*) from public.notifications where user_id = (select boss from who) and resource_id = (select id from tk) and organization_id is null) = 1);
select pg_temp.t('and by email, with a link to the ticket', (select payload ->> 'path' from public.platform_emails where recipient_email = 'boss@example.com' and dedupe_key like 'ticket:' || (select id from tk) || '%') = '/super-admin/support-tickets?ticket=' || (select id from tk));
select public.reply_my_support_ticket((select id from tk), 'It is on all computers.', gen_random_uuid());
select pg_temp.t('a second message before an answer does not tell again', (select count(*) from public.notifications where user_id = (select boss from who) and resource_id = (select id from tk)) = 1);
select pg_temp.t('a telecaller cannot open the Super Admin list', pg_temp.code('select public.get_platform_support_tickets()') = 'PLATFORM_ADMIN_REQUIRED');
select pg_temp.t('nor answer as us', pg_temp.code('select public.reply_platform_support_ticket((select id from tk), ''x'', false, false, gen_random_uuid())') = 'PLATFORM_ADMIN_REQUIRED');

select pg_temp.be((select sc from who));
select pg_temp.t('a colleague does not see it', (public.get_my_support_tickets() ->> 'total')::int = 0 and pg_temp.code('select public.open_my_support_ticket((select id from tk))') = 'SUPPORT_TICKET_NOT_FOUND');
select pg_temp.be((select admin_ from who));
select pg_temp.t('the Client Admin sees every ticket of the dealership', (public.get_my_support_tickets() ->> 'total')::int = 2 and (public.get_my_support_tickets() ->> 'sees_all')::boolean);
select pg_temp.be((select owner_ from who));
select pg_temp.t('so does the owner', (public.get_my_support_tickets() ->> 'total')::int = 2);
select pg_temp.be((select other_ from who));
select pg_temp.t('another dealership sees nothing', (public.get_my_support_tickets() ->> 'total')::int = 0 and pg_temp.code('select public.open_my_support_ticket((select id from tk))') = 'SUPPORT_TICKET_NOT_FOUND'
  and pg_temp.code('select public.reply_my_support_ticket((select id from tk), ''x'', gen_random_uuid())') = 'SUPPORT_TICKET_NOT_FOUND' and pg_temp.code('select public.solve_my_support_ticket((select id from tk))') = 'SUPPORT_TICKET_NOT_FOUND');

select pg_temp.be((select boss from who));
select pg_temp.t('the Super Admin sees both, the urgent one first', (l #>> '{counts,REPLY}')::int = 2 and l #>> '{rows,0,id}' = (select id::text from tk) and l #>> '{summary,urgent}' = '1') from public.get_platform_support_tickets() l;
select pg_temp.t('search by number', jsonb_array_length(public.get_platform_support_tickets('ALL', 'T-' || (select number from public.support_tickets where id = (select id from tk))) -> 'rows') = 1);
select pg_temp.t('search by dealership', jsonb_array_length(public.get_platform_support_tickets('ALL', 'go digital demo') -> 'rows') = 2);
select pg_temp.t('a % finds nothing by accident', jsonb_array_length(public.get_platform_support_tickets('ALL', '%') -> 'rows') = 0);
select public.reply_platform_support_ticket((select id from tk), 'Their line is not paid.', true, false, gen_random_uuid());
select pg_temp.t('a private note does not answer it', (select status from public.support_tickets where id = (select id from tk)) = 'NEW' and not exists (select 1 from public.notifications where user_id = (select tele from who) and resource_id = (select id from tk)));
select public.reply_platform_support_ticket((select id from tk), 'Please sign out and in again.', false, false, '22222222-2222-4222-8222-222222222222');
select public.reply_platform_support_ticket((select id from tk), 'Please sign out and in again.', false, false, '22222222-2222-4222-8222-222222222222');
select pg_temp.t('our answer is sent once', (select count(*) from public.support_ticket_messages where ticket_id = (select id from tk) and side = 'PLATFORM') = 1 and (select status from public.support_tickets where id = (select id from tk)) = 'WAITING');
select pg_temp.t('the person gets the bell and the email', (select count(*) from public.notifications where user_id = (select tele from who) and resource_id = (select id from tk)) = 1 and (select count(*) from public.platform_emails where recipient_email = 'tele@example.com') = 1);

select pg_temp.be(null);
insert into public.platform_emails (recipient_id, recipient_email, dedupe_key, payload) select tele, 'lines@example.com', 'ticket-test-lines', jsonb_build_object('subject', 's', 'heading', 'h', 'items', jsonb_build_array(jsonb_build_object('title', 't', 'detail', 'One' || chr(10) || '<b>Two</b>')), 'path', '/', 'button', 'b', 'footer', 'f') from who;
select pg_temp.t('the email keeps the lines and shows tags as text', public.claim_platform_emails(100, 'http://localhost:3000')::text like '%One<br>&lt;b&gt;Two&lt;/b&gt;%');
select pg_temp.be((select tele from who));
select pg_temp.t('it shows as unread', (public.get_my_support_tickets() #>> '{rows,0,unread}')::boolean);
create temp table seen as select public.open_my_support_ticket((select id from tk)) as j; grant select on seen to public;
select pg_temp.t('the private note never reaches the dealership', (select j::text not like '%line is not paid%' and jsonb_array_length(j -> 'messages') = 3 from seen));
select pg_temp.t('nor does the name of who answered', (select j #>> '{messages,2,by}' = 'Go Digital support' from seen));
select public.solve_my_support_ticket((select id from tk));
select pg_temp.t('the person can close it', (select status from public.support_tickets where id = (select id from tk)) = 'SOLVED');
select public.reply_my_support_ticket((select id from tk), 'It is back again.', gen_random_uuid());
select pg_temp.t('a new message opens it again and tells us', (select status = 'OPEN' and solved_at is null from public.support_tickets where id = (select id from tk)) and (select count(*) from public.notifications where user_id = (select boss from who) and resource_id = (select id from tk)) = 2);
do $$ begin for i in 1..8 loop perform public.create_support_ticket('Ticket ' || i, 'x', 'QUESTION', false, null, gen_random_uuid()); end loop; end $$;
select pg_temp.t('at most ten a day', pg_temp.code($q$select public.create_support_ticket('One more', 'x', 'QUESTION', false, null, gen_random_uuid())$q$) = 'TOO_MANY_SUPPORT_TICKETS');
set local role authenticated;
select pg_temp.t('the tables cannot be read directly', pg_temp.code('select * from public.support_tickets') like 'permission denied%' and pg_temp.code('select * from public.support_ticket_messages') like 'permission denied%');
reset role;

-- An owner who is still waiting for approval can write; their staff cannot; a closed dealership cannot.
select pg_temp.be(null);
update public.organizations set status = 'UNDER_REVIEW' where id = pg_temp.org();
select pg_temp.be((select owner_ from who));
select pg_temp.t('an owner under review can write to us', pg_temp.code($q$select public.create_support_ticket('When is it ready?', 'We sent our papers.', 'SETUP', false, null, gen_random_uuid())$q$) = 'OK');
select pg_temp.be(null); update public.organizations set status = 'SUSPENDED' where id = pg_temp.org(); select pg_temp.be((select owner_ from who));
select pg_temp.t('so can a suspended owner', pg_temp.code($q$select public.create_support_ticket('We paid', 'Please open it again.', 'BILLING', true, null, gen_random_uuid())$q$) = 'OK');
select pg_temp.be((select tele from who));
select pg_temp.t('their staff cannot yet', pg_temp.code('select public.get_my_support_tickets()') = 'SUPPORT_TICKETS_NOT_ALLOWED');
select pg_temp.be((select boss from who));
select public.set_platform_support_ticket_solved((select id from t2), true);
select pg_temp.t('the Super Admin can close and reopen', (select status from public.support_tickets where id = (select id from t2)) = 'SOLVED');
select public.set_platform_support_ticket_solved((select id from t2), false);
select pg_temp.t('never answered goes back to new', (select status from public.support_tickets where id = (select id from t2)) = 'NEW');
select pg_temp.t('fourteen days are drawn', jsonb_array_length(public.get_platform_support_tickets() -> 'days') = 14);
select pg_temp.t('both tables are on the purge list', (select count(*) from app_private.retention_table_allowlist where table_name::text in ('support_tickets', 'support_ticket_messages')) = 2);

select n || ' ' || case when ok then 'ok   ' else 'FAIL ' end || what from check_results order by n;
do $$ begin if exists (select 1 from check_results where not ok) then raise exception 'support ticket checks failed'; end if; end $$;
rollback;
