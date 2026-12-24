-- Client Admin, part 1 (product decision 2026-12-24): remove a connection.
--
--  * Soft delete: leads, chats, calls and reports keep pointing at the old row.
--  * The saved credential row is deleted, website API keys are revoked and the page / number routes
--    are released, so the same account can be connected again from its card.
--  * Personal WhatsApp belongs to its own user and is unlinked from that user's profile, not here.

-- The write guard keeps status server-side; removal is the one tenant action allowed to close it.
do $$
declare
  body text := pg_get_functiondef('app_private.validate_connected_account_write()'::regprocedure);
  mark text := '    or new.status is distinct from old.status';
begin
  if strpos(body, mark) = 0 then
    raise exception 'connected account guard patch missed';
  end if;
  execute replace(body, mark,
    '    or (new.status is distinct from old.status
      and not (current_setting(''app.connection_removal'', true) = old.id::text
        and new.status = ''DISCONNECTED'' and old.deleted_at is null and new.deleted_at is not null))');
end $$;

-- A lead keeps its old connection after removal, so later edits must not be refused for it.
do $$
declare
  body text := pg_get_functiondef('app_private.validate_lead_tenant_integrity()'::regprocedure);
  mark text := '  if new.connection_id is not null and not exists (';
begin
  if strpos(body, mark) = 0 then
    raise exception 'lead integrity patch missed';
  end if;
  execute replace(body, mark,
    '  if new.connection_id is not null
    and (tg_op = ''INSERT'' or new.connection_id is distinct from old.connection_id)
    and not exists (');
end $$;

create or replace function app_private.removable_connection(target_connection_id uuid)
returns public.connected_accounts
language plpgsql stable security definer set search_path to ''
as $function$
declare
  org uuid := app_private.caller_tenant_admin_org(array['integration.manage']);
  found_row public.connected_accounts%rowtype;
begin
  select * into found_row from public.connected_accounts c
  where c.id = target_connection_id and c.organization_id = org and c.deleted_at is null;
  if not found or not (
    public.authorize_integration_connection_action(org, target_connection_id, 'integration.manage')
    -- A connection whose saved scope is broken can still be removed by an all-branches admin.
    or app_private.has_organization_wide_scope(org)
  ) then
    raise exception using errcode = 'P0002', message = 'CONNECTION_NOT_FOUND';
  end if;
  if found_row.provider_key = 'whatsapp_personal_baileys' then
    raise exception using errcode = '42501', message = 'PERSONAL_CONNECTION_OWNER_ONLY';
  end if;
  return found_row;
end;
$function$;

create or replace function public.get_connection_removal_impact(target_connection_id uuid)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $function$
declare
  c public.connected_accounts%rowtype := app_private.removable_connection(target_connection_id);
begin
  return jsonb_build_object(
    'leads_30_days', (select count(*) from public.leads l where l.organization_id = c.organization_id
      and l.connection_id = c.id and l.deleted_at is null and l.created_at > now() - interval '30 days'),
    'conversations', (select count(*) from public.conversations v
      where v.organization_id = c.organization_id and v.connection_id = c.id),
    'scheduled_posts', (select count(*) from public.social_posts p where p.organization_id = c.organization_id
      and p.connected_account_id = c.id and p.deleted_at is null and p.status = 'SCHEDULED'),
    'api_keys', (select count(*) from public.lead_api_keys k
      where k.connected_account_id = c.id and k.revoked_at is null)
  );
end;
$function$;

create or replace function public.remove_integration_connection(
  target_connection_id uuid, target_reason text, target_request_id uuid)
returns jsonb
language plpgsql security definer set search_path to ''
as $function$
declare
  clean_reason text := btrim(coalesce(target_reason, ''));
  c public.connected_accounts%rowtype;
  replayed boolean;
begin
  if target_request_id is null or char_length(clean_reason) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'REASON_REQUIRED';
  end if;
  select true into replayed from public.audit_logs a
  where a.action = 'integration.connection.removed' and a.actor_id = auth.uid()
    and a.request_id = target_request_id and a.resource_id = target_connection_id::text;
  if replayed then
    return jsonb_build_object('id', target_connection_id, 'replayed', true);
  end if;
  c := app_private.removable_connection(target_connection_id);
  perform 1 from public.connected_accounts where id = c.id and deleted_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'CONNECTION_NOT_FOUND';
  end if;
  perform set_config('app.connection_removal', c.id::text, true);
  update public.connected_accounts
  set status = 'DISCONNECTED', deleted_at = now(), token_expires_at = null, last_error_code = null
  where id = c.id;
  perform set_config('app.connection_removal', '', true);
  delete from public.integration_credentials where connected_account_id = c.id;
  delete from public.integration_oauth_states where connected_account_id = c.id;
  update public.integration_branch_mappings set deleted_at = now()
  where connected_account_id = c.id and deleted_at is null;
  update public.lead_api_keys set revoked_at = now(), revoked_by = auth.uid()
  where connected_account_id = c.id and revoked_at is null;
  -- An alert about a connection that no longer exists is over.
  update public.admin_incidents set closed_at = now()
  where organization_id = c.organization_id and kind = 'CONNECTION'
    and resource_id = c.id and closed_at is null;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, request_id, metadata)
  values (c.organization_id, auth.uid(), 'integration.connection.removed', 'connected_account', c.id::text,
    target_request_id, jsonb_build_object('provider_key', c.provider_key, 'name', c.display_name, 'reason', clean_reason));
  return jsonb_build_object('id', c.id, 'replayed', false);
end;
$function$;

revoke all on function app_private.removable_connection(uuid) from public, anon, authenticated;
revoke all on function public.get_connection_removal_impact(uuid) from public, anon;
revoke all on function public.remove_integration_connection(uuid, text, uuid) from public, anon;
grant execute on function public.get_connection_removal_impact(uuid) to authenticated;
grant execute on function public.remove_integration_connection(uuid, text, uuid) to authenticated;
