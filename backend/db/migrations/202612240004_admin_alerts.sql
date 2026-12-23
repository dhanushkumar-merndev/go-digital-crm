-- System Administrator operations, part 4 (product decision 2026-12-23): alerts when something breaks.
--
--  * One open row per problem in admin_incidents. One alert when it opens, one when it is fixed,
--    nothing in between. A problem that comes back within 6 hours is not announced again.
--  * Serious (CRM + email): a connection failed or its sign-in ended, provider events failing
--    repeatedly, Credits finished, backup overdue. Warning (CRM only): sign-in ends within 7 days,
--    Credits low, a user locked out, an automation rule failing.
--  * To the Client Admins and System Administrators of the branches concerned; what concerns the whole
--    dealership goes to all-branches admins. Our own mail: from the platform account, never charged.
--  * Fixes the backup card: runs are stored as SUCCEEDED / FAILED, the readers looked for lowercase,
--    so a dealership always saw "None yet".


-- ------------------------------------------------------------------ the backup card reads real statuses
do $$
declare
  fn regprocedure;
  body text;
begin
  foreach fn in array array['public.get_tenant_backup_status()'::regprocedure, 'public.get_tenant_system_health_extras()'::regprocedure] loop
    body := pg_get_functiondef(fn);
    -- A restore check is not a backup.
    body := replace(body, 'max(finished_at) filter (where status = ''succeeded'')', 'max(finished_at) filter (where status = ''SUCCEEDED'' and kind = ''FULL'')');
    body := replace(body, 'where status = ''succeeded'' order by finished_at', 'where status = ''SUCCEEDED'' and kind = ''FULL'' order by finished_at');
    body := replace(body, 'filter (where status = ''succeeded'' and requested_at', 'filter (where status = ''SUCCEEDED'' and requested_at');
    body := replace(body, 'filter (where status = ''failed'' and requested_at', 'filter (where status = ''FAILED'' and requested_at');
    body := replace(body, '''status'', run_row.status, ''requested_at''', '''status'', lower(run_row.status), ''requested_at''');
    if body ~ 'status = ''succeeded''' then
      raise exception 'backup status patch missed %', fn;
    end if;
    execute body;
  end loop;
end $$;

-- ------------------------------------------------------------------ tables
create table if not exists public.admin_incidents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  problem_key text not null check (char_length(problem_key) between 3 and 160),
  kind text not null check (kind in ('CONNECTION', 'EVENTS', 'CREDITS', 'BACKUP', 'USER_LOCKED', 'AUTOMATION')),
  severity text not null check (severity in ('SERIOUS', 'WARNING')),
  title text not null,
  detail text not null,
  branch_ids uuid[],
  resource_id uuid,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  -- Null while a problem that may pass by itself is being watched.
  opened_at timestamptz,
  alerted_severity text,
  announced boolean not null default false,
  closed_at timestamptz
);
create unique index if not exists admin_incidents_open_key on public.admin_incidents (organization_id, problem_key) where closed_at is null;
create index if not exists admin_incidents_recent_idx on public.admin_incidents (organization_id, problem_key, closed_at desc);
alter table public.admin_incidents enable row level security;
revoke all on public.admin_incidents from anon, authenticated;

create table if not exists public.admin_alert_settings (
  organization_id uuid primary key references public.organizations (id),
  email_enabled boolean not null default true,
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now()
);
alter table public.admin_alert_settings enable row level security;
revoke all on public.admin_alert_settings from anon, authenticated;

create table if not exists public.admin_alert_emails (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  recipient_id uuid not null references public.profiles (id),
  recipient_email text not null,
  role_path text not null,
  items jsonb not null,
  status text not null default 'QUEUED' check (status in ('QUEUED', 'SENDING', 'SENT', 'FAILED')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  provider_message_id text,
  error_code text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create index if not exists admin_alert_emails_due_idx on public.admin_alert_emails (next_attempt_at) where status in ('QUEUED', 'SENDING');
alter table public.admin_alert_emails enable row level security;
revoke all on public.admin_alert_emails from anon, authenticated;

-- ------------------------------------------------------------------ what is wrong right now
-- `settled` is false for a problem that may pass by itself: it is announced after 30 minutes.
create or replace function app_private.current_admin_problems()
returns table (organization_id uuid, problem_key text, kind text, severity text, title text, detail text,
  branch_ids uuid[], resource_id uuid, settled boolean)
language plpgsql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
#variable_conflict use_column
declare
  low_line bigint := coalesce((select (value #>> '{}')::bigint from public.platform_settings where key = 'low_credit_threshold'), 500);
  last_backup timestamptz := (select max(b.finished_at) from public.backup_runs b where b.kind = 'FULL' and b.status = 'SUCCEEDED');
begin
  return query
  with org as materialized (
    select o.id, o.name from public.organizations o where o.status = 'ACTIVE' and o.deleted_at is null
  ), connection as materialized (
    select c.id, c.organization_id, coalesce(nullif(btrim(c.display_name), ''), initcap(replace(c.provider_key, '_', ' '))) as name,
      c.status, c.last_error_code,
      -- Google, YouTube and X renew their sign-in by themselves, so its end date means nothing there.
      case when c.provider_key !~ '^(google|youtube|x$|twitter)' then coalesce(k.expires_at, c.token_expires_at) end as ends_at,
      case when c.scope_mode = 'ALL_BRANCHES' then null else (select array_agg(distinct m.branch_id) from public.integration_branch_mappings m
        where m.connected_account_id = c.id and m.organization_id = c.organization_id and m.external_resource_type = 'CONNECTION_SCOPE'
          and m.branch_id is not null) end as branches
    from public.connected_accounts c join org on org.id = c.organization_id
    left join public.integration_credentials k on k.connected_account_id = c.id
    where c.deleted_at is null and c.owner_user_id is null and c.status in ('CONNECTED', 'ERROR')
  )
  select c.organization_id, 'connection:' || c.id, 'CONNECTION',
    case when c.status = 'ERROR' or c.ends_at <= now() or c.last_error_code is distinct from 'TOKEN_EXPIRING' and c.last_error_code is not null
      then 'SERIOUS' else 'WARNING' end,
    case when c.status = 'ERROR' or c.ends_at <= now() then c.name || ' is not working'
      when c.last_error_code is not null and c.last_error_code <> 'TOKEN_EXPIRING' then c.name || ' could not sync'
      else c.name || ' must be connected again soon' end,
    case when c.status = 'ERROR' and coalesce(c.last_error_code, '') ~ 'NETWORK|UNREACHABLE|TIMEOUT|RATE' then 'The provider could not be reached. Open Integrations and press Test.'
      when c.status = 'ERROR' or c.ends_at <= now() then 'Its sign-in no longer works, so nothing comes in or goes out. Connect it again in Integrations.'
      when c.last_error_code is not null and c.last_error_code <> 'TOKEN_EXPIRING' then 'The last sync failed and keeps failing. Open Integrations and press Test.'
      when c.ends_at is not null then 'Its sign-in ends on ' || to_char(c.ends_at at time zone 'Asia/Kolkata', 'DD Mon YYYY') || '. Connect it again before then.'
      else 'Its sign-in is about to end. Connect it again in Integrations.' end,
    c.branches, c.id, c.status = 'ERROR' or c.ends_at <= now() + interval '7 days' or c.last_error_code = 'TOKEN_EXPIRING'
  from connection c
  where c.status = 'ERROR' or c.last_error_code is not null or c.ends_at <= now() + interval '7 days'

  union all
  select e.organization_id, 'events:' || c.id, 'EVENTS', 'SERIOUS', c.name || ': ' || e.failed || ' events failed today',
    'Leads or messages did not reach the CRM. See the reason and retry them in System Health.', c.branches, c.id, true
  from (select p.organization_id, p.connected_account_id, count(*) as failed from public.provider_events p
    where p.status = 'FAILED' and p.received_at > now() - interval '24 hours'
    group by 1, 2 having count(*) >= 3) e
  join connection c on c.id = e.connected_account_id

  union all
  select b.organization_id, 'credits', 'CREDITS', case when b.balance <= 0 then 'SERIOUS' else 'WARNING' end,
    case when b.balance <= 0 then 'Credits are finished' else 'Credits are low: ' || trim(to_char(b.balance, 'FM99,99,99,990')) || ' left' end,
    case when b.balance <= 0 then 'AI features and platform email have stopped. Ask Go Digital Marketing to add Credits.'
      else 'AI features and platform email stop at zero. Ask Go Digital Marketing to add Credits.' end,
    null::uuid[], null::uuid, true
  from public.credit_balances b join org on org.id = b.organization_id
  where b.ledger_kind = 'AI' and b.balance < low_line

  union all
  select org.id, 'backup', 'BACKUP', 'SERIOUS', 'The daily backup is overdue',
    coalesce('The last good backup was ' || to_char(last_backup at time zone 'Asia/Kolkata', 'DD Mon YYYY, HH12:MI AM') || '. ', '')
      || 'Go Digital Marketing takes the backups; contact support if this stays.', null, null, true
  from org
  -- Only where backups are scheduled at all.
  where exists (select 1 from public.backup_runs b where b.trigger = 'SCHEDULE') and coalesce(last_backup, '-infinity') < now() - interval '36 hours'

  union all
  select p.organization_id, 'locked:' || p.id, 'USER_LOCKED', 'WARNING', coalesce(p.full_name, p.email) || ' is locked out',
    'Too many wrong passwords or codes. The lock ends by itself; unlock them in Users if it was really them.',
    (select array_agg(distinct a.branch_id) from public.user_branch_access a where a.user_id = p.id and a.organization_id = p.organization_id and a.active), p.id, true
  from (select distinct u.id from auth.login_lockouts l join auth.users u
      on (l.kind = 'mfa' and l.subject = u.id::text)
      or (l.kind = 'password' and l.subject = encode(sha256(convert_to(lower(coalesce(u.email, '')), 'UTF8')), 'hex'))
    where l.locked_until > now()) locked
  join public.profiles p on p.id = locked.id and p.active and p.deleted_at is null
  join org on org.id = p.organization_id

  union all
  select r.organization_id, 'automation:' || r.id, 'AUTOMATION', 'WARNING',
    case when s.skipped > 0 then 'The rule "' || r.name || '" reached its hourly limit' else 'The rule "' || r.name || '" keeps failing' end,
    case when s.skipped > 0 then s.skipped || ' records were skipped in the last hour, because a rule runs at most 200 times an hour.'
      else s.failed || ' of its last runs could not be done. Open the rule to see why.' end,
    case when r.branch_id is not null then array[r.branch_id] end, r.id, true
  from public.automation_rules r join org on org.id = r.organization_id
  cross join lateral (select count(*) filter (where x.status = 'FAILED') as failed, count(*) filter (where x.status = 'COMPLETED') as done,
      count(*) filter (where x.status = 'SKIPPED' and x.started_at > now() - interval '1 hour') as skipped
    from public.automation_runs x where x.rule_id = r.id and x.started_at > now() - interval '24 hours') s
  where r.module = 'ADMIN' and r.enabled and r.deleted_at is null and (s.skipped > 0 or (s.failed >= 3 and s.failed > s.done));
end;
$$;

-- ------------------------------------------------------------------ who is told
create or replace function app_private.admin_alert_recipients(target_organization_id uuid, target_branch_ids uuid[])
returns table (user_id uuid, email text, role_path text)
language sql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
  select distinct on (p.id) p.id, p.email, case r.role_key when 'client_admin' then 'client-admin' else 'system-administrator' end
  from public.user_role_assignments a
  join public.roles r on r.id = a.role_id and r.role_key in ('client_admin', 'system_administrator')
  join public.profiles p on p.id = a.user_id and p.organization_id = target_organization_id and p.active and p.deleted_at is null
  where a.organization_id = target_organization_id and a.active
    and (a.data_scope in ('ORGANIZATION', 'ALL_BRANCHES')
      or (target_branch_ids is not null and ((a.data_scope = 'ONE_BRANCH' and a.scope_branch_id = any (target_branch_ids))
        or (a.data_scope = 'SELECTED_BRANCHES' and a.selected_branch_ids && target_branch_ids))))
  order by p.id, r.role_key;
$$;

create or replace function public.detect_admin_incidents()
returns jsonb
language plpgsql security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  opened integer;
  fixed integer;
  emails integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('detect_admin_incidents', 0));

  -- Seen now. One that was fixed less than 6 hours ago comes back quietly.
  insert into public.admin_incidents as i (organization_id, problem_key, kind, severity, title, detail, branch_ids, resource_id, opened_at, alerted_severity)
  select p.organization_id, p.problem_key, p.kind, p.severity, p.title, p.detail, p.branch_ids, p.resource_id,
    case when p.settled then now() end,
    (select o.alerted_severity from public.admin_incidents o where o.organization_id = p.organization_id and o.problem_key = p.problem_key
      and o.closed_at > now() - interval '6 hours' order by o.closed_at desc limit 1)
  from app_private.current_admin_problems() p
  on conflict (organization_id, problem_key) where closed_at is null do update
    set severity = excluded.severity, title = excluded.title, detail = excluded.detail, branch_ids = excluded.branch_ids, last_seen_at = now(),
      opened_at = coalesce(i.opened_at, excluded.opened_at, case when i.first_seen_at < now() - interval '30 minutes' then now() end);

  with gone as (
    update public.admin_incidents i set closed_at = now()
    where i.closed_at is null and i.last_seen_at < now() returning i.*
  ), told as (
    -- New, or a warning that became serious.
    update public.admin_incidents i set alerted_severity = i.severity, announced = true
    where i.closed_at is null and i.last_seen_at = now() and i.opened_at is not null
      and (i.alerted_severity is null or (i.severity = 'SERIOUS' and i.alerted_severity = 'WARNING')) returning i.*
  ), news_rows as (
    select t.id, t.organization_id, t.severity, t.title, t.detail, t.branch_ids, false as fixed from told t
    union all
    select g.id, g.organization_id, g.severity, 'Fixed: ' || g.title, 'Nothing more to do.', g.branch_ids, true from gone g
    where g.announced and g.kind in ('CONNECTION', 'CREDITS', 'BACKUP')
  ), target as materialized (
    select n.*, r.user_id, r.email, r.role_path from news_rows n
    cross join lateral app_private.admin_alert_recipients(n.organization_id, n.branch_ids) r
  ), notified as (
    insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
    select t.organization_id, t.user_id, case when t.fixed then 'ADMIN_ALERT_FIXED' when t.severity = 'SERIOUS' then 'ADMIN_ALERT_SERIOUS' else 'ADMIN_ALERT_WARNING' end,
      left(t.title, 160), t.detail, 'admin_incident', t.id, 'incident:' || t.id || ':' || case when t.fixed then 'fixed' else t.severity end
    from target t
    on conflict (organization_id, user_id, dedupe_key) where dedupe_key is not null do nothing returning 1
  ), mailed as (
    -- One email per person and pass, however many things broke together.
    insert into public.admin_alert_emails (organization_id, recipient_id, recipient_email, role_path, items)
    select t.organization_id, t.user_id, t.email, t.role_path,
      jsonb_agg(jsonb_build_object('title', t.title, 'detail', t.detail, 'fixed', t.fixed) order by t.fixed, t.title)
    from target t
    where t.severity = 'SERIOUS' and t.email is not null and t.email not ilike '%.invalid'
      and coalesce((select s.email_enabled from public.admin_alert_settings s where s.organization_id = t.organization_id), true)
    group by 1, 2, 3, 4 returning 1
  )
  select (select count(*) from told), (select count(*) from gone where announced), (select count(*) from mailed)
  into opened, fixed, emails;
  return jsonb_build_object('opened', opened, 'fixed', fixed, 'emails', emails);
end;
$$;

-- ------------------------------------------------------------------ the emails
create or replace function app_private.render_admin_alert_email(target_email public.admin_alert_emails, target_app_base_url text)
returns jsonb
language plpgsql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  org_name text := (select o.name from public.organizations o where o.id = target_email.organization_id);
  person text := split_part(coalesce((select p.full_name from public.profiles p where p.id = target_email.recipient_id), ''), ' ', 1);
  link text := rtrim(coalesce(nullif(target_app_base_url, ''), 'https://dealercrm.in'), '/') || '/' || target_email.role_path || '/alerts-notifications';
  broken integer := (select count(*) from jsonb_array_elements(target_email.items) i where not (i ->> 'fixed')::boolean);
  total integer := jsonb_array_length(target_email.items);
  headline text;
  rows_html text;
begin
  headline := case when total = 1 then target_email.items -> 0 ->> 'title'
    when broken = 0 then total || ' problems are fixed'
    when broken = 1 then '1 problem needs you' else broken || ' problems need you' end;
  select string_agg('<div style="border:1px solid ' || case when (i ->> 'fixed')::boolean then '#a7f3d0;background:#ecfdf5' else '#fecaca;background:#fef2f2' end
    || ';border-radius:10px;padding:12px 14px;margin:0 0 10px"><div style="font-size:15px;font-weight:700;color:#0f172a">' || app_private.html_escape(i ->> 'title')
    || '</div><div style="font-size:14px;color:#334155;margin-top:4px">' || app_private.html_escape(i ->> 'detail') || '</div></div>', '' order by n)
  into rows_html from jsonb_array_elements(target_email.items) with ordinality x(i, n);
  return jsonb_build_object('subject', left(org_name || ': ' || headline, 200), 'html',
    '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>'
    || '<body style="margin:0;padding:0;background:#f1f5f9;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif">'
    || '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9"><tr><td align="center" style="padding:24px 12px">'
    || '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%">'
    || '<tr><td style="background:#1d4ed8;border-radius:14px 14px 0 0;padding:20px 24px;color:#ffffff"><div style="font-size:12px;letter-spacing:.06em;text-transform:uppercase;opacity:.85">System alert</div>'
    || '<div style="font-size:20px;font-weight:700;margin-top:6px">' || app_private.html_escape(org_name) || '</div></td></tr>'
    || '<tr><td style="background:#ffffff;padding:20px 24px;border:1px solid #e2e8f0;border-top:0;border-radius:0 0 14px 14px">'
    || '<div style="margin:0 0 14px;font-size:15px;color:#0f172a">Hi ' || app_private.html_escape(coalesce(nullif(person, ''), 'there')) || ', this is from your CRM.</div>'
    || rows_html || '<div style="margin:18px 0 4px"><a href="' || app_private.html_escape(link) || '" style="display:inline-block;background:#1d4ed8;color:#ffffff;'
    || 'text-decoration:none;font-weight:600;font-size:14px;padding:11px 20px;border-radius:8px">Open system alerts</a></div></td></tr>'
    || '<tr><td style="padding:14px 6px;font-size:11px;color:#94a3b8;text-align:center">Sent by Go Digital Marketing CRM. An all-branches admin can switch these emails off in Alerts &amp; Notifications.</td></tr>'
    || '</table></td></tr></table></body></html>');
end;
$$;

create or replace function public.claim_admin_alert_emails(target_batch_size integer, target_app_base_url text)
returns jsonb
language plpgsql security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  claimed jsonb := '[]'::jsonb;
  mail public.admin_alert_emails%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  -- One whose sender stopped halfway is tried again; the provider ignores a repeat by its key.
  update public.admin_alert_emails set status = case when attempts >= 3 then 'FAILED' else 'QUEUED' end, error_code = 'SEND_TIMED_OUT'
  where status = 'SENDING' and next_attempt_at < now() - interval '15 minutes';
  for mail in
    update public.admin_alert_emails set status = 'SENDING', attempts = attempts + 1, next_attempt_at = now()
    where id in (select id from public.admin_alert_emails where status = 'QUEUED' and next_attempt_at <= now()
      order by next_attempt_at limit greatest(1, least(coalesce(target_batch_size, 20), 50)) for update skip locked)
    returning *
  loop
    claimed := claimed || (jsonb_build_object('id', mail.id, 'recipient', mail.recipient_email) || app_private.render_admin_alert_email(mail, target_app_base_url));
  end loop;
  return claimed;
end;
$$;

create or replace function public.complete_admin_alert_email(target_email_id uuid, target_message_id text default null,
  target_error text default null, target_retryable boolean default false)
returns void
language plpgsql security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  update public.admin_alert_emails
  set status = case when target_error is null then 'SENT' when target_retryable and attempts < 3 then 'QUEUED' else 'FAILED' end,
    provider_message_id = coalesce(target_message_id, provider_message_id), error_code = left(target_error, 80),
    next_attempt_at = now() + case when target_error is not null then attempts * interval '10 minutes' else interval '0' end,
    sent_at = case when target_error is null then now() end
  where id = target_email_id and status = 'SENDING';
end;
$$;

-- ------------------------------------------------------------------ the page
create or replace function public.get_admin_incidents()
returns jsonb
language plpgsql stable security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  org uuid := app_private.current_tenant_organization();
  wide boolean;
  branches uuid[];
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'integration.manage') then
    raise exception using errcode = '42501', message = 'ADMIN_ALERT_PERMISSION_REQUIRED';
  end if;
  wide := app_private.has_organization_wide_scope(org);
  branches := app_private.my_branches(org);
  return (with visible as (
      select i.* from public.admin_incidents i
      where i.organization_id = org and i.opened_at is not null and (i.closed_at is null or i.closed_at > now() - interval '7 days')
        and (wide or i.branch_ids && branches)
    ), row_json as (
      select v.closed_at, v.severity, v.opened_at, jsonb_build_object('id', v.id, 'kind', v.kind, 'severity', v.severity, 'title', v.title,
        'detail', v.detail, 'resource_id', v.resource_id, 'opened_at', v.opened_at, 'closed_at', v.closed_at,
        'branches', (select coalesce(jsonb_agg(b.name order by b.name), '[]'::jsonb) from public.branches b where b.id = any (v.branch_ids))) as j from visible v)
    select jsonb_build_object(
      'open', coalesce((select jsonb_agg(j order by severity, opened_at desc) from row_json where closed_at is null), '[]'::jsonb),
      'fixed', coalesce((select jsonb_agg(x.j order by x.closed_at desc) from (select * from row_json where closed_at is not null order by closed_at desc limit 10) x), '[]'::jsonb),
      'email_enabled', coalesce((select s.email_enabled from public.admin_alert_settings s where s.organization_id = org), true),
      'can_change_email', wide));
end;
$$;

create or replace function public.set_admin_alert_email(target_enabled boolean)
returns boolean
language plpgsql security definer set search_path to 'pg_catalog', 'public', 'app_private' as $$
declare
  org uuid := app_private.current_tenant_organization();
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'integration.manage') then
    raise exception using errcode = '42501', message = 'ADMIN_ALERT_PERMISSION_REQUIRED';
  end if;
  if target_enabled is null then
    raise exception using errcode = '22023', message = 'INVALID_ALERT_SETTING';
  end if;
  perform app_private.assert_admin_branch_write(org, null);
  insert into public.admin_alert_settings as s (organization_id, email_enabled, updated_by) values (org, target_enabled, auth.uid())
  on conflict (organization_id) do update set email_enabled = excluded.email_enabled, updated_by = excluded.updated_by, updated_at = now();
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'admin_alerts.email_changed', 'organization', org::text, jsonb_build_object('enabled', target_enabled));
  return target_enabled;
end;
$$;

revoke all on function app_private.current_admin_problems(), app_private.admin_alert_recipients(uuid, uuid[]),
  app_private.render_admin_alert_email(public.admin_alert_emails, text) from public, anon, authenticated;
revoke all on function public.detect_admin_incidents(), public.claim_admin_alert_emails(integer, text),
  public.complete_admin_alert_email(uuid, text, text, boolean) from public, anon, authenticated;
grant execute on function public.detect_admin_incidents(), public.claim_admin_alert_emails(integer, text),
  public.complete_admin_alert_email(uuid, text, text, boolean) to service_role;
revoke all on function public.get_admin_incidents(), public.set_admin_alert_email(boolean) from public, anon;
grant execute on function public.get_admin_incidents(), public.set_admin_alert_email(boolean) to authenticated, service_role;
