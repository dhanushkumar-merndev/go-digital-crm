-- Facebook Messenger and Instagram Direct messages in the Inbox (owner 2026-12-10).
-- A dealership's Facebook Page connection (its own Meta app) now also carries Messenger, and
-- the Page's linked Instagram professional account. The webhook stores each message as a
-- provider event; the worker calls ingest_meta_inbound_message. Replies go through
-- send-message inside Meta's 24-hour window. A Messenger or Instagram thread has no phone
-- number, so staff link it to a lead of the same branch from the Inbox; that also links
-- the customer. Patched functions are rewritten from their live definitions.

create or replace function public.ingest_meta_inbound_message(
  target_organization_id uuid,
  target_connection_id uuid,
  target_branch_id uuid,
  target_channel text,
  target_account_id text,
  target_sender_id text,
  target_sender_name text,
  target_provider_message_id text,
  target_sent_at timestamptz,
  target_message_type text,
  target_body text,
  target_provider_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  resource_type text;
  thread_id text;
  target_conversation_id uuid;
  target_message_id uuid;
  inserted_message boolean := false;
  sender_name text := nullif(left(btrim(coalesce(target_sender_name, '')), 200), '');
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if target_channel not in ('FACEBOOK_MESSENGER', 'INSTAGRAM_MESSAGING')
    or target_organization_id is null or target_connection_id is null or target_branch_id is null
    or coalesce(target_account_id, '') !~ '^[0-9]{3,40}$'
    or coalesce(target_sender_id, '') !~ '^[0-9]{3,40}$'
    or nullif(btrim(target_provider_message_id), '') is null
    or char_length(target_provider_message_id) > 512
    or nullif(btrim(target_message_type), '') is null
    or char_length(target_message_type) > 64
    or char_length(coalesce(target_body, '')) > 65535
    or target_sent_at is null
    or target_sent_at < timestamptz '2000-01-01 00:00:00+00'
    or target_sent_at > now() + interval '10 minutes'
    or target_provider_payload is null
    or jsonb_typeof(target_provider_payload) <> 'object'
    or pg_column_size(target_provider_payload) > 262144
  then
    raise exception using errcode = '22023', message = 'INVALID_META_INBOUND_MESSAGE';
  end if;
  resource_type := case target_channel when 'FACEBOOK_MESSENGER' then 'META_PAGE' else 'INSTAGRAM_ACCOUNT' end;
  if not exists (
    select 1 from public.connected_accounts connection_row
    where connection_row.id = target_connection_id
      and connection_row.organization_id = target_organization_id
      and connection_row.provider_key = 'meta'
      and connection_row.status = 'CONNECTED'
      and connection_row.deleted_at is null
  ) then
    raise exception using errcode = '23503', message = 'ACTIVE_META_CONNECTION_NOT_FOUND';
  end if;
  if not exists (
    select 1
    from public.integration_branch_mappings mapping_row
    join public.branches branch_row
      on branch_row.organization_id = mapping_row.organization_id
     and branch_row.id = mapping_row.branch_id
    where mapping_row.organization_id = target_organization_id
      and mapping_row.connected_account_id = target_connection_id
      and mapping_row.branch_id = target_branch_id
      and mapping_row.external_resource_type = resource_type
      and mapping_row.external_resource_id = target_account_id
      and mapping_row.deleted_at is null
      and branch_row.active
      and branch_row.deleted_at is null
  ) then
    raise exception using errcode = '42501', message = 'META_ACCOUNT_NOT_MAPPED';
  end if;

  -- Page-scoped and Instagram-scoped ids are separate namespaces on one connection.
  thread_id := case target_channel when 'FACEBOOK_MESSENGER' then 'fb:' else 'ig:' end || target_sender_id;
  insert into public.conversations as existing_conversation (
    organization_id, branch_id, channel, connection_id, external_thread_id,
    external_contact, normalized_contact, last_message_at,
    service_window_expires_at, status
  ) values (
    target_organization_id, target_branch_id, target_channel,
    target_connection_id, thread_id,
    coalesce(sender_name, case target_channel when 'FACEBOOK_MESSENGER'
      then 'Facebook user' else 'Instagram user' end),
    null, target_sent_at, target_sent_at + interval '24 hours', 'OPEN'
  )
  on conflict (organization_id, connection_id, external_thread_id)
  do update set
    external_contact = coalesce(sender_name, existing_conversation.external_contact),
    last_message_at = greatest(
      coalesce(existing_conversation.last_message_at, excluded.last_message_at),
      excluded.last_message_at
    ),
    service_window_expires_at = greatest(
      coalesce(existing_conversation.service_window_expires_at, excluded.service_window_expires_at),
      excluded.service_window_expires_at
    ),
    status = case
      when excluded.last_message_at >= coalesce(existing_conversation.last_message_at, timestamptz '-infinity')
        then 'OPEN'
      else existing_conversation.status
    end
  returning id into target_conversation_id;

  insert into public.conversation_messages (
    organization_id, conversation_id, provider_message_id, direction, body,
    delivery_status, sent_at, metadata
  ) values (
    target_organization_id, target_conversation_id,
    btrim(target_provider_message_id), 'INBOUND', target_body, 'RECEIVED',
    target_sent_at,
    jsonb_strip_nulls(jsonb_build_object(
      'message_type', btrim(target_message_type),
      'sender_name', sender_name,
      'provider_payload', target_provider_payload
    ))
  )
  on conflict (organization_id, conversation_id, provider_message_id)
    where provider_message_id is not null
  do nothing
  returning id into target_message_id;

  if target_message_id is not null then
    inserted_message := true;
  else
    select message_row.id into target_message_id
    from public.conversation_messages message_row
    where message_row.organization_id = target_organization_id
      and message_row.conversation_id = target_conversation_id
      and message_row.provider_message_id = btrim(target_provider_message_id)
      and message_row.direction = 'INBOUND';
  end if;

  return jsonb_build_object(
    'conversation_id', target_conversation_id,
    'message_id', target_message_id,
    'duplicate', not inserted_message
  );
end;
$function$;

revoke all on function public.ingest_meta_inbound_message(uuid, uuid, uuid, text, text, text, text, text, timestamptz, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.ingest_meta_inbound_message(uuid, uuid, uuid, text, text, text, text, text, timestamptz, text, text, jsonb) to service_role;

do $patch$
declare
  body text;
  patched text;
  social constant text := 'c.channel in (''FACEBOOK_MESSENGER'',''INSTAGRAM_MESSAGING'')';
begin
  -- Inbox list: a Messenger or Instagram thread has a name, not a phone; and the reply
  -- window travels with the row so the composer can say when it closes.
  body := pg_get_functiondef('public.get_context_inbox_page'::regproc);
  if position('reply_window_expires_at' in body) = 0 then
    if position('coalesce(cu.primary_phone,l.phone,c.external_contact) phone' in body) = 0
       or position('''last_message_direction'',latest.direction)' in body) = 0 then
      raise exception 'get_context_inbox_page anchor not found';
    end if;
    patched := replace(body, 'coalesce(cu.primary_phone,l.phone,c.external_contact) phone',
      'coalesce(cu.primary_phone,l.phone,case when ' || social || ' then null else c.external_contact end) phone');
    patched := replace(patched, '''last_message_direction'',latest.direction)',
      '''last_message_direction'',latest.direction,''reply_window_expires_at'',(select cv.service_window_expires_at from public.conversations cv where cv.organization_id=org and cv.id=p.id))');
    execute patched;
  end if;

  -- Lead options: any lead of the thread's branch the caller can work, searchable by
  -- name or phone, because the thread itself carries no phone number to match.
  body := pg_get_functiondef('public.get_inbox_lead_options'::regproc);
  if position('FACEBOOK_MESSENGER' in body) = 0 then
    if position('and ((c.customer_id is not null and l.customer_id=c.customer_id) or l.id=c.lead_id)' in body) = 0
       or position('concat_ws('' '',l.id::text,l.interested_model,l.source::text,l.customer_name)' in body) = 0 then
      raise exception 'get_inbox_lead_options anchor not found';
    end if;
    patched := replace(body, 'and ((c.customer_id is not null and l.customer_id=c.customer_id) or l.id=c.lead_id)',
      'and ((c.customer_id is not null and l.customer_id=c.customer_id) or l.id=c.lead_id or (' || social || ' and l.branch_id=c.branch_id))');
    patched := replace(patched, 'concat_ws('' '',l.id::text,l.interested_model,l.source::text,l.customer_name)',
      'concat_ws('' '',l.id::text,l.interested_model,l.source::text,l.customer_name,l.phone)');
    execute patched;
  end if;

  -- Linking: the same rule, and the thread takes the lead's customer, so it shows in
  -- Customer 360 and later enquiries of that customer.
  body := pg_get_functiondef('public.set_inbox_working_lead'::regproc);
  if position('FACEBOOK_MESSENGER' in body) = 0 then
    if position('or ((c.customer_id is not null and l.customer_id=c.customer_id) or l.id=c.lead_id) is not true' in body) = 0
       or position('update public.conversations set lead_id=l.id where id=c.id;' in body) = 0 then
      raise exception 'set_inbox_working_lead anchor not found';
    end if;
    patched := replace(body, 'or ((c.customer_id is not null and l.customer_id=c.customer_id) or l.id=c.lead_id) is not true',
      'or ((c.customer_id is not null and l.customer_id=c.customer_id) or l.id=c.lead_id or (' || social || ' and l.branch_id=c.branch_id)) is not true');
    patched := replace(patched, 'update public.conversations set lead_id=l.id where id=c.id;',
      'update public.conversations set lead_id=l.id, customer_id=case when channel in (''FACEBOOK_MESSENGER'',''INSTAGRAM_MESSAGING'') then coalesce(l.customer_id,customer_id) else customer_id end where id=c.id;');
    execute patched;
  end if;
end
$patch$;
