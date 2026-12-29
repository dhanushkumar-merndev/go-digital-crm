-- The dealership life cycle and the support session, as the people who do it. Rolled back.
begin;
create function pg_temp.act(who text) returns void language plpgsql as $$
declare person uuid; session uuid := gen_random_uuid();
begin
  select id into strict person from public.profiles where email = who;
  insert into auth.sessions (id, user_id, aal, created_at, updated_at) values (session, person, 'aal2', now(), now());
  perform set_config('request.jwt.claims', json_build_object('sub', person, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', session)::text, true);
end $$;
create function pg_temp.system() returns void language sql as $$
  select set_config('request.jwt.claims', '{"role":"service_role"}', true);
$$;
create temp table checks (name text, ok boolean, detail text);
create function pg_temp.answer(q text) returns text language plpgsql as $$
declare r text;
begin
  execute q into r;
  return coalesce(r, 'null');
exception when others then
  return 'refused ' || sqlerrm;
end $$;
create function pg_temp.want(what text, got text, pattern text) returns void language sql as $$
  insert into checks values (what, got ~ pattern, got);
$$;

do $$
declare
  org uuid; submission uuid; request uuid; session uuid;
  boss text := 'super-admin@demo.go-digital.invalid';
  owner text := 'business-owner@demo.go-digital.invalid';
  staff text := 'sales-consultant@demo.go-digital.invalid';
  may text;
begin
  select id into strict org from public.organizations where slug = 'go-digital-demo-test';
  may := format('select app_private.has_permission(%L, %%L)::text', org);

  -- Support session: asked for, limited, accepted, closed.
  perform pg_temp.act(boss);
  perform pg_temp.want('support longer than an hour is refused', pg_temp.answer(format(
    'select public.request_support_session(%L, %L, array[%L], 90)::text', org, 'Fix the lead form', 'area:automation')), '^refused INVALID_SUPPORT_DURATION');
  perform pg_temp.want('the Super Admin sees nothing before consent', pg_temp.answer(format(may, 'integration.manage')), '^false');
  perform pg_temp.system();
  update public.support_access_requests set status = 'REJECTED' where organization_id = org and status = 'PENDING';
  perform pg_temp.act(boss);
  perform pg_temp.want('support is requested', pg_temp.answer(format(
    'select public.request_support_session(%L, %L, array[%L], 30)::text', org, 'Fix the lead form', 'area:automation')), '^(?!refused)');
  select id into request from public.support_access_requests where organization_id = org and status = 'PENDING';
  perform pg_temp.want('the Super Admin cannot accept it', pg_temp.answer(format(
    'select public.decide_support_session_request(%L, %L, null)::text', request, 'APPROVE')), '^refused');
  perform pg_temp.act(staff);
  perform pg_temp.want('a Sales Consultant cannot accept it', pg_temp.answer(format(
    'select public.decide_support_session_request(%L, %L, null)::text', request, 'APPROVE')), '^refused');
  perform pg_temp.want('staff work before the session', pg_temp.answer(format(may, 'lead.view')), '^true');
  perform pg_temp.act(owner);
  perform pg_temp.want('the Business Owner accepts', pg_temp.answer(format(
    'select public.decide_support_session_request(%L, %L, null)::text', request, 'APPROVE')), '^(?!refused)');
  insert into checks select 'the dealership is in maintenance', status = 'SUPPORT_MAINTENANCE', status::text
    from public.organizations where id = org;
  perform pg_temp.act(staff);
  perform pg_temp.want('staff are blocked during support', pg_temp.answer(format(may, 'lead.view')), '^false');
  select id into session from public.support_sessions where organization_id = org order by starts_at desc limit 1;
  perform pg_temp.act(boss);
  perform pg_temp.want('an open session alone gives nothing', pg_temp.answer(format(may, 'integration.manage')), '^false');
  perform public.enter_support_call(session, 'automation', 'get_admin_automations');
  perform pg_temp.want('support has what was accepted', pg_temp.answer(format(may, 'integration.manage')), '^true');
  perform pg_temp.want('and nothing else', pg_temp.answer(format(may, 'finance.view')), '^false');
  perform pg_temp.act('finance-manager@demo.go-digital.invalid');
  perform pg_temp.want('other staff cannot end it', pg_temp.answer(format(
    'select public.end_support_session(%L, %L)::text', session, 'Please stop')), '^refused');
  perform pg_temp.act(owner);
  perform pg_temp.want('the owner still sees the session', pg_temp.answer(format(
    'select count(*)::text from public.support_sessions s where s.id = %L and app_private.is_tenant_support_controller(s.organization_id)', session)), '^1');
  perform pg_temp.want('the Business Owner ends it', pg_temp.answer(format(
    'select public.end_support_session(%L, %L)::text', session, 'Fixed, thank you')), '^(?!refused)');
  insert into checks select 'the dealership works again', status = 'ACTIVE', status::text
    from public.organizations where id = org;
  perform pg_temp.act(boss);
  perform pg_temp.want('support has no access after it ends', pg_temp.answer(format(may, 'integration.manage')), '^false');
  perform pg_temp.act(staff);
  perform pg_temp.want('staff work again', pg_temp.answer(format(may, 'lead.view')), '^true');

  -- Suspended and restored.
  perform pg_temp.system();
  update public.organizations set status = 'SUSPENDED' where id = org;
  perform pg_temp.act(staff);
  perform pg_temp.want('a suspended dealership is blocked', pg_temp.answer(format(may, 'lead.view')), '^false');
  perform pg_temp.system();
  update public.organizations set status = 'ACTIVE' where id = org;

  -- Onboarding: under review, changes asked, approved.
  insert into public.organization_onboarding_submissions (organization_id, version, organization_name,
      legal_name, gst_number, dealer_information, status, submitted_by, submitted_at)
    select org, 900, 'Life cycle test', 'Life Cycle Test Pvt Ltd', '29ABCDE1234F1Z5', '{}', 'SUBMITTED', p.id, now()
    from public.profiles p where p.email = owner
    returning id into submission;
  update public.organizations set status = 'UNDER_REVIEW' where id = org;
  update public.organization_onboarding_submissions set status = 'SUBMITTED' where id = submission;
  perform pg_temp.act(owner);
  perform pg_temp.want('no CRM while under review', pg_temp.answer(format(may, 'lead.view')), '^false');
  perform pg_temp.want('the owner cannot approve themselves', pg_temp.answer(format(
    'select public.review_tenant_onboarding(%L, %L, %L, gen_random_uuid(), %L)::text', submission, 'APPROVE', 'Looks fine to me', '[]')), '^refused');
  perform pg_temp.act(boss);
  perform pg_temp.want('changes are asked for', pg_temp.answer(format(
    'select public.review_tenant_onboarding(%L, %L, %L, gen_random_uuid(), %L)::text', submission, 'REQUEST_CHANGES', 'GST certificate is not readable', '[]')), 'CHANGES_REQUIRED');
  perform pg_temp.system();
  update public.organizations set status = 'UNDER_REVIEW' where id = org;
  update public.organization_onboarding_submissions set status = 'SUBMITTED' where id = submission;
  perform pg_temp.act(boss);
  perform pg_temp.want('the Super Admin approves', pg_temp.answer(format(
    'select public.review_tenant_onboarding(%L, %L, %L, gen_random_uuid(), %L)::text', submission, 'APPROVE', 'Documents checked', '[]')), 'ACTIVE');
  perform pg_temp.want('the same submission cannot be approved twice', pg_temp.answer(format(
    'select public.review_tenant_onboarding(%L, %L, %L, gen_random_uuid(), %L)::text', submission, 'APPROVE', 'Documents checked', '[]')), '^refused');
  perform pg_temp.act(staff);
  perform pg_temp.want('staff can work once active', pg_temp.answer(format(may, 'lead.view')), '^true');
end $$;
select case when ok then 'PASS ' else 'FAIL ' end || name || case when ok then '' else ': ' || detail end from checks;
do $$ begin
  if exists (select 1 from checks where not ok) then raise exception 'platform life cycle checks failed'; end if;
end $$;
rollback;
