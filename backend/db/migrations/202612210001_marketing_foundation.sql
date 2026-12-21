-- Digital Marketing desk foundation (AGENTS.md §25 Digital Marketing; owner plan 2026-12-17).
--
-- Digital Marketing had one working role, the Manager. digital_marketing_executive existed with
-- permissions but no screens, and nothing a marketer did needed anyone's OK. This makes it a desk:
--
-- 1. The Executive writes posts and campaigns; the Manager approves before anything is published
--    or sent (posts, bulk WhatsApp / SMS / email, switching on a drip campaign or an automation).
--    marketing_approval_requests is the one queue for all four; posts and bulk campaigns also
--    carry the state on their own rows so the senders can never pick up an unapproved item.
-- 2. social_post_groups: one post written once for several platforms. Each platform keeps its own
--    social_posts row (group_id), so the publish worker and the metrics reader are unchanged.
-- 3. bulk_campaigns learn a send time and the Manager's approval. The audience still freezes
--    when the campaign is created.
-- 4. marketing_occasions: festivals (platform-wide) and the dealership's own launches, events
--    and offers, shown on the Content Planner.
-- 5. marketing_settings: the quiet-source alert (hours, minimum daily leads), approval reminders
--    and whether festivals show on the calendar.
-- 6. marketing_source_alerts: one row per quiet source, branch and day.
-- 7. marketing_events: the timeline of post groups, bulk campaigns and approvals.
-- 8. Bulk sends keep AGENTS §9.7: a customer with a DORMANT lead is never a recipient, and the
--    sender claims HOT first, then WARM, then COLD (the old claim did neither).
-- New tables are read only through the Digital Marketing RPCs (no direct grants).

select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ------------------------------------------------------------------ 1. Executive permissions
-- The Executive gets the report file export the Manager has; everything else is unchanged.
create or replace function app_private.digital_marketing_executive_permissions()
returns text[]
language sql
immutable
set search_path = ''
as $function$
  select array[
    'customer.create', 'customer.drip.manage', 'customer.drip.view', 'customer.link',
    'customer.update', 'customer.view', 'document.download', 'document.upload',
    'integration.view', 'lead.assign', 'lead.create', 'lead.update', 'lead.view',
    'marketing.automation.manage', 'marketing.automation.view', 'marketing.manage',
    'marketing.social.manage', 'marketing.view', 'report.view', 'report.export'
  ]::text[]
$function$;

insert into public.role_permissions (role_id, permission_id)
select role_row.id, permission_row.id
from public.roles role_row
join public.permissions permission_row on permission_row.permission_key = 'report.export'
where role_row.role_key = 'digital_marketing_executive' and role_row.system_role
on conflict do nothing;

-- ------------------------------------------------------------------ 2. settings
create table if not exists public.marketing_settings (
  organization_id uuid primary key references public.organizations(id),
  quiet_source_hours integer not null default 24 check (quiet_source_hours between 6 and 168),
  quiet_source_min_daily numeric(6, 2) not null default 3 check (quiet_source_min_daily between 0.5 and 1000),
  quiet_source_alerts boolean not null default true,
  approval_reminder_hours integer not null default 4 check (approval_reminder_hours between 1 and 72),
  show_festivals boolean not null default true,
  version bigint not null default 1 check (version > 0),
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------------ 3. occasions
-- organization_id null: a platform festival every dealership sees (when show_festivals is on).
create table if not exists public.marketing_occasions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid references public.organizations(id),
  branch_id uuid references public.branches(id),
  occasion_date date not null,
  name text not null check (char_length(btrim(name)) between 2 and 120),
  kind text not null check (kind in ('FESTIVAL', 'NATIONAL', 'LAUNCH', 'EVENT', 'OFFER')),
  idea text check (idea is null or char_length(idea) <= 500),
  version bigint not null default 1 check (version > 0),
  created_by uuid references public.profiles(id),
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (organization_id is not null or branch_id is null)
);
create index if not exists marketing_occasions_date_idx
  on public.marketing_occasions (organization_id, occasion_date) where deleted_at is null;
create unique index if not exists marketing_occasions_platform_unique
  on public.marketing_occasions (occasion_date, name) where organization_id is null;

-- Platform festival and national dates, from Drik Panchang-based calendars (checked 2026-12-17).
-- Regional festivals can differ by a day; a dealership adds or corrects its own.
insert into public.marketing_occasions (organization_id, occasion_date, name, kind, idea)
values
  (null, '2026-12-25', 'Christmas', 'FESTIVAL', 'Year-end family drive offer; festive delivery photos.'),
  (null, '2026-12-31', 'Year-end', 'OFFER', 'Last day for this year''s model-year pricing; book before midnight.'),
  (null, '2027-01-01', 'New Year', 'FESTIVAL', 'New year, new car: thank this year''s customers, tease launches.'),
  (null, '2027-01-15', 'Makar Sankranti / Pongal', 'FESTIVAL', 'Harvest-festival delivery offer; regional greetings.'),
  (null, '2027-01-26', 'Republic Day', 'NATIONAL', 'Republic Day savings on the best-selling model.'),
  (null, '2027-03-22', 'Holi', 'FESTIVAL', 'Colour range showcase; book a test drive this Holi.'),
  (null, '2027-04-07', 'Ugadi / Gudi Padwa', 'FESTIVAL', 'New-year auspicious delivery; muhurat booking slots.'),
  (null, '2027-05-09', 'Akshaya Tritiya', 'FESTIVAL', 'Auspicious-day bookings; reserve a delivery slot.'),
  (null, '2027-08-15', 'Independence Day', 'NATIONAL', 'Freedom-drive offer; Make in India models.'),
  (null, '2027-09-04', 'Ganesh Chaturthi', 'FESTIVAL', 'Ganesh puja deliveries; festive accessories pack.'),
  (null, '2027-09-12', 'Onam', 'FESTIVAL', 'Onam offer for Kerala showrooms; family car focus.'),
  (null, '2027-09-30', 'Navratri begins', 'FESTIVAL', 'Nine days of offers; a model a day.'),
  (null, '2027-10-09', 'Dussehra', 'FESTIVAL', 'Vijayadashami deliveries; book now, drive home on Dussehra.'),
  (null, '2027-10-27', 'Dhanteras', 'FESTIVAL', 'Biggest buying day: Dhanteras delivery slots and finance offers.'),
  (null, '2027-10-29', 'Diwali', 'FESTIVAL', 'Diwali offers, exchange bonus, festive accessories.'),
  (null, '2027-12-25', 'Christmas', 'FESTIVAL', 'Year-end family drive offer; festive delivery photos.'),
  (null, '2027-12-31', 'Year-end', 'OFFER', 'Last day for this year''s model-year pricing; book before midnight.')
on conflict do nothing;

-- ------------------------------------------------------------------ 4. post groups
create table if not exists public.social_post_groups (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid references public.branches(id),
  title text not null check (char_length(btrim(title)) between 2 and 160),
  occasion_id uuid references public.marketing_occasions(id),
  campaign_id uuid references public.marketing_campaigns(id),
  asset_id uuid references public.marketing_assets(id),
  scheduled_for timestamptz,
  status text not null default 'DRAFT'
    check (status in ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CANCELLED')),
  submitted_at timestamptz,
  approved_by uuid references public.profiles(id),
  approved_at timestamptz,
  rejected_by uuid references public.profiles(id),
  rejection_reason text check (rejection_reason is null or char_length(rejection_reason) <= 500),
  version bigint not null default 1 check (version > 0),
  created_by uuid not null references public.profiles(id),
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists social_post_groups_calendar_idx
  on public.social_post_groups (organization_id, scheduled_for) where deleted_at is null;
create index if not exists social_post_groups_status_idx
  on public.social_post_groups (organization_id, status, updated_at desc) where deleted_at is null;

alter table public.social_posts
  add column if not exists group_id uuid references public.social_post_groups(id),
  add column if not exists approved_by uuid references public.profiles(id),
  add column if not exists approved_at timestamptz,
  add column if not exists rejection_reason text;
create index if not exists social_posts_group_idx on public.social_posts (group_id) where group_id is not null;

alter table public.social_posts drop constraint if exists social_posts_status_check;
alter table public.social_posts add constraint social_posts_status_check check (status = any (array[
  'DRAFT', 'PENDING_APPROVAL', 'REJECTED', 'SCHEDULED', 'PUBLISH_REQUESTED', 'PUBLISHED', 'FAILED',
  'CANCELLED']::text[]));
alter table public.social_posts drop constraint if exists social_posts_check;
alter table public.social_posts add constraint social_posts_check check (scheduled_for is null or status = any (array[
  'PENDING_APPROVAL', 'REJECTED', 'SCHEDULED', 'PUBLISH_REQUESTED', 'PUBLISHED', 'FAILED',
  'CANCELLED']::text[]));

-- ------------------------------------------------------------------ 5. bulk campaigns
alter table public.bulk_campaigns
  add column if not exists scheduled_for timestamptz,
  add column if not exists approved_by uuid references public.profiles(id),
  add column if not exists approved_at timestamptz,
  add column if not exists rejected_by uuid references public.profiles(id),
  add column if not exists rejection_reason text,
  add column if not exists version bigint not null default 1;
alter table public.bulk_campaigns drop constraint if exists bulk_campaigns_status_check;
alter table public.bulk_campaigns add constraint bulk_campaigns_status_check check (status = any (array[
  'PENDING_APPROVAL', 'QUEUED', 'RUNNING', 'COMPLETED', 'CANCELLED', 'REJECTED']::text[]));
create index if not exists bulk_campaigns_calendar_idx
  on public.bulk_campaigns (organization_id, scheduled_for) where deleted_at is null;

-- ------------------------------------------------------------------ 6. Google Ads conversions
alter table public.marketing_campaign_daily_metrics
  add column if not exists conversions numeric(14, 2) check (conversions is null or conversions >= 0);

-- ------------------------------------------------------------------ 7. approvals queue
create table if not exists public.marketing_approval_requests (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid references public.branches(id),
  kind text not null check (kind in ('POST_GROUP', 'BULK_CAMPAIGN', 'DRIP_CAMPAIGN', 'AUTOMATION')),
  resource_id uuid not null,
  title text not null check (char_length(title) <= 200),
  requested_by uuid not null references public.profiles(id),
  requested_at timestamptz not null default now(),
  note text check (note is null or char_length(note) <= 500),
  status text not null default 'PENDING' check (status in ('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN')),
  decided_by uuid references public.profiles(id),
  decided_at timestamptz,
  decision_note text check (decision_note is null or char_length(decision_note) <= 500),
  reminded_at timestamptz
);
create unique index if not exists marketing_approval_one_pending
  on public.marketing_approval_requests (kind, resource_id) where status = 'PENDING';
create index if not exists marketing_approval_org_idx
  on public.marketing_approval_requests (organization_id, status, requested_at desc);

-- ------------------------------------------------------------------ 8. quiet-source alerts
create table if not exists public.marketing_source_alerts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  branch_id uuid references public.branches(id),
  source text not null,
  alert_date date not null,
  last_lead_at timestamptz,
  average_daily numeric(8, 2) not null,
  quiet_hours integer not null,
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists marketing_source_alerts_once_a_day
  on public.marketing_source_alerts (organization_id, coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid),
    source, alert_date);

-- ------------------------------------------------------------------ 9. timeline
create table if not exists public.marketing_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  post_group_id uuid references public.social_post_groups(id),
  bulk_campaign_id uuid references public.bulk_campaigns(id),
  approval_id uuid references public.marketing_approval_requests(id),
  event text not null check (char_length(event) <= 60),
  actor_id uuid references public.profiles(id),
  note text check (note is null or char_length(note) <= 1000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists marketing_events_group_idx on public.marketing_events (post_group_id, created_at desc);
create index if not exists marketing_events_bulk_idx on public.marketing_events (bulk_campaign_id, created_at desc);
create index if not exists marketing_events_org_idx on public.marketing_events (organization_id, created_at desc);

-- Lead analytics read by source and day; the GM index covers branch.
create index if not exists leads_org_source_created_idx
  on public.leads (organization_id, source, created_at desc) where deleted_at is null;

do $rls$
declare
  table_name text;
begin
  foreach table_name in array array['marketing_settings', 'marketing_occasions', 'social_post_groups',
    'marketing_approval_requests', 'marketing_source_alerts', 'marketing_events'] loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on table public.%I from anon, authenticated', table_name);
  end loop;
end;
$rls$;

-- ------------------------------------------------------------------ 10. helpers
-- Approvers: the Digital Marketing Manager, and the dealership admins above the desk.
create or replace function app_private.marketing_user_is_lead(target_organization_id uuid, target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id
    where assignment_row.user_id = target_user_id and assignment_row.active
      and assignment_row.organization_id = target_organization_id
      and role_row.role_key in ('digital_marketing_manager', 'client_admin', 'system_administrator'));
$$;
revoke all on function app_private.marketing_user_is_lead(uuid, uuid) from public, anon, authenticated;

create or replace function app_private.is_marketing_lead(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.marketing_user_is_lead(target_organization_id, auth.uid());
$$;
revoke all on function app_private.is_marketing_lead(uuid) from public, anon, authenticated;

create or replace function app_private.is_marketing_desk(target_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select app_private.is_marketing_lead(target_organization_id) or exists (
    select 1 from public.user_role_assignments assignment_row
    join public.roles role_row on role_row.id = assignment_row.role_id
    where assignment_row.user_id = auth.uid() and assignment_row.active
      and assignment_row.organization_id = target_organization_id
      and role_row.role_key = 'digital_marketing_executive');
$$;
revoke all on function app_private.is_marketing_desk(uuid) from public, anon, authenticated;

-- The caller's organisation, after the permission check.
create or replace function app_private.marketing_actor_org(target_permission text)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  organization uuid;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  organization := app_private.current_tenant_organization();
  if organization is null or not app_private.has_permission(organization, target_permission) then
    raise exception using errcode = '42501', message = 'MARKETING_PERMISSION_REQUIRED';
  end if;
  return organization;
end;
$$;
revoke all on function app_private.marketing_actor_org(text) from public, anon, authenticated;

create or replace function app_private.ensure_marketing_defaults(target_organization_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.marketing_settings (organization_id) values (target_organization_id)
  on conflict (organization_id) do nothing;
$$;
revoke all on function app_private.ensure_marketing_defaults(uuid) from public, anon, authenticated;

-- Digital Marketing people (Managers and Executives) who can work a branch (null: any branch).
create or replace function app_private.marketing_desk_users(target_organization_id uuid, target_branch_id uuid,
  leads_only boolean default false)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select distinct profile_row.id
  from public.profiles profile_row
  join public.user_role_assignments assignment_row
    on assignment_row.user_id = profile_row.id and assignment_row.active
   and assignment_row.organization_id = target_organization_id
  join public.roles role_row on role_row.id = assignment_row.role_id
  where profile_row.organization_id = target_organization_id and profile_row.active
    and profile_row.deleted_at is null
    and role_row.role_key = any(case when leads_only then array['digital_marketing_manager']
                                     else array['digital_marketing_manager', 'digital_marketing_executive'] end)
    and (target_branch_id is null
         or assignment_row.data_scope in ('ALL_BRANCHES', 'ORGANIZATION')
         or assignment_row.scope_branch_id = target_branch_id
         or target_branch_id = any(coalesce(assignment_row.selected_branch_ids, '{}')));
$$;
revoke all on function app_private.marketing_desk_users(uuid, uuid, boolean) from public, anon, authenticated;

-- One notification per person per event (dedupe), never to the person who acted.
create or replace function app_private.notify_marketing(
  target_organization_id uuid, target_users uuid[], target_event text, target_title text, target_body text,
  target_resource_type text, target_resource_id uuid, target_stage text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type,
    resource_id, dedupe_key)
  select target_organization_id, person.id, 'marketing.' || target_event, target_title, target_body,
    target_resource_type, target_resource_id,
    'marketing:' || target_resource_id || ':' || target_stage || ':' || person.id
  from (select distinct unnest(target_users) as id) as person
  join public.profiles profile_row on profile_row.id = person.id
  where person.id is not null and person.id is distinct from auth.uid()
    and profile_row.active and profile_row.deleted_at is null
    and profile_row.organization_id = target_organization_id
  on conflict do nothing;
end;
$$;
revoke all on function app_private.notify_marketing(uuid, uuid[], text, text, text, text, uuid, text) from public, anon, authenticated;

create or replace function app_private.log_marketing_event(
  target_organization_id uuid, target_group_id uuid, target_bulk_id uuid, target_approval_id uuid,
  target_event text, target_note text, target_metadata jsonb default '{}'::jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.marketing_events (organization_id, post_group_id, bulk_campaign_id, approval_id, event,
    actor_id, note, metadata)
  values (target_organization_id, target_group_id, target_bulk_id, target_approval_id, target_event, auth.uid(),
    nullif(btrim(coalesce(target_note, '')), ''), coalesce(target_metadata, '{}'::jsonb));
$$;
revoke all on function app_private.log_marketing_event(uuid, uuid, uuid, uuid, text, text, jsonb) from public, anon, authenticated;

create or replace function app_private.marketing_audit(
  target_organization_id uuid, target_branch_id uuid, target_action text, target_resource_type text,
  target_resource_id uuid, target_metadata jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata)
  values (target_organization_id, auth.uid(), target_action, target_resource_type, target_resource_id::text,
    target_branch_id, coalesce(target_metadata, '{}'::jsonb));
$$;
revoke all on function app_private.marketing_audit(uuid, uuid, text, text, uuid, jsonb) from public, anon, authenticated;

-- Opens the Manager's approval for an Executive's request (one pending per item) and tells them.
create or replace function app_private.request_marketing_approval(
  target_organization_id uuid, target_branch_id uuid, target_kind text, target_resource_id uuid,
  target_title text, target_note text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_id uuid;
begin
  select id into request_id from public.marketing_approval_requests
  where kind = target_kind and resource_id = target_resource_id and status = 'PENDING';
  if request_id is not null then
    return request_id;
  end if;
  insert into public.marketing_approval_requests (organization_id, branch_id, kind, resource_id, title,
    requested_by, note)
  values (target_organization_id, target_branch_id, target_kind, target_resource_id, left(target_title, 200),
    auth.uid(), nullif(btrim(coalesce(target_note, '')), ''))
  returning id into request_id;
  perform app_private.log_marketing_event(target_organization_id,
    case when target_kind = 'POST_GROUP' then target_resource_id end,
    case when target_kind = 'BULK_CAMPAIGN' then target_resource_id end,
    request_id, 'approval_requested', target_note, jsonb_build_object('kind', target_kind));
  perform app_private.notify_marketing(target_organization_id,
    array(select app_private.marketing_desk_users(target_organization_id, target_branch_id, true)),
    'approval', 'Waiting for your approval',
    (select full_name from public.profiles where id = auth.uid()) || ' asks you to approve: ' || left(target_title, 120),
    'marketing_approval', request_id, 'requested');
  return request_id;
end;
$$;
revoke all on function app_private.request_marketing_approval(uuid, uuid, text, uuid, text, text) from public, anon, authenticated;

-- ------------------------------------------------------------------ 11. bulk sends keep §9.7
-- The best temperature of a customer's live leads; null when any of them is DORMANT (do not contact).
create or replace function app_private.customer_marketing_rank(target_customer_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when bool_or(lead_row.temperature::text = 'DORMANT') then null
    else min(case lead_row.temperature::text when 'HOT' then 0 when 'WARM' then 1 when 'COLD' then 2 else 3 end)
  end
  from public.leads lead_row
  where lead_row.customer_id = target_customer_id and lead_row.deleted_at is null;
$$;
revoke all on function app_private.customer_marketing_rank(uuid) from public, anon, authenticated;

-- ------------------------------------------------------------------ 11. the Executive's own pages
-- The Executive used to share the Manager's route because it had no pages; now it has its own.
do $patch$
declare
  definition text := pg_get_functiondef('app_private.get_access_context_with_legacy_policy()'::regprocedure);
  old_text constant text := $o$    when 'digital_marketing_executive' then 'digital-marketing'$o$;
  new_text constant text := $n$    when 'digital_marketing_executive' then 'digital-marketing-executive'$n$;
begin
  if position(new_text in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'get_access_context_with_legacy_policy anchor not found once';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
