-- Support that can fix things: only accepted areas, only their functions, all of it recorded. Rolled back.
begin;
create function pg_temp.act(who text) returns void language plpgsql as $$
declare person uuid; session uuid := gen_random_uuid();
begin
  select id into strict person from public.profiles where email = who;
  insert into auth.sessions (id, user_id, aal, created_at, updated_at) values (session, person, 'aal2', now(), now());
  perform set_config('request.jwt.claims', json_build_object('sub', person, 'role', 'authenticated', 'aal', 'aal2', 'session_id', session)::text, true);
  perform pg_temp.leave();
end $$;
-- What the end of each request does in crm-api.
create function pg_temp.leave() returns void language sql as $$
  select set_config('app.support_session', '', true), set_config('app.support_organization', '', true), set_config('app.support_area', '', true);
$$;
create temp table checks (n serial, name text, ok boolean, detail text);
create function pg_temp.answer(q text) returns text language plpgsql as $$
declare r text;
begin
  execute q into r;
  return coalesce(r, 'null');
exception when others then
  return 'refused ' || sqlstate || ' ' || sqlerrm;
end $$;
create function pg_temp.want(what text, got text, pattern text) returns void language sql as $$
  insert into checks (name, ok, detail) values (what, got ~ pattern, left(got, 200));
$$;
-- One call the way crm-api makes it: the gate, then the function, then the transaction ends.
create function pg_temp.support(session uuid, area text, fn text, args text) returns text language plpgsql as $$
declare r text;
begin
  begin
    perform public.enter_support_call(session, area, fn);
    execute format('select to_jsonb(x)::text from public.%I(%s) x limit 1', fn, args) into r;
  exception when others then
    r := 'refused ' || sqlstate || ' ' || sqlerrm;
  end;
  perform pg_temp.leave();
  return coalesce(r, 'null');
end $$;

do $$
declare
  org uuid; other uuid; request uuid; session uuid; branch uuid; got text; fn text; a record;
  boss text := 'super-admin@demo.go-digital.invalid';
  owner text := 'business-owner@demo.go-digital.invalid';
begin
  select id into strict org from public.organizations where slug = 'go-digital-demo-test';
  select id into strict other from public.organizations where id <> org and status = 'ACTIVE' order by id limit 1;
  update public.support_access_requests set status = 'REJECTED' where status = 'PENDING';

  perform pg_temp.act(boss);
  perform pg_temp.want('a permission key is no longer accepted', pg_temp.answer(format(
    'select public.request_support_session(%L, %L, array[%L], 30)::text', org, 'Fix the lead form', 'finance.view')), '^refused 22023 INVALID_SUPPORT_CAPABILITIES');
  perform pg_temp.want('areas are listed in plain words', pg_temp.answer('select string_agg(module, '','') from public.list_support_capabilities()'), '^Branches,Teams');
  perform public.request_support_session(org, 'Fix the branch and the teams', array['area:branches', 'area:teams', 'area:lists', 'area:custom_fields', 'area:health'], 30);
  select id into request from public.support_access_requests where organization_id = org and status = 'PENDING';
  perform pg_temp.want('no access before it is accepted', coalesce(public.get_support_workspace_access(request) ->> 'session', 'none'), '^none$');

  perform pg_temp.act(owner);
  perform public.decide_support_session_request(request, 'APPROVE', null);
  select id into session from public.support_sessions where request_id = request;
  perform pg_temp.want('the owner cannot use the gate', pg_temp.support(session, 'branches', 'get_branch_administration_page', ''), '^refused 42501 SUPPORT_CALL_DENIED');

  perform pg_temp.act(boss);
  perform pg_temp.want('the accepted areas are listed', jsonb_array_length(public.get_support_workspace_access(request) -> 'areas')::text, '^5$');
  perform pg_temp.want('without the gate there is no dealership', coalesce(app_private.current_tenant_organization()::text, 'none'), '^none$');
  perform pg_temp.want('without the gate there is no permission', app_private.has_permission(org, 'branch.manage')::text, '^false');
  perform pg_temp.want('without the gate there is no access to records', app_private.can_access_organization(org)::text, '^false');
  perform pg_temp.want('an area that was not accepted', pg_temp.support(session, 'automation', 'get_admin_automations', ''), '^refused 42501 SUPPORT_AREA_NOT_ACCEPTED');
  perform pg_temp.want('a made-up area', pg_temp.support(session, 'everything', 'get_admin_automations', ''), '^refused 42501 SUPPORT_AREA_NOT_ACCEPTED');
  perform pg_temp.want('a function of another area', pg_temp.support(session, 'branches', 'get_custom_field_administration_page', ''), '^refused 42501 SUPPORT_CALL_NOT_ALLOWED');
  foreach fn in array array['tenant_user_reset_mfa', 'unlock_user_login', 'get_leads', 'assign_lead', 'save_sign_in_rules', 'remove_integration_connection', 'save_delegated_role', 'enter_support_call'] loop
    perform pg_temp.want('never: ' || fn, pg_temp.support(session, 'teams', fn, ''), '^refused 42501 SUPPORT_CALL_NOT_ALLOWED');
  end loop;

  -- Every page an area opens really opens.
  for a in select x.area, f from app_private.support_areas x, unnest(x.functions) f
           where x.area <> 'automation' and f ~ '^get_' and f not in ('get_admin_automation') order by 1, 2 loop
    perform pg_temp.want('opens: ' || a.area || ' / ' || a.f, pg_temp.support(session, a.area, a.f, ''), '^(?!refused)');
  end loop;

  -- Changes land in the right dealership and are recorded.
  select id into branch from public.branches where organization_id = org and active and deleted_at is null order by name limit 1;
  perform pg_temp.want('a wrong phone number is corrected', (select pg_temp.support(session, 'branches', 'update_branch', format(
    '%L, %L, %L, %L, %L::jsonb, ''+918012345678'', %L, %L, %L::jsonb, %L, %L::numeric, %L::numeric, true, gen_random_uuid()',
    b.id, b.version, b.name, b.code, b.address, b.contact_email, b.timezone, b.working_hours, b.showroom_category, b.latitude, b.longitude)) from public.branches b where b.id = branch), '^(?!refused)');
  perform pg_temp.want('and saved', (select contact_phone from public.branches where id = branch), '8012345678');

  got := pg_temp.support(session, 'teams', 'create_team', format('%L, ''Support made team'', null, ''ROUND_ROBIN'', ''ROUND_ROBIN'', gen_random_uuid()', branch));
  perform pg_temp.want('a team is added', got, '^(?!refused)');
  perform pg_temp.want('in that dealership only', (select string_agg(organization_id::text, ',') from public.teams where name = 'Support made team'), '^' || org || '$');
  perform pg_temp.want('a custom field is added', pg_temp.support(session, 'custom_fields', 'create_custom_field_definition', 'target_module := ''leads'', target_field_key := ''support_made'', target_label := ''Support made'', target_field_type := ''TEXT'', target_options := ''[]'', target_required := false, target_request_id := gen_random_uuid()'), '^(?!refused)');
  perform pg_temp.want('the first-call alert is changed', pg_temp.support(session, 'teams', 'update_lead_alert_settings', '45'), '^(?!refused)');
  perform pg_temp.want('a branch of another dealership is refused', pg_temp.support(session, 'teams', 'create_team', format('%L, ''Wrong place'', null, ''ROUND_ROBIN'', ''ROUND_ROBIN'', gen_random_uuid()',
    (select id from public.branches where organization_id = other and deleted_at is null limit 1))), '^refused');
  perform pg_temp.want('every change is in the audit log', (select string_agg(distinct metadata ->> 'change', ',' order by metadata ->> 'change') from public.audit_logs
    where organization_id = org and action = 'support.changed' and metadata ->> 'support_session_id' = session::text), '^create_custom_field_definition,create_team,update_branch,update_lead_alert_settings$');
  perform pg_temp.want('looking is not logged as a change', (select count(*)::text from public.audit_logs where action = 'support.changed' and metadata ->> 'change' like 'get_%'), '^0$');

  -- The hour.
  update public.support_sessions set starts_at = now() - interval '40 minutes', expires_at = now() - interval '1 second' where id = session;
  perform pg_temp.want('nothing after the time is over', pg_temp.support(session, 'branches', 'get_branch_administration_page', ''), '^refused 42501 SUPPORT_SESSION_OVER');
  update public.support_sessions set starts_at = now() - interval '5 minutes', expires_at = now() + interval '20 minutes' where id = session;
  perform pg_temp.want('works again inside the time', pg_temp.support(session, 'branches', 'get_branch_administration_page', ''), '^(?!refused)');
  perform pg_temp.act(owner);
  perform public.end_support_session(session, 'Thank you, all fixed');
  perform pg_temp.act(boss);
  perform pg_temp.want('nothing after the owner ends it', pg_temp.support(session, 'branches', 'get_branch_administration_page', ''), '^refused 42501 SUPPORT_SESSION_OVER');
end $$;
select case when ok then 'ok   ' else 'FAIL ' end || name || case when ok then '' else ' -> ' || coalesce(detail, 'null') end from checks order by n;
do $$ begin if exists (select 1 from checks where ok is not true) then raise exception 'support checks failed'; end if; end $$;
rollback;
