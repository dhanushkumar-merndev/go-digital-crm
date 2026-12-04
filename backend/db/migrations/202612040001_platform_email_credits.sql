-- Platform email is charged from one Credits wallet (product decision 2026-12-04).
--
-- A dealership's customer email goes from its own Brevo when it has connected one, at no
-- cost to us. Without one, send-email and bulk email go from the platform account and are
-- charged real cost + commission from Credits; drip email is refused until the dealership
-- connects its own Brevo. Our own mail (invites, password reset, notices) is never charged.
--
-- Credits: one wallet for AI, platform email and live-tracking boost. 1 Credit = ₹1
-- (platform_ai_call_pricing.inr_per_credit is already 1). The wallet keeps the ledger kind
-- 'AI' in the database, because renaming an enum value breaks every plpgsql body that names
-- it; the feature column tells AI, PLATFORM_EMAIL and TRACKING_BOOST apart. Calling keeps
-- its own rupee wallet on the voice server.
--
-- One email costs paise and the ledger holds whole credits, so platform email is metered:
-- each email adds its price to platform_email_meter, and every whole rupee is written to
-- credit_ledger as one CONSUMPTION row.

-- 1. Move any tracking balance into the one wallet.
insert into public.credit_ledger (
  organization_id, ledger_kind, transaction_type, amount, feature, source, reference_id, reason
)
select merge_row.organization_id, kind.ledger_kind, 'ADJUSTMENT',
  case when kind.ledger_kind = 'TRACKING' then -merge_row.balance else merge_row.balance end,
  'TRACKING_BOOST', 'migration', 'credits-merge-tracking:' || merge_row.organization_id,
  'credits.merge_tracking: tracking credits moved into Credits'
from public.credit_balances merge_row
cross join (values ('TRACKING'::public.credit_ledger_kind), ('AI'::public.credit_ledger_kind))
  as kind (ledger_kind)
where merge_row.ledger_kind = 'TRACKING' and merge_row.balance <> 0
  and not exists (
    select 1 from public.credit_ledger done_row
    where done_row.organization_id = merge_row.organization_id
      and done_row.reference_id = 'credits-merge-tracking:' || merge_row.organization_id
  );

create or replace function public.get_my_credit_balance()
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  credits bigint;
begin
  if auth.uid() is null or org is null or not app_private.can_access_organization(org)
    or not app_private.mfa_policy_satisfied(org)
    or not exists (
      select 1 from public.user_role_assignments
      where organization_id = org and user_id = auth.uid() and active
    )
  then
    raise exception using errcode = '42501', message = 'CREDIT_BALANCE_ACCESS_REQUIRED';
  end if;
  credits := coalesce((
    select balance from public.credit_balances where organization_id = org and ledger_kind = 'AI'
  ), 0);
  -- 'ai' and 'tracking' stay for one release so older pages keep reading a number.
  return jsonb_build_object('credits', credits, 'ai', credits, 'tracking', 0);
end;
$$;

-- 2. The price of one platform email.
create table public.platform_email_pricing (
  id boolean primary key default true check (id),
  cost_inr_per_email numeric(10, 4) not null check (cost_inr_per_email between 0 and 100),
  commission_percent numeric(6, 2) not null check (commission_percent between 0 and 1000),
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now()
);
insert into public.platform_email_pricing (cost_inr_per_email, commission_percent)
values (0.05, 20);

alter table public.platform_email_pricing enable row level security;
revoke all on table public.platform_email_pricing from public, anon, authenticated;
grant all on table public.platform_email_pricing to service_role;

comment on table public.platform_email_pricing is
  'Brevo cost of one platform email and the default commission. Super Admin keeps the cost current.';

create table public.organization_email_prices (
  organization_id uuid primary key references public.organizations (id),
  commission_percent numeric(6, 2) check (commission_percent between 0 and 1000),
  price_inr_per_email numeric(10, 4) check (price_inr_per_email between 0 and 100),
  set_by uuid not null references public.profiles (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (commission_percent is not null or price_inr_per_email is not null)
);

alter table public.organization_email_prices enable row level security;
revoke all on table public.organization_email_prices from public, anon, authenticated;
grant all on table public.organization_email_prices to service_role;

comment on table public.organization_email_prices is
  'Per-dealership platform email price: a fixed rupee price, or a commission on the platform cost. No row = the platform default.';

-- Price in paise: a fixed price wins, else cost x (1 + commission). At least one paisa.
create or replace function app_private.platform_email_price_paise(target_organization_id uuid)
returns integer
language sql
stable
security definer
set search_path to ''
as $$
  select greatest(1, ceil(
    case
      when org_price.price_inr_per_email is not null then org_price.price_inr_per_email * 100
      else pricing.cost_inr_per_email * 100
        * (1 + coalesce(org_price.commission_percent, pricing.commission_percent) / 100)
    end
  ))::integer
  from public.platform_email_pricing pricing
  left join public.organization_email_prices org_price
    on org_price.organization_id = target_organization_id
  where pricing.id;
$$;

revoke all on function app_private.platform_email_price_paise(uuid) from public;
grant execute on function app_private.platform_email_price_paise(uuid) to service_role;

create or replace function public.set_platform_email_pricing(
  target_cost_inr_per_email numeric,
  target_commission_percent numeric
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null or not app_private.is_platform_admin()
    or not app_private.mfa_policy_satisfied(null)
  then
    raise exception using errcode = '42501', message = 'EMAIL_PRICE_PERMISSION_REQUIRED';
  end if;
  if target_cost_inr_per_email is null or target_cost_inr_per_email not between 0 and 100
    or target_commission_percent is null or target_commission_percent not between 0 and 1000
  then
    raise exception using errcode = '22023', message = 'INVALID_EMAIL_PRICE';
  end if;
  update public.platform_email_pricing
  set cost_inr_per_email = target_cost_inr_per_email,
    commission_percent = target_commission_percent,
    updated_by = actor, updated_at = now()
  where id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (
    null, actor, 'email.platform_price_set', 'platform_email_pricing', 'default',
    jsonb_build_object(
      'cost_inr_per_email', target_cost_inr_per_email,
      'commission_percent', target_commission_percent
    )
  );
  return jsonb_build_object(
    'cost_inr_per_email', target_cost_inr_per_email,
    'commission_percent', target_commission_percent
  );
end;
$$;

revoke all on function public.set_platform_email_pricing(numeric, numeric) from public;
grant execute on function public.set_platform_email_pricing(numeric, numeric) to authenticated, service_role;

-- Both null puts the dealership back on the platform default.
create or replace function public.set_organization_email_price(
  target_organization_id uuid,
  target_commission_percent numeric default null,
  target_price_inr_per_email numeric default null
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  actor uuid := auth.uid();
  price_paise integer;
begin
  if actor is null or not app_private.is_platform_admin()
    or not app_private.mfa_policy_satisfied(null)
  then
    raise exception using errcode = '42501', message = 'EMAIL_PRICE_PERMISSION_REQUIRED';
  end if;
  if not exists (
    select 1 from public.organizations
    where id = target_organization_id and deleted_at is null
  ) then
    raise exception using errcode = 'P0002', message = 'ORGANIZATION_NOT_FOUND';
  end if;
  if (target_commission_percent is not null and target_commission_percent not between 0 and 1000)
    or (target_price_inr_per_email is not null and target_price_inr_per_email not between 0 and 100)
  then
    raise exception using errcode = '22023', message = 'INVALID_EMAIL_PRICE';
  end if;

  if target_commission_percent is null and target_price_inr_per_email is null then
    delete from public.organization_email_prices where organization_id = target_organization_id;
  else
    insert into public.organization_email_prices as p (
      organization_id, commission_percent, price_inr_per_email, set_by
    ) values (
      target_organization_id, target_commission_percent, target_price_inr_per_email, actor
    )
    on conflict (organization_id) do update set
      commission_percent = excluded.commission_percent,
      price_inr_per_email = excluded.price_inr_per_email,
      set_by = excluded.set_by,
      updated_at = now();
  end if;

  price_paise := app_private.platform_email_price_paise(target_organization_id);
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (
    target_organization_id, actor, 'email.price_set', 'organization', target_organization_id::text,
    jsonb_build_object(
      'commission_percent', target_commission_percent,
      'price_inr_per_email', target_price_inr_per_email,
      'price_paise', price_paise
    )
  );
  return jsonb_build_object(
    'organization_id', target_organization_id,
    'commission_percent', target_commission_percent,
    'price_inr_per_email', target_price_inr_per_email,
    'price_paise', price_paise
  );
end;
$$;

revoke all on function public.set_organization_email_price(uuid, numeric, numeric) from public;
grant execute on function public.set_organization_email_price(uuid, numeric, numeric) to authenticated, service_role;

-- Super Admin: the default and every dealership with its own price.
create or replace function public.get_platform_email_pricing()
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $$
begin
  if auth.uid() is null or not app_private.is_platform_admin()
    or not app_private.mfa_policy_satisfied(null)
  then
    raise exception using errcode = '42501', message = 'EMAIL_PRICE_PERMISSION_REQUIRED';
  end if;
  return jsonb_build_object(
    'cost_inr_per_email', (select cost_inr_per_email from public.platform_email_pricing where id),
    'commission_percent', (select commission_percent from public.platform_email_pricing where id),
    'organizations', coalesce((
      select jsonb_agg(jsonb_build_object(
          'organization_id', org_row.id,
          'organization_name', org_row.name,
          'commission_percent', price_row.commission_percent,
          'price_inr_per_email', price_row.price_inr_per_email,
          'price_paise', app_private.platform_email_price_paise(org_row.id)
        ) order by org_row.name, org_row.id)
      from public.organization_email_prices price_row
      join public.organizations org_row on org_row.id = price_row.organization_id
      where org_row.deleted_at is null
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.get_platform_email_pricing() from public;
grant execute on function public.get_platform_email_pricing() to authenticated, service_role;

-- Super Admin: one dealership's email price, for the per-dealership dialog.
create or replace function public.get_organization_email_price(target_organization_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $$
begin
  if auth.uid() is null or not app_private.is_platform_admin()
    or not app_private.mfa_policy_satisfied(null)
  then
    raise exception using errcode = '42501', message = 'EMAIL_PRICE_PERMISSION_REQUIRED';
  end if;
  return jsonb_build_object(
    'organization_id', target_organization_id,
    'commission_percent', (select commission_percent from public.organization_email_prices
      where organization_id = target_organization_id),
    'price_inr_per_email', (select price_inr_per_email from public.organization_email_prices
      where organization_id = target_organization_id),
    'price_paise', app_private.platform_email_price_paise(target_organization_id)
  );
end;
$$;

revoke all on function public.get_organization_email_price(uuid) from public;
grant execute on function public.get_organization_email_price(uuid) to authenticated, service_role;

-- 3. Metering.
create table public.platform_email_usage (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  source text not null check (source in ('SEND_EMAIL', 'BULK')),
  message_ref text not null check (char_length(message_ref) between 1 and 200),
  price_paise integer not null check (price_paise > 0),
  ledger_id uuid,
  created_at timestamptz not null default now(),
  unique (organization_id, source, message_ref)
);
create index platform_email_usage_org_created_idx
  on public.platform_email_usage (organization_id, created_at desc);

alter table public.platform_email_usage enable row level security;
revoke all on table public.platform_email_usage from public, anon, authenticated;
grant all on table public.platform_email_usage to service_role;

create table public.platform_email_meter (
  organization_id uuid primary key references public.organizations (id),
  unbilled_paise integer not null default 0 check (unbilled_paise between 0 and 99),
  updated_at timestamptz not null default now()
);

alter table public.platform_email_meter enable row level security;
revoke all on table public.platform_email_meter from public, anon, authenticated;
grant all on table public.platform_email_meter to service_role;

-- Refuses (INSUFFICIENT_CREDITS) when the wallet cannot pay for target_count emails.
-- Returns the price of one email in paise.
create or replace function public.check_platform_email_credits(
  target_organization_id uuid,
  target_count integer default 1
)
returns integer
language plpgsql
stable
security definer
set search_path to ''
as $$
declare
  price integer;
  available bigint;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if target_organization_id is null or target_count not between 1 and 10000 then
    raise exception using errcode = '22023', message = 'INVALID_EMAIL_CREDIT_CHECK';
  end if;
  price := app_private.platform_email_price_paise(target_organization_id);
  available := coalesce((
      select balance from public.credit_balances
      where organization_id = target_organization_id and ledger_kind = 'AI'
    ), 0) * 100
    - coalesce((
      select unbilled_paise from public.platform_email_meter
      where organization_id = target_organization_id
    ), 0);
  if available < price::bigint * target_count then
    raise exception using errcode = 'P0001', message = 'INSUFFICIENT_CREDITS';
  end if;
  return price;
end;
$$;

revoke all on function public.check_platform_email_credits(uuid, integer) from public;
grant execute on function public.check_platform_email_credits(uuid, integer) to service_role;

-- Records one accepted platform email and writes whole credits to the ledger. A repeat of
-- the same (organization, source, message) charges nothing. Runs after Brevo accepted the
-- email, so it never refuses for lack of credits: the check above runs before the send.
create or replace function public.charge_platform_email(
  target_organization_id uuid,
  target_source text,
  target_message_ref text
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  price integer;
  usage_id uuid;
  meter integer;
  whole integer;
  new_ledger_id uuid;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if target_organization_id is null or target_source not in ('SEND_EMAIL', 'BULK')
    or char_length(btrim(coalesce(target_message_ref, ''))) not between 1 and 200
  then
    raise exception using errcode = '22023', message = 'INVALID_EMAIL_CHARGE';
  end if;

  -- The same lock the AI consumers take, so both spend one wallet in turn.
  perform pg_advisory_xact_lock(hashtextextended(target_organization_id::text || ':AI', 0));
  price := app_private.platform_email_price_paise(target_organization_id);
  insert into public.platform_email_usage (organization_id, source, message_ref, price_paise)
  values (target_organization_id, target_source, btrim(target_message_ref), price)
  on conflict (organization_id, source, message_ref) do nothing
  returning id into usage_id;
  if usage_id is null then
    return jsonb_build_object('replayed', true, 'charged_credits', 0, 'price_paise', price);
  end if;

  insert into public.platform_email_meter as m (organization_id, unbilled_paise)
  values (target_organization_id, 0)
  on conflict (organization_id) do nothing;
  select unbilled_paise + price into meter
  from public.platform_email_meter
  where organization_id = target_organization_id
  for update;
  whole := meter / 100;
  if whole > 0 then
    insert into public.credit_ledger (
      organization_id, ledger_kind, transaction_type, amount, feature, source,
      reference_id, reason
    ) values (
      target_organization_id, 'AI', 'CONSUMPTION', -whole, 'PLATFORM_EMAIL', target_source,
      'email-meter:' || usage_id::text,
      format('Platform email, %s paise each', price)
    ) returning id into new_ledger_id;
    update public.platform_email_usage set ledger_id = new_ledger_id where id = usage_id;
  end if;
  update public.platform_email_meter
  set unbilled_paise = meter - whole * 100, updated_at = now()
  where organization_id = target_organization_id;
  return jsonb_build_object('replayed', false, 'charged_credits', whole, 'price_paise', price);
end;
$$;

revoke all on function public.charge_platform_email(uuid, text, text) from public;
grant execute on function public.charge_platform_email(uuid, text, text) to service_role;

-- 4. A dealership's own view: this month's platform email and whether it sends from its own Brevo.
create or replace function public.get_my_platform_email_usage()
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  month_start timestamptz := date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
begin
  if auth.uid() is null or org is null or not app_private.can_access_organization(org)
    or not app_private.mfa_policy_satisfied(org)
    or not exists (
      select 1 from public.user_role_assignments
      where organization_id = org and user_id = auth.uid() and active
    )
  then
    raise exception using errcode = '42501', message = 'CREDIT_BALANCE_ACCESS_REQUIRED';
  end if;
  return jsonb_build_object(
    'own_brevo_connected', exists (
      select 1 from public.connected_accounts
      where organization_id = org and provider_key = 'brevo' and status = 'CONNECTED'
        and deleted_at is null
    ),
    'price_paise', app_private.platform_email_price_paise(org),
    'emails_this_month', (
      select count(*) from public.platform_email_usage
      where organization_id = org and created_at >= month_start
    ),
    'paise_this_month', coalesce((
      select sum(price_paise) from public.platform_email_usage
      where organization_id = org and created_at >= month_start
    ), 0)
  );
end;
$$;

revoke all on function public.get_my_platform_email_usage() from public;
grant execute on function public.get_my_platform_email_usage() to authenticated, service_role;

-- 5. Which account sent each transactional email, so a retry uses the same one.
alter table public.email_messages
  add column sent_via text check (sent_via in ('DEALER', 'PLATFORM'));
comment on column public.email_messages.sent_via is
  'DEALER: the dealership''s own Brevo (template_id is its Brevo id). PLATFORM: our Brevo, charged (template_id is the CRM template id). Null: before 202612040001, platform.';

-- 6. Approve an email template without a Brevo id (platform email sends its body).
CREATE OR REPLACE FUNCTION public.approve_template(target_template_id uuid, target_provider_template_id text, target_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  current_organization_id uuid;
  template_row public.templates%rowtype;
  normalized_provider_id text := btrim(coalesce(target_provider_template_id, ''));
  normalized_channel text;
  result jsonb;
begin
  current_organization_id := app_private.current_tenant_organization();
  if auth.uid() is null or current_organization_id is null
    or not (
      app_private.has_permission(current_organization_id, 'integration.manage')
      -- Marketing manages its own MARKETING templates.
      or (
        app_private.has_permission(current_organization_id, 'marketing.automation.manage')
        and exists (
          select 1 from public.templates marketing_template
          where marketing_template.id = target_template_id
            and marketing_template.organization_id = current_organization_id
            and marketing_template.category = 'MARKETING'
        )
      )
    ) then
    raise exception using errcode = '42501', message = 'TEMPLATE_MANAGE_PERMISSION_REQUIRED';
  end if;
  if target_template_id is null or target_request_id is null
    or char_length(normalized_provider_id) > 512 then
    raise exception using errcode = '22023', message = 'INVALID_TEMPLATE_APPROVAL_INPUT';
  end if;

  select * into template_row
  from public.templates
  where id = target_template_id
    and organization_id = current_organization_id
    and deleted_at is null;
  if not found then
    raise exception using errcode = 'P0002', message = 'TEMPLATE_NOT_FOUND';
  end if;

  normalized_channel := upper(btrim(coalesce(template_row.channel, '')));

  -- Only an email template may be approved without a provider id: platform email
  -- sends the CRM's own subject and body (202612040001). Every other channel, and an
  -- email sent from the dealership's own Brevo, needs the provider's id.
  if normalized_provider_id = '' and not (
    normalized_channel = 'EMAIL'
    and nullif(btrim(coalesce(template_row.content ->> 'body', '')), '') is not null
  ) then
    raise exception using errcode = '22023', message = 'INVALID_TEMPLATE_APPROVAL_INPUT';
  end if;

  -- send-email casts the provider id back through `z.int().positive()`, so a
  -- non-numeric Brevo id would be stored here and then never match at send time.
  -- Rejecting it now turns a silent dead template into an immediate error.
  if normalized_channel = 'EMAIL' and normalized_provider_id <> ''
    and normalized_provider_id !~ '^[0-9]{1,18}$' then
    raise exception using errcode = '22023', message = 'INVALID_BREVO_TEMPLATE_ID';
  end if;
  -- Meta names approved WhatsApp templates in lowercase snake case. Length is
  -- already bounded above; POSIX regex caps a repetition count at 255, so the
  -- quantifier here stays unbounded rather than restating the 512 limit.
  -- MSG91 template ids are alphanumeric.
  if normalized_channel = 'SMS' and normalized_provider_id !~ '^[A-Za-z0-9_-]+$' then
    raise exception using errcode = '22023', message = 'INVALID_SMS_TEMPLATE_ID';
  end if;
  if normalized_channel in ('WHATSAPP', 'WHATSAPP_BUSINESS')
    and normalized_provider_id !~ '^[a-z0-9_]+$' then
    raise exception using errcode = '22023', message = 'INVALID_WHATSAPP_TEMPLATE_NAME';
  end if;

  -- Approving twice with the same provider id is the natural retry and must not
  -- fail; approving twice with a different id is a conflicting decision.
  if upper(template_row.status) = 'APPROVED' then
    if template_row.provider_template_id is distinct from nullif(normalized_provider_id, '') then
      raise exception using errcode = '22023', message = 'TEMPLATE_ALREADY_APPROVED';
    end if;
    return jsonb_build_object(
      'id', template_row.id, 'status', 'APPROVED',
      'provider_template_id', nullif(normalized_provider_id, ''), 'replayed', true
    );
  end if;
  if upper(template_row.status) not in ('DRAFT', 'REJECTED') then
    raise exception using errcode = '22023', message = 'TEMPLATE_NOT_APPROVABLE';
  end if;

  update public.templates
  set status = 'APPROVED', provider_template_id = nullif(normalized_provider_id, ''),
    updated_at = now()
  where id = template_row.id and organization_id = current_organization_id;

  result := jsonb_build_object(
    'id', template_row.id, 'status', 'APPROVED',
    'provider_template_id', nullif(normalized_provider_id, ''), 'replayed', false
  );
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    current_organization_id, auth.uid(), 'template.approved', 'template',
    template_row.id::text, target_request_id,
    jsonb_build_object('channel', normalized_channel, 'result', result)
  );
  return result;
exception
  when unique_violation then
    raise exception using errcode = '22023', message = 'TEMPLATE_PROVIDER_ID_IN_USE';
end;
$function$;

-- 7. Drip email needs the dealership's own Brevo.
CREATE OR REPLACE FUNCTION public.create_customer_drip_enrollment(target_customer_id uuid, target_lead_id uuid, target_source_campaign_id uuid, target_source_name text, target_steps jsonb, target_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  current_organization_id uuid;
  resolved_branch_id uuid;
  resolved_lead_id uuid;
  normalized_name text := btrim(coalesce(target_source_name, ''));
  normalized_steps jsonb := coalesce(target_steps, '[]'::jsonb);
  step_element jsonb;
  step_index integer := 0;
  running_offset_hours integer := 0;
  enrollment_id uuid := gen_random_uuid();
  enrolled_at timestamptz := now();
  step_template public.templates%rowtype;
  fingerprint jsonb;
  replay_fingerprint jsonb;
  replay_result jsonb;
  result jsonb;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if target_customer_id is null
    or target_request_id is null
    or char_length(normalized_name) not between 2 and 180
    or jsonb_typeof(normalized_steps) <> 'array'
    or jsonb_array_length(normalized_steps) not between 1 and 12
  then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_DRIP_INPUT';
  end if;

  current_organization_id := app_private.current_tenant_organization();
  if current_organization_id is null
    or not app_private.has_permission(current_organization_id, 'customer.drip.manage')
    or not app_private.can_access_customer(current_organization_id, target_customer_id)
  then
    raise exception using errcode = '42501', message = 'CUSTOMER_DRIP_MANAGE_PERMISSION_REQUIRED';
  end if;

  -- Existence only; nothing on the row is needed afterwards, so no local is
  -- bound to it.
  if not exists (
    select 1
    from public.customers customer_source
    where customer_source.id = target_customer_id
      and customer_source.organization_id = current_organization_id
      and customer_source.deleted_at is null
  ) then
    raise exception using errcode = '22023', message = 'CUSTOMER_NOT_FOUND';
  end if;

  -- The branch decides who may later read the sequence, so it is taken from a
  -- lead the actor can actually reach rather than from the request body.
  select lead_row.id, lead_row.branch_id
  into resolved_lead_id, resolved_branch_id
  from public.leads lead_row
  where lead_row.organization_id = current_organization_id
    and lead_row.customer_id = target_customer_id
    and lead_row.deleted_at is null
    and (target_lead_id is null or lead_row.id = target_lead_id)
    and app_private.can_access_record(
      lead_row.organization_id, lead_row.branch_id, lead_row.team_id, lead_row.assigned_user_id
    )
  order by lead_row.updated_at desc, lead_row.id desc
  limit 1;
  if resolved_branch_id is null then
    raise exception using errcode = '42501', message = 'CUSTOMER_DRIP_SCOPE_DENIED';
  end if;

  if target_source_campaign_id is not null and not exists (
    select 1
    from public.marketing_drip_campaigns campaign_row
    where campaign_row.id = target_source_campaign_id
      and campaign_row.organization_id = current_organization_id
      and campaign_row.deleted_at is null
  ) then
    raise exception using errcode = '22023', message = 'CUSTOMER_DRIP_TEMPLATE_NOT_FOUND';
  end if;

  fingerprint := jsonb_build_object(
    'customer_id', target_customer_id,
    'source_campaign_id', target_source_campaign_id,
    'source_name', normalized_name,
    'steps', normalized_steps
  );
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    current_organization_id::text || ':' || auth.uid()::text || ':' || target_request_id::text, 0
  ));
  select audit_row.metadata -> 'fingerprint', audit_row.metadata -> 'result'
    into replay_fingerprint, replay_result
  from public.audit_logs audit_row
  where audit_row.organization_id = current_organization_id
    and audit_row.actor_id = auth.uid()
    and audit_row.action = 'customer_drip.enrolled'
    and audit_row.request_id = target_request_id
  order by audit_row.id desc
  limit 1;
  if replay_result is not null then
    if replay_fingerprint is distinct from fingerprint then
      raise exception using errcode = '22023', message = 'REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT';
    end if;
    return replay_result || jsonb_build_object('replayed', true);
  end if;

  insert into public.customer_drip_enrollments (
    id, organization_id, branch_id, customer_id, lead_id,
    source_campaign_id, source_name, status, enrolled_by
  ) values (
    enrollment_id, current_organization_id, resolved_branch_id, target_customer_id,
    resolved_lead_id, target_source_campaign_id, normalized_name, 'ACTIVE', auth.uid()
  );

  for step_element in select * from jsonb_array_elements(normalized_steps) loop
    step_index := step_index + 1;
    if jsonb_typeof(step_element) <> 'object'
      or coalesce(step_element ->> 'channel', '') not in ('WHATSAPP', 'SMS', 'EMAIL')
      or char_length(btrim(coalesce(step_element ->> 'message_body', ''))) not between 1 and 4000
      or nullif(btrim(coalesce(step_element ->> 'template_id', '')), '') is null
      or jsonb_typeof(coalesce(step_element -> 'template_variables', '{}'::jsonb)) <> 'object'
    then
      raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_DRIP_STEP';
    end if;

    -- A step is scheduled hours to a year out, which is outside WhatsApp's 24h
    -- service window and past any free-form email body this system can send, so
    -- it may only be composed from a template the provider already approved.
    -- Checking at enrolment means the consultant is refused now rather than the
    -- customer silently never receiving the message.
    begin
      select * into step_template
      from public.templates template_row
      where template_row.id = (step_element ->> 'template_id')::uuid
        and template_row.organization_id = current_organization_id
        and template_row.deleted_at is null
        and upper(template_row.status) = 'APPROVED'
        and template_row.provider_template_id is not null;
    exception when others then
      raise exception using errcode = '22023', message = 'CUSTOMER_DRIP_TEMPLATE_NOT_APPROVED';
    end;
    if not found then
      raise exception using errcode = '22023', message = 'CUSTOMER_DRIP_TEMPLATE_NOT_APPROVED';
    end if;
    -- Meta registers a WhatsApp template under either channel name; an email
    -- template can never carry a WhatsApp send and vice versa.
    if not (
      (step_element ->> 'channel' = 'EMAIL' and upper(step_template.channel) = 'EMAIL')
      or (step_element ->> 'channel' = 'SMS' and upper(step_template.channel) = 'SMS')
      or (step_element ->> 'channel' = 'WHATSAPP'
        and upper(step_template.channel) in ('WHATSAPP', 'WHATSAPP_BUSINESS'))
    ) then
      raise exception using errcode = '22023', message = 'CUSTOMER_DRIP_TEMPLATE_CHANNEL_MISMATCH';
    end if;
    -- Drip email goes only from the dealership's own Brevo, never the platform account
    -- (product decision 2026-12-04), so it is refused now rather than failing later.
    if step_element ->> 'channel' = 'EMAIL' and not exists (
      select 1 from public.connected_accounts brevo_row
      where brevo_row.organization_id = current_organization_id
        and brevo_row.provider_key = 'brevo'
        and brevo_row.status = 'CONNECTED'
        and brevo_row.deleted_at is null
    ) then
      raise exception using errcode = '22023', message = 'DRIP_EMAIL_NOT_CONNECTED';
    end if;

    begin
      -- Delays are relative to the previous step, which is how a consultant
      -- reads a sequence; the stored schedule is absolute so a later edit to
      -- one step cannot silently move every step after it.
      running_offset_hours := running_offset_hours
        + greatest(0, least(8760, coalesce((step_element ->> 'delay_hours')::integer, 0)));
    exception when others then
      raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_DRIP_STEP';
    end;

    insert into public.customer_drip_messages (
      organization_id, enrollment_id, step_order, channel, message_body, scheduled_for, status,
      template_id, template_variables
    ) values (
      current_organization_id, enrollment_id, step_index,
      step_element ->> 'channel',
      btrim(step_element ->> 'message_body'),
      enrolled_at + make_interval(hours => running_offset_hours),
      'QUEUED',
      step_template.id,
      coalesce(step_element -> 'template_variables', '{}'::jsonb)
    );
  end loop;

  insert into public.activities (
    organization_id, customer_id, lead_id, activity_type, actor_id, metadata
  ) values (
    current_organization_id, target_customer_id, resolved_lead_id,
    'DRIP_ENROLLED', auth.uid(),
    jsonb_build_object(
      'enrollment_id', enrollment_id, 'source_name', normalized_name, 'steps', step_index
    )
  );

  result := jsonb_build_object(
    'id', enrollment_id, 'status', 'ACTIVE', 'version', 1, 'steps', step_index, 'replayed', false
  );
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    current_organization_id, auth.uid(), 'customer_drip.enrolled', 'customer_drip_enrollment',
    enrollment_id::text, target_request_id,
    jsonb_build_object('fingerprint', fingerprint, 'result', result)
  );
  return result;
end;
$function$;

-- 8. Bulk email resolves the dealership's own Brevo when it has one.
CREATE OR REPLACE FUNCTION public.claim_due_bulk_messages(target_worker_id text, target_batch_size integer DEFAULT 25)
 RETURNS TABLE(id uuid, organization_id uuid, campaign_id uuid, channel text, template_provider_id text, template_variables jsonb, recipient text, connected_account_id uuid, asset_object_file_id uuid, lease_token text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if char_length(btrim(coalesce(target_worker_id, ''))) not between 3 and 160
    or target_batch_size not between 1 and 200
  then
    raise exception using errcode = '22023', message = 'INVALID_BULK_WORKER_CLAIM';
  end if;

  return query
  with candidates as (
    select recipient_row.id
    from public.bulk_campaign_recipients recipient_row
    join public.bulk_campaigns campaign_row on campaign_row.id = recipient_row.campaign_id
    where recipient_row.status = 'QUEUED'
      and recipient_row.next_attempt_at <= now()
      and campaign_row.status in ('QUEUED', 'RUNNING')
      and campaign_row.deleted_at is null
    order by recipient_row.next_attempt_at, recipient_row.id
    for update of recipient_row skip locked
    limit target_batch_size
  ), claimed as (
    update public.bulk_campaign_recipients recipient_row
    set status = 'SENDING', attempts = recipient_row.attempts + 1,
      lease_token = target_worker_id || ':' || gen_random_uuid()::text,
      updated_at = now()
    from candidates where recipient_row.id = candidates.id
    returning recipient_row.*
  )
  select
    claimed.id, claimed.organization_id, claimed.campaign_id, campaign_row.channel,
    template_row.provider_template_id, campaign_row.template_variables, claimed.recipient,
    connection_row.id, asset_row.object_file_id, claimed.lease_token
  from claimed
  join public.bulk_campaigns campaign_row on campaign_row.id = claimed.campaign_id
  left join public.templates template_row
    on template_row.id = campaign_row.template_id
   and template_row.deleted_at is null
   and upper(template_row.status) = 'APPROVED'
  left join public.marketing_assets asset_row
    on asset_row.id = campaign_row.asset_id and asset_row.deleted_at is null
  -- WhatsApp and email resolve the dealership's own connection. Email with none goes on
  -- the platform account and is charged from Credits (202612040001).
  left join lateral (
    select account_row.id
    from public.connected_accounts account_row
    where account_row.organization_id = claimed.organization_id
      and (
        (campaign_row.channel = 'WHATSAPP' and account_row.provider_key = 'whatsapp_cloud')
        or (campaign_row.channel = 'EMAIL' and account_row.provider_key = 'brevo')
      )
      and account_row.status = 'CONNECTED'
      and account_row.deleted_at is null
      and (
        account_row.scope_mode = 'ALL_BRANCHES'
        or exists (
          select 1 from public.integration_branch_mappings mapping_row
          where mapping_row.connected_account_id = account_row.id
            and mapping_row.branch_id = campaign_row.branch_id
        )
      )
    order by account_row.created_at limit 1
  ) connection_row on true;
end;
$function$;

-- 8b. A bulk email campaign may use an email template without a Brevo id.
CREATE OR REPLACE FUNCTION public.create_bulk_campaign(target_name text, target_channel text, target_template_id uuid, target_template_variables jsonb, target_asset_id uuid, target_branch_id uuid, target_audience_filter jsonb, target_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  current_organization_id uuid;
  template_row public.templates%rowtype;
  campaign_id uuid := gen_random_uuid();
  normalized_name text := left(btrim(coalesce(target_name, '')), 180);
  normalized_channel text := upper(btrim(coalesce(target_channel, '')));
  filter_input jsonb := coalesce(target_audience_filter, '{}'::jsonb);
  inserted integer;
  replay_result jsonb;
begin
  current_organization_id := app_private.current_tenant_organization();
  if auth.uid() is null or current_organization_id is null
    or not app_private.has_permission(current_organization_id, 'marketing.automation.manage')
  then
    raise exception using errcode = '42501', message = 'MARKETING_AUTOMATION_PERMISSION_REQUIRED';
  end if;
  if target_request_id is null or char_length(normalized_name) not between 3 and 180
    or normalized_channel not in ('WHATSAPP', 'SMS', 'EMAIL')
    or jsonb_typeof(filter_input) <> 'object'
  then
    raise exception using errcode = '22023', message = 'INVALID_BULK_CAMPAIGN_INPUT';
  end if;
  if target_branch_id is not null
    and not app_private.can_access_branch(current_organization_id, target_branch_id)
  then
    raise exception using errcode = '42501', message = 'BULK_CAMPAIGN_SCOPE_DENIED';
  end if;

  -- Sending the same request twice is a double submission, not a second blast.
  select audit_row.metadata -> 'result' into replay_result
  from public.audit_logs audit_row
  where audit_row.organization_id = current_organization_id
    and audit_row.actor_id = auth.uid()
    and audit_row.action = 'bulk_campaign.created'
    and audit_row.request_id = target_request_id
  order by audit_row.id desc limit 1;
  if replay_result is not null then
    return replay_result || jsonb_build_object('replayed', true);
  end if;

  select * into template_row from public.templates
  where id = target_template_id and organization_id = current_organization_id
    and deleted_at is null and upper(status) = 'APPROVED'
    -- An email template without a Brevo id sends from the platform account
    -- (202612040001); every other channel needs the provider's id.
    and (provider_template_id is not null or upper(channel) = 'EMAIL');
  if not found then
    raise exception using errcode = '22023', message = 'BULK_CAMPAIGN_TEMPLATE_NOT_APPROVED';
  end if;
  if not (
    (normalized_channel = 'EMAIL' and upper(template_row.channel) = 'EMAIL')
    or (normalized_channel = 'SMS' and upper(template_row.channel) = 'SMS')
    or (normalized_channel = 'WHATSAPP'
      and upper(template_row.channel) in ('WHATSAPP', 'WHATSAPP_BUSINESS'))
  ) then
    raise exception using errcode = '22023', message = 'BULK_CAMPAIGN_TEMPLATE_CHANNEL_MISMATCH';
  end if;
  if target_asset_id is not null and not exists (
    select 1 from public.marketing_assets asset_row
    where asset_row.id = target_asset_id
      and asset_row.organization_id = current_organization_id
      and asset_row.deleted_at is null
  ) then
    raise exception using errcode = '22023', message = 'BULK_CAMPAIGN_ASSET_NOT_FOUND';
  end if;

  insert into public.bulk_campaigns (
    id, organization_id, branch_id, name, channel, template_id, template_variables,
    asset_id, audience_filter, status, created_by
  ) values (
    campaign_id, current_organization_id, target_branch_id, normalized_name, normalized_channel,
    template_row.id, coalesce(target_template_variables, '{}'::jsonb), target_asset_id,
    filter_input, 'QUEUED', auth.uid()
  );

  -- One statement for the whole audience. distinct on collapses a customer with
  -- several leads to a single recipient, so nobody is messaged twice.
  insert into public.bulk_campaign_recipients (
    organization_id, campaign_id, customer_id, recipient
  )
  select distinct on (customer_row.id)
    current_organization_id, campaign_id, customer_row.id,
    case when normalized_channel = 'EMAIL'
      then customer_row.primary_email else customer_row.primary_phone end
  from public.customers customer_row
  join public.leads lead_row
    on lead_row.customer_id = customer_row.id
   and lead_row.organization_id = customer_row.organization_id
   and lead_row.deleted_at is null
  where customer_row.organization_id = current_organization_id
    and customer_row.deleted_at is null
    and (target_branch_id is null or lead_row.branch_id = target_branch_id)
    and app_private.can_access_branch(current_organization_id, lead_row.branch_id)
    -- A customer with no address on this channel cannot be a recipient.
    and nullif(btrim(case when normalized_channel = 'EMAIL'
      then customer_row.primary_email else customer_row.primary_phone end), '') is not null
    and (
      not filter_input ? 'lifecycle_status'
      or lead_row.lifecycle_status::text in (
        select jsonb_array_elements_text(filter_input -> 'lifecycle_status')
      )
    )
    and (
      not filter_input ? 'temperature'
      or lead_row.temperature::text in (
        select jsonb_array_elements_text(filter_input -> 'temperature')
      )
    )
    and (
      not filter_input ? 'source'
      or lead_row.source in (select jsonb_array_elements_text(filter_input -> 'source'))
    )
    and (
      not filter_input ? 'created_within_days'
      or lead_row.created_at >= now() - make_interval(
        days => greatest(1, least(3650, (filter_input ->> 'created_within_days')::integer))
      )
    )
  order by customer_row.id, lead_row.updated_at desc, lead_row.id desc;
  get diagnostics inserted = row_count;

  update public.bulk_campaigns set recipient_count = inserted, updated_at = now()
  where id = campaign_id;

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, branch_id, request_id, metadata
  ) values (
    current_organization_id, auth.uid(), 'bulk_campaign.created', 'bulk_campaign',
    campaign_id::text, target_branch_id, target_request_id,
    jsonb_build_object(
      'result', jsonb_build_object(
        'id', campaign_id, 'recipient_count', inserted, 'status', 'QUEUED'
      ),
      'audience_filter', filter_input
    )
  );
  return jsonb_build_object(
    'id', campaign_id, 'recipient_count', inserted, 'status', 'QUEUED', 'replayed', false
  );
end;
$function$;

-- 8c. Template options flag email templates that only send from the platform account.
CREATE OR REPLACE FUNCTION public.get_customer_drip_template_options()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  current_organization_id uuid;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  current_organization_id := app_private.current_tenant_organization();
  if current_organization_id is null
    or not app_private.has_permission(current_organization_id, 'customer.drip.manage')
  then
    raise exception using errcode = '42501', message = 'CUSTOMER_DRIP_MANAGE_PERMISSION_REQUIRED';
  end if;
  return coalesce((
    select jsonb_agg(
      jsonb_build_object(
        'id', template_row.id,
        'name', template_row.name,
        -- Normalised to the step's own vocabulary so the client never has to
        -- know that Meta templates are stored under two channel names.
        'channel', case
          when upper(template_row.channel) in ('WHATSAPP', 'WHATSAPP_BUSINESS') then 'WHATSAPP'
          else upper(template_row.channel) end,
        'body', template_row.content ->> 'body',
        -- An email template without a Brevo id sends only from the platform account:
        -- bulk may use it, drip may not (202612040001).
        'platform_only', template_row.provider_template_id is null
      ) order by template_row.name
    )
    from public.templates template_row
    where template_row.organization_id = current_organization_id
      and template_row.deleted_at is null
      and upper(template_row.status) = 'APPROVED'
      and (template_row.provider_template_id is not null
        or upper(template_row.channel) = 'EMAIL')
      and upper(template_row.channel) in ('EMAIL', 'SMS', 'WHATSAPP', 'WHATSAPP_BUSINESS')
  ), '[]'::jsonb);
end;
$function$;

-- 9. Email templates carry a subject for platform email.
drop function public.create_draft_template(text, text, text, uuid);
CREATE OR REPLACE FUNCTION public.create_draft_template(target_name text, target_channel text, target_body text, target_request_id uuid, target_subject text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  current_organization_id uuid;
  normalized_name text := left(trim(coalesce(target_name, '')), 120);
  normalized_channel text := upper(trim(coalesce(target_channel, '')));
  normalized_body text := left(trim(coalesce(target_body, '')), 5000);
  normalized_subject text := nullif(left(trim(coalesce(target_subject, '')), 200), '');
  template_id uuid := gen_random_uuid();
  result jsonb;
begin
  current_organization_id := app_private.current_tenant_organization();
  if auth.uid() is null or current_organization_id is null
    or not app_private.has_permission(current_organization_id, 'integration.manage') then
    raise exception using errcode = '42501', message = 'TEMPLATE_MANAGE_PERMISSION_REQUIRED';
  end if;
  if target_request_id is null or char_length(normalized_name) not between 2 and 120
    or normalized_channel not in ('EMAIL', 'SMS', 'WHATSAPP', 'WHATSAPP_BUSINESS')
    or char_length(normalized_body) not between 1 and 5000 then
    raise exception using errcode = '22023', message = 'INVALID_TEMPLATE_INPUT';
  end if;
  insert into public.templates (id, organization_id, channel, name, content, status, created_by)
    values (template_id, current_organization_id, normalized_channel, normalized_name,
      jsonb_build_object('body', normalized_body, 'format', 'TEXT')
        || case when normalized_channel = 'EMAIL' and normalized_subject is not null
             then jsonb_build_object('subject', normalized_subject) else '{}'::jsonb end,
      'DRAFT', auth.uid());
  result := jsonb_build_object('id', template_id, 'status', 'DRAFT');
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, request_id, metadata)
    values (current_organization_id, auth.uid(), 'template.draft_created', 'template', template_id::text,
      target_request_id, jsonb_build_object('channel', normalized_channel, 'result', result));
  return result;
end;
$function$;

revoke all on function public.create_draft_template(text, text, text, uuid, text) from public;
grant execute on function public.create_draft_template(text, text, text, uuid, text) to authenticated, service_role;

-- 10. Tenant purge knows the new tables (they point only at organizations and profiles).
insert into app_private.retention_table_allowlist (table_name, disposition, delete_order)
values
  ('organization_email_prices', 'DELETE', 18),
  ('platform_email_usage', 'DELETE', 19),
  ('platform_email_meter', 'DELETE', 21);
