-- Messenger and Instagram delivery and read receipts. Messenger reports "delivered" with
-- the message ids and a watermark, and "read" with a watermark: every message the Page sent
-- before it is read. Instagram reports "seen" for one message id. A receipt moves the
-- Page's own messages in that thread forward (SENT -> DELIVERED -> READ) and never back.
-- Service role only, called by crm-worker for META_MESSENGER_STATUS / META_INSTAGRAM_STATUS.
create or replace function public.apply_meta_message_status(
  target_organization_id uuid,
  target_connection_id uuid,
  target_channel text,
  target_sender_id text,
  target_status text,
  target_provider_message_ids text[],
  target_watermark timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  thread_row public.conversations%rowtype;
  watermark_mid_at timestamptz;
  updated_count integer := 0;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if target_channel not in ('FACEBOOK_MESSENGER', 'INSTAGRAM_MESSAGING')
    or target_status not in ('DELIVERED', 'READ')
    or coalesce(target_sender_id, '') !~ '^[0-9]{3,40}$'
  then
    raise exception using errcode = '22023', message = 'INVALID_META_MESSAGE_STATUS';
  end if;

  select * into thread_row
  from public.conversations
  where organization_id = target_organization_id
    and connection_id = target_connection_id
    and channel = target_channel
    and external_thread_id =
      case target_channel when 'FACEBOOK_MESSENGER' then 'fb:' else 'ig:' end || target_sender_id;
  if not found then
    return jsonb_build_object('updated', 0, 'thread_found', false);
  end if;

  -- Instagram "seen" names one message: everything the Page sent up to it is seen.
  if target_watermark is null and coalesce(cardinality(target_provider_message_ids), 0) > 0 then
    select max(message_row.sent_at) into watermark_mid_at
    from public.conversation_messages message_row
    where message_row.conversation_id = thread_row.id
      and message_row.provider_message_id = any(target_provider_message_ids);
  end if;

  update public.conversation_messages message_row
  set delivery_status = target_status,
      provider_status_at = greatest(coalesce(message_row.provider_status_at, now()), now())
  where message_row.conversation_id = thread_row.id
    and message_row.direction = 'OUTBOUND'
    and message_row.provider_message_id is not null
    and (
      (target_status = 'DELIVERED' and message_row.delivery_status = 'SENT')
      or (target_status = 'READ' and message_row.delivery_status in ('SENT', 'DELIVERED'))
    )
    and (
      message_row.provider_message_id = any(coalesce(target_provider_message_ids, '{}'::text[]))
      or message_row.sent_at <= coalesce(target_watermark, watermark_mid_at)
    );
  get diagnostics updated_count = row_count;

  return jsonb_build_object('updated', updated_count, 'thread_found', true);
end;
$function$;

revoke all on function public.apply_meta_message_status(uuid, uuid, text, text, text, text[], timestamptz) from public, anon, authenticated;
grant execute on function public.apply_meta_message_status(uuid, uuid, text, text, text, text[], timestamptz) to service_role;
