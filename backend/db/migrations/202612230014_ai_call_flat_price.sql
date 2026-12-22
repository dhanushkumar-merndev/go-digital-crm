-- An AI auto call is placed by the platform's own organisation on the voice server, so the
-- dealership's charge for it is the flat AI price in Credits, not the voice server's figure.
-- `get_ai_call_marks` now counts that price, and the Super Admin can name the dealership and its
-- Credits beside the real cost of each AI call.

create or replace function app_private.ai_call_credits(target_organization_id uuid, target_call_id uuid)
returns numeric
language sql
stable security definer
set search_path to ''
as $$
  select coalesce(-sum(ledger.amount), 0)::numeric from public.ai_credit_ledger ledger
  where ledger.organization_id = target_organization_id
    and ledger.reference_id in (
      'auto_ai_call:' || target_call_id::text,
      'reserve:auto_ai_call:' || target_call_id::text,
      'reverse:auto_ai_call:' || target_call_id::text
    );
$$;
revoke all on function app_private.ai_call_credits(uuid, uuid) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_ai_call_marks(uuid[])'::regprocedure);
  before text := $a$case when shows_charges then (
          select round(voice_call.charge_paise / 100.0, 2) from voice.calls voice_call
          where voice_call.crm_call_id = call_row.id
            and voice_call.tenant_id = call_row.organization_id
          order by voice_call.created_at desc limit 1
        ) end$a$;
  after text := $a$case when shows_charges then coalesce((
          select round(voice_call.charge_paise / 100.0, 2) from voice.calls voice_call
          where voice_call.crm_call_id = call_row.id
            and voice_call.tenant_id = call_row.organization_id
          order by voice_call.created_at desc limit 1
        ), 0) + app_private.ai_call_credits(call_row.organization_id, call_row.id) end$a$;
begin
  if position('ai_call_credits' in definition) = 0 then
    if position(before in definition) = 0 then
      raise exception 'get_ai_call_marks changed; patch it by hand';
    end if;
    execute replace(definition, before, after);
  end if;
end
$patch$;

-- Super Admin only: whose AI calls these are and what each dealership paid. No customer details.
create or replace function public.get_platform_ai_call_charges(target_voice_call_ids uuid[])
returns jsonb
language plpgsql
stable security definer
set search_path to ''
as $$
begin
  perform app_private.require_platform_admin();
  if target_voice_call_ids is null or cardinality(target_voice_call_ids) > 100 then
    raise exception using errcode = '22023', message = 'INVALID_CALL_LIST';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'voice_call_id', voice_call.id,
      'dealership', organization.name,
      'credits', app_private.ai_call_credits(call_row.organization_id, call_row.id)
    ))
    from voice.calls voice_call
    join public.calls call_row on call_row.id = voice_call.crm_call_id
    join public.organizations organization on organization.id = call_row.organization_id
    where voice_call.id = any (target_voice_call_ids)
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.get_platform_ai_call_charges(uuid[]) from public, anon;
grant execute on function public.get_platform_ai_call_charges(uuid[]) to authenticated, service_role;
