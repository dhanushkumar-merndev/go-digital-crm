-- AI fills empty lead fields after a call summary (product decision 2026-12-24).
--
-- Only model, variant, budget, purchase time, finance, exchange, test drive and competitors, and only
-- while the lead has no value there. Everything else, and anything that would replace a value, stays a
-- suggestion a person reviews. A filled field is an ai_field_reviews row that is APPLIED with no
-- reviewer; Undo turns it into REJECTED by the person who pressed it. The dealership's switch is the AI
-- feature FIELD_AUTO_FILL (on unless switched off).

alter table public.organization_ai_feature_settings
  drop constraint organization_ai_feature_settings_feature_key_check;
alter table public.organization_ai_feature_settings
  add constraint organization_ai_feature_settings_feature_key_check check (feature_key in (
    'TRANSCRIPTION', 'CALL_SUMMARY', 'FIELD_EXTRACTION', 'FIELD_AUTO_FILL', 'BUSINESS_SUMMARY',
    'AI_IMAGE', 'VEHICLE_COMPARISON', 'REVIEW_REPHRASE'));

create index if not exists ai_extraction_runs_lead_idx
  on public.ai_extraction_runs (lead_id, created_at desc) where lead_id is not null;
create index if not exists ai_field_reviews_run_idx
  on public.ai_field_reviews (extraction_run_id, field_key);

-- What the lead holds now for one of the fields AI may fill; null when it is empty.
create function app_private.ai_fillable_value(target_lead_id uuid, target_field_key text)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare
  current_value jsonb;
begin
  if target_field_key = 'interested_model' then
    select to_jsonb(nullif(btrim(l.interested_model), '')) into current_value
    from public.leads l where l.id = target_lead_id;
  elsif target_field_key in ('variant', 'budget_max', 'purchase_timeline', 'finance_required',
      'exchange_required', 'test_drive_required', 'competitors') then
    current_value := app_private.lead_requirements_json(target_lead_id) -> target_field_key;
  end if;
  if current_value in ('null'::jsonb, '""'::jsonb, '[]'::jsonb) then return null; end if;
  return current_value;
end;
$$;

create function app_private.fill_empty_lead_fields(target_extraction_run_id uuid)
returns text[] language plpgsql security definer set search_path to '' as $$
declare
  run_row public.ai_extraction_runs%rowtype;
  lead_row public.leads%rowtype;
  suggested jsonb;
  lead_model text;
  suggested_model text;
  patch jsonb := '{}';
  item record;
  before_json jsonb;
  change_summary text;
begin
  select * into run_row from public.ai_extraction_runs where id = target_extraction_run_id;
  if not found or run_row.lead_id is null then return '{}'; end if;
  if exists (
    select 1 from public.organization_ai_feature_settings s
    where s.organization_id = run_row.organization_id
      and s.feature_key in ('FIELD_AUTO_FILL', 'FIELD_EXTRACTION') and not s.enabled
  ) then return '{}'; end if;
  select * into lead_row from public.leads
  where id = run_row.lead_id and organization_id = run_row.organization_id
    and deleted_at is null and lifecycle_status <> 'Lost'
  for update;
  if not found then return '{}'; end if;

  suggested := run_row.suggestions;
  lead_model := lower(btrim(coalesce(lead_row.interested_model, '')));
  suggested_model := lower(btrim(coalesce(suggested ->> 'interested_model', '')));

  for item in
    select entry.key, entry.value from jsonb_each(suggested) entry
    where entry.key in ('interested_model', 'variant', 'budget_max', 'purchase_timeline',
      'finance_required', 'exchange_required', 'test_drive_required', 'competitors')
  loop
    continue when item.value in ('null'::jsonb, '""'::jsonb, '[]'::jsonb);
    continue when app_private.ai_fillable_value(lead_row.id, item.key) is not null;
    -- A budget with only its lower end is still the customer's budget.
    continue when item.key = 'budget_max' and exists (
      select 1 from public.lead_requirements r where r.lead_id = lead_row.id and r.budget_min is not null);
    -- A variant of another model must not land on this lead's model.
    continue when item.key = 'variant' and lead_model <> '' and suggested_model <> ''
      and strpos(lead_model, suggested_model) = 0 and strpos(suggested_model, lead_model) = 0;
    -- Someone already said no to this value on this lead.
    continue when exists (
      select 1 from public.ai_field_reviews v
      join public.ai_extraction_runs er on er.id = v.extraction_run_id
      where er.lead_id = lead_row.id and v.field_key = item.key
        and v.decision = 'REJECTED' and v.suggested_value = item.value);
    patch := patch || jsonb_build_object(item.key, item.value);
  end loop;
  if patch = '{}' then return '{}'; end if;

  before_json := app_private.lead_requirements_json(lead_row.id);
  if patch ? 'interested_model' then
    update public.leads set interested_model = left(btrim(patch ->> 'interested_model'), 160),
      updated_at = now()
    where id = lead_row.id;
  end if;
  if (patch - 'interested_model') <> '{}' then
    insert into public.lead_requirements as r (lead_id, organization_id, variant, budget_max,
      purchase_timeline, finance_required, exchange_required, test_drive_required, competitors)
    values (lead_row.id, lead_row.organization_id,
      nullif(btrim(patch ->> 'variant'), ''), (patch ->> 'budget_max')::numeric,
      nullif(btrim(patch ->> 'purchase_timeline'), ''), (patch ->> 'finance_required')::boolean,
      (patch ->> 'exchange_required')::boolean, (patch ->> 'test_drive_required')::boolean,
      coalesce((select array_agg(distinct left(btrim(c), 80))
        from jsonb_array_elements_text(coalesce(patch -> 'competitors', '[]')) c where btrim(c) <> ''), '{}'))
    on conflict (lead_id) do update set
      variant = coalesce(excluded.variant, r.variant),
      budget_max = coalesce(excluded.budget_max, r.budget_max),
      purchase_timeline = coalesce(excluded.purchase_timeline, r.purchase_timeline),
      finance_required = coalesce(excluded.finance_required, r.finance_required),
      exchange_required = coalesce(excluded.exchange_required, r.exchange_required),
      test_drive_required = coalesce(excluded.test_drive_required, r.test_drive_required),
      competitors = case when excluded.competitors = '{}' then r.competitors else excluded.competitors end,
      version = r.version + 1, updated_by = null, updated_at = now();
  end if;

  delete from public.ai_field_reviews v
  where v.extraction_run_id = run_row.id and v.decision = 'PENDING' and patch ? v.field_key;
  insert into public.ai_field_reviews (organization_id, extraction_run_id, field_key, suggested_value,
    applied_value, decision, reviewed_by, reviewed_at)
  select run_row.organization_id, run_row.id, entry.key, entry.value,
    app_private.ai_fillable_value(lead_row.id, entry.key), 'APPLIED', null, now()
  from jsonb_each(patch) entry;

  select left(string_agg(initcap(replace(entry.key, '_', ' ')) || ': ' || case jsonb_typeof(entry.value)
      when 'boolean' then case when entry.value = 'true' then 'Yes' else 'No' end
      when 'array' then (select string_agg(c, ', ') from jsonb_array_elements_text(entry.value) c)
      else entry.value #>> '{}' end, ' · ' order by entry.key), 600)
  into change_summary from jsonb_each(patch) entry;
  insert into public.activities (organization_id, customer_id, lead_id, activity_type, actor_id, metadata)
  values (run_row.organization_id, lead_row.customer_id, lead_row.id, 'LEAD_REQUIREMENTS_UPDATED', null,
    jsonb_build_object('source', 'AI_CALL', 'call_id', run_row.call_id, 'summary', change_summary));
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    branch_id, metadata)
  values (run_row.organization_id, null, 'lead.ai_fields_filled', 'lead', lead_row.id::text,
    lead_row.branch_id, jsonb_build_object('lead_id', lead_row.id, 'call_id', run_row.call_id,
      'extraction_run_id', run_row.id, 'filled', patch,
      'before', before_json, 'interested_model_before', lead_row.interested_model));
  return array(select jsonb_object_keys(patch));
end;
$$;

-- Empties a field again. False when AI did not fill it or it was undone before.
create function app_private.clear_ai_filled_field(target_extraction_run_id uuid, target_field_key text)
returns boolean language plpgsql security definer set search_path to '' as $$
declare
  review_row record;
begin
  select v.id, v.applied_value, er.lead_id, er.call_id, er.organization_id, l.branch_id, l.customer_id
  into review_row
  from public.ai_field_reviews v
  join public.ai_extraction_runs er on er.id = v.extraction_run_id
  join public.leads l on l.id = er.lead_id
  where v.extraction_run_id = target_extraction_run_id and v.field_key = target_field_key
    and v.decision = 'APPLIED' and v.reviewed_by is null
  for update of v, l;
  if not found then return false; end if;
  if app_private.ai_fillable_value(review_row.lead_id, target_field_key)
      is distinct from review_row.applied_value then
    raise exception using errcode = 'PT409', message = 'AI_FIELD_CHANGED_SINCE';
  end if;
  if target_field_key = 'interested_model' then
    update public.leads set interested_model = null, updated_at = now() where id = review_row.lead_id;
  else
    -- The key is one of the fixed names ai_fillable_value accepts, else the value above is null.
    execute format('update public.lead_requirements set %I = %s, version = version + 1,
      updated_by = auth.uid(), updated_at = now() where lead_id = $1', target_field_key,
      case when target_field_key = 'competitors' then '''{}''' else 'null' end)
    using review_row.lead_id;
  end if;
  update public.ai_field_reviews set decision = 'REJECTED', applied_value = null,
    reviewed_by = auth.uid(), reviewed_at = now()
  where id = review_row.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    branch_id, metadata)
  values (review_row.organization_id, auth.uid(), 'lead.ai_field_undone', 'lead',
    review_row.lead_id::text, review_row.branch_id, jsonb_build_object('lead_id', review_row.lead_id,
      'call_id', review_row.call_id, 'field_key', target_field_key, 'value', review_row.applied_value));
  return true;
end;
$$;

create function public.undo_ai_filled_field(target_extraction_run_id uuid, target_field_key text)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  run_row public.ai_extraction_runs%rowtype;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  select * into run_row from public.ai_extraction_runs where id = target_extraction_run_id;
  if not found or run_row.lead_id is null
    or not app_private.has_permission(run_row.organization_id, 'lead.update')
    or not app_private.can_access_lead(run_row.lead_id) then
    raise exception using errcode = '42501', message = 'LEAD_UPDATE_PERMISSION_REQUIRED';
  end if;
  return jsonb_build_object('lead_id', run_row.lead_id, 'field_key', target_field_key,
    'undone', app_private.clear_ai_filled_field(target_extraction_run_id, target_field_key));
end;
$$;

-- The fields of a lead that still hold what AI filled in.
create function public.get_lead_ai_filled_fields(target_lead_id uuid)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare
  org uuid;
begin
  select organization_id into org from public.leads where id = target_lead_id and deleted_at is null;
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'lead.view')
    or not app_private.can_access_lead(target_lead_id) then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('field_key', filled.field_key,
      'extraction_run_id', filled.extraction_run_id, 'call_started_at', filled.started_at))
    from (
      select distinct on (v.field_key) v.field_key, v.extraction_run_id, v.applied_value, c.started_at
      from public.ai_extraction_runs er
      join public.ai_field_reviews v on v.extraction_run_id = er.id
      left join public.calls c on c.id = er.call_id
      where er.lead_id = target_lead_id and v.decision = 'APPLIED' and v.reviewed_by is null
      order by v.field_key, v.reviewed_at desc
    ) filled
    where app_private.ai_fillable_value(target_lead_id, filled.field_key) = filled.applied_value
  ), '[]');
end;
$$;

revoke all on function app_private.ai_fillable_value(uuid, text),
  app_private.fill_empty_lead_fields(uuid), app_private.clear_ai_filled_field(uuid, text),
  public.undo_ai_filled_field(uuid, text), public.get_lead_ai_filled_fields(uuid)
  from public, anon, authenticated;
grant execute on function public.undo_ai_filled_field(uuid, text),
  public.get_lead_ai_filled_fields(uuid) to authenticated;

-- Patches to deployed functions; each must find its place exactly once.
do $$
declare
  step record;
  body text;
begin
  for step in select * from (values
    ('public.save_ai_call_analysis_result(uuid,uuid,text,jsonb,text,text,jsonb,text)',
     E'      status = ''COMPLETED'', suggestions = excluded.suggestions;\n',
     E'      status = ''COMPLETED'', suggestions = excluded.suggestions;\n'
     '    -- A paid summary is never lost because a field could not be filled.\n'
     '    begin\n'
     '      perform app_private.fill_empty_lead_fields(run_row.id)\n'
     '      from public.ai_extraction_runs run_row\n'
     '      where run_row.organization_id = job_row.organization_id and run_row.processing_job_id = job_row.id;\n'
     '    exception when others then\n'
     '      raise warning ''AI field fill failed for job %: %'', job_row.id, sqlerrm;\n'
     '    end;\n'),
    ('public.review_ai_call_fields(uuid,jsonb,uuid)',
     E'    existing_review_id := null;\n',
     E'    -- Rejecting a field AI already filled empties it again.\n'
     '    if decision_row.decision = ''REJECTED'' then\n'
     '      perform app_private.clear_ai_filled_field(extraction_record.id, decision_row.field_key);\n'
     '    end if;\n'
     '    existing_review_id := null;\n'),
    ('public.get_ai_call_field_review(uuid)',
     E'            ''applied_value'', review_row.applied_value\n',
     E'            ''applied_value'', review_row.applied_value,\n'
     '            ''filled_by_ai'', coalesce(review_row.decision = ''APPLIED'' and review_row.reviewed_by is null\n'
     '              and app_private.ai_fillable_value(lead_row.id, suggested.key) = review_row.applied_value, false)\n'),
    ('public.get_ai_call_field_review(uuid)',
     'select field_review.decision, field_review.applied_value',
     'select field_review.decision, field_review.applied_value, field_review.reviewed_by'),
    ('public.set_tenant_ai_feature(text,boolean,text)',
     '''FIELD_EXTRACTION'',', '''FIELD_EXTRACTION'', ''FIELD_AUTO_FILL'','),
    ('public.get_tenant_ai_usage(integer)',
     '''CALL_SUMMARY'', ''FIELD_EXTRACTION'',', '''CALL_SUMMARY'', ''FIELD_EXTRACTION'', ''FIELD_AUTO_FILL'','),
    ('public.get_lead_journey(uuid,timestamptz,uuid,integer)',
     'when ''LEAD_REQUIREMENTS_UPDATED'' then ''Requirements updated''',
     'when ''LEAD_REQUIREMENTS_UPDATED'' then case when activity_row.metadata ->> ''source'' = ''AI_CALL'''
     ' then ''Filled by AI from a call'' else ''Requirements updated'' end')
  ) as patches(fn, mark, replacement) loop
    body := pg_get_functiondef(step.fn::regprocedure);
    if (length(body) - length(replace(body, step.mark, ''))) / length(step.mark) <> 1 then
      raise exception 'patch missed: %', step.fn;
    end if;
    execute replace(body, step.mark, step.replacement);
  end loop;
end $$;
