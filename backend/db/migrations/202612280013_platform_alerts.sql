-- The CRM tells the Super Admin when a dealership needs them, shows how far each new dealership is,
-- and carries one message to all or chosen dealerships (2026-12-28).

-- A platform admin belongs to no dealership, so their notifications have none either.
alter table public.notifications alter column organization_id drop not null;
create unique index notifications_platform_dedupe_idx on public.notifications (user_id, dedupe_key) where organization_id is null and dedupe_key is not null;
drop policy notifications_read on public.notifications;
create policy notifications_read on public.notifications for select to authenticated
  using (user_id = auth.uid() and case when organization_id is null then app_private.is_platform_admin() else app_private.can_access_organization(organization_id) end);
select app_private.patch_function('public.mark_notification_read(uuid)',
$a$  if not app_private.can_access_organization(notification_row.organization_id) then$a$,
$b$  if not (case when notification_row.organization_id is null then app_private.is_platform_admin()
    else app_private.can_access_organization(notification_row.organization_id) end) then$b$);

create table public.platform_incidents (
  id uuid primary key default gen_random_uuid(),
  problem_key text not null,
  kind text not null check (kind in ('REVIEW', 'PAYMENT', 'CREDITS', 'QUIET', 'CONNECTION', 'BACKUP')),
  serious boolean not null default false,
  organization_id uuid references public.organizations (id) on delete cascade,
  title text not null,
  detail text not null,
  href text not null,
  opened_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  told_at timestamptz,
  closed_at timestamptz
);
create unique index platform_incidents_open_idx on public.platform_incidents (problem_key) where closed_at is null;
create index platform_incidents_recent_idx on public.platform_incidents (opened_at desc);

create table public.platform_alert_settings (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  email_enabled boolean not null default true,
  muted_kinds text[] not null default '{}' check (muted_kinds <@ array['REVIEW', 'PAYMENT', 'CREDITS', 'QUIET', 'CONNECTION', 'BACKUP']),
  updated_at timestamptz not null default now()
);

create table public.platform_emails (
  id uuid primary key default gen_random_uuid(),
  recipient_id uuid not null references public.profiles (id) on delete cascade,
  recipient_email text not null,
  dedupe_key text not null unique,
  payload jsonb not null, -- subject, heading, items [{title, detail}], path, button, footer
  status text not null default 'QUEUED' check (status in ('QUEUED', 'SENDING', 'SENT', 'FAILED')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  provider_message_id text,
  error_code text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create index platform_emails_due_idx on public.platform_emails (next_attempt_at) where status in ('QUEUED', 'SENDING');

create table public.platform_announcements (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(btrim(title)) between 3 and 120),
  body text check (length(body) <= 500),
  tone text not null default 'INFO' check (tone in ('INFO', 'WARNING')),
  audience text not null default 'EVERYONE' check (audience in ('EVERYONE', 'ADMINS')),
  organization_ids uuid[], -- null: every dealership
  starts_at timestamptz not null,
  ends_at timestamptz not null check (ends_at > starts_at),
  stopped_at timestamptz,
  version bigint not null default 1,
  created_by uuid references public.profiles (id),
  request_id uuid unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index platform_announcements_live_idx on public.platform_announcements (ends_at) where stopped_at is null;
create table public.platform_announcement_reads (
  announcement_id uuid not null references public.platform_announcements (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  closed_at timestamptz not null default now(),
  primary key (announcement_id, user_id)
);

do $$ declare t text; begin
  foreach t in array array['platform_incidents', 'platform_alert_settings', 'platform_emails', 'platform_announcements', 'platform_announcement_reads'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update on public.%I to service_role', t);
  end loop;
end $$;
insert into public.platform_settings (key, value) values ('quiet_dealership_days', '7'), ('bill_reminders_enabled', 'true') on conflict (key) do nothing;

-- ── What needs the Super Admin now ───────────────────────────────────────────────────────
create function app_private.current_platform_problems() returns table (problem_key text, kind text, serious boolean, organization_id uuid, title text, detail text, href text)
language plpgsql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
#variable_conflict use_column
declare
  quiet_days integer := coalesce((select (value #>> '{}')::integer from public.platform_settings where key = 'quiet_dealership_days'), 7);
  review_days integer := coalesce((select (value #>> '{}')::integer from public.platform_settings where key = 'onboarding_review_days'), 2);
  last_backup record;
begin
  return query
  select 'review:' || o.id, 'REVIEW', true, o.id, o.name || ' is waiting for your review',
    'Their details were sent ' || case when current_date = o.updated_at::date then 'today' else 'on ' || to_char(o.updated_at, 'DD Mon') end || '. You promised an answer in ' || review_days || ' days.',
    '/super-admin/onboarding-reviews/' || o.id
  from public.organizations o where o.status::text = 'UNDER_REVIEW' and o.deleted_at is null
  union all
  select 'payment:' || b.organization_id, 'PAYMENT', true, b.organization_id, o.name || ' is late with ' || app_private.rupees(sum(b.amount_inr - b.paid_inr)),
    count(*) || case when count(*) = 1 then ' bill' else ' bills' end || ' past the due date, the oldest since ' || to_char(min(b.due_on), 'DD Mon YYYY') || '.', '/super-admin/payments?dealership=' || b.organization_id
  from public.platform_bills b join public.organizations o on o.id = b.organization_id and o.deleted_at is null
  where b.cancelled_at is null and b.paid_inr < b.amount_inr and b.due_on < current_date group by b.organization_id, o.name
  union all
  select 'credits:' || o.id, 'CREDITS', true, o.id, o.name || ' has no Credits left', 'AI and platform email have stopped for them. Add Credits or give them a bigger plan.', '/super-admin/credits-usage/' || o.id
  from public.credit_balances c join public.organizations o on o.id = c.organization_id and o.deleted_at is null and o.status::text = 'ACTIVE' where c.ledger_kind = 'AI' and c.balance <= 0
  union all
  select 'quiet:' || o.id, 'QUIET', false, o.id, o.name || ' has gone quiet', 'Nobody signed in since ' || to_char(s.last_at, 'DD Mon YYYY') || '. A short call may help.', '/super-admin/dealerships/' || o.id
  from public.organizations o cross join lateral (select max(u.last_sign_in_at) as last_at from public.profiles p join auth.users u on u.id = p.id where p.organization_id = o.id and p.deleted_at is null) s
  where o.status::text = 'ACTIVE' and o.deleted_at is null and s.last_at < now() - make_interval(days => quiet_days)
  union all
  -- The dealership's own admins were told first; this is for the ones they have not fixed.
  select 'connection:' || i.organization_id, 'CONNECTION', false, i.organization_id, o.name || ': ' || case when count(*) = 1 then min(i.title) else count(*) || ' connections are not working' end,
    case when count(*) = 1 then 'Broken since ' || to_char(min(i.opened_at), 'DD Mon') || '. They were told already.' else left(string_agg(i.title, ', ' order by i.title), 300) end, '/super-admin/dealerships/' || i.organization_id
  from public.admin_incidents i join public.organizations o on o.id = i.organization_id and o.deleted_at is null and o.status::text = 'ACTIVE'
  where i.kind = 'CONNECTION' and i.severity = 'SERIOUS' and i.closed_at is null and i.opened_at < now() - interval '1 hour' group by i.organization_id, o.name;

  select b.status, b.error, coalesce(b.finished_at, b.requested_at) as at, (select max(g.finished_at) from public.backup_runs g where g.kind = 'FULL' and g.status = 'SUCCEEDED') as good into last_backup
  from public.backup_runs b where b.kind = 'FULL' and b.status in ('SUCCEEDED', 'FAILED') order by coalesce(b.finished_at, b.requested_at) desc limit 1;
  if last_backup.status = 'FAILED' or (exists (select 1 from public.backup_runs b where b.trigger = 'SCHEDULE') and coalesce(last_backup.good, '-infinity') < now() - interval '36 hours') then
    return query select 'backup', 'BACKUP', true, null::uuid, case when last_backup.status = 'FAILED' then 'The last backup failed' else 'The daily backup is overdue' end,
      coalesce('The last good one was on ' || to_char(last_backup.good, 'DD Mon YYYY, HH12:MI AM') || '.', 'There is no good backup yet.'), '/super-admin/backups';
  end if;
end $$;

-- ₹1,20,000: the Indian way, whole rupees.
create function app_private.rupees(amount numeric) returns text language sql immutable set search_path to '' as $$
  select '₹' || case when length(d) <= 3 then d else regexp_replace(left(d, length(d) - 3), '(\d)(?=(\d\d)+$)', '\1,', 'g') || ',' || right(d, 3) end from (select round(coalesce(amount, 0))::text as d) x;
$$;

create function app_private.platform_admins() returns table (user_id uuid, email text, full_name text)
language sql stable security definer set search_path to '' as $$
  select distinct p.id, p.email, p.full_name from public.user_role_assignments a join public.roles r on r.id = a.role_id and r.organization_id is null and r.role_key = 'super_admin'
  join public.profiles p on p.id = a.user_id and p.organization_id is null and p.active and p.deleted_at is null where a.active and a.organization_id is null and a.data_scope = 'PLATFORM';
$$;

create function public.detect_platform_incidents() returns jsonb
language plpgsql security definer set search_path to '' as $$
declare opened integer; closed integer; mails integer; batch uuid := gen_random_uuid();
begin
  if auth.role() is distinct from 'service_role' then raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED'; end if;
  perform pg_advisory_xact_lock(hashtextextended('detect_platform_incidents', 0));
  insert into public.platform_incidents as i (problem_key, kind, serious, organization_id, title, detail, href)
  select p.problem_key, p.kind, p.serious, p.organization_id, left(p.title, 200), p.detail, p.href from app_private.current_platform_problems() p
  on conflict (problem_key) where closed_at is null do update set title = excluded.title, detail = excluded.detail, href = excluded.href, serious = excluded.serious, last_seen_at = now();
  update public.platform_incidents set closed_at = now() where closed_at is null and last_seen_at < now();
  get diagnostics closed = row_count;

  -- One that was fixed less than a day ago comes back quietly.
  update public.platform_incidents i set told_at = i.opened_at where i.closed_at is null and i.told_at is null and exists (
    select 1 from public.platform_incidents o where o.problem_key = i.problem_key and o.closed_at > now() - interval '1 day' and o.told_at is not null);
  with told as (update public.platform_incidents set told_at = now() where closed_at is null and told_at is null returning *),
  people as materialized (select a.*, coalesce(s.email_enabled, true) as mail, coalesce(s.muted_kinds, '{}') as muted from app_private.platform_admins() a left join public.platform_alert_settings s on s.user_id = a.user_id),
  lines as materialized (
    -- Many of one kind at once are one line, not a wall of alerts.
    select t.kind, bool_or(t.serious) as serious, case when count(*) > 3 then case t.kind when 'REVIEW' then count(*) || ' dealerships are waiting for your review' when 'PAYMENT' then count(*) || ' dealerships are late with a payment'
        when 'CREDITS' then count(*) || ' dealerships have no Credits left' when 'QUIET' then count(*) || ' dealerships have gone quiet' else count(*) || ' dealerships have broken connections' end else min(t.title) end as title,
      case when count(*) > 3 then left(string_agg(o.name, ', ' order by o.name), 280) else min(t.detail) end as detail, case when count(*) > 3 then batch else (array_agg(t.id))[1] end as ref
    from (select told.*, case when count(*) over (partition by told.kind) > 3 then told.kind else told.id::text end as pack from told) t left join public.organizations o on o.id = t.organization_id group by t.kind, t.pack
  ), bell as (
    insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
    select null, p.user_id, 'PLATFORM_ALERT_' || l.kind, left(l.title, 160), l.detail, 'platform_incident', l.ref, 'platform:' || l.kind || ':' || l.ref
    from lines l cross join people p where not l.kind = any (p.muted) on conflict (user_id, dedupe_key) where organization_id is null and dedupe_key is not null do nothing returning 1
  ), mail as (
    insert into public.platform_emails (recipient_id, recipient_email, dedupe_key, payload)
    select p.user_id, p.email, 'alert:' || batch || ':' || p.user_id, jsonb_build_object('subject', case when count(*) = 1 then min(l.title) else count(*) || ' things need you' end, 'heading', 'My Alerts',
      'items', jsonb_agg(jsonb_build_object('title', l.title, 'detail', l.detail) order by l.kind, l.title), 'path', '/super-admin/my-alerts', 'button', 'Open My Alerts', 'footer', 'You can switch these emails off in My Alerts.')
    from lines l cross join people p where l.serious and p.mail and not l.kind = any (p.muted) and p.email is not null and p.email not ilike '%.invalid' group by p.user_id, p.email returning 1
  ) select (select count(*) from told), (select count(*) from mail) into opened, mails;
  return jsonb_build_object('opened', opened, 'closed', closed, 'emails', mails);
end $$;

-- The Business Owner is reminded 5 days before, on the day, and 3, 10, 20 and 30 days after. Nothing is blocked.
create function public.remind_platform_bills(target_now timestamptz default now()) returns integer
language plpgsql security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare sent integer;
begin
  if auth.role() is distinct from 'service_role' then raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED'; end if;
  if extract(hour from target_now) not between 9 and 18 or not coalesce((select (value #>> '{}')::boolean from public.platform_settings where key = 'bill_reminders_enabled'), true) then return 0; end if;
  with due as materialized (
    select b.id, b.organization_id, b.title, b.amount_inr - b.paid_inr as left_inr, b.due_on, target_now::date - b.due_on as days,
      (select max(s) from unnest(array[-5, 0, 3, 10, 20, 30]) s where s <= target_now::date - b.due_on) as stage
    from public.platform_bills b join public.organizations o on o.id = b.organization_id and o.deleted_at is null and o.status::text = 'ACTIVE'
    where b.cancelled_at is null and b.paid_inr < b.amount_inr and b.due_on between target_now::date - 32 and target_now::date + 5
  ), lines as (
    select d.*, case when d.days < 0 then 'Your CRM bill is due on ' || to_char(d.due_on, 'DD Mon') when d.days = 0 then 'Your CRM bill is due today' else 'Your CRM bill is ' || d.days || ' days late' end as head,
      d.title || ': ' || app_private.rupees(d.left_inr) || '. ' || case when d.days <= 0 then 'Thank you for paying on time.' else 'If you have paid already, please send us the reference.' end as body
    from due d where d.days - d.stage <= 2
  ), owners as (
    select distinct a.organization_id, p.id, p.email from public.user_role_assignments a join public.roles r on r.id = a.role_id and r.role_key = 'business_owner'
    join public.profiles p on p.id = a.user_id and p.active and p.deleted_at is null where a.active and a.organization_id in (select organization_id from due)
  ), bell as (
    insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
    select l.organization_id, w.id, 'owner.platform_bill', l.head, l.body, 'platform_bill', l.id, 'platform-bill:' || l.id || ':' || l.stage from lines l join owners w on w.organization_id = l.organization_id
    on conflict (organization_id, user_id, dedupe_key) where dedupe_key is not null do nothing returning user_id, title, body, dedupe_key
  ), mail as (
    insert into public.platform_emails (recipient_id, recipient_email, dedupe_key, payload)
    select b.user_id, w.email, b.dedupe_key || ':' || b.user_id, jsonb_build_object('subject', b.title, 'heading', 'Your CRM bill', 'items', jsonb_build_array(jsonb_build_object('title', b.title, 'detail', b.body)),
      'path', '/business-owner/credits-usage', 'button', 'See your bills', 'footer', 'Sent by Go Digital Marketing about your CRM plan.')
    from bell b join (select distinct id, email from owners) w on w.id = b.user_id where w.email is not null and w.email not ilike '%.invalid' on conflict (dedupe_key) do nothing returning 1
  ) select count(*) from bell into sent;
  return sent;
end $$;

create function public.claim_platform_emails(target_batch_size integer, target_app_base_url text) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare claimed jsonb := '[]'; m public.platform_emails%rowtype; base text := rtrim(coalesce(nullif(target_app_base_url, ''), 'https://dealercrm.in'), '/'); items text; person text;
begin
  if auth.role() is distinct from 'service_role' then raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED'; end if;
  update public.platform_emails set status = case when attempts >= 3 then 'FAILED' else 'QUEUED' end, error_code = 'SEND_TIMED_OUT' where status = 'SENDING' and next_attempt_at < now() - interval '15 minutes';
  for m in update public.platform_emails set status = 'SENDING', attempts = attempts + 1, next_attempt_at = now()
    where id in (select id from public.platform_emails where status = 'QUEUED' and next_attempt_at <= now() order by next_attempt_at limit greatest(1, least(coalesce(target_batch_size, 20), 50)) for update skip locked) returning *
  loop
    person := split_part(coalesce((select full_name from public.profiles where id = m.recipient_id), ''), ' ', 1);
    select string_agg('<div style="border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;margin:0 0 10px"><div style="font-size:15px;font-weight:700;color:#0f172a">' || app_private.html_escape(i ->> 'title')
      || '</div><div style="font-size:14px;color:#334155;margin-top:4px">' || app_private.html_escape(i ->> 'detail') || '</div></div>', '' order by n) into items from jsonb_array_elements(m.payload -> 'items') with ordinality x(i, n);
    claimed := claimed || jsonb_build_object('id', m.id, 'recipient', m.recipient_email, 'subject', left(m.payload ->> 'subject', 200), 'html',
      '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body style="margin:0;background:#f1f5f9;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif">'
      || '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%">'
      || '<tr><td style="background:#1d4ed8;border-radius:14px 14px 0 0;padding:20px 24px;color:#ffffff"><div style="font-size:12px;opacity:.85">Go Digital CRM</div><div style="font-size:20px;font-weight:700;margin-top:6px">' || app_private.html_escape(m.payload ->> 'heading') || '</div></td></tr>'
      || '<tr><td style="background:#ffffff;padding:20px 24px;border:1px solid #e2e8f0;border-top:0;border-radius:0 0 14px 14px"><div style="margin:0 0 14px;font-size:15px;color:#0f172a">Hi ' || app_private.html_escape(coalesce(nullif(person, ''), 'there')) || ',</div>'
      || items || '<div style="margin:18px 0 4px"><a href="' || app_private.html_escape(base || (m.payload ->> 'path')) || '" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:11px 20px;border-radius:8px">'
      || app_private.html_escape(m.payload ->> 'button') || '</a></div></td></tr><tr><td style="padding:14px 6px;font-size:11px;color:#94a3b8;text-align:center">' || app_private.html_escape(m.payload ->> 'footer') || '</td></tr></table></td></tr></table></body></html>');
  end loop;
  return claimed;
end $$;
create function public.complete_platform_email(target_email_id uuid, target_message_id text default null, target_error text default null, target_retryable boolean default false) returns void
language plpgsql security definer set search_path to '' as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED'; end if;
  update public.platform_emails set status = case when target_error is null then 'SENT' when target_retryable and attempts < 3 then 'QUEUED' else 'FAILED' end,
    provider_message_id = coalesce(target_message_id, provider_message_id), error_code = left(target_error, 80), next_attempt_at = now() + case when target_error is not null then attempts * interval '10 minutes' else interval '0' end,
    sent_at = case when target_error is null then now() end where id = target_email_id and status = 'SENDING';
end $$;

create function public.get_platform_alerts() returns jsonb
language plpgsql stable security definer set search_path to '' as $$
begin
  perform app_private.require_platform_admin();
  return jsonb_build_object(
    'open', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'serious', serious, 'title', title, 'detail', detail, 'href', href, 'opened_at', opened_at) order by serious desc, opened_at desc, title), '[]') from (select * from public.platform_incidents where closed_at is null order by serious desc, opened_at desc limit 300) i),
    'fixed', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'kind', kind, 'title', title, 'opened_at', opened_at, 'closed_at', closed_at) order by closed_at desc), '[]') from (select * from public.platform_incidents where closed_at > now() - interval '30 days' order by closed_at desc limit 50) i),
    'days', (select jsonb_agg(jsonb_build_object('day', d::date, 'opened', (select count(*) from public.platform_incidents where timezone('Asia/Kolkata', opened_at)::date = d::date), 'fixed', (select count(*) from public.platform_incidents where timezone('Asia/Kolkata', closed_at)::date = d::date)) order by d)
      from generate_series(app_private.india_today() - 13, app_private.india_today(), interval '1 day') d),
    'settings', jsonb_build_object('email_enabled', coalesce((select email_enabled from public.platform_alert_settings where user_id = auth.uid()), true), 'muted_kinds', coalesce((select to_jsonb(muted_kinds) from public.platform_alert_settings where user_id = auth.uid()), '[]'),
      'quiet_days', coalesce((select (value #>> '{}')::integer from public.platform_settings where key = 'quiet_dealership_days'), 7), 'bill_reminders', coalesce((select (value #>> '{}')::boolean from public.platform_settings where key = 'bill_reminders_enabled'), true)));
end $$;
create function public.save_platform_alert_settings(target_email boolean, target_muted text[], target_quiet_days integer, target_bill_reminders boolean) returns void
language plpgsql security definer set search_path to '' as $$
begin
  perform app_private.require_platform_admin();
  if target_email is null or target_bill_reminders is null or target_quiet_days is null or target_quiet_days not between 2 and 60 or not coalesce(target_muted, '{}') <@ array['REVIEW', 'PAYMENT', 'CREDITS', 'QUIET', 'CONNECTION', 'BACKUP'] then
    raise exception using errcode = '22023', message = 'INVALID_ALERT_SETTINGS'; end if;
  insert into public.platform_alert_settings (user_id, email_enabled, muted_kinds) values (auth.uid(), target_email, coalesce(target_muted, '{}')) on conflict (user_id) do update set email_enabled = excluded.email_enabled, muted_kinds = excluded.muted_kinds, updated_at = now();
  insert into public.platform_settings (key, value, updated_by) values ('quiet_dealership_days', to_jsonb(target_quiet_days), auth.uid()), ('bill_reminders_enabled', to_jsonb(target_bill_reminders), auth.uid())
  on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now() where platform_settings.value is distinct from excluded.value;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata) values (null, auth.uid(), 'platform_alerts.settings_saved', 'platform_settings', auth.uid()::text,
    jsonb_build_object('email', target_email, 'muted', coalesce(target_muted, '{}'), 'quiet_days', target_quiet_days, 'bill_reminders', target_bill_reminders));
end $$;

-- ── Setup progress ───────────────────────────────────────────────────────────────────────
create function app_private.setup_rows() returns table (organization_id uuid, name text, status text, plan_name text, created_at timestamptz, last_sign_in_at timestamptz, first_lead_at timestamptz, first_booking_at timestamptz, done text[], stuck text)
language sql stable security definer set search_path to '' as $$
  with facts as (
    select o.id, o.name, o.status::text as status, p.name as plan_name, o.created_at,
      (select max(u.last_sign_in_at) from public.profiles m join auth.users u on u.id = m.id where m.organization_id = o.id and m.deleted_at is null) as last_sign_in_at,
      (select min(l.created_at) from public.leads l where l.organization_id = o.id) as first_lead_at, (select min(b.created_at) from public.bookings b where b.organization_id = o.id and b.deleted_at is null) as first_booking_at,
      exists (select 1 from public.branches b where b.organization_id = o.id and b.active and b.deleted_at is null) as has_branch,
      (select count(*) from public.profiles m where m.organization_id = o.id and m.active and m.deleted_at is null) as people,
      exists (select 1 from public.connected_accounts c where c.organization_id = o.id and c.deleted_at is null and c.status::text in ('CONNECTED', 'ERROR') and c.provider_key like 'whatsapp%') as has_whatsapp,
      exists (select 1 from public.connected_accounts c where c.organization_id = o.id and c.deleted_at is null and c.status::text in ('CONNECTED', 'ERROR') and c.provider_key in ('meta', 'google_ads', 'website', 'justdial', 'cardekho', 'carwale', 'indiamart')) as has_source
    from public.organizations o left join public.subscription_plans p on p.id = o.plan_id where o.deleted_at is null and o.status::text not in ('REJECTED', 'SOFT_DELETED', 'SUSPENDED')
  ), steps as (
    select f.*, array_remove(array[case when f.last_sign_in_at is not null then 'SIGN_IN' end, case when f.status in ('ACTIVE', 'SUPPORT_MAINTENANCE') then 'APPROVED' end, case when f.has_branch then 'BRANCH' end, case when f.people >= 3 then 'USERS' end,
      case when f.has_whatsapp then 'WHATSAPP' end, case when f.has_source then 'LEAD_SOURCE' end, case when f.first_lead_at is not null then 'FIRST_LEAD' end, case when f.first_booking_at is not null then 'FIRST_BOOKING' end], null) as done from facts f)
  select s.id, s.name, s.status, s.plan_name, s.created_at, s.last_sign_in_at, s.first_lead_at, s.first_booking_at, s.done,
    (select k from unnest(array['SIGN_IN', 'APPROVED', 'BRANCH', 'USERS', 'WHATSAPP', 'LEAD_SOURCE', 'FIRST_LEAD', 'FIRST_BOOKING']) with ordinality t(k, n) where not k = any (s.done) order by n limit 1) from steps s;
$$;
create function public.get_platform_setup_progress(target_search text default null, target_step text default null, target_finished boolean default false, target_page integer default 1, target_page_size integer default 25) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare size integer := least(greatest(coalesce(target_page_size, 25), 1), 100); q text := lower(btrim(coalesce(target_search, '')));
begin
  perform app_private.require_platform_admin();
  if target_step is not null and target_step not in ('SIGN_IN', 'APPROVED', 'BRANCH', 'USERS', 'WHATSAPP', 'LEAD_SOURCE', 'FIRST_LEAD', 'FIRST_BOOKING') then raise exception using errcode = '22023', message = 'INVALID_STEP'; end if;
  return (with r as materialized (select * from app_private.setup_rows()),
    f as materialized (select * from r where (q = '' or strpos(lower(name), q) > 0) and (stuck is null) = coalesce(target_finished, false) and (target_step is null or stuck = target_step))
    select jsonb_build_object('total', (select count(*) from f), 'dealerships', (select count(*) from r), 'finished', (select count(*) from r where stuck is null),
      'long_stuck', (select count(*) from r where stuck is not null and r.created_at < now() - interval '14 days'),
      'days_to_first_lead', (select round((percentile_cont(0.5) within group (order by extract(epoch from first_lead_at - r.created_at) / 86400))::numeric, 1) from r where first_lead_at >= r.created_at),
      'steps', (select jsonb_agg(jsonb_build_object('key', k, 'done', (select count(*) from r where k = any (done)), 'stuck', (select count(*) from r where stuck = k)) order by n) from unnest(array['SIGN_IN', 'APPROVED', 'BRANCH', 'USERS', 'WHATSAPP', 'LEAD_SOURCE', 'FIRST_LEAD', 'FIRST_BOOKING']) with ordinality t(k, n)),
      'rows', coalesce((select jsonb_agg(to_jsonb(x) order by x.created_at desc, x.organization_id) from (select * from f order by created_at desc, organization_id limit size offset (greatest(coalesce(target_page, 1), 1) - 1) * size) x), '[]')));
end $$;

-- ── Announcements ────────────────────────────────────────────────────────────────────────
create function public.save_platform_announcement(target_id uuid, target_title text, target_body text, target_tone text, target_audience text, target_organization_ids uuid[], target_starts_at timestamptz, target_ends_at timestamptz, expected_version bigint, target_request_id uuid) returns uuid
language plpgsql security definer set search_path to '' as $$
declare saved public.platform_announcements%rowtype; orgs uuid[] := (select array_agg(distinct x) from unnest(target_organization_ids) x);
begin
  perform app_private.require_platform_admin();
  if length(btrim(coalesce(target_title, ''))) not between 3 and 120 or length(coalesce(target_body, '')) > 500 or coalesce(target_tone, '') not in ('INFO', 'WARNING') or coalesce(target_audience, '') not in ('EVERYONE', 'ADMINS')
    or target_starts_at is null or target_ends_at is null or target_ends_at <= greatest(target_starts_at, now()) or target_ends_at > target_starts_at + interval '90 days' or target_request_id is null
    or (target_organization_ids is not null and (orgs is null or cardinality(orgs) > 500 or (select count(*) from public.organizations where id = any (orgs)) <> cardinality(orgs))) then
    raise exception using errcode = '22023', message = 'INVALID_ANNOUNCEMENT'; end if;
  if target_id is null then
    insert into public.platform_announcements (title, body, tone, audience, organization_ids, starts_at, ends_at, created_by, request_id)
    values (btrim(target_title), nullif(btrim(coalesce(target_body, '')), ''), target_tone, target_audience, orgs, target_starts_at, target_ends_at, auth.uid(), target_request_id) on conflict (request_id) do nothing returning * into saved;
    if saved.id is null then return (select id from public.platform_announcements where request_id = target_request_id); end if;
  else
    update public.platform_announcements set title = btrim(target_title), body = nullif(btrim(coalesce(target_body, '')), ''), tone = target_tone, audience = target_audience, organization_ids = orgs, starts_at = target_starts_at, ends_at = target_ends_at, version = version + 1, updated_at = now()
    where id = target_id and version = expected_version and stopped_at is null returning * into saved;
    if not found then raise exception using errcode = 'PT409', message = 'ANNOUNCEMENT_CHANGED'; end if;
    -- A changed message is new to everyone.
    delete from public.platform_announcement_reads where announcement_id = saved.id;
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, request_id, metadata) values (null, auth.uid(), 'platform_announcement.saved', 'platform_announcement', saved.id::text, target_request_id, to_jsonb(saved) - 'request_id');
  return saved.id;
end $$;
create function public.stop_platform_announcement(target_id uuid) returns void language plpgsql security definer set search_path to '' as $$
begin
  perform app_private.require_platform_admin();
  update public.platform_announcements set stopped_at = now(), version = version + 1, updated_at = now() where id = target_id and stopped_at is null;
  if found then insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata) values (null, auth.uid(), 'platform_announcement.stopped', 'platform_announcement', target_id::text, '{}'); end if;
end $$;
create function public.get_platform_announcements() returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  perform app_private.require_platform_admin();
  return jsonb_build_object('rows', (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'title', a.title, 'body', a.body, 'tone', a.tone, 'audience', a.audience, 'organization_ids', a.organization_ids, 'starts_at', a.starts_at, 'ends_at', a.ends_at, 'version', a.version,
      'state', case when a.stopped_at is not null then 'STOPPED' when a.ends_at <= now() then 'ENDED' when a.starts_at > now() then 'PLANNED' else 'SHOWING' end,
      'names', (select string_agg(o.name, ', ' order by o.name) from public.organizations o where o.id = any (a.organization_ids)), 'closed_by', (select count(*) from public.platform_announcement_reads r where r.announcement_id = a.id),
      'created_by', (select full_name from public.profiles where id = a.created_by)) order by a.created_at desc), '[]') from (select * from public.platform_announcements order by created_at desc limit 100) a),
    'dealerships', (select coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name) order by o.name), '[]') from public.organizations o where o.deleted_at is null and o.status::text in ('ACTIVE', 'SUPPORT_MAINTENANCE')));
end $$;
create function public.get_my_announcements() returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.current_tenant_organization(); admin_ boolean;
begin
  if org is null then return '[]'; end if;
  admin_ := exists (select 1 from public.user_role_assignments a join public.roles r on r.id = a.role_id where a.user_id = auth.uid() and a.organization_id = org and a.active and r.role_key in ('business_owner', 'client_admin', 'system_administrator'));
  return (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'title', a.title, 'body', a.body, 'tone', a.tone) order by a.tone desc, a.starts_at desc), '[]') from public.platform_announcements a
    where a.stopped_at is null and a.starts_at <= now() and a.ends_at > now() and (a.organization_ids is null or org = any (a.organization_ids)) and (a.audience = 'EVERYONE' or admin_)
      and not exists (select 1 from public.platform_announcement_reads r where r.announcement_id = a.id and r.user_id = auth.uid()));
end $$;
create function public.close_my_announcement(target_id uuid) returns void language plpgsql security definer set search_path to '' as $$
begin
  if app_private.current_tenant_organization() is null then raise exception using errcode = '42501', message = 'SIGN_IN_REQUIRED'; end if;
  insert into public.platform_announcement_reads (announcement_id, user_id) select id, auth.uid() from public.platform_announcements where id = target_id on conflict do nothing;
end $$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig, n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'app_private') and p.proname in
    ('current_platform_problems', 'rupees', 'platform_admins', 'detect_platform_incidents', 'remind_platform_bills', 'claim_platform_emails', 'complete_platform_email', 'get_platform_alerts', 'save_platform_alert_settings', 'setup_rows',
     'get_platform_setup_progress', 'save_platform_announcement', 'stop_platform_announcement', 'get_platform_announcements', 'get_my_announcements', 'close_my_announcement')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.nspname = 'public' then execute format('grant execute on function %s to %s', f.sig, case when f.proname in ('detect_platform_incidents', 'remind_platform_bills', 'claim_platform_emails', 'complete_platform_email') then 'service_role' else 'authenticated' end); end if;
  end loop;
end $$;
