-- My WhatsApp sends only when the chat's number resolves to one customer or lead
-- (app_private.personal_whatsapp_contact_candidates). A number shared by a customer and older
-- leads never linked to that customer is refused as ambiguous. This read lets the Inbox show
-- those leads next to the refusal and link each one to the chat's customer with
-- resolve_lead_customer, which keeps its own permission, access, match and audit checks.
-- Nothing is linked here; the owner of the chat sees only records they can already reach.
create or replace function public.get_personal_whatsapp_contact_records(target_conversation_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path to ''
as $function$
declare
  actor uuid := auth.uid();
  conversation_row public.personal_whatsapp_conversations%rowtype;
  anchor_customer uuid;
  anchor_name text;
  unlinked jsonb;
  other_customers integer;
begin
  if actor is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  select * into conversation_row
  from public.personal_whatsapp_conversations
  where id = target_conversation_id and deleted_at is null and owner_user_id = actor;
  if not found then
    raise exception using errcode = 'P0002', message = 'PERSONAL_WHATSAPP_NOT_FOUND';
  end if;

  anchor_customer := coalesce(
    conversation_row.customer_id,
    (select lead_row.customer_id from public.leads lead_row
     where lead_row.id = conversation_row.lead_id and lead_row.deleted_at is null));
  if anchor_customer is not null then
    select customer_row.full_name into anchor_name
    from public.customers customer_row
    where customer_row.id = anchor_customer and customer_row.deleted_at is null;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', lead_row.id,
      'customer_name', lead_row.customer_name,
      'interested_model', lead_row.interested_model,
      'created_at', lead_row.created_at,
      'updated_at', lead_row.updated_at)
    order by lead_row.created_at desc), '[]'::jsonb)
  into unlinked
  from (
    select lead_row.*
    from public.leads lead_row
    where lead_row.organization_id = conversation_row.organization_id
      and lead_row.deleted_at is null
      and lead_row.customer_id is null
      and lead_row.id is distinct from conversation_row.lead_id
      and app_private.personal_whatsapp_phone_equivalent(lead_row.normalized_phone, conversation_row.normalized_contact)
      and app_private.personal_whatsapp_actor_record(actor, conversation_row.organization_id, lead_row.id, null)
    order by lead_row.created_at desc
    limit 20
  ) lead_row;

  select count(*) into other_customers
  from (
    select customer_row.id
    from public.customers customer_row
    where customer_row.organization_id = conversation_row.organization_id
      and customer_row.deleted_at is null
      and customer_row.id is distinct from anchor_customer
      and app_private.personal_whatsapp_phone_equivalent(customer_row.normalized_phone, conversation_row.normalized_contact)
      and app_private.personal_whatsapp_actor_record(actor, conversation_row.organization_id, null, customer_row.id)
    union
    select lead_row.customer_id
    from public.leads lead_row
    where lead_row.organization_id = conversation_row.organization_id
      and lead_row.deleted_at is null
      and lead_row.customer_id is not null
      and lead_row.customer_id is distinct from anchor_customer
      and app_private.personal_whatsapp_phone_equivalent(lead_row.normalized_phone, conversation_row.normalized_contact)
      and app_private.personal_whatsapp_actor_record(actor, conversation_row.organization_id, lead_row.id, null)
  ) others;

  return jsonb_build_object(
    'customer_id', anchor_customer,
    'customer_name', anchor_name,
    'unlinked_leads', unlinked,
    'other_customer_count', other_customers);
end;
$function$;

revoke all on function public.get_personal_whatsapp_contact_records(uuid) from public, anon;
grant execute on function public.get_personal_whatsapp_contact_records(uuid) to authenticated;
