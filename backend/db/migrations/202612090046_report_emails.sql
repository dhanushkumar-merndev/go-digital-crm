-- Weekly and monthly email reports to managers and business roles (owner request 2026-12-09).
--   report_email_settings      one row per organization: weekly / monthly on or off, recipient roles
--   report_email_runs          one row per recipient per send: the log, the retry queue and, for
--                              scheduled sends, the guard that stops a period going out twice
--   report_email_payload()     what one person sees: numbers for their job, inside their scope
--   render_report_email()      the email itself (subject, HTML, plain text); the preview on the
--                              settings page and the sent email use this same function
--   queue_due_report_emails()  worker, every 10 minutes: Monday 09:00 IST queues last week,
--                              the 1st at 09:00 IST queues last month
--   claim_report_emails() / complete_report_email()   worker send loop
--   get/set_report_email_settings, preview_report_email, send_report_email_test,
--   send_report_emails_now     the Client Admin card (Business Owner reads it)
-- Platform mail: sent from our account, never charged to the dealership (AGENTS.md 20.1).

create table if not exists public.report_email_settings (
  organization_id uuid primary key references public.organizations(id),
  weekly_enabled boolean not null default false,
  monthly_enabled boolean not null default false,
  recipient_roles text[] not null default array[
    'business_owner', 'client_admin', 'gm_sales', 'showroom_manager', 'team_manager',
    'inventory_manager', 'finance_manager', 'insurance_manager', 'rto_manager',
    'delivery_manager', 'exchange_manager', 'customer_relationship_manager'],
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now(),
  version bigint not null default 1
);

create table if not exists public.report_email_runs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  period_kind text not null check (period_kind in ('WEEKLY', 'MONTHLY')),
  trigger_kind text not null check (trigger_kind in ('SCHEDULED', 'MANUAL', 'TEST')),
  period_start date not null,
  period_end date not null,
  recipient_id uuid not null references public.profiles(id),
  recipient_email text not null,
  -- Whose numbers the email shows: the recipient, or for a test the sample person picked.
  subject_user_id uuid not null references public.profiles(id),
  role_key text not null,
  status text not null default 'QUEUED' check (status in ('QUEUED', 'SENDING', 'SENT', 'FAILED')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  provider_message_id text,
  error_code text,
  requested_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create unique index if not exists report_email_runs_scheduled_once
  on public.report_email_runs (organization_id, period_kind, period_start, recipient_id)
  where trigger_kind = 'SCHEDULED';
create index if not exists report_email_runs_queue
  on public.report_email_runs (next_attempt_at) where status = 'QUEUED';
create index if not exists report_email_runs_org_created
  on public.report_email_runs (organization_id, created_at desc);

alter table public.report_email_settings enable row level security;
alter table public.report_email_runs enable row level security;
revoke all on public.report_email_settings, public.report_email_runs from anon, authenticated;

-- ---------------------------------------------------------------- helpers
create or replace function app_private.html_escape(value text)
returns text
language sql
immutable
set search_path = ''
as $$
  select replace(replace(replace(replace(coalesce(value, ''), '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), '"', '&quot;');
$$;

-- What kind of email a role gets, and for operations roles which desk.
create or replace function app_private.report_email_kind(target_role_key text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case target_role_key
    when 'business_owner' then 'EXECUTIVE' when 'client_admin' then 'EXECUTIVE'
    when 'system_administrator' then 'EXECUTIVE'
    when 'gm_sales' then 'GM'
    when 'showroom_manager' then 'SALES' when 'team_manager' then 'SALES'
    when 'inventory_manager' then 'INVENTORY'
    when 'finance_manager' then 'OPS:finance' when 'insurance_manager' then 'OPS:insurance'
    when 'rto_manager' then 'OPS:rto' when 'delivery_manager' then 'OPS:delivery'
    when 'exchange_manager' then 'OPS:exchange'
    when 'customer_relationship_manager' then 'OPS:care'
    else null end;
$$;

-- The highest report role a person holds in the organization (one email per person).
create or replace function app_private.report_email_role(target_organization_id uuid, target_user_id uuid, target_roles text[])
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select role_row.role_key
  from public.user_role_assignments assignment_row
  join public.roles role_row on role_row.id = assignment_row.role_id
  where assignment_row.organization_id = target_organization_id and assignment_row.user_id = target_user_id
    and assignment_row.active and role_row.archived_at is null
    and role_row.role_key = any(target_roles)
    and app_private.report_email_kind(role_row.role_key) is not null
  order by role_row.authority_level desc, role_row.role_key
  limit 1;
$$;

-- People who get the email: active, with an email address, holding one of the roles.
create or replace function app_private.report_email_recipients(target_organization_id uuid, target_roles text[])
returns table (user_id uuid, email text, full_name text, role_key text)
language sql
stable
security definer
set search_path = ''
as $$
  select profile_row.id, profile_row.email, profile_row.full_name,
         app_private.report_email_role(target_organization_id, profile_row.id, target_roles)
  from public.profiles profile_row
  where profile_row.organization_id = target_organization_id and profile_row.active
    and profile_row.deleted_at is null and coalesce(profile_row.email, '') like '%_@_%._%'
    and profile_row.email not like '%.invalid'
    and app_private.report_email_role(target_organization_id, profile_row.id, target_roles) is not null;
$$;

-- Last finished week (Mon–Sun) or month, in India time.
create or replace function app_private.report_email_period(target_kind text, target_now timestamptz default now())
returns table (period_start date, period_end date)
language sql
stable
set search_path = ''
as $$
  select case when target_kind = 'MONTHLY'
           then (date_trunc('month', (target_now at time zone 'Asia/Kolkata')) - interval '1 month')::date
           else (date_trunc('week', (target_now at time zone 'Asia/Kolkata')) - interval '7 days')::date end,
         case when target_kind = 'MONTHLY'
           then (date_trunc('month', (target_now at time zone 'Asia/Kolkata')) - interval '1 day')::date
           else (date_trunc('week', (target_now at time zone 'Asia/Kolkata')) - interval '1 day')::date end;
$$;

-- ---------------------------------------------------------------- report content
create or replace function app_private.report_email_payload(
  target_organization_id uuid, target_user_id uuid, target_role_key text,
  target_period_kind text, target_period_start date, target_period_end date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  kind text := app_private.report_email_kind(target_role_key);
  branch_ids uuid[] := app_private.report_branch_ids(target_organization_id, target_user_id, null);
  team_ids uuid[];
  period_from timestamptz := (target_period_start::timestamp at time zone 'Asia/Kolkata');
  period_to timestamptz := ((target_period_end + 1)::timestamp at time zone 'Asia/Kolkata');
  span interval := period_to - period_from;
  prev_from timestamptz := period_from - span;
  organization_name text;
  role_name text;
  person_name text;
  scope_label text;
  tiles jsonb := '[]'::jsonb;
  attention jsonb := '[]'::jsonb;
  tables jsonb := '[]'::jsonb;
  headline text;
  path text := '/';
  current_value numeric;
  previous_value numeric;
  department text;
  case_table text;
  done_sql text;
  done_at_sql text;
  open_sql text;
begin
  if kind is null then
    return null;
  end if;
  select name into organization_name from public.organizations where id = target_organization_id;
  select full_name into person_name from public.profiles where id = target_user_id;
  select name into role_name from public.roles
  where organization_id = target_organization_id and role_key = target_role_key limit 1;
  if target_role_key = 'team_manager' then
    select coalesce(array_agg(id), '{}') into team_ids from public.teams
    where organization_id = target_organization_id and manager_id = target_user_id and active;
  end if;
  select case when count(*) = 0 then 'No showroom'
              when count(*) = 1 then max(name)
              else count(*) || ' showrooms' end
  into scope_label
  from public.branches where id = any(branch_ids);
  if team_ids is not null then
    scope_label := scope_label || ' · ' || coalesce(nullif(cardinality(team_ids), 0), 0) || ' team'
      || case when cardinality(team_ids) = 1 then '' else 's' end;
  end if;

  if kind in ('EXECUTIVE', 'GM') then
    path := case target_role_key when 'business_owner' then '/business-owner' when 'gm_sales' then '/gm-sales'
                 when 'system_administrator' then '/system-administrator' else '/client-admin' end;
    with lead_counts as (
      select count(*) filter (where created_at >= period_from and created_at < period_to) as now_leads,
             count(*) filter (where created_at >= prev_from and created_at < period_from) as prev_leads,
             count(*) filter (where created_at >= period_from and created_at < period_to
                              and lifecycle_status in ('Qualified', 'Appointment Scheduled', 'Transferred to Sales')) as now_qualified,
             count(*) filter (where created_at >= prev_from and created_at < period_from
                              and lifecycle_status in ('Qualified', 'Appointment Scheduled', 'Transferred to Sales')) as prev_qualified
      from public.leads
      where organization_id = target_organization_id and branch_id = any(branch_ids) and deleted_at is null
        and created_at >= prev_from and created_at < period_to),
    drive_counts as (
      select count(*) filter (where completed_at >= period_from) as now_drives,
             count(*) filter (where completed_at < period_from) as prev_drives
      from public.test_drives
      where organization_id = target_organization_id and branch_id = any(branch_ids)
        and status = 'COMPLETED' and completed_at >= prev_from and completed_at < period_to),
    booking_counts as (
      select count(*) filter (where created_at >= period_from) as now_bookings,
             count(*) filter (where created_at < period_from) as prev_bookings,
             coalesce(sum(total_value) filter (where created_at >= period_from), 0) as now_value,
             coalesce(sum(total_value) filter (where created_at < period_from), 0) as prev_value
      from public.bookings
      where organization_id = target_organization_id and branch_id = any(branch_ids) and deleted_at is null
        and status <> 'CANCELLED' and created_at >= prev_from and created_at < period_to),
    delivery_counts as (
      select count(*) filter (where delivered_at >= period_from) as now_delivered,
             count(*) filter (where delivered_at < period_from) as prev_delivered
      from public.delivery_cases
      where organization_id = target_organization_id and branch_id = any(branch_ids) and deleted_at is null
        and status = 'DELIVERED' and delivered_at >= prev_from and delivered_at < period_to)
    select jsonb_build_array(
             jsonb_build_object('label', 'New leads', 'value', l.now_leads, 'previous', l.prev_leads),
             jsonb_build_object('label', 'Qualified', 'value', l.now_qualified, 'previous', l.prev_qualified),
             jsonb_build_object('label', 'Test drives', 'value', d.now_drives, 'previous', d.prev_drives),
             jsonb_build_object('label', 'Bookings', 'value', b.now_bookings, 'previous', b.prev_bookings),
             jsonb_build_object('label', 'Deliveries', 'value', v.now_delivered, 'previous', v.prev_delivered),
             jsonb_build_object('label', 'Booking value', 'value', b.now_value, 'previous', b.prev_value, 'format', 'money'),
             jsonb_build_object('label', 'Lead to booking', 'format', 'percent',
               'value', case when l.now_leads > 0 then round(100.0 * b.now_bookings / l.now_leads, 1) else 0 end,
               'previous', case when l.prev_leads > 0 then round(100.0 * b.prev_bookings / l.prev_leads, 1) else 0 end)),
           l.now_leads, b.now_bookings
    into tiles, current_value, previous_value
    from lead_counts l, drive_counts d, booking_counts b, delivery_counts v;
    headline := to_char(current_value, 'FM9,99,99,999') || ' new leads and ' || to_char(previous_value, 'FM9,99,99,999') || ' bookings '
      || case when target_period_kind = 'MONTHLY' then 'last month' else 'last week' end || '.';

    select jsonb_build_array(
      jsonb_build_object('label', 'Leads past their response time', 'count',
        (select count(*) from public.leads where organization_id = target_organization_id and branch_id = any(branch_ids)
           and deleted_at is null and lifecycle_status = 'New' and first_contacted_at is null and sla_due_at < now())),
      jsonb_build_object('label', 'Overdue follow-ups', 'count',
        (select count(*) from public.followups where organization_id = target_organization_id and branch_id = any(branch_ids)
           and status = 'OPEN' and due_at < now())),
      jsonb_build_object('label', 'Bookings waiting for a car', 'count',
        (select count(*) from public.bookings where organization_id = target_organization_id and branch_id = any(branch_ids)
           and deleted_at is null and status in ('CONFIRMED', 'AWAITING_ALLOCATION'))),
      jsonb_build_object('label', 'Cars unsold for 60+ days', 'count',
        (select count(*) from public.stock_units where organization_id = target_organization_id and branch_id = any(branch_ids)
           and deleted_at is null and status = 'AVAILABLE' and received_at < now() - interval '60 days')))
    into attention;

    select jsonb_build_array(jsonb_build_object(
      'title', 'By showroom',
      'columns', jsonb_build_array('Showroom', 'Leads', 'Bookings', 'Deliveries', 'Lead to booking'),
      'rows', coalesce(jsonb_agg(jsonb_build_array(row_data.name, row_data.leads, row_data.bookings, row_data.delivered,
        case when row_data.leads > 0 then round(100.0 * row_data.bookings / row_data.leads, 1) || '%' else '–' end)
        order by row_data.bookings desc, row_data.leads desc, row_data.name), '[]'::jsonb)))
    into tables
    from (
      select branch_row.name,
        (select count(*) from public.leads where organization_id = target_organization_id and branch_id = branch_row.id
           and deleted_at is null and created_at >= period_from and created_at < period_to) as leads,
        (select count(*) from public.bookings where organization_id = target_organization_id and branch_id = branch_row.id
           and deleted_at is null and status <> 'CANCELLED' and created_at >= period_from and created_at < period_to) as bookings,
        (select count(*) from public.delivery_cases where organization_id = target_organization_id and branch_id = branch_row.id
           and deleted_at is null and status = 'DELIVERED' and delivered_at >= period_from and delivered_at < period_to) as delivered
      from public.branches branch_row
      where branch_row.id = any(branch_ids) and branch_row.deleted_at is null) row_data;

    if kind = 'GM' then
      tables := tables || (
        select jsonb_build_array(jsonb_build_object(
          'title', 'Top lead sources',
          'columns', jsonb_build_array('Source', 'Leads', 'Bookings', 'Lead to booking'),
          'rows', coalesce(jsonb_agg(jsonb_build_array(source_row.source, source_row.leads, source_row.bookings,
             case when source_row.leads > 0 then round(100.0 * source_row.bookings / source_row.leads, 1) || '%' else '–' end)
             order by source_row.bookings desc, source_row.leads desc), '[]'::jsonb)))
        from (
          select lead_row.source::text as source, count(*) as leads,
                 count(distinct booking_row.id) as bookings
          from public.leads lead_row
          left join public.bookings booking_row on booking_row.lead_id = lead_row.id
            and booking_row.deleted_at is null and booking_row.status <> 'CANCELLED'
          where lead_row.organization_id = target_organization_id and lead_row.branch_id = any(branch_ids)
            and lead_row.deleted_at is null and lead_row.created_at >= period_from and lead_row.created_at < period_to
          group by lead_row.source
          order by 3 desc, 2 desc
          limit 5) source_row);
    end if;

  elsif kind = 'SALES' then
    path := case target_role_key when 'team_manager' then '/team-manager' else '/showroom-manager' end;
    with scoped_people as (
      select distinct profile_row.id, profile_row.full_name, role_row.name as role_name
      from public.profiles profile_row
      join public.user_role_assignments assignment_row on assignment_row.user_id = profile_row.id and assignment_row.active
      join public.roles role_row on role_row.id = assignment_row.role_id
        and role_row.role_key in ('sales_consultant', 'telecaller_bdc')
      where profile_row.organization_id = target_organization_id and profile_row.active and profile_row.deleted_at is null
        and app_private.report_branch_ids(target_organization_id, profile_row.id, null) && branch_ids
        and (team_ids is null or exists (
          select 1 from public.team_members member_row
          where member_row.user_id = profile_row.id and member_row.team_id = any(team_ids) and member_row.active))),
    person_rows as (
      select person.full_name, person.role_name,
        (select count(*) from public.calls where organization_id = target_organization_id and assigned_user_id = person.id
           and created_at >= period_from and created_at < period_to) as calls,
        (select count(*) from public.followups where organization_id = target_organization_id and assigned_user_id = person.id
           and status = 'COMPLETED' and completed_at >= period_from and completed_at < period_to) as followups_done,
        (select count(*) from public.followups where organization_id = target_organization_id and assigned_user_id = person.id
           and status = 'OPEN' and due_at < now()) as overdue,
        (select count(*) from public.test_drives where organization_id = target_organization_id and assigned_user_id = person.id
           and status = 'COMPLETED' and completed_at >= period_from and completed_at < period_to) as drives,
        (select count(*) from public.quotations where organization_id = target_organization_id and assigned_user_id = person.id
           and deleted_at is null and created_at >= period_from and created_at < period_to) as quotes,
        (select count(*) from public.bookings where organization_id = target_organization_id and assigned_user_id = person.id
           and deleted_at is null and status <> 'CANCELLED' and created_at >= period_from and created_at < period_to) as bookings
      from scoped_people person)
    select jsonb_build_array(jsonb_build_object(
      'title', 'Your people',
      'columns', jsonb_build_array('Person', 'Calls', 'Follow-ups done', 'Overdue', 'Test drives', 'Quotes', 'Bookings'),
      'rows', coalesce(jsonb_agg(jsonb_build_array(person_rows.full_name || ' · ' || person_rows.role_name, calls,
         followups_done, overdue, drives, quotes, bookings)
         order by bookings desc, drives desc, calls desc, full_name), '[]'::jsonb)))
    into tables
    from (select * from person_rows order by bookings desc, drives desc, calls desc limit 40) person_rows;
    with scope_leads as (
      select * from public.leads
      where organization_id = target_organization_id and branch_id = any(branch_ids) and deleted_at is null
        and (team_ids is null or team_id = any(team_ids)))
    select jsonb_build_array(
      jsonb_build_object('label', 'New leads',
        'value', (select count(*) from scope_leads where created_at >= period_from and created_at < period_to),
        'previous', (select count(*) from scope_leads where created_at >= prev_from and created_at < period_from)),
      jsonb_build_object('label', 'Calls',
        'value', (select count(*) from public.calls where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and (team_ids is null or team_id = any(team_ids)) and created_at >= period_from and created_at < period_to),
        'previous', (select count(*) from public.calls where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and (team_ids is null or team_id = any(team_ids)) and created_at >= prev_from and created_at < period_from)),
      jsonb_build_object('label', 'Follow-ups done',
        'value', (select count(*) from public.followups where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and (team_ids is null or team_id = any(team_ids)) and status = 'COMPLETED'
                    and completed_at >= period_from and completed_at < period_to),
        'previous', (select count(*) from public.followups where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and (team_ids is null or team_id = any(team_ids)) and status = 'COMPLETED'
                    and completed_at >= prev_from and completed_at < period_from)),
      jsonb_build_object('label', 'Test drives',
        'value', (select count(*) from public.test_drives where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and (team_ids is null or team_id = any(team_ids)) and status = 'COMPLETED'
                    and completed_at >= period_from and completed_at < period_to),
        'previous', (select count(*) from public.test_drives where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and (team_ids is null or team_id = any(team_ids)) and status = 'COMPLETED'
                    and completed_at >= prev_from and completed_at < period_from)),
      jsonb_build_object('label', 'Quotations',
        'value', (select count(*) from public.quotations where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and (team_ids is null or team_id = any(team_ids)) and deleted_at is null
                    and created_at >= period_from and created_at < period_to),
        'previous', (select count(*) from public.quotations where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and (team_ids is null or team_id = any(team_ids)) and deleted_at is null
                    and created_at >= prev_from and created_at < period_from)),
      jsonb_build_object('label', 'Bookings',
        'value', (select count(*) from public.bookings where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and (team_ids is null or team_id = any(team_ids)) and deleted_at is null and status <> 'CANCELLED'
                    and created_at >= period_from and created_at < period_to),
        'previous', (select count(*) from public.bookings where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and (team_ids is null or team_id = any(team_ids)) and deleted_at is null and status <> 'CANCELLED'
                    and created_at >= prev_from and created_at < period_from))),
      jsonb_build_array(
        jsonb_build_object('label', 'Overdue follow-ups', 'count',
          (select count(*) from public.followups where organization_id = target_organization_id and branch_id = any(branch_ids)
             and (team_ids is null or team_id = any(team_ids)) and status = 'OPEN' and due_at < now())),
        jsonb_build_object('label', 'Leads past their response time', 'count',
          (select count(*) from scope_leads where lifecycle_status = 'New' and first_contacted_at is null and sla_due_at < now())),
        jsonb_build_object('label', 'Hot leads with no activity for 3 days', 'count',
          (select count(*) from scope_leads where temperature = 'HOT' and lifecycle_status <> 'Lost'
             and updated_at < now() - interval '3 days')))
    into tiles, attention;
    headline := to_char((tiles -> 5 ->> 'value')::numeric, 'FM9,99,99,999') || ' bookings and ' || to_char((tiles -> 3 ->> 'value')::numeric, 'FM9,99,99,999') || ' test drives '
      || case when target_period_kind = 'MONTHLY' then 'last month' else 'last week' end || '.';

  elsif kind = 'INVENTORY' then
    path := '/inventory-manager';
    select jsonb_build_array(
      jsonb_build_object('label', 'Cars received',
        'value', (select count(*) from public.stock_units where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and deleted_at is null and received_at >= period_from and received_at < period_to),
        'previous', (select count(*) from public.stock_units where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and deleted_at is null and received_at >= prev_from and received_at < period_from)),
      jsonb_build_object('label', 'Requests done',
        'value', (select count(*) from public.inventory_requests where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and status = 'DONE' and closed_at >= period_from and closed_at < period_to),
        'previous', (select count(*) from public.inventory_requests where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and status = 'DONE' and closed_at >= prev_from and closed_at < period_from)),
      jsonb_build_object('label', 'Cars delivered',
        'value', (select count(*) from public.delivery_cases where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and deleted_at is null and status = 'DELIVERED' and delivered_at >= period_from and delivered_at < period_to),
        'previous', (select count(*) from public.delivery_cases where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and deleted_at is null and status = 'DELIVERED' and delivered_at >= prev_from and delivered_at < period_from)),
      jsonb_build_object('label', 'In stock now',
        'value', (select count(*) from public.stock_units where organization_id = target_organization_id and branch_id = any(branch_ids)
                    and deleted_at is null and status in ('AVAILABLE', 'RESERVED', 'ALLOCATED', 'READY_FOR_DELIVERY', 'HOLD'))),
      jsonb_build_object('label', 'Stock value', 'format', 'money',
        'value', (select coalesce(sum(purchase_cost), 0) from public.stock_units where organization_id = target_organization_id
                    and branch_id = any(branch_ids) and deleted_at is null
                    and status in ('AVAILABLE', 'RESERVED', 'ALLOCATED', 'READY_FOR_DELIVERY', 'HOLD'))),
      jsonb_build_object('label', 'Bookings waiting for a car',
        'value', (select count(*) from public.inventory_requests where organization_id = target_organization_id
                    and branch_id = any(branch_ids) and status in ('PENDING', 'IN_PROCESS') and booking_id is not null))),
      jsonb_build_array(
        jsonb_build_object('label', 'Requests past their due date', 'count',
          (select count(*) from public.inventory_requests where organization_id = target_organization_id and branch_id = any(branch_ids)
             and status in ('PENDING', 'IN_PROCESS') and due_at < now())),
        jsonb_build_object('label', 'Requests nobody has taken', 'count',
          (select count(*) from public.inventory_requests where organization_id = target_organization_id and branch_id = any(branch_ids)
             and status = 'PENDING' and claimed_by is null)),
        jsonb_build_object('label', 'Cars unsold for 90+ days', 'count',
          (select count(*) from public.stock_units where organization_id = target_organization_id and branch_id = any(branch_ids)
             and deleted_at is null and status = 'AVAILABLE' and received_at < now() - interval '90 days')))
    into tiles, attention;
    select jsonb_build_array(jsonb_build_object(
      'title', 'Your executives',
      'columns', jsonb_build_array('Person', 'Taken', 'Done', 'Failed', 'On time'),
      'rows', coalesce(jsonb_agg(jsonb_build_array(work.full_name, work.taken, work.done, work.failed,
         case when work.done > 0 then round(100.0 * work.on_time / work.done) || '%' else '–' end)
         order by work.done desc, work.taken desc, work.full_name), '[]'::jsonb)))
    into tables
    from (
      select profile_row.full_name,
        count(*) filter (where request_row.claimed_at >= period_from and request_row.claimed_at < period_to) as taken,
        count(*) filter (where request_row.status = 'DONE' and request_row.closed_at >= period_from and request_row.closed_at < period_to) as done,
        count(*) filter (where request_row.status = 'FAILED' and request_row.closed_at >= period_from and request_row.closed_at < period_to) as failed,
        count(*) filter (where request_row.status = 'DONE' and request_row.closed_at >= period_from and request_row.closed_at < period_to
                         and (request_row.due_at is null or request_row.closed_at <= request_row.due_at)) as on_time
      from public.inventory_requests request_row
      join public.profiles profile_row on profile_row.id = request_row.claimed_by
      where request_row.organization_id = target_organization_id and request_row.branch_id = any(branch_ids)
        and (request_row.claimed_at >= period_from or request_row.closed_at >= period_from)
      group by profile_row.id, profile_row.full_name) work;
    headline := to_char((tiles -> 1 ->> 'value')::numeric, 'FM9,99,99,999') || ' requests done and ' || to_char((tiles -> 0 ->> 'value')::numeric, 'FM9,99,99,999') || ' cars received '
      || case when target_period_kind = 'MONTHLY' then 'last month' else 'last week' end || '.';

  else
    department := split_part(kind, ':', 2);
    path := '/' || replace(target_role_key, '_', '-');
    case department
      when 'finance' then case_table := 'finance_cases'; done_sql := $q$status = 'DISBURSED'$q$;
        done_at_sql := 'coalesce(disbursed_at, updated_at)'; open_sql := $q$status not in ('DISBURSED', 'CANCELLED', 'REJECTED')$q$;
      when 'insurance' then case_table := 'insurance_cases'; done_sql := $q$status = 'POLICY_ISSUED'$q$;
        done_at_sql := 'updated_at'; open_sql := $q$status not in ('POLICY_ISSUED', 'CANCELLED')$q$;
      when 'rto' then case_table := 'rto_cases'; done_sql := $q$status = 'REGISTERED'$q$;
        done_at_sql := 'coalesce(completed_at, updated_at)'; open_sql := $q$status not in ('REGISTERED', 'CANCELLED')$q$;
      when 'delivery' then case_table := 'delivery_cases'; done_sql := $q$status = 'DELIVERED'$q$;
        done_at_sql := 'coalesce(delivered_at, updated_at)'; open_sql := $q$status not in ('DELIVERED', 'CANCELLED')$q$;
      when 'exchange' then case_table := 'exchange_cases'; done_sql := $q$status in ('ACCEPTED', 'REJECTED')$q$;
        done_at_sql := 'updated_at'; open_sql := $q$status not in ('ACCEPTED', 'REJECTED', 'CANCELLED')$q$;
      else case_table := 'customer_care_cases'; done_sql := 'resolved_at is not null';
        done_at_sql := 'resolved_at'; open_sql := 'resolved_at is null and closed_at is null';
    end case;
    execute format($sql$
      select jsonb_build_array(
        jsonb_build_object('label', 'Cases opened',
          'value', count(*) filter (where created_at >= $1 and created_at < $2),
          'previous', count(*) filter (where created_at >= $3 and created_at < $1)),
        jsonb_build_object('label', 'Completed',
          'value', count(*) filter (where %2$s and %3$s >= $1 and %3$s < $2),
          'previous', count(*) filter (where %2$s and %3$s >= $3 and %3$s < $1)),
        jsonb_build_object('label', 'Open now', 'value', count(*) filter (where %4$s)),
        jsonb_build_object('label', 'Overdue now', 'value', count(*) filter (where %4$s and %5$s < now()))),
        jsonb_build_array(jsonb_build_object('label', 'Overdue cases', 'count', count(*) filter (where %4$s and %5$s < now())),
          jsonb_build_object('label', 'Open cases with nobody on them', 'count', count(*) filter (where %4$s and assigned_user_id is null)))
      from public.%1$I
      where organization_id = $4 and branch_id = any($5) and deleted_at is null$sql$,
      case_table, done_sql, done_at_sql, open_sql,
      case when case_table = 'customer_care_cases' then 'sla_due_at' else 'due_at' end)
    into tiles, attention
    using period_from, period_to, prev_from, target_organization_id, branch_ids;
    execute format($sql$
      select jsonb_build_array(jsonb_build_object(
        'title', 'Your team',
        'columns', jsonb_build_array('Person', 'Opened', 'Completed', 'Overdue now'),
        'rows', coalesce(jsonb_agg(jsonb_build_array(profile_row.full_name, work.opened, work.completed, work.overdue)
           order by work.completed desc, work.opened desc, profile_row.full_name), '[]'::jsonb)))
      from (
        select assigned_user_id,
          count(*) filter (where created_at >= $1 and created_at < $2) as opened,
          count(*) filter (where %2$s and %3$s >= $1 and %3$s < $2) as completed,
          count(*) filter (where %4$s and %5$s < now()) as overdue
        from public.%1$I
        where organization_id = $3 and branch_id = any($4) and deleted_at is null and assigned_user_id is not null
        group by assigned_user_id) work
      join public.profiles profile_row on profile_row.id = work.assigned_user_id
      where work.opened > 0 or work.completed > 0 or work.overdue > 0$sql$,
      case_table, done_sql, done_at_sql, open_sql,
      case when case_table = 'customer_care_cases' then 'sla_due_at' else 'due_at' end)
    into tables
    using period_from, period_to, target_organization_id, branch_ids;
    headline := to_char((tiles -> 1 ->> 'value')::numeric, 'FM9,99,99,999') || ' cases completed and ' || to_char((tiles -> 0 ->> 'value')::numeric, 'FM9,99,99,999') || ' opened '
      || case when target_period_kind = 'MONTHLY' then 'last month' else 'last week' end || '.';
  end if;

  return jsonb_build_object(
    'organization', organization_name,
    'person', person_name,
    'role', coalesce(role_name, initcap(replace(target_role_key, '_', ' '))),
    'scope', scope_label,
    'period_kind', target_period_kind,
    'period_label', case when target_period_kind = 'MONTHLY'
      then to_char(target_period_start, 'FMMonth YYYY')
      else to_char(target_period_start, 'FMDD Mon') || ' – ' || to_char(target_period_end, 'FMDD Mon YYYY') end,
    'headline', headline,
    'tiles', tiles,
    'attention', (select coalesce(jsonb_agg(item), '[]'::jsonb) from jsonb_array_elements(attention) item
                  where (item ->> 'count')::int > 0),
    'tables', tables,
    'path', path);
end;
$$;

-- ---------------------------------------------------------------- the email
create or replace function app_private.render_report_email(payload jsonb, app_base_url text default null)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  e text;
  tiles_html text := '';
  attention_html text := '';
  tables_html text := '';
  text_body text;
  tile jsonb;
  item jsonb;
  table_item jsonb;
  row_item jsonb;
  cell jsonb;
  value_text text;
  delta_html text;
  current_number numeric;
  previous_number numeric;
  column_index integer;
  tile_index integer := 0;
  link text := rtrim(coalesce(nullif(app_base_url, ''), 'https://dealercrm.in'), '/') || coalesce(payload ->> 'path', '/');
  period_word text := case when payload ->> 'period_kind' = 'MONTHLY' then 'month' else 'week' end;
begin
  if payload is null then
    return null;
  end if;
  text_body := (payload ->> 'organization') || ' · ' || initcap(period_word) || 'ly report · ' || (payload ->> 'period_label')
    || E'\n' || (payload ->> 'headline') || E'\n\n';

  for tile in select value from jsonb_array_elements(payload -> 'tiles') loop
    current_number := (tile ->> 'value')::numeric;
    previous_number := nullif(tile ->> 'previous', '')::numeric;
    value_text := case tile ->> 'format'
      when 'money' then '₹' || case when current_number >= 10000000 then round(current_number / 10000000, 2) || ' Cr'
                                     when current_number >= 100000 then round(current_number / 100000, 2) || ' L'
                                     else to_char(current_number, 'FM99,99,999') end
      when 'percent' then current_number || '%'
      else to_char(current_number, 'FM9,99,99,999') end;
    delta_html := case
      when previous_number is null then '<span style="color:#64748b">now</span>'
      when current_number > previous_number then '<span style="color:#047857">▲ ' ||
        case when tile ->> 'format' = 'percent' then round(current_number - previous_number, 1) || ' pts'
             when previous_number = 0 then 'new' else round(100 * (current_number - previous_number) / previous_number) || '%' end
        || '</span>'
      when current_number < previous_number then '<span style="color:#b91c1c">▼ ' ||
        case when tile ->> 'format' = 'percent' then round(previous_number - current_number, 1) || ' pts'
             else round(100 * (previous_number - current_number) / previous_number) || '%' end || '</span>'
      else '<span style="color:#64748b">same</span>' end;
    if tile_index % 3 = 0 then
      tiles_html := tiles_html || case when tile_index > 0 then '</tr>' else '' end || '<tr>';
    end if;
    tiles_html := tiles_html || '<td width="33%" style="padding:6px;vertical-align:top">'
      || '<div style="border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;background:#ffffff">'
      || '<div style="font-size:12px;color:#64748b">' || app_private.html_escape(tile ->> 'label') || '</div>'
      || '<div style="font-size:22px;line-height:28px;font-weight:700;color:#0f172a;margin-top:4px">' || app_private.html_escape(value_text) || '</div>'
      || '<div style="font-size:11px;margin-top:2px">' || delta_html
      || case when previous_number is not null then ' <span style="color:#94a3b8">vs last ' || period_word || '</span>' else '' end
      || '</div></div></td>';
    text_body := text_body || '- ' || (tile ->> 'label') || ': ' || value_text
      || case when previous_number is not null then ' (last ' || period_word || ': '
              || case tile ->> 'format' when 'money' then '₹' || previous_number::text when 'percent' then previous_number || '%'
                   else previous_number::text end || ')' else '' end || E'\n';
    tile_index := tile_index + 1;
  end loop;
  if tile_index > 0 then
    tiles_html := '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">' || tiles_html || '</tr></table>';
  end if;

  if jsonb_array_length(coalesce(payload -> 'attention', '[]'::jsonb)) > 0 then
    text_body := text_body || E'\nNeeds your attention\n';
    for item in select value from jsonb_array_elements(payload -> 'attention') loop
      attention_html := attention_html || '<tr><td style="padding:8px 12px;border-top:1px solid #fde68a;font-size:14px;color:#78350f">'
        || app_private.html_escape(item ->> 'label') || '</td><td align="right" style="padding:8px 12px;border-top:1px solid #fde68a;'
        || 'font-size:14px;font-weight:700;color:#78350f">' || (item ->> 'count') || '</td></tr>';
      text_body := text_body || '- ' || (item ->> 'label') || ': ' || (item ->> 'count') || E'\n';
    end loop;
    attention_html := '<div style="margin:20px 6px 0"><div style="font-size:15px;font-weight:700;color:#0f172a;margin-bottom:8px">'
      || 'Needs your attention</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" '
      || 'style="background:#fffbeb;border:1px solid #fde68a;border-radius:10px">' || attention_html || '</table></div>';
  else
    attention_html := '<div style="margin:20px 6px 0;padding:12px 14px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;'
      || 'font-size:14px;color:#065f46">Nothing overdue in your area right now.</div>';
  end if;

  for table_item in select value from jsonb_array_elements(coalesce(payload -> 'tables', '[]'::jsonb)) loop
    tables_html := tables_html || '<div style="margin:22px 6px 0"><div style="font-size:15px;font-weight:700;color:#0f172a;margin-bottom:8px">'
      || app_private.html_escape(table_item ->> 'title') || '</div>';
    if jsonb_array_length(coalesce(table_item -> 'rows', '[]'::jsonb)) = 0 then
      tables_html := tables_html || '<div style="font-size:13px;color:#64748b">No activity in this ' || period_word || '.</div></div>';
      continue;
    end if;
    tables_html := tables_html || '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" '
      || 'style="border:1px solid #e2e8f0;border-radius:10px;border-collapse:separate;overflow:hidden;font-size:13px"><tr>';
    column_index := 0;
    for cell in select value from jsonb_array_elements(table_item -> 'columns') loop
      tables_html := tables_html || '<th align="' || case when column_index = 0 then 'left' else 'right' end
        || '" style="padding:8px 10px;background:#f8fafc;color:#475569;font-weight:600;font-size:12px">'
        || app_private.html_escape(cell #>> '{}') || '</th>';
      column_index := column_index + 1;
    end loop;
    tables_html := tables_html || '</tr>';
    for row_item in select value from jsonb_array_elements(table_item -> 'rows') limit 25 loop
      tables_html := tables_html || '<tr>';
      column_index := 0;
      for cell in select value from jsonb_array_elements(row_item) loop
        tables_html := tables_html || '<td align="' || case when column_index = 0 then 'left' else 'right' end
          || '" style="padding:8px 10px;border-top:1px solid #f1f5f9;color:#0f172a">' || app_private.html_escape(cell #>> '{}') || '</td>';
        column_index := column_index + 1;
      end loop;
      tables_html := tables_html || '</tr>';
    end loop;
    tables_html := tables_html || '</table></div>';
  end loop;

  e := '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
    || '<title>' || app_private.html_escape(payload ->> 'organization') || '</title></head>'
    || '<body style="margin:0;padding:0;background:#f1f5f9;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif">'
    || '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9"><tr><td align="center" style="padding:24px 12px">'
    || '<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="max-width:640px;width:100%">'
    || '<tr><td style="background:#1d4ed8;border-radius:14px 14px 0 0;padding:22px 24px;color:#ffffff">'
    || '<div style="font-size:12px;letter-spacing:.06em;text-transform:uppercase;opacity:.85">' || initcap(period_word) || 'ly report · '
    || app_private.html_escape(payload ->> 'period_label') || '</div>'
    || '<div style="font-size:22px;font-weight:700;margin-top:6px">' || app_private.html_escape(payload ->> 'organization') || '</div>'
    || '<div style="font-size:13px;margin-top:4px;opacity:.9">' || app_private.html_escape(payload ->> 'role') || ' · '
    || app_private.html_escape(payload ->> 'scope') || '</div></td></tr>'
    || '<tr><td style="background:#f8fafc;padding:18px 18px 24px;border:1px solid #e2e8f0;border-top:0;border-radius:0 0 14px 14px">'
    || '<div style="margin:0 6px 12px;font-size:15px;color:#0f172a">Hi ' || app_private.html_escape(split_part(coalesce(payload ->> 'person', ''), ' ', 1))
    || ', ' || app_private.html_escape(payload ->> 'headline') || '</div>'
    || tiles_html || attention_html || tables_html
    || '<div style="margin:26px 6px 4px"><a href="' || app_private.html_escape(link) || '" style="display:inline-block;background:#1d4ed8;'
    || 'color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:11px 20px;border-radius:8px">Open the CRM</a></div>'
    || '</td></tr><tr><td style="padding:14px 6px;font-size:11px;color:#94a3b8;text-align:center">'
    || 'Sent by Go Digital Marketing CRM for ' || app_private.html_escape(payload ->> 'organization')
    || '. Your administrator chooses who receives this report.</td></tr></table></td></tr></table></body></html>';

  return jsonb_build_object(
    'subject', (payload ->> 'organization') || ' · ' || initcap(period_word) || 'ly report · ' || (payload ->> 'period_label'),
    'html', e,
    'text', text_body || E'\nOpen the CRM: ' || link);
end;
$$;

-- ---------------------------------------------------------------- worker side
-- target_now is for tests; the worker passes nothing.
create or replace function public.queue_due_report_emails(target_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  local_now timestamp := target_now at time zone 'Asia/Kolkata';
  queued integer := 0;
  added integer;
  setting_row public.report_email_settings%rowtype;
  period record;
  period_kind text;
begin
  if local_now::time < time '09:00' then
    return 0;
  end if;
  for setting_row in
    select settings.* from public.report_email_settings settings
    join public.organizations organization_row on organization_row.id = settings.organization_id
    where (settings.weekly_enabled or settings.monthly_enabled)
      and organization_row.deleted_at is null and organization_row.status::text = 'ACTIVE'
  loop
    foreach period_kind in array array['WEEKLY', 'MONTHLY'] loop
      continue when period_kind = 'WEEKLY' and not (setting_row.weekly_enabled and extract(isodow from local_now) = 1);
      continue when period_kind = 'MONTHLY' and not (setting_row.monthly_enabled and extract(day from local_now) = 1);
      select * into period from app_private.report_email_period(period_kind, target_now);
      insert into public.report_email_runs (organization_id, period_kind, trigger_kind, period_start, period_end,
                                            recipient_id, recipient_email, subject_user_id, role_key)
      select setting_row.organization_id, period_kind, 'SCHEDULED', period.period_start, period.period_end,
             recipient.user_id, recipient.email, recipient.user_id, recipient.role_key
      from app_private.report_email_recipients(setting_row.organization_id, setting_row.recipient_roles) recipient
      on conflict do nothing;
      get diagnostics added = row_count;
      queued := queued + added;
    end loop;
  end loop;
  return queued;
end;
$$;

create or replace function public.claim_report_emails(target_batch_size integer default 10, target_app_base_url text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  claimed jsonb := '[]'::jsonb;
  run_row public.report_email_runs%rowtype;
  email jsonb;
begin
  for run_row in
    update public.report_email_runs set status = 'SENDING', attempts = attempts + 1
    where id in (select id from public.report_email_runs
                 where status = 'QUEUED' and next_attempt_at <= now()
                 order by next_attempt_at limit greatest(1, least(target_batch_size, 50))
                 for update skip locked)
    returning *
  loop
    email := app_private.render_report_email(
      app_private.report_email_payload(run_row.organization_id, run_row.subject_user_id, run_row.role_key,
        run_row.period_kind, run_row.period_start, run_row.period_end), target_app_base_url);
    if email is null then
      update public.report_email_runs set status = 'FAILED', error_code = 'REPORT_ROLE_NOT_SUPPORTED' where id = run_row.id;
      continue;
    end if;
    claimed := claimed || jsonb_build_object('id', run_row.id, 'recipient', run_row.recipient_email,
      'subject', case when run_row.trigger_kind = 'TEST' then '[Test] ' else '' end || (email ->> 'subject'),
      'html', email ->> 'html', 'text', email ->> 'text');
  end loop;
  return claimed;
end;
$$;

create or replace function public.complete_report_email(target_run_id uuid, target_message_id text default null,
                                                        target_error text default null, target_retryable boolean default false)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.report_email_runs
  set status = case when target_error is null then 'SENT'
                    when target_retryable and attempts < 3 then 'QUEUED' else 'FAILED' end,
      provider_message_id = coalesce(target_message_id, provider_message_id),
      error_code = left(target_error, 80),
      next_attempt_at = case when target_error is not null then now() + (attempts * interval '10 minutes') else next_attempt_at end,
      sent_at = case when target_error is null then now() else sent_at end
  where id = target_run_id and status = 'SENDING';
end;
$$;

-- Sends that never came back (worker restart) go back to the queue after 15 minutes.
create or replace function public.recover_report_emails()
returns integer
language sql
security definer
set search_path = ''
as $$
  with recovered as (
    update public.report_email_runs set status = case when attempts >= 3 then 'FAILED' else 'QUEUED' end,
      error_code = case when attempts >= 3 then 'SEND_TIMED_OUT' else error_code end
    where status = 'SENDING' and created_at < now() - interval '15 minutes'
      and coalesce(next_attempt_at, created_at) < now() - interval '15 minutes'
    returning 1)
  select count(*)::integer from recovered;
$$;

revoke all on function public.queue_due_report_emails(timestamptz), public.claim_report_emails(integer, text),
  public.complete_report_email(uuid, text, text, boolean), public.recover_report_emails() from public, anon, authenticated;
grant execute on function public.queue_due_report_emails(timestamptz), public.claim_report_emails(integer, text),
  public.complete_report_email(uuid, text, text, boolean), public.recover_report_emails() to service_role;

-- ---------------------------------------------------------------- the settings card
create or replace function app_private.report_email_actor(require_edit boolean)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.current_tenant_organization();
begin
  -- Who gets what is administration: Client Admin edits, Business Owner and System
  -- Administrator read. Every other role holds report.view for its own reports only.
  if auth.uid() is null or organization is null or not app_private.has_permission(organization, 'report.view')
     or not exists (
       select 1 from public.user_role_assignments assignment_row
       join public.roles role_row on role_row.id = assignment_row.role_id
       where assignment_row.organization_id = organization and assignment_row.user_id = auth.uid()
         and assignment_row.active and role_row.role_key in ('client_admin', 'business_owner', 'system_administrator')) then
    raise exception using errcode = '42501', message = 'REPORT_EMAIL_NOT_ALLOWED';
  end if;
  if require_edit and not exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id
    where assignment_row.organization_id = organization and assignment_row.user_id = auth.uid()
      and assignment_row.active and role_row.role_key = 'client_admin') then
    raise exception using errcode = '42501', message = 'REPORT_EMAIL_CLIENT_ADMIN_ONLY';
  end if;
  return organization;
end;
$$;

create or replace function public.get_report_email_settings()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.report_email_actor(false);
  setting_row public.report_email_settings%rowtype;
  can_edit boolean;
begin
  select * into setting_row from public.report_email_settings where organization_id = organization;
  if not found then
    setting_row := row(organization, false, false, array[
      'business_owner', 'client_admin', 'gm_sales', 'showroom_manager', 'team_manager',
      'inventory_manager', 'finance_manager', 'insurance_manager', 'rto_manager',
      'delivery_manager', 'exchange_manager', 'customer_relationship_manager'], null, now(), 0)::public.report_email_settings;
  end if;
  can_edit := exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id
    where assignment_row.organization_id = organization and assignment_row.user_id = auth.uid()
      and assignment_row.active and role_row.role_key = 'client_admin');
  return jsonb_build_object(
    'can_edit', can_edit,
    'weekly_enabled', setting_row.weekly_enabled,
    'monthly_enabled', setting_row.monthly_enabled,
    'version', setting_row.version,
    'roles', (
      select jsonb_agg(jsonb_build_object(
        'role_key', role_option.role_key, 'name', role_option.name,
        'selected', role_option.role_key = any(setting_row.recipient_roles),
        'people', (select count(*) from app_private.report_email_recipients(organization, array[role_option.role_key])))
        order by role_option.authority_level desc, role_option.name)
      from (select distinct on (role_key) role_key, name, authority_level from public.roles
            where organization_id = organization and archived_at is null
              and app_private.report_email_kind(role_key) is not null
            order by role_key, authority_level desc) role_option),
    'recipients', (select count(*) from app_private.report_email_recipients(organization, setting_row.recipient_roles)),
    'next_weekly', to_char((date_trunc('week', now() at time zone 'Asia/Kolkata') + interval '7 days 9 hours'), 'FMDy DD Mon, HH12:MI am'),
    'next_monthly', to_char((date_trunc('month', now() at time zone 'Asia/Kolkata') + interval '1 month 9 hours'), 'FMDy DD Mon, HH12:MI am'),
    'runs', coalesce((
      select jsonb_agg(batch order by (batch ->> 'created_at') desc)
      from (
        select jsonb_build_object(
          'created_at', min(run_row.created_at),
          'period_kind', run_row.period_kind, 'trigger_kind', run_row.trigger_kind,
          'period_start', run_row.period_start, 'period_end', run_row.period_end,
          'sent', count(*) filter (where run_row.status = 'SENT'),
          'pending', count(*) filter (where run_row.status in ('QUEUED', 'SENDING')),
          'failed', count(*) filter (where run_row.status = 'FAILED'),
          'errors', coalesce(jsonb_agg(distinct run_row.error_code) filter (where run_row.status = 'FAILED'), '[]'::jsonb)) as batch
        from public.report_email_runs run_row
        where run_row.organization_id = organization and run_row.created_at > now() - interval '90 days'
        group by run_row.period_kind, run_row.trigger_kind, run_row.period_start, run_row.period_end,
                 date_trunc('minute', run_row.created_at)
        order by min(run_row.created_at) desc
        limit 12) recent), '[]'::jsonb));
end;
$$;

create or replace function public.set_report_email_settings(target_weekly boolean, target_monthly boolean,
                                                            target_roles text[], target_version bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.report_email_actor(true);
  clean_roles text[];
  setting_row public.report_email_settings%rowtype;
begin
  select coalesce(array_agg(distinct role_key), '{}') into clean_roles
  from unnest(coalesce(target_roles, '{}')) role_key where app_private.report_email_kind(role_key) is not null;
  insert into public.report_email_settings as settings (organization_id, weekly_enabled, monthly_enabled, recipient_roles, updated_by)
  values (organization, target_weekly, target_monthly, clean_roles, auth.uid())
  on conflict (organization_id) do update
    set weekly_enabled = excluded.weekly_enabled, monthly_enabled = excluded.monthly_enabled,
        recipient_roles = excluded.recipient_roles, updated_by = excluded.updated_by, updated_at = now(),
        version = settings.version + 1
    where settings.version = coalesce(target_version, settings.version)
  returning * into setting_row;
  if not found then
    raise exception using errcode = 'PT409', message = 'REPORT_EMAIL_SETTINGS_CHANGED';
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'report_email.settings_changed', 'report_email_settings', organization::text,
          jsonb_build_object('weekly', target_weekly, 'monthly', target_monthly, 'roles', clean_roles));
  return jsonb_build_object('version', setting_row.version);
end;
$$;

-- The email a role would get; for the preview the first person holding the role, else the caller.
create or replace function app_private.report_email_sample(organization uuid, target_role_key text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select recipient.user_id from app_private.report_email_recipients(organization, array[target_role_key]) recipient
     order by recipient.full_name limit 1),
    (select assignment_row.user_id from public.user_role_assignments assignment_row
     join public.roles role_row on role_row.id = assignment_row.role_id
     where assignment_row.organization_id = organization and assignment_row.active and role_row.role_key = target_role_key
     limit 1));
$$;

create or replace function public.preview_report_email(target_period_kind text, target_role_key text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.report_email_actor(false);
  sample uuid;
  period record;
  email jsonb;
begin
  if target_period_kind not in ('WEEKLY', 'MONTHLY') or app_private.report_email_kind(target_role_key) is null then
    raise exception using errcode = '22023', message = 'REPORT_EMAIL_PREVIEW_INVALID';
  end if;
  sample := app_private.report_email_sample(organization, target_role_key);
  if sample is null then
    raise exception using errcode = 'P0002', message = 'REPORT_EMAIL_NOBODY_HAS_ROLE';
  end if;
  select * into period from app_private.report_email_period(target_period_kind);
  email := app_private.render_report_email(app_private.report_email_payload(
    organization, sample, target_role_key, target_period_kind, period.period_start, period.period_end), null);
  return email || jsonb_build_object('person', (select full_name from public.profiles where id = sample));
end;
$$;

create or replace function public.send_report_email_test(target_period_kind text, target_role_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.report_email_actor(true);
  sample uuid;
  period record;
  caller_email text;
begin
  if target_period_kind not in ('WEEKLY', 'MONTHLY') or app_private.report_email_kind(target_role_key) is null then
    raise exception using errcode = '22023', message = 'REPORT_EMAIL_PREVIEW_INVALID';
  end if;
  select email into caller_email from public.profiles where id = auth.uid();
  if coalesce(caller_email, '') not like '%_@_%._%' then
    raise exception using errcode = '22023', message = 'REPORT_EMAIL_NO_ADDRESS';
  end if;
  sample := app_private.report_email_sample(organization, target_role_key);
  if sample is null then
    raise exception using errcode = 'P0002', message = 'REPORT_EMAIL_NOBODY_HAS_ROLE';
  end if;
  if (select count(*) from public.report_email_runs where organization_id = organization and trigger_kind = 'TEST'
        and requested_by = auth.uid() and created_at > now() - interval '1 hour') >= 10 then
    raise exception using errcode = 'P0001', message = 'REPORT_EMAIL_TEST_LIMIT';
  end if;
  select * into period from app_private.report_email_period(target_period_kind);
  insert into public.report_email_runs (organization_id, period_kind, trigger_kind, period_start, period_end, recipient_id,
                                        recipient_email, subject_user_id, role_key, requested_by)
  values (organization, target_period_kind, 'TEST', period.period_start, period.period_end, auth.uid(), caller_email,
          sample, target_role_key, auth.uid());
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'report_email.test_sent', 'report_email_settings', organization::text,
          jsonb_build_object('period', target_period_kind, 'role', target_role_key));
  return jsonb_build_object('email', caller_email);
end;
$$;

create or replace function public.send_report_emails_now(target_period_kind text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  organization uuid := app_private.report_email_actor(true);
  roles text[];
  period record;
  added integer;
begin
  if target_period_kind not in ('WEEKLY', 'MONTHLY') then
    raise exception using errcode = '22023', message = 'REPORT_EMAIL_PREVIEW_INVALID';
  end if;
  if exists (select 1 from public.report_email_runs where organization_id = organization and trigger_kind = 'MANUAL'
             and created_at > now() - interval '10 minutes') then
    raise exception using errcode = 'P0001', message = 'REPORT_EMAIL_SENT_RECENTLY';
  end if;
  select coalesce((select recipient_roles from public.report_email_settings where organization_id = organization), array[
    'business_owner', 'client_admin', 'gm_sales', 'showroom_manager', 'team_manager',
    'inventory_manager', 'finance_manager', 'insurance_manager', 'rto_manager',
    'delivery_manager', 'exchange_manager', 'customer_relationship_manager']) into roles;
  select * into period from app_private.report_email_period(target_period_kind);
  insert into public.report_email_runs (organization_id, period_kind, trigger_kind, period_start, period_end, recipient_id,
                                        recipient_email, subject_user_id, role_key, requested_by)
  select organization, target_period_kind, 'MANUAL', period.period_start, period.period_end, recipient.user_id,
         recipient.email, recipient.user_id, recipient.role_key, auth.uid()
  from app_private.report_email_recipients(organization, roles) recipient;
  get diagnostics added = row_count;
  if added = 0 then
    raise exception using errcode = 'P0002', message = 'REPORT_EMAIL_NO_RECIPIENTS';
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'report_email.sent_now', 'report_email_settings', organization::text,
          jsonb_build_object('period', target_period_kind, 'recipients', added));
  return jsonb_build_object('recipients', added);
end;
$$;

revoke all on function public.get_report_email_settings(), public.set_report_email_settings(boolean, boolean, text[], bigint),
  public.preview_report_email(text, text), public.send_report_email_test(text, text), public.send_report_emails_now(text)
  from public, anon;
grant execute on function public.get_report_email_settings(), public.set_report_email_settings(boolean, boolean, text[], bigint),
  public.preview_report_email(text, text), public.send_report_email_test(text, text), public.send_report_emails_now(text)
  to authenticated;
revoke all on function app_private.report_email_payload(uuid, uuid, text, text, date, date),
  app_private.render_report_email(jsonb, text), app_private.report_email_recipients(uuid, text[]),
  app_private.report_email_role(uuid, uuid, text[]), app_private.report_email_sample(uuid, text),
  app_private.report_email_actor(boolean) from public, anon, authenticated;
