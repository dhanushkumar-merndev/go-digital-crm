-- The dealership's own call outcomes, and custom fields on the department records.

create or replace function pg_temp.patch(fn regprocedure, mark text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text := pg_get_functiondef(fn);
begin
  if (length(body) - length(replace(body, mark, ''))) / length(mark) <> times then
    raise exception 'patch missed: % [%]', fn, left(mark, 60);
  end if;
  execute replace(body, mark, replacement);
end $$;

-- ------------------------------------------------------------------ call outcomes
-- Each outcome counts as one of the standard ones, so reports and connection rates stay right.
-- calls.outcome keeps the standard value; calls.outcome_label the words the dealership chose.

alter table public.calls add column outcome_label text
  constraint calls_outcome_label_size check (outcome_label is null or char_length(outcome_label) between 2 and 60);

create table public.call_outcome_lists (
  organization_id uuid primary key references public.organizations(id),
  options jsonb not null,
  version bigint not null default 1,
  updated_by uuid references public.profiles(id),
  updated_at timestamptz not null default now()
);
alter table public.call_outcome_lists enable row level security;
revoke all on public.call_outcome_lists from public, anon, authenticated;

create function app_private.call_outcomes(target_organization_id uuid) returns jsonb
language sql stable security definer set search_path to '' as $$
  select coalesce((select l.options from public.call_outcome_lists l where l.organization_id = target_organization_id),
    '[{"label":"Connected","counts_as":"CONNECTED"},{"label":"No answer","counts_as":"NO_ANSWER"},
      {"label":"Busy","counts_as":"BUSY"},{"label":"Switched off","counts_as":"SWITCHED_OFF"},
      {"label":"Callback required","counts_as":"CALLBACK_REQUIRED"},{"label":"Wrong number","counts_as":"WRONG_NUMBER"},
      {"label":"Other","counts_as":"OTHER"}]'::jsonb);
$$;

create function public.get_call_outcomes() returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare org uuid := app_private.current_tenant_organization();
begin
  if org is null then raise exception using errcode = '42501', message = 'PERMISSION_DENIED'; end if;
  return jsonb_build_object('options', app_private.call_outcomes(org),
    'version', coalesce((select version from public.call_outcome_lists where organization_id = org), 0));
end $$;

create function public.save_call_outcomes(target_options jsonb, target_expected_version bigint) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  org uuid := app_private.caller_tenant_admin_org(array['integration.manage']);
  clean jsonb;
  old public.call_outcome_lists%rowtype;
begin
  perform app_private.assert_admin_branch_write(org, null);
  if target_options is null or jsonb_typeof(target_options) <> 'array' or jsonb_array_length(target_options) not between 1 and 30 then
    raise exception using errcode = '22023', message = 'INVALID_LIST';
  end if;
  select jsonb_agg(jsonb_build_object('label', btrim(o ->> 'label'), 'counts_as', o ->> 'counts_as') order by n) into clean
  from jsonb_array_elements(target_options) with ordinality x(o, n);
  if exists (select 1 from jsonb_array_elements(clean) o where char_length(coalesce(o ->> 'label', '')) not between 2 and 60
      or coalesce(o ->> 'counts_as', '') not in ('CONNECTED', 'NO_ANSWER', 'BUSY', 'SWITCHED_OFF', 'CALLBACK_REQUIRED', 'WRONG_NUMBER', 'OTHER'))
    or (select count(distinct lower(o ->> 'label')) from jsonb_array_elements(clean) o) <> jsonb_array_length(clean) then
    raise exception using errcode = '22023', message = 'INVALID_LIST';
  end if;
  if not clean @> '[{"counts_as":"CONNECTED"}]'::jsonb then
    raise exception using errcode = '22023', message = 'CONNECTED_OUTCOME_REQUIRED';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('call_outcomes:' || org, 0));
  select * into old from public.call_outcome_lists where organization_id = org;
  if coalesce(old.version, 0) is distinct from target_expected_version then
    raise exception using errcode = 'PT409', message = 'LIST_CHANGED';
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'crm_list.changed', 'crm_list', 'CALL_OUTCOMES',
    jsonb_build_object('from', app_private.call_outcomes(org), 'to', clean));
  insert into public.call_outcome_lists as l (organization_id, options, updated_by) values (org, clean, auth.uid())
  on conflict (organization_id) do update set options = excluded.options, version = l.version + 1,
    updated_by = excluded.updated_by, updated_at = now();
  return public.get_call_outcomes();
end $$;

do $$
declare
  body text := pg_get_functiondef('public.finalize_manual_call(uuid,bigint,timestamptz,text,text,uuid)'::regprocedure);
  step record;
begin
  for step in select * from (values
    ('target_notes text, target_request_id uuid)', 'target_notes text, target_request_id uuid, target_outcome_label text DEFAULT NULL::text)'),
    ('  calculated_duration integer;', E'  calculated_duration integer;\n  chosen_label text := nullif(btrim(coalesce(target_outcome_label, '''')), '''');'),
    ('  if call_record.call_source <> ''PERSONAL_MANUAL'' then', $m$  if chosen_label is not null and not app_private.call_outcomes(call_record.organization_id)
    @> jsonb_build_array(jsonb_build_object('label', chosen_label, 'counts_as', normalized_outcome)) then
    raise exception using errcode = '22023', message = 'INVALID_CALL_OUTCOME';
  end if;
  if call_record.call_source <> 'PERSONAL_MANUAL' then$m$),
    ($m$    'notes', normalized_notes
  ));$m$, $m$    'notes', normalized_notes
  ) || case when chosen_label is null then '{}'::jsonb else jsonb_build_object('outcome_label', chosen_label) end);$m$),
    ('      outcome = normalized_outcome,', E'      outcome = normalized_outcome,\n      outcome_label = chosen_label,')
  ) s(mark, replacement) loop
    if (length(body) - length(replace(body, step.mark, ''))) / length(step.mark) <> 1 then
      raise exception 'patch missed: finalize_manual_call [%]', left(step.mark, 60);
    end if;
    body := replace(body, step.mark, step.replacement);
  end loop;
  drop function public.finalize_manual_call(uuid, bigint, timestamptz, text, text, uuid);
  execute body;
end $$;

select pg_temp.patch('app_private.get_scoped_call_workspace_page(text,integer,integer,text,text,text,text,text)',
  $m$        'outcome', page_row.outcome,$m$, $m$        'outcome', page_row.outcome,
        'outcome_label', (select labelled.outcome_label from public.calls labelled where labelled.id = page_row.id),$m$);
select pg_temp.patch('app_private.get_sales_consultant_call_workspace_page(uuid,uuid[],boolean,boolean,text,integer,integer,text,text,text,text,text)',
  $m$        'outcome', page_row.outcome,$m$, $m$        'outcome', page_row.outcome,
        'outcome_label', (select labelled.outcome_label from public.calls labelled where labelled.id = page_row.id),$m$);
select pg_temp.patch('public.get_call_detail(uuid)', $m$    'outcome', call_record.outcome,$m$,
  $m$    'outcome', call_record.outcome, 'outcome_label', call_record.outcome_label,$m$);
do $$
declare fn regprocedure := (select oid from pg_proc where proname = 'get_lead_journey' and pronamespace = 'public'::regnamespace);
begin
  perform pg_temp.patch(fn, $m$        initcap(replace(coalesce(call_row.outcome, call_row.status, 'UNKNOWN'), '_', ' ')),$m$,
    $m$        coalesce(call_row.outcome_label, initcap(replace(coalesce(call_row.outcome, call_row.status, 'UNKNOWN'), '_', ' '))),$m$);
end $$;

-- ------------------------------------------------------------------ custom fields on department records
-- Who may open or change the record is asked of the department's own detail function, so the rule
-- (an Executive works only their own cases) lives in one place.

create function app_private.department_record_editable(target_type text, target_id uuid) returns boolean
language plpgsql stable security definer set search_path to '' as $$
declare
  org uuid := app_private.current_tenant_organization();
  detail jsonb;
begin
  if target_type = 'STOCK_UNIT' then
    if org is null or not app_private.has_permission(org, 'inventory.view') or not app_private.can_access_inventory_unit(org, target_id) then
      raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
    end if;
    return app_private.has_permission(org, 'inventory.update');
  end if;
  detail := case target_type
    when 'FINANCE_CASE' then public.get_finance_case_detail(target_id)
    when 'INSURANCE_CASE' then public.get_insurance_case_detail(target_id)
    when 'RTO_CASE' then public.get_rto_case_detail(target_id)
    when 'EXCHANGE_CASE' then public.get_exchange_case_detail(target_id)
    when 'DELIVERY_CASE' then public.get_delivery_case_detail(target_id)
    when 'CARE_CASE' then public.get_care_case_detail(target_id)
    when 'ACCESSORY_JOB' then public.get_accessory_job_detail(target_id) end;
  if detail is null then raise exception using errcode = '22023', message = 'INVALID_RECORD_TYPE'; end if;
  return coalesce((coalesce(detail -> 'permissions' ->> 'can_work', detail ->> 'can_work'))::boolean, false);
end $$;

select pg_temp.patch('app_private.custom_field_record_org(text,uuid,boolean)', $m$  if target_type = 'LEAD' then$m$,
  $m$  if target_type in ('FINANCE_CASE', 'INSURANCE_CASE', 'RTO_CASE', 'EXCHANGE_CASE', 'DELIVERY_CASE', 'CARE_CASE',
    'ACCESSORY_JOB', 'STOCK_UNIT') then
    if not app_private.department_record_editable(target_type, target_id) and for_update then
      raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
    end if;
    return app_private.current_tenant_organization();
  end if;
  if target_type = 'LEAD' then$m$);
select pg_temp.patch('public.get_record_custom_fields(text,uuid)',
  $m$app_private.has_permission(org, case target_type when 'LEAD' then 'lead.update' else 'booking.manage' end)$m$,
  $m$case target_type when 'LEAD' then app_private.has_permission(org, 'lead.update')
    when 'BOOKING' then app_private.has_permission(org, 'booking.manage')
    else app_private.department_record_editable(target_type, target_id) end$m$);
select pg_temp.patch('public.create_custom_field_definition(text,text,text,text,jsonb,boolean,uuid)',
  $m$('CUSTOMERS', 'LEADS', 'BOOKINGS')$m$, $m$('CUSTOMERS', 'LEADS', 'BOOKINGS', 'FINANCE_CASES', 'INSURANCE_CASES', 'RTO_CASES',
      'EXCHANGE_CASES', 'DELIVERY_CASES', 'CARE_CASES', 'ACCESSORY_JOBS', 'STOCK_UNITS')$m$);

do $$
declare fn regprocedure;
begin
  foreach fn in array array['app_private.call_outcomes(uuid)', 'app_private.department_record_editable(text,uuid)']::regprocedure[] loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
  end loop;
  foreach fn in array array['public.get_call_outcomes()', 'public.save_call_outcomes(jsonb,bigint)',
    'public.finalize_manual_call(uuid,bigint,timestamptz,text,text,uuid,text)']::regprocedure[] loop
    execute format('revoke all on function %s from public, anon', fn);
    execute format('grant execute on function %s to authenticated', fn);
  end loop;
end $$;
