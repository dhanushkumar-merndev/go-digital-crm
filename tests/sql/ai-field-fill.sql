-- AI fills empty lead fields after a call summary, and Undo (2026-12-24). Demo users, rolled back.
--
--   npm run test:ai-fill:sql

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;

create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
  return 'ok  ' || label;
end;
$$;
create function pg_temp.expect_error(statement text, message text, label text) returns text language plpgsql as $$
begin
  begin
    execute statement;
  exception when others then
    if sqlerrm = message then return 'ok  ' || label; end if;
    raise exception 'FAILED: % (got %)', label, sqlerrm;
  end;
  raise exception 'FAILED: % (no error)', label;
end;
$$;
create function pg_temp.act_as(user_id uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', (select s.id from auth.sessions s where s.user_id = act_as.user_id
      order by s.created_at desc limit 1))::text, true);
$$;
create function pg_temp.as_service() returns void language sql as $$
  select set_config('request.jwt.claims', '{"role":"service_role"}', true);
$$;

select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)' \gset
select id as ca from public.profiles where email = 'client-admin@demo.go-digital.invalid' \gset
select id as tc from public.profiles where email = 'telecaller-bdc@demo.go-digital.invalid' \gset
select id as other from public.profiles where email = 'telecaller-bdc-3@demo.go-digital.invalid' \gset
insert into auth.sessions (id, user_id, aal, created_at, updated_at)
select gen_random_uuid(), u, 'aal2', now(), now() from unnest(array[:'ca', :'tc', :'other']::uuid[]) u;
select pg_temp.as_service();
delete from public.organization_ai_feature_settings where organization_id = :'org';

-- A lead, its call and a recording waiting for its analysis, saved through the worker's own function.
create function pg_temp.new_lead(model text) returns uuid language plpgsql as $$
declare new_id uuid; base public.leads%rowtype;
begin
  select * into base from public.leads where assigned_user_id =
    (select id from public.profiles where email = 'telecaller-bdc@demo.go-digital.invalid')
    and lifecycle_status = 'Contacted' and deleted_at is null limit 1;
  insert into public.leads (organization_id, branch_id, team_id, assigned_user_id, source,
    customer_name, phone, normalized_phone, interested_model, lifecycle_status)
  values (base.organization_id, base.branch_id, base.team_id, base.assigned_user_id,
    base.source, 'ZZ Fill', '+919811100077', '9811100077', model, 'Contacted') returning id into new_id;
  return new_id;
end;
$$;
create function pg_temp.analyse(lead uuid, suggestions jsonb) returns uuid language plpgsql as $$
declare c uuid; rec uuid; job uuid; lease uuid := gen_random_uuid(); l public.leads%rowtype;
begin
  perform pg_temp.as_service();
  select * into l from public.leads where id = lead;
  insert into public.calls (organization_id, branch_id, team_id, lead_id, assigned_user_id, call_source,
    direction, status, started_at)
  values (l.organization_id, l.branch_id, l.team_id, l.id, l.assigned_user_id, 'PERSONAL_MANUAL',
    'OUTBOUND', 'COMPLETED', now()) returning id into c;
  insert into public.call_recordings (organization_id, call_id, source, status)
  values (l.organization_id, c, 'MANUAL_UPLOAD', 'PENDING') returning id into rec;
  insert into public.ai_call_processing_jobs (organization_id, branch_id, call_id, recording_id, status,
    lease_token, lease_expires_at)
  values (l.organization_id, l.branch_id, c, rec, 'PROCESSING', lease, now() + interval '5 minutes')
  returning id into job;
  insert into public.call_transcripts (organization_id, call_id, processing_job_id, status)
  values (l.organization_id, c, job, 'PROCESSING');
  if not public.save_ai_call_analysis_result(job, lease, 'AGENT: hello',
    '[{"speaker":"AGENT","text":"hello"}]', 'TEST', 'A short summary', suggestions, 'test') then
    raise exception 'analysis not saved';
  end if;
  return (select id from public.ai_extraction_runs where processing_job_id = job);
end;
$$;
\set all '{"customer_name":"Wrong Name","phone":"9000000001","temperature":"HOT","lifecycle_status":"Lost","lost_reason":"Price","next_followup_at":"2027-01-05T10:00:00Z","interested_model":"Honda Elevate","variant":"ZX CVT","budget_max":1800000,"purchase_timeline":"This month","finance_required":false,"exchange_required":true,"test_drive_required":true,"competitors":["Hyundai Creta"]}'

-- ------------------------------------------------------------------ an empty lead
select pg_temp.new_lead(null) as l1 \gset
select coalesce(temperature::text, '') as temp_before from public.leads where id = :'l1' \gset
select pg_temp.analyse(:'l1', :'all') as r1 \gset
select pg_temp.expect(interested_model = 'Honda Elevate', 'an empty model is filled') from public.leads where id = :'l1';
select pg_temp.expect(variant = 'ZX CVT' and budget_max = 1800000 and purchase_timeline = 'This month'
  and finance_required is false and exchange_required and test_drive_required and competitors = '{Hyundai Creta}',
  'the seven empty requirement fields are filled') from public.lead_requirements where lead_id = :'l1';
select pg_temp.expect(customer_name = 'ZZ Fill' and phone = '+919811100077' and lifecycle_status = 'Contacted'
  and temperature::text is not distinct from nullif(:'temp_before', '')::text and lost_reason is null and next_followup_at is null,
  'name, phone, stage, temperature, lost reason and follow-up are not touched') from public.leads where id = :'l1';
select pg_temp.expect(count(*) = 8 and bool_and(reviewed_by is null and decision = 'APPLIED'), 'eight fields are marked as filled by AI')
from public.ai_field_reviews where extraction_run_id = :'r1';
select pg_temp.expect(count(*) = 1, 'the fill is in the audit log') from public.audit_logs
where action = 'lead.ai_fields_filled' and resource_id = :'l1';

select pg_temp.act_as(:'tc');
select pg_temp.expect(jsonb_array_length(public.get_lead_ai_filled_fields(:'l1')) = 8, 'the telecaller sees eight marks on the lead');
select pg_temp.expect((select count(*) = 8 from jsonb_array_elements(public.get_ai_call_field_review(
    (select call_id from public.ai_extraction_runs where id = :'r1')) -> 'extraction' -> 'fields') f
  where (f ->> 'filled_by_ai')::boolean), 'the review screen marks the same eight');
select pg_temp.expect((select count(*) = 6 from jsonb_array_elements(public.get_ai_call_field_review(
    (select call_id from public.ai_extraction_runs where id = :'r1')) -> 'extraction' -> 'fields') f
  where f ->> 'decision' = 'PENDING'), 'the other six still wait for a person');
select pg_temp.expect(public.get_lead_journey(:'l1', null, null, 50)::text like '%Filled by AI from a call%', 'the timeline says AI filled it');

-- ------------------------------------------------------------------ undo
select public.undo_ai_filled_field(:'r1', 'variant') as u \gset
select pg_temp.expect((:'u'::jsonb ->> 'undone')::boolean and variant is null and budget_max = 1800000, 'Undo empties that field only')
from public.lead_requirements where lead_id = :'l1';
select public.undo_ai_filled_field(:'r1', 'competitors'), public.undo_ai_filled_field(:'r1', 'interested_model') \gset u_
select pg_temp.expect((select competitors = '{}' from public.lead_requirements where lead_id = :'l1')
  and (select interested_model is null from public.leads where id = :'l1'), 'a list and the model can be undone');
select pg_temp.expect(not (public.undo_ai_filled_field(:'r1', 'variant') ->> 'undone')::boolean, 'a second Undo does nothing');
select pg_temp.expect(not (public.undo_ai_filled_field(:'r1', 'phone') ->> 'undone')::boolean, 'a field AI did not fill cannot be undone');
select pg_temp.expect(jsonb_array_length(public.get_lead_ai_filled_fields(:'l1')) = 5, 'the undone marks are gone');
select pg_temp.expect(count(*) = 3 and bool_and(actor_id = :'tc'), 'each Undo is audited') from public.audit_logs
where action = 'lead.ai_field_undone' and resource_id = :'l1';

select public.update_lead_requirements(:'l1', (select version from public.lead_requirements where lead_id = :'l1'),
  app_private.lead_requirements_json(:'l1') || '{"budget_max":2000000}', gen_random_uuid()) as saved \gset
select pg_temp.expect_error(format('select public.undo_ai_filled_field(%L, ''budget_max'')', :'r1'), 'AI_FIELD_CHANGED_SINCE', 'a value a person changed is not undone');
select pg_temp.expect(public.get_lead_ai_filled_fields(:'l1')::text not like '%budget_max%', 'and it loses the mark');

select pg_temp.act_as(:'other');
select pg_temp.expect_error(format('select public.undo_ai_filled_field(%L, ''finance_required'')', :'r1'), 'LEAD_UPDATE_PERMISSION_REQUIRED', 'another telecaller cannot undo');
select pg_temp.expect_error(format('select public.get_lead_ai_filled_fields(%L)', :'l1'), 'PERMISSION_DENIED', 'nor see the marks');

-- ------------------------------------------------------------------ a second call on the same lead
select pg_temp.analyse(:'l1', '{"variant":"ZX CVT","budget_max":900000,"finance_required":true,"purchase_timeline":"Next year"}') as r2 \gset
select pg_temp.expect(variant is null, 'an undone value is not filled again') from public.lead_requirements where lead_id = :'l1';
select pg_temp.expect(budget_max = 2000000 and finance_required is false and purchase_timeline = 'This month', 'existing values, also a No, are never replaced')
from public.lead_requirements where lead_id = :'l1';
select pg_temp.analyse(:'l1', '{"variant":"VX MT"}') as r3 \gset
select pg_temp.expect(variant = 'VX MT', 'a different value may still fill the empty field') from public.lead_requirements where lead_id = :'l1';
select pg_temp.act_as(:'tc');
select public.review_ai_call_fields(:'r3', '[{"field_key":"variant","decision":"REJECTED"}]', gen_random_uuid()) as rv \gset
select pg_temp.expect(variant is null, 'Reject on the review screen empties it too') from public.lead_requirements where lead_id = :'l1';
select public.review_ai_call_fields(:'r1', '[{"field_key":"temperature","decision":"APPLIED"}]', gen_random_uuid()) as rv \gset
select pg_temp.expect(temperature = 'HOT', 'the reviewed fields still work as before') from public.leads where id = :'l1';

-- ------------------------------------------------------------------ rules
select pg_temp.as_service();
select pg_temp.new_lead('Honda City') as l2 \gset
select pg_temp.analyse(:'l2', '{"interested_model":"Honda Elevate","variant":"ZX CVT","exchange_required":true}') as r4 \gset
select pg_temp.expect((select interested_model = 'Honda City' from public.leads where id = :'l2')
  and (select variant is null and exchange_required from public.lead_requirements where lead_id = :'l2'), 'a variant of another model is left as a suggestion');
select pg_temp.new_lead('Elevate') as l3 \gset
select pg_temp.analyse(:'l3', '{"interested_model":"Honda Elevate","variant":"ZX CVT"}') as r5 \gset
select pg_temp.expect(variant = 'ZX CVT', 'the same model written longer counts as the same') from public.lead_requirements where lead_id = :'l3';
select pg_temp.new_lead('Amaze') as l4 \gset
insert into public.lead_requirements (lead_id, organization_id, budget_min) values (:'l4', :'org', 500000);
select pg_temp.analyse(:'l4', '{"budget_max":900000}') as r6 \gset
select pg_temp.expect(budget_max is null, 'a budget with a lower end is not empty') from public.lead_requirements where lead_id = :'l4';
select pg_temp.new_lead(null) as l5 \gset
update public.leads set lifecycle_status = 'Lost', lost_reason = 'Price' where id = :'l5';
select pg_temp.analyse(:'l5', :'all') as r7 \gset
select pg_temp.expect(interested_model is null, 'a lost lead is left alone') from public.leads where id = :'l5';

-- ------------------------------------------------------------------ the switch
select pg_temp.act_as(:'tc');
select pg_temp.expect_error('select public.set_tenant_ai_feature(''FIELD_AUTO_FILL'', false, ''Not for us'')', 'TENANT_CONFIGURATION_ACCESS_REQUIRED', 'a telecaller cannot change the switch');
select pg_temp.act_as(:'ca');
select pg_temp.expect(public.get_tenant_ai_usage(30)::text like '%FIELD_AUTO_FILL%', 'the switch is on the Credits & Usage page');
select public.set_tenant_ai_feature('FIELD_AUTO_FILL', false, 'Not for us') as sw \gset
select pg_temp.as_service();
select pg_temp.new_lead(null) as l6 \gset
select pg_temp.analyse(:'l6', :'all') as r8 \gset
select pg_temp.expect((select interested_model is null from public.leads where id = :'l6')
  and not exists (select 1 from public.lead_requirements where lead_id = :'l6')
  and (select suggestions ? 'budget_max' from public.ai_extraction_runs where id = :'r8'), 'switched off: nothing is filled, the suggestions stay');
rollback;
