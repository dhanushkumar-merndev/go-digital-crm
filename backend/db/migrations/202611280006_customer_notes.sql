-- Notes on a customer (product decision 2026-11-28: "how to add notes"). Customer 360 listed
-- `public.notes` rows for the customer but nothing in the CRM could write one.
--
-- Anyone who can open the customer and may update a customer or a lead can add a note. A
-- note is plain text, 1-2000 characters, kept for good (no edit or delete here), and audited.
-- The request id makes a double click or a retry write one note.

alter table public.notes add column if not exists request_id uuid;

create unique index if not exists notes_request_once_idx
  on public.notes (organization_id, created_by, request_id)
  where request_id is not null;

create or replace function public.add_customer_note(
  target_customer_id uuid,
  target_body text,
  target_request_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  actor uuid := auth.uid();
  org uuid := app_private.current_tenant_organization();
  body_text text := btrim(coalesce(target_body, ''));
  note_row public.notes%rowtype;
begin
  if actor is null or org is null
    or not app_private.can_access_customer(org, target_customer_id)
    or not (
      app_private.has_permission(org, 'customer.update')
      or app_private.has_permission(org, 'lead.update')
    )
  then
    raise exception using errcode = '42501', message = 'CUSTOMER_NOTE_PERMISSION_REQUIRED';
  end if;
  if char_length(body_text) < 1 or char_length(body_text) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOMER_NOTE';
  end if;

  if target_request_id is not null then
    select * into note_row from public.notes
    where organization_id = org and created_by = actor and request_id = target_request_id;
    if found then
      return jsonb_build_object('note_id', note_row.id, 'created_at', note_row.created_at,
        'replayed', true);
    end if;
  end if;

  insert into public.notes (organization_id, resource_type, resource_id, body, created_by,
    request_id)
  values (org, 'customer', target_customer_id, body_text, actor, target_request_id)
  returning * into note_row;

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    request_id, metadata)
  values (org, actor, 'customer.note_added', 'customer', target_customer_id::text,
    target_request_id, jsonb_build_object('note_id', note_row.id,
      'length', char_length(body_text)));

  return jsonb_build_object('note_id', note_row.id, 'created_at', note_row.created_at,
    'replayed', false);
end;
$$;

revoke all on function public.add_customer_note(uuid, text, uuid) from public;
grant execute on function public.add_customer_note(uuid, text, uuid) to authenticated;
grant execute on function public.add_customer_note(uuid, text, uuid) to service_role;
