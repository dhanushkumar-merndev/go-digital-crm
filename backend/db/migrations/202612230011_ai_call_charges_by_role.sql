-- What an AI call cost, by role (owner decision 2026-12-22). A Telecaller, Sales Consultant or Team
-- Manager opens an AI call and sees the summary, lead details, recording and transcript, no money.
-- The Sales Manager, GM, Business Owner and administrators also see the Credits the dealership was
-- charged (1 Credit = Rs 1). What the call cost us is on the voice server, for the Super Admin only.

create or replace function app_private.can_see_call_charges()
returns boolean
language sql
stable security definer
set search_path to ''
as $$
  select coalesce(public.get_access_context() ->> 'role_key', '') in (
    'business-owner', 'gm-sales', 'showroom-manager', 'client-admin', 'system-administrator'
  );
$$;
revoke all on function app_private.can_see_call_charges() from public, anon;
grant execute on function app_private.can_see_call_charges() to authenticated, service_role;

-- The result page reads the charge through the voice bridge, so it needs the voice call's id; it is
-- given only to a role that may see money. `ai_credits` is the flat AI price of an answered call.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_auto_call_result(uuid)'::regprocedure);
  anchor text := $a$    'answers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'node_id', answer.node_id,$a$;
  addition text := $a$    'charges', case when app_private.can_see_call_charges() then jsonb_build_object(
      'voice_call_id', (select voice_call.id from voice.calls voice_call
        where voice_call.crm_call_id = call_row.id
          and voice_call.tenant_id = call_row.organization_id
        order by voice_call.created_at desc limit 1),
      'ai_credits', coalesce((select -sum(ledger.amount) from public.ai_credit_ledger ledger
        where ledger.organization_id = call_row.organization_id
          and ledger.reference_id in (
            'auto_ai_call:' || call_row.id::text,
            'reserve:auto_ai_call:' || call_row.id::text,
            'reverse:auto_ai_call:' || call_row.id::text
          )), 0)
    ) end,
$a$;
begin
  if position('can_see_call_charges' in definition) = 0 then
    if position(anchor in definition) = 0 then
      raise exception 'get_auto_call_result changed; patch it by hand';
    end if;
    execute replace(definition, anchor, addition || anchor);
  end if;
end
$patch$;

-- Which calls on the page in front of the person are AI calls, in one read, so the list can open
-- the AI call panel and a manager can see the Credits beside each.
create or replace function public.get_ai_call_marks(target_call_ids uuid[])
returns jsonb
language plpgsql
stable security definer
set search_path to ''
as $$
declare
  shows_charges boolean;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'CALL_VIEW_PERMISSION_REQUIRED';
  end if;
  if target_call_ids is null or cardinality(target_call_ids) > 100 then
    raise exception using errcode = '22023', message = 'INVALID_CALL_LIST';
  end if;
  shows_charges := app_private.can_see_call_charges();
  return jsonb_build_object(
    'shows_charges', shows_charges,
    'calls', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', call_row.id,
        'charge', case when shows_charges then (
          select round(voice_call.charge_paise / 100.0, 2) from voice.calls voice_call
          where voice_call.crm_call_id = call_row.id
            and voice_call.tenant_id = call_row.organization_id
          order by voice_call.created_at desc limit 1
        ) end
      ))
      from public.calls call_row
      where call_row.id = any (target_call_ids)
        and call_row.call_mode = 'AUTO_AI'
        and app_private.has_permission(call_row.organization_id, 'call.view')
        and app_private.can_access_record(call_row.organization_id, call_row.branch_id,
          call_row.team_id, call_row.assigned_user_id)
    ), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_ai_call_marks(uuid[]) from public, anon;
grant execute on function public.get_ai_call_marks(uuid[]) to authenticated, service_role;
