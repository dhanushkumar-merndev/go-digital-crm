-- Calling spend for the dealership's executives (product decision 2026-11-28): Business
-- Owner, GM Sales and Sales Manager see what calling costs the dealership and where it went,
-- read only. Client Admin and System Administrator see it too. The figures come from the
-- built-in voice server's own ledger (`voice.billing_ledger`, `voice.calls`), which lives in
-- this database; `voice.tenants.id` is the organization id.
--
-- What the dealership is charged, GST included. The voice server's real provider cost stays
-- with the Super Admin, and no lead name or phone number is returned: the wallet is one per
-- dealership, so the figures are dealership-wide rather than per branch.

create or replace function public.get_calling_spend(target_months integer default 6)
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $$
declare
  access jsonb;
  org uuid;
  month_start timestamptz;
  next_month timestamptz;
  trend_start timestamptz;
  tenant_row record;
begin
  if target_months is null or target_months < 1 or target_months > 12 then
    raise exception using errcode = '22023', message = 'INVALID_CALLING_SPEND_PERIOD';
  end if;
  access := public.get_access_context();
  org := app_private.current_tenant_organization();
  if org is null
    or access ->> 'destination' is distinct from 'CRM'
    or (access ->> 'organization_id')::uuid is distinct from org
    or access ->> 'role_key' not in (
      'business-owner', 'gm-sales', 'showroom-manager', 'client-admin', 'system-administrator'
    )
  then
    raise exception using errcode = '42501', message = 'CALLING_SPEND_PERMISSION_REQUIRED';
  end if;

  -- Months in India time, like the voice server's statements.
  month_start := date_trunc('month', timezone('Asia/Kolkata', now())) at time zone 'Asia/Kolkata';
  next_month := (date_trunc('month', timezone('Asia/Kolkata', now())) + interval '1 month')
    at time zone 'Asia/Kolkata';
  trend_start := (date_trunc('month', timezone('Asia/Kolkata', now()))
    - make_interval(months => target_months - 1)) at time zone 'Asia/Kolkata';

  select t.billing_mode, t.balance_paise, t.credit_limit_paise, t.low_balance_paise
  into tenant_row
  from voice.tenants t
  where t.id = org;
  if not found then
    return jsonb_build_object('enabled', false);
  end if;

  return (
    with month_calls as materialized (
      select c.id, c.charge_paise, c.charge_breakdown, c.business_number, c.agent_id,
        c.handled_by
      from voice.billing_ledger b
      join voice.calls c on c.id = b.call_id
      where b.tenant_id = org and b.kind = 'call'
        and b.created_at >= month_start and b.created_at < next_month
    ), month_lines as materialized (
      -- One row per handled stretch of a call, with its share of GST.
      select
        line ->> 'kind' as kind,
        coalesce((line ->> 'billed_secs')::bigint, 0) as billed_secs,
        round(coalesce((line ->> 'amount_paise')::numeric, 0)
          * (1 + coalesce((mc.charge_breakdown ->> 'gst_percent')::numeric, 0) / 100))::bigint
          as amount_paise
      from month_calls mc,
        jsonb_array_elements(coalesce(mc.charge_breakdown -> 'lines', '[]'::jsonb)) line
    ), month_ledger as materialized (
      select
        coalesce(sum(-b.amount_paise) filter (where b.kind in ('call', 'number_rental')), 0)::bigint
          as spent,
        coalesce(sum(-b.amount_paise) filter (where b.kind = 'call'), 0)::bigint as calls_spent,
        coalesce(sum(-b.amount_paise) filter (where b.kind = 'number_rental'), 0)::bigint as rental,
        count(*) filter (where b.kind = 'number_rental') as numbers,
        coalesce(sum(b.amount_paise) filter (where b.kind in ('topup', 'adjustment')), 0)::bigint
          as credited
      from voice.billing_ledger b
      where b.tenant_id = org and b.created_at >= month_start and b.created_at < next_month
    ), by_type as (
      select kind,
        count(*) as stretches,
        sum(billed_secs) as billed_secs,
        sum(amount_paise) as amount_paise
      from month_lines
      group by kind
    ), by_number as (
      select mc.business_number,
        count(*) as calls,
        coalesce(sum(mc.charge_paise), 0)::bigint as amount_paise
      from month_calls mc
      group by mc.business_number
    ), by_agent as (
      select mc.agent_id,
        count(*) as calls,
        coalesce(sum(mc.charge_paise), 0)::bigint as amount_paise
      from month_calls mc
      where mc.agent_id is not null
      group by mc.agent_id
    ), trend as (
      select date_trunc('month', timezone('Asia/Kolkata', b.created_at)) as month,
        coalesce(sum(-b.amount_paise) filter (where b.kind = 'call'), 0)::bigint as calls_spent,
        coalesce(sum(-b.amount_paise) filter (where b.kind = 'number_rental'), 0)::bigint as rental
      from voice.billing_ledger b
      where b.tenant_id = org and b.created_at >= trend_start and b.created_at < next_month
      group by 1
    )
    select jsonb_build_object(
      'enabled', true,
      'month', to_char(timezone('Asia/Kolkata', now()), 'YYYY-MM'),
      'account', jsonb_build_object(
        'mode', tenant_row.billing_mode,
        'balance', round(tenant_row.balance_paise / 100.0, 2),
        'credit_limit', round(tenant_row.credit_limit_paise / 100.0, 2),
        'low', tenant_row.balance_paise <= tenant_row.low_balance_paise
      ),
      'this_month', (select jsonb_build_object(
        'total', round(ml.spent / 100.0, 2),
        'calls', round(ml.calls_spent / 100.0, 2),
        'charged_calls', (select count(*) from month_calls where charge_paise > 0),
        'billed_minutes', round(coalesce((select sum(billed_secs) from month_lines), 0) / 60.0, 1),
        'number_rental', round(ml.rental / 100.0, 2),
        'numbers', ml.numbers,
        'gst', round(coalesce((select sum((charge_breakdown ->> 'gst_paise')::bigint) from month_calls), 0) / 100.0, 2),
        'credited', round(ml.credited / 100.0, 2)
      ) from month_ledger ml),
      'by_type', coalesce((select jsonb_agg(jsonb_build_object(
          'kind', bt.kind,
          'label', case bt.kind
            when 'ai' then 'AI agent calls'
            when 'staff' then 'Web calling (staff)'
            when 'ivr' then 'IVR menu and queue'
            else 'Other' end,
          'billed_minutes', round(bt.billed_secs / 60.0, 1),
          'amount', round(bt.amount_paise / 100.0, 2)
        ) order by bt.amount_paise desc) from by_type bt), '[]'::jsonb),
      'by_number', coalesce((select jsonb_agg(jsonb_build_object(
          'number', bn.business_number,
          'label', (select pn.label from voice.phone_numbers pn
            where pn.tenant_id = org and pn.number = bn.business_number limit 1),
          'calls', bn.calls,
          'amount', round(bn.amount_paise / 100.0, 2)
        ) order by bn.amount_paise desc) from by_number bn), '[]'::jsonb),
      'by_agent', coalesce((select jsonb_agg(jsonb_build_object(
          'agent', coalesce(a.name, 'Removed agent'),
          'calls', ba.calls,
          'amount', round(ba.amount_paise / 100.0, 2)
        ) order by ba.amount_paise desc)
        from by_agent ba left join voice.agents a on a.id = ba.agent_id and a.tenant_id = org),
        '[]'::jsonb),
      'trend', (select jsonb_agg(jsonb_build_object(
          'month', to_char(m.month, 'YYYY-MM'),
          'calls', round(coalesce(t.calls_spent, 0) / 100.0, 2),
          'number_rental', round(coalesce(t.rental, 0) / 100.0, 2)
        ) order by m.month)
        from generate_series(
          date_trunc('month', timezone('Asia/Kolkata', now())) - make_interval(months => target_months - 1),
          date_trunc('month', timezone('Asia/Kolkata', now())),
          interval '1 month') m(month)
        left join trend t on t.month = m.month)
    )
  );
end;
$$;

revoke all on function public.get_calling_spend(integer) from public;
grant execute on function public.get_calling_spend(integer) to authenticated;
grant execute on function public.get_calling_spend(integer) to service_role;
