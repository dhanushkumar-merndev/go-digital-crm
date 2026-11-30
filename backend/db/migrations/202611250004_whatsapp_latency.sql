-- WhatsApp delays, measured from data the CRM already stores (owner request 2026-11-25).
--
-- get_whatsapp_latency returns, for the caller's dealership over the last N days:
--   official_inbound   customer sends -> our webhook receives it (Meta's leg), and
--                      webhook receives -> message saved in the conversation (ours)
--   official_delivery  we send -> Meta reports it delivered to the customer's phone
--   personal_inbound   customer sends -> saved, for linked personal numbers
-- Meta and WhatsApp timestamps have one-second precision, so their legs are rounded to the
-- second. Values over an hour (replays, history backfills) and clock skew below -1 minute
-- are left out and counted as excluded.
--
-- Returns only counts and timings, no message content. Same access as System Health
-- (integration.view).

create index if not exists conversation_messages_outbound_provider_id_idx
  on public.conversation_messages (organization_id, provider_message_id)
  where provider_message_id is not null and direction = 'OUTBOUND';

create function app_private.latency_summary(values_ms double precision[])
returns jsonb
language sql immutable set search_path to ''
as $$
  with kept as (
    select greatest(value, 0) as value from unnest(values_ms) value
    where value between -60000 and 3600000
  )
  select jsonb_build_object(
    'count', (select count(*) from kept),
    'excluded', coalesce(array_length(values_ms, 1), 0) - (select count(*) from kept),
    'p50_ms', (select round(percentile_cont(0.5) within group (order by value)) from kept),
    'p95_ms', (select round(percentile_cont(0.95) within group (order by value)) from kept),
    'max_ms', (select round(max(value)) from kept)
  );
$$;

revoke all on function app_private.latency_summary(double precision[])
  from public, anon, authenticated;

create function public.get_whatsapp_latency(target_days integer default 7)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  days integer := least(greatest(coalesce(target_days, 7), 1), 90);
  since timestamptz;
  meta_ms double precision[];
  save_ms double precision[];
  delivered_ms double precision[];
  personal_ms double precision[];
begin
  if auth.uid() is null or org is null
    or not app_private.has_permission(org, 'integration.view') then
    raise exception using errcode = '42501', message = 'WHATSAPP_LATENCY_ACCESS_REQUIRED';
  end if;
  since := now() - make_interval(days => days);

  select
    coalesce(array_agg(extract(epoch from event_row.received_at
      - to_timestamp((event_row.payload #>> '{provider_payload,timestamp}')::bigint)) * 1000), '{}'),
    coalesce(array_agg(extract(epoch from event_row.processed_at - event_row.received_at) * 1000)
      filter (where event_row.processed_at is not null), '{}')
  into meta_ms, save_ms
  from public.provider_events event_row
  where event_row.organization_id = org
    and event_row.received_at >= since
    and event_row.event_type = 'WHATSAPP_INBOUND_MESSAGE'
    and event_row.status = 'PROCESSED'
    and event_row.payload #>> '{provider_payload,timestamp}' ~ '^[0-9]{9,11}$';

  select coalesce(array_agg(extract(epoch from
      to_timestamp((event_row.payload #>> '{provider_payload,timestamp}')::bigint)
      - message_row.sent_at) * 1000), '{}')
  into delivered_ms
  from public.provider_events event_row
  join public.conversation_messages message_row
    on message_row.organization_id = event_row.organization_id
   and message_row.provider_message_id = event_row.payload #>> '{provider_payload,id}'
   and message_row.direction = 'OUTBOUND'
  where event_row.organization_id = org
    and event_row.received_at >= since
    and event_row.event_type = 'WHATSAPP_MESSAGE_STATUS'
    and event_row.payload #>> '{provider_payload,status}' = 'delivered'
    and event_row.payload #>> '{provider_payload,timestamp}' ~ '^[0-9]{9,11}$'
    and message_row.sent_at is not null;

  select coalesce(array_agg(extract(epoch from message_row.created_at - message_row.sent_at) * 1000), '{}')
  into personal_ms
  from public.personal_whatsapp_messages message_row
  where message_row.organization_id = org
    and message_row.created_at >= since
    and message_row.direction = 'INBOUND'
    and not message_row.is_history
    and message_row.deleted_at is null
    and message_row.sent_at is not null;

  return jsonb_build_object(
    'days', days,
    'generated_at', now(),
    'official_inbound_provider', app_private.latency_summary(meta_ms),
    'official_inbound_saving', app_private.latency_summary(save_ms),
    'official_delivery', app_private.latency_summary(delivered_ms),
    'personal_inbound', app_private.latency_summary(personal_ms)
  );
end;
$$;

revoke all on function public.get_whatsapp_latency(integer) from public, anon;
grant execute on function public.get_whatsapp_latency(integer) to authenticated, service_role;
