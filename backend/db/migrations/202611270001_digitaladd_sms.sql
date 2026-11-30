-- DigitalAdd SMS (sms.thedigitaladd.in) as a second tenant SMS provider beside MSG91.
--
-- Before: SMS was MSG91 only. drip_channel_connected and the drip and review claims looked
-- for provider_key 'msg91' by name, so any other SMS connection would never send.
--
-- Now:
--   * save_digitaladd_integration_connection stores the connection the
--     integration-connect-digitaladd function has already proven with a balance call. The
--     API key and client ID stay in integration_credentials (encrypted by the function);
--     connection_config carries only the sender ID, the DLT entity ID and whether the panel
--     was reached over HTTPS.
--   * SMS routing accepts either provider. The worker reads the provider key of the chosen
--     connection and sends through the matching adapter.

create or replace function app_private.drip_channel_connected(target_organization_id uuid, target_branch_id uuid, target_channel text) returns boolean
    language sql stable security definer
    set search_path to ''
    as $$
  select case
    when target_channel = 'EMAIL' then true
    else exists (
      select 1
      from public.connected_accounts account_row
      where account_row.organization_id = target_organization_id
        and (
          (target_channel = 'WHATSAPP' and account_row.provider_key = 'whatsapp_cloud')
          or (target_channel = 'SMS' and account_row.provider_key in ('msg91', 'digitaladd'))
        )
        and account_row.status = 'CONNECTED'
        and account_row.deleted_at is null
        and (
          target_branch_id is null
          or account_row.scope_mode = 'ALL_BRANCHES'
          or exists (
            select 1 from public.integration_branch_mappings mapping_row
            where mapping_row.connected_account_id = account_row.id
              and mapping_row.branch_id = target_branch_id
              and mapping_row.deleted_at is null
          )
        )
    )
  end;
$$;

do $patch$
declare
  target regprocedure;
  definition text;
  old_sms constant text := $old$(claimed.channel = 'SMS' and account_row.provider_key = 'msg91')$old$;
  new_sms constant text := $new$(claimed.channel = 'SMS' and account_row.provider_key in ('msg91', 'digitaladd'))$new$;
begin
  foreach target in array array[
    'public.claim_due_drip_messages(text, integer)'::regprocedure,
    'public.claim_due_review_requests(text, integer)'::regprocedure
  ] loop
    definition := pg_get_functiondef(target);
    if (length(definition) - length(replace(definition, old_sms, ''))) / length(old_sms) <> 1 then
      raise exception '%: SMS provider anchor not found exactly once', target;
    end if;
    execute replace(definition, old_sms, new_sms);
  end loop;
end;
$patch$;

create function public.save_digitaladd_integration_connection(
  target_organization_id uuid, target_actor_id uuid, target_connection_id uuid,
  target_display_name text, target_scope_mode text, target_branch_ids uuid[],
  target_encrypted_payload bytea, target_tested_at timestamp with time zone,
  target_sender_id text, target_entity_id text, target_secure_transport boolean,
  target_request_id uuid
) returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $_$
declare
  connection_id uuid := coalesce(target_connection_id, gen_random_uuid());
  config jsonb;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  if not exists (select 1 from public.profiles where id = target_actor_id
    and organization_id = target_organization_id and active and deleted_at is null) then
    raise exception using errcode = '42501', message = 'INTEGRATION_ACTOR_DENIED';
  end if;
  if target_request_id is null or target_encrypted_payload is null or target_tested_at is null
    or char_length(btrim(coalesce(target_display_name, ''))) not between 2 and 120
    or target_scope_mode is null or target_scope_mode not in ('ONE_BRANCH','SELECTED_BRANCHES','ALL_BRANCHES')
    or coalesce(target_sender_id, '') !~ '^[A-Z]{6}$'
    or coalesce(target_entity_id, '') !~ '^[0-9]{10,25}$'
    or target_secure_transport is null
    or target_branch_ids is null
    or (target_scope_mode = 'ONE_BRANCH' and cardinality(target_branch_ids) <> 1)
    or (target_scope_mode = 'SELECTED_BRANCHES' and cardinality(target_branch_ids) not between 1 and 100)
    or (target_scope_mode = 'ALL_BRANCHES' and cardinality(target_branch_ids) <> 0)
    or cardinality(target_branch_ids) <> (select count(distinct branch_id) from unnest(target_branch_ids) branch_id)
    or exists (select 1 from unnest(target_branch_ids) branch_id where not exists (
      select 1 from public.branches where id = branch_id and organization_id = target_organization_id
        and active and deleted_at is null
    )) then
    raise exception using errcode = '22023', message = 'INVALID_DIGITALADD_CONNECTION';
  end if;
  config := jsonb_build_object(
    'connection_type', 'SMS_PROVIDER',
    'capabilities', jsonb_build_array('TEMPLATE_SMS'),
    'sender_id', target_sender_id,
    'entity_id', target_entity_id,
    'secure_transport', target_secure_transport
  );
  if target_connection_id is not null then
    perform 1 from public.connected_accounts where id = connection_id
      and organization_id = target_organization_id and provider_key = 'digitaladd' and deleted_at is null
      for update;
    if not found then
      raise exception using errcode = 'P0002', message = 'DIGITALADD_CONNECTION_NOT_FOUND';
    end if;
    update public.connected_accounts set display_name = btrim(target_display_name),
      scope_mode = target_scope_mode::public.branch_scope_mode, status = 'CONNECTED',
      last_tested_at = target_tested_at, last_error_code = null, connection_config = config
      where id = connection_id and organization_id = target_organization_id;
  else
    insert into public.connected_accounts(id,organization_id,provider_key,display_name,
      scope_mode,status,auth_type,created_by,last_tested_at,connection_config)
    values(connection_id,target_organization_id,'digitaladd',btrim(target_display_name),
      target_scope_mode::public.branch_scope_mode,'CONNECTED','API_KEY',target_actor_id,
      target_tested_at,config);
  end if;
  insert into public.integration_credentials(organization_id,connected_account_id,encrypted_payload,
    key_version,cipher_version,replaced_by)
  values(target_organization_id,connection_id,target_encrypted_payload,1,'AES-256-GCM-v1',target_actor_id)
  on conflict(connected_account_id) do update set encrypted_payload = excluded.encrypted_payload,
    key_version = excluded.key_version, cipher_version = excluded.cipher_version, replaced_by = excluded.replaced_by;
  update public.integration_branch_mappings set deleted_at = now()
    where connected_account_id = connection_id and deleted_at is null;
  insert into public.integration_branch_mappings(organization_id,connected_account_id,branch_id,
    external_resource_type,external_resource_id)
  select target_organization_id,connection_id,branch_id,'CONNECTION_SCOPE',connection_id::text
  from unnest(target_branch_ids) branch_id
  on conflict(connected_account_id,branch_id,external_resource_type,external_resource_id)
  do update set deleted_at = null;
  insert into public.audit_logs(organization_id,actor_id,action,resource_type,resource_id,request_id,metadata)
  values(target_organization_id,target_actor_id,
    case when target_connection_id is null then 'integration.connected' else 'integration.reconnected' end,
    'connected_account',connection_id::text,target_request_id,
    jsonb_build_object('provider_key','digitaladd','scope_mode',target_scope_mode,
      'credential_replaced',true,'secure_transport',target_secure_transport));
  return jsonb_build_object('connection_id',connection_id,'provider_key','digitaladd',
    'status','CONNECTED','tested_at',target_tested_at,'secure_transport',target_secure_transport);
end;
$_$;

revoke all on function public.save_digitaladd_integration_connection(uuid, uuid, uuid, text, text, uuid[], bytea, timestamp with time zone, text, text, boolean, uuid) from public;
grant all on function public.save_digitaladd_integration_connection(uuid, uuid, uuid, text, text, uuid[], bytea, timestamp with time zone, text, text, boolean, uuid) to service_role;
