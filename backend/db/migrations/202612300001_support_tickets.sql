-- Support tickets (owner request 2026-12-30): anyone at a dealership writes to us from Help & support,
-- also an owner still waiting for approval, and the Super Admin sees and answers every ticket in one page.
-- The status follows who wrote last, so nobody has to keep it up to date by hand.

create table public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  number bigint generated always as identity (start with 1001) unique,
  organization_id uuid not null references public.organizations (id) on delete cascade,
  created_by uuid references public.profiles (id) on delete set null,
  subject text not null check (char_length(btrim(subject)) between 3 and 140),
  category text not null check (category in ('PROBLEM', 'QUESTION', 'SETUP', 'BILLING', 'REQUEST')),
  urgent boolean not null default false,
  -- NEW: never answered. OPEN: the dealership wrote last. WAITING: we wrote last. SOLVED: closed, a new message opens it again.
  status text not null default 'NEW' check (status in ('NEW', 'OPEN', 'WAITING', 'SOLVED')),
  page_path text check (page_path ~ '^/[A-Za-z0-9/_-]{0,200}$'), -- the page they were on; never its query string
  answered_by uuid references public.profiles (id) on delete set null,
  waiting_since timestamptz not null default clock_timestamp(),
  last_message_at timestamptz not null default clock_timestamp(),
  first_reply_at timestamptz,
  requester_seen_at timestamptz not null default clock_timestamp(),
  solved_at timestamptz,
  request_id uuid not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index support_tickets_organization_idx on public.support_tickets (organization_id, last_message_at desc, id);
create index support_tickets_creator_idx on public.support_tickets (created_by, last_message_at desc, id);
create index support_tickets_answer_idx on public.support_tickets (urgent desc, waiting_since, id) where status in ('NEW', 'OPEN');
create index support_tickets_recent_idx on public.support_tickets (last_message_at desc, id);

create table public.support_ticket_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.support_tickets (id) on delete cascade,
  organization_id uuid not null references public.organizations (id) on delete cascade,
  author_id uuid references public.profiles (id) on delete set null,
  side text not null check (side in ('DEALERSHIP', 'PLATFORM', 'NOTE')), -- NOTE: only the Super Admin ever sees it
  body text not null check (char_length(btrim(body)) between 1 and 4000),
  request_id uuid not null unique,
  created_at timestamptz not null default clock_timestamp()
);
create index support_ticket_messages_ticket_idx on public.support_ticket_messages (ticket_id, created_at, id);

-- Read and written only through the functions below.
alter table public.support_tickets enable row level security;
alter table public.support_ticket_messages enable row level security;
revoke all on public.support_tickets, public.support_ticket_messages from anon, authenticated;
grant select, insert, update on public.support_tickets, public.support_ticket_messages to service_role;

insert into app_private.retention_table_allowlist (table_name, disposition, delete_order)
values ('support_ticket_messages', 'DELETE', 6), ('support_tickets', 'DELETE', 7) on conflict (table_name) do nothing;

create trigger realtime_support_tickets_platform after insert or update on public.support_tickets
  for each row execute function app_private.broadcast_platform_invalidation('support');

-- Whose dealership the caller may write for. A Business Owner can always reach us, also before approval
-- or when the dealership is suspended; everyone else only while their CRM is open to them.
create function app_private.support_ticket_organization() returns uuid
language plpgsql stable security definer set search_path to '' as $$
declare mine uuid;
begin
  select p.organization_id into mine from public.profiles p join public.organizations o on o.id = p.organization_id and o.deleted_at is null
  where p.id = auth.uid() and p.active and p.deleted_at is null;
  if mine is null or not (app_private.can_access_organization(mine) or (app_private.mfa_policy_satisfied(mine) and exists (
    select 1 from public.user_role_assignments a join public.roles r on r.id = a.role_id and r.organization_id = a.organization_id
    where a.user_id = auth.uid() and a.organization_id = mine and a.active and r.role_key = 'business_owner')))
  then raise exception using errcode = '42501', message = 'SUPPORT_TICKETS_NOT_ALLOWED'; end if;
  return mine;
end $$;

-- The owner and the admins of the whole dealership see every ticket of it; everyone else only their own.
create function app_private.sees_all_support_tickets(target_organization_id uuid) returns boolean
language sql stable security definer set search_path to '' as $$
  select exists (select 1 from public.user_role_assignments a join public.roles r on r.id = a.role_id and r.organization_id = a.organization_id
    where a.user_id = auth.uid() and a.organization_id = target_organization_id and a.active and a.data_scope in ('ORGANIZATION', 'ALL_BRANCHES')
      and r.role_key in ('business_owner', 'client_admin', 'system_administrator'));
$$;

-- Bell and email for every Super Admin. Several messages before we answer are told once.
create function app_private.tell_platform_of_ticket(target_ticket_id uuid, target_body text) returns void
language plpgsql security definer set search_path to '' as $$
declare t public.support_tickets%rowtype; dealer text; head text; stage text;
begin
  select * into t from public.support_tickets where id = target_ticket_id;
  select name into dealer from public.organizations where id = t.organization_id;
  head := left(case when t.urgent then 'Urgent: ' else '' end || dealer || ': ' || t.subject, 160);
  stage := 'ticket:' || t.id || ':' || (select count(*) from public.support_ticket_messages where ticket_id = t.id and side = 'PLATFORM') || ':' || coalesce(extract(epoch from t.waiting_since)::bigint, 0);
  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
  select null, a.user_id, 'PLATFORM_SUPPORT_TICKET', head, left(target_body, 280), 'support_ticket', t.id, stage from app_private.platform_admins() a
  on conflict (user_id, dedupe_key) where organization_id is null and dedupe_key is not null do nothing;
  insert into public.platform_emails (recipient_id, recipient_email, dedupe_key, payload)
  select a.user_id, a.email, stage || ':' || a.user_id, jsonb_build_object('subject', 'T-' || t.number || ' ' || head, 'heading', 'Support ticket T-' || t.number,
    'items', jsonb_build_array(jsonb_build_object('title', head, 'detail', left(target_body, 600))), 'path', '/super-admin/support-tickets?ticket=' || t.id, 'button', 'Open the ticket',
    'footer', 'You can switch these emails off in My Alerts.')
  from app_private.platform_admins() a left join public.platform_alert_settings s on s.user_id = a.user_id
  where coalesce(s.email_enabled, true) and a.email is not null and a.email not ilike '%.invalid' on conflict (dedupe_key) do nothing;
end $$;

create function public.create_support_ticket(target_subject text, target_body text, target_category text, target_urgent boolean, target_page text, target_request_id uuid) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare org uuid := app_private.support_ticket_organization(); t public.support_tickets%rowtype;
begin
  if target_request_id is null then raise exception using errcode = '22023', message = 'INVALID_SUPPORT_TICKET'; end if;
  perform pg_advisory_xact_lock(hashtextextended('support-ticket:' || auth.uid(), 0));
  select * into t from public.support_tickets where request_id = target_request_id;
  if found then
    if t.created_by is distinct from auth.uid() then raise exception using errcode = '22023', message = 'INVALID_SUPPORT_TICKET'; end if;
    return jsonb_build_object('id', t.id, 'number', t.number);
  end if;
  if char_length(btrim(coalesce(target_subject, ''))) not between 3 and 140 or char_length(btrim(coalesce(target_body, ''))) not between 1 and 4000
    or target_category is null or target_category not in ('PROBLEM', 'QUESTION', 'SETUP', 'BILLING', 'REQUEST')
  then raise exception using errcode = '22023', message = 'INVALID_SUPPORT_TICKET'; end if;
  if (select count(*) from public.support_tickets where created_by = auth.uid() and created_at > now() - interval '1 day') >= 10
  then raise exception using errcode = 'PT429', message = 'TOO_MANY_SUPPORT_TICKETS'; end if;
  insert into public.support_tickets (organization_id, created_by, subject, category, urgent, page_path, request_id)
  values (org, auth.uid(), btrim(target_subject), target_category, coalesce(target_urgent, false), case when target_page ~ '^/[A-Za-z0-9/_-]{0,200}$' then target_page end, target_request_id) returning * into t;
  insert into public.support_ticket_messages (ticket_id, organization_id, author_id, side, body, request_id) values (t.id, org, auth.uid(), 'DEALERSHIP', btrim(target_body), target_request_id);
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, request_id, metadata)
  values (org, auth.uid(), 'support_ticket.created', 'support_ticket', t.id::text, target_request_id, jsonb_build_object('number', t.number, 'category', t.category, 'urgent', t.urgent));
  perform app_private.tell_platform_of_ticket(t.id, btrim(target_body));
  return jsonb_build_object('id', t.id, 'number', t.number);
end $$;

create function app_private.my_support_ticket(target_ticket_id uuid) returns public.support_tickets
language plpgsql security definer set search_path to '' as $$
declare org uuid := app_private.support_ticket_organization(); t public.support_tickets%rowtype;
begin
  select * into t from public.support_tickets where id = target_ticket_id and organization_id = org and (created_by = auth.uid() or app_private.sees_all_support_tickets(org)) for update;
  if not found then raise exception using errcode = 'P0002', message = 'SUPPORT_TICKET_NOT_FOUND'; end if;
  return t;
end $$;

create function public.reply_my_support_ticket(target_ticket_id uuid, target_body text, target_request_id uuid) returns void
language plpgsql security definer set search_path to '' as $$
declare t public.support_tickets%rowtype := app_private.my_support_ticket(target_ticket_id);
begin
  if target_request_id is null or char_length(btrim(coalesce(target_body, ''))) not between 1 and 4000 then raise exception using errcode = '22023', message = 'INVALID_SUPPORT_MESSAGE'; end if;
  if exists (select 1 from public.support_ticket_messages where request_id = target_request_id) then return; end if;
  if (select count(*) from public.support_ticket_messages where author_id = auth.uid() and created_at > now() - interval '1 hour') >= 60 then raise exception using errcode = 'PT429', message = 'TOO_MANY_SUPPORT_TICKETS'; end if;
  insert into public.support_ticket_messages (ticket_id, organization_id, author_id, side, body, request_id) values (t.id, t.organization_id, auth.uid(), 'DEALERSHIP', btrim(target_body), target_request_id);
  update public.support_tickets set status = case when first_reply_at is null then 'NEW' else 'OPEN' end, waiting_since = case when status in ('NEW', 'OPEN') then waiting_since else clock_timestamp() end,
    solved_at = null, last_message_at = clock_timestamp(), updated_at = now(), requester_seen_at = case when created_by = auth.uid() then clock_timestamp() else requester_seen_at end where id = t.id;
  if t.status = 'SOLVED' then insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata) values (t.organization_id, auth.uid(), 'support_ticket.reopened', 'support_ticket', t.id::text, jsonb_build_object('number', t.number)); end if;
  perform app_private.tell_platform_of_ticket(t.id, btrim(target_body));
end $$;

create function public.solve_my_support_ticket(target_ticket_id uuid) returns void
language plpgsql security definer set search_path to '' as $$
declare t public.support_tickets%rowtype := app_private.my_support_ticket(target_ticket_id);
begin
  if t.status = 'SOLVED' then return; end if;
  update public.support_tickets set status = 'SOLVED', solved_at = now(), updated_at = now() where id = t.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata) values (t.organization_id, auth.uid(), 'support_ticket.solved', 'support_ticket', t.id::text, jsonb_build_object('number', t.number, 'by', 'dealership'));
end $$;

create function public.get_my_support_tickets(target_page integer default 1) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.support_ticket_organization(); everyone boolean := app_private.sees_all_support_tickets(org); skip integer := (greatest(1, least(coalesce(target_page, 1), 1000)) - 1) * 25;
begin
  return jsonb_build_object('sees_all', everyone,
    'contact', (select value from public.platform_settings where key = 'support_contact'),
    'total', (select count(*) from public.support_tickets t where t.organization_id = org and (everyone or t.created_by = auth.uid())),
    'rows', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'number', x.number, 'subject', x.subject, 'category', x.category, 'urgent', x.urgent, 'status', x.status, 'created_at', x.created_at,
        'last_message_at', x.last_message_at, 'mine', x.created_by = auth.uid(), 'by', p.full_name, 'unread', x.created_by = auth.uid() and x.status in ('WAITING', 'SOLVED') and x.last_message_at > x.requester_seen_at) order by x.last_message_at desc, x.id)
      from (select * from public.support_tickets t where t.organization_id = org and (everyone or t.created_by = auth.uid()) order by t.last_message_at desc, t.id limit 25 offset skip) x
      left join public.profiles p on p.id = x.created_by), '[]'));
end $$;

-- Opening it also marks our answer as read.
create function public.open_my_support_ticket(target_ticket_id uuid) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare t public.support_tickets%rowtype := app_private.my_support_ticket(target_ticket_id);
begin
  if t.created_by = auth.uid() and t.last_message_at > t.requester_seen_at then update public.support_tickets set requester_seen_at = clock_timestamp() where id = t.id; end if;
  return jsonb_build_object('id', t.id, 'number', t.number, 'subject', t.subject, 'category', t.category, 'urgent', t.urgent, 'status', t.status, 'created_at', t.created_at,
    'messages', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'side', m.side, 'body', m.body, 'created_at', m.created_at, 'mine', m.author_id = auth.uid(),
        'by', case when m.side = 'PLATFORM' then 'Go Digital support' else coalesce(p.full_name, 'Someone who left') end) order by m.created_at, m.id), '[]')
      from public.support_ticket_messages m left join public.profiles p on p.id = m.author_id where m.ticket_id = t.id and m.side <> 'NOTE'));
end $$;

create function public.get_platform_support_tickets(target_view text default 'REPLY', target_search text default null, target_category text default null, target_organization_id uuid default null, target_page integer default 1) returns jsonb
language plpgsql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare needle text := nullif(btrim(left(coalesce(target_search, ''), 120)), ''); pattern text; skip integer := (greatest(1, least(coalesce(target_page, 1), 10000)) - 1) * 25; result jsonb;
begin
  perform app_private.require_platform_admin();
  if target_view is null or target_view not in ('REPLY', 'WAITING', 'SOLVED', 'ALL') then raise exception using errcode = '22023', message = 'INVALID_SUPPORT_VIEW'; end if;
  pattern := '%' || replace(replace(replace(needle, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  with found as materialized (
    select t.*, o.name as dealer, o.status::text as dealer_status, p.full_name as person,
      case when t.status in ('NEW', 'OPEN') then 'REPLY' else t.status end as pile
    from public.support_tickets t join public.organizations o on o.id = t.organization_id left join public.profiles p on p.id = t.created_by
    where (target_category is null or t.category = target_category) and (target_organization_id is null or t.organization_id = target_organization_id)
      and (needle is null or t.subject ilike pattern or o.name ilike pattern or p.full_name ilike pattern or t.number::text = regexp_replace(needle, '^[Tt]-?', ''))
  ), page as (
    select * from found where target_view in ('ALL', pile)
    order by case when target_view = 'REPLY' then urgent end desc nulls last, case when target_view = 'REPLY' then waiting_since end asc nulls last, last_message_at desc, id limit 25 offset skip
  )
  select jsonb_build_object(
    'counts', (select jsonb_build_object('REPLY', count(*) filter (where pile = 'REPLY'), 'WAITING', count(*) filter (where pile = 'WAITING'), 'SOLVED', count(*) filter (where pile = 'SOLVED'), 'ALL', count(*)) from found),
    'rows', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'number', number, 'subject', subject, 'category', category, 'urgent', urgent, 'status', status, 'organization_id', organization_id, 'dealer', dealer,
      'dealer_status', dealer_status, 'by', person, 'created_at', created_at, 'last_message_at', last_message_at, 'waiting_since', case when pile = 'REPLY' then waiting_since end)
      order by case when target_view = 'REPLY' then urgent end desc nulls last, case when target_view = 'REPLY' then waiting_since end asc nulls last, last_message_at desc, id), '[]') from page)
  ) into result;
  return result || jsonb_build_object(
    'summary', (select jsonb_build_object('needs_reply', count(*) filter (where status in ('NEW', 'OPEN')), 'urgent', count(*) filter (where status in ('NEW', 'OPEN') and urgent),
        'oldest', min(waiting_since) filter (where status in ('NEW', 'OPEN')), 'solved_30d', count(*) filter (where solved_at > now() - interval '30 days'),
        'first_reply_minutes', round(extract(epoch from avg(first_reply_at - created_at) filter (where created_at > now() - interval '30 days')) / 60)) from public.support_tickets),
    'days', (select jsonb_agg(jsonb_build_object('day', d::date, 'came', (select count(*) from public.support_tickets t where t.created_at >= d and t.created_at < d + interval '1 day'),
        'solved', (select count(*) from public.support_tickets t where t.solved_at >= d and t.solved_at < d + interval '1 day')) order by d)
      from generate_series(date_trunc('day', now()) - interval '13 days', date_trunc('day', now()), interval '1 day') d),
    'about', (select coalesce(jsonb_agg(jsonb_build_object('category', category, 'count', n) order by n desc, category), '[]') from (select category, count(*) as n from public.support_tickets where created_at > now() - interval '30 days' group by category) c));
end $$;

create function public.get_platform_support_ticket(target_ticket_id uuid) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare t public.support_tickets%rowtype;
begin
  perform app_private.require_platform_admin();
  select * into t from public.support_tickets where id = target_ticket_id;
  if not found then raise exception using errcode = 'P0002', message = 'SUPPORT_TICKET_NOT_FOUND'; end if;
  return jsonb_build_object('id', t.id, 'number', t.number, 'subject', t.subject, 'category', t.category, 'urgent', t.urgent, 'status', t.status, 'created_at', t.created_at, 'page_path', t.page_path,
    'dealer', (select jsonb_build_object('id', o.id, 'name', o.name, 'status', o.status, 'plan', p.name) from public.organizations o left join public.subscription_plans p on p.id = o.plan_id where o.id = t.organization_id),
    'person', (select jsonb_build_object('name', p.full_name, 'email', p.email, 'phone', p.phone, 'role', (select r.name from public.user_role_assignments a join public.roles r on r.id = a.role_id where a.user_id = p.id and a.active order by r.name limit 1)) from public.profiles p where p.id = t.created_by),
    'others_open', (select count(*) from public.support_tickets x where x.organization_id = t.organization_id and x.id <> t.id and x.status <> 'SOLVED'),
    'messages', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'side', m.side, 'body', m.body, 'created_at', m.created_at, 'mine', m.author_id = auth.uid(), 'by', coalesce(p.full_name, 'Someone who left')) order by m.created_at, m.id), '[]')
      from public.support_ticket_messages m left join public.profiles p on p.id = m.author_id where m.ticket_id = t.id));
end $$;

-- An answer tells the person by bell and by email: an owner who is not approved yet has no bell.
create function public.reply_platform_support_ticket(target_ticket_id uuid, target_body text, target_note boolean, target_solve boolean, target_request_id uuid) returns void
language plpgsql security definer set search_path to '' as $$
declare t public.support_tickets%rowtype; person public.profiles%rowtype; message_id uuid; head text;
begin
  perform app_private.require_platform_admin();
  if target_request_id is null or char_length(btrim(coalesce(target_body, ''))) not between 1 and 4000 then raise exception using errcode = '22023', message = 'INVALID_SUPPORT_MESSAGE'; end if;
  select * into t from public.support_tickets where id = target_ticket_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'SUPPORT_TICKET_NOT_FOUND'; end if;
  if exists (select 1 from public.support_ticket_messages where request_id = target_request_id) then return; end if;
  insert into public.support_ticket_messages (ticket_id, organization_id, author_id, side, body, request_id)
  values (t.id, t.organization_id, auth.uid(), case when target_note then 'NOTE' else 'PLATFORM' end, btrim(target_body), target_request_id) returning id into message_id;
  if target_note then update public.support_tickets set updated_at = now() where id = t.id; return; end if;
  update public.support_tickets set status = case when target_solve then 'SOLVED' else 'WAITING' end, solved_at = case when target_solve then now() end, answered_by = auth.uid(),
    first_reply_at = coalesce(first_reply_at, now()), last_message_at = clock_timestamp(), updated_at = now() where id = t.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, request_id, metadata)
  values (t.organization_id, auth.uid(), case when target_solve then 'support_ticket.solved' else 'support_ticket.answered' end, 'support_ticket', t.id::text, target_request_id, jsonb_build_object('number', t.number, 'platform', true));
  select * into person from public.profiles where id = t.created_by and active and deleted_at is null;
  if not found then return; end if;
  head := left('We answered: ' || t.subject, 160);
  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
  values (t.organization_id, person.id, 'support.ticket_answered', head, left(btrim(target_body), 280), 'support_ticket', t.id, 'ticket-answer:' || message_id)
  on conflict (organization_id, user_id, dedupe_key) where dedupe_key is not null do nothing;
  if person.email is not null and person.email not ilike '%.invalid' then
    insert into public.platform_emails (recipient_id, recipient_email, dedupe_key, payload)
    values (person.id, person.email, 'ticket-answer:' || message_id, jsonb_build_object('subject', 'T-' || t.number || ' ' || head, 'heading', 'Your support ticket T-' || t.number,
      'items', jsonb_build_array(jsonb_build_object('title', t.subject, 'detail', left(btrim(target_body), 1500))), 'path', '/', 'button', 'Open the CRM',
      'footer', 'To answer, open Help & support in the CRM. Please do not reply to this email.')) on conflict (dedupe_key) do nothing;
  end if;
end $$;

create function public.set_platform_support_ticket_solved(target_ticket_id uuid, target_solved boolean) returns void
language plpgsql security definer set search_path to '' as $$
declare t public.support_tickets%rowtype;
begin
  perform app_private.require_platform_admin();
  select * into t from public.support_tickets where id = target_ticket_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'SUPPORT_TICKET_NOT_FOUND'; end if;
  if target_solved is null or (t.status = 'SOLVED') = target_solved then return; end if;
  update public.support_tickets set status = case when target_solved then 'SOLVED' when first_reply_at is null then 'NEW' else 'OPEN' end, solved_at = case when target_solved then now() end,
    waiting_since = case when target_solved then waiting_since else now() end, updated_at = now() where id = t.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (t.organization_id, auth.uid(), case when target_solved then 'support_ticket.solved' else 'support_ticket.reopened' end, 'support_ticket', t.id::text, jsonb_build_object('number', t.number, 'platform', true));
end $$;

-- A message can have several lines; the email used to run them together.
select app_private.patch_function('public.claim_platform_emails(integer,text)',
  $q$app_private.html_escape(i ->> 'detail')$q$, $q$replace(app_private.html_escape(i ->> 'detail'), chr(10), '<br>')$q$);

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig, n.nspname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where (n.nspname = 'app_private' and p.proname in ('support_ticket_organization', 'sees_all_support_tickets', 'tell_platform_of_ticket', 'my_support_ticket'))
    or (n.nspname = 'public' and p.proname in ('create_support_ticket', 'reply_my_support_ticket', 'solve_my_support_ticket', 'get_my_support_tickets', 'open_my_support_ticket', 'get_platform_support_tickets', 'get_platform_support_ticket', 'reply_platform_support_ticket', 'set_platform_support_ticket_solved'))
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.nspname = 'public' then execute format('grant execute on function %s to authenticated', f.sig); end if;
  end loop;
end $$;
