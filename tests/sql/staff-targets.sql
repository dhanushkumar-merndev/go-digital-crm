-- Per-person monthly targets (migration 202612110003). Rolled back; run locally:
--   docker exec -i gdm-local-db-1 psql -X -U postgres -q < tests/sql/staff-targets.sql
begin;
create function pg_temp.expect(ok boolean, label text) returns void language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
end;
$$;
-- Access checks need a real session row (rolled back with the test).
create function pg_temp.act_as(user_id uuid) returns void language plpgsql as $$
declare session uuid := gen_random_uuid();
begin
  insert into auth.sessions (id, user_id, created_at, updated_at, aal)
  values (session, user_id, now(), now(), 'aal2'::auth.aal_level);
  perform set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', session)::text, true);
end;
$$;
-- The error message a statement raises, or null when it succeeds.
create function pg_temp.error_of(statement text) returns text language plpgsql as $$
begin
  execute statement;
  return null;
exception when others then
  return sqlerrm;
end;
$$;
create function pg_temp.user_with(target_org uuid, target_role text) returns uuid language sql as $$
  select profile_row.id from public.profiles profile_row
  join public.user_role_assignments assignment_row
    on assignment_row.user_id = profile_row.id and assignment_row.active
  join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = target_role
  where profile_row.organization_id = target_org and profile_row.active
  order by profile_row.email limit 1
$$;

create temp table ctx as
select organization_row.id as org,
  date_trunc('month', timezone('Asia/Kolkata', now()))::date as month
from public.organizations organization_row
where organization_row.name = 'Go Digital Demo Motors (Test Only)';
select pg_temp.expect((select count(*) from ctx) = 1, 'demo organization exists');

-- People: a Team Manager with a team, a consultant and a telecaller on it, and a
-- consultant on a team that manager does not manage.
create temp table who as
select ctx.org,
  team_row.manager_id as team_manager,
  team_row.id as team_id,
  (select member_row.user_id from public.team_members member_row
   join public.profiles profile_row on profile_row.id = member_row.user_id and profile_row.active
   where member_row.team_id = team_row.id and member_row.active
     and member_row.member_type = 'SALES_CONSULTANT' order by member_row.user_id limit 1) as consultant,
  (select member_row.user_id from public.team_members member_row
   join public.profiles profile_row on profile_row.id = member_row.user_id and profile_row.active
   where member_row.team_id = team_row.id and member_row.active
     and member_row.member_type = 'TELECALLER_BDC'
     and not exists (select 1 from public.team_members other
       where other.user_id = member_row.user_id and other.active and other.member_type = 'SALES_CONSULTANT')
   order by member_row.user_id limit 1) as telecaller,
  (select member_row.user_id from public.team_members member_row
   join public.teams other_team on other_team.id = member_row.team_id and other_team.active
   join public.profiles profile_row on profile_row.id = member_row.user_id and profile_row.active
   where member_row.organization_id = ctx.org and member_row.active
     and member_row.member_type = 'SALES_CONSULTANT'
     and other_team.manager_id is distinct from team_row.manager_id
     and not exists (select 1 from public.team_members mine
       join public.teams mine_team on mine_team.id = mine.team_id
       where mine.user_id = member_row.user_id and mine.active
         and mine_team.manager_id = team_row.manager_id)
   order by member_row.user_id limit 1) as outsider,
  pg_temp.user_with(ctx.org, 'showroom_manager') as sales_manager,
  pg_temp.user_with(ctx.org, 'gm_sales') as gm,
  pg_temp.user_with(ctx.org, 'business_owner') as owner
from ctx
join public.teams team_row on team_row.organization_id = ctx.org and team_row.active
where team_row.manager_id = pg_temp.user_with(ctx.org, 'team_manager')
order by team_row.id
limit 1;
select pg_temp.expect((select count(*) from who where consultant is not null and telecaller is not null
  and outsider is not null and sales_manager is not null and gm is not null and owner is not null) = 1,
  'demo people found');

-- Team Manager: own team yes, another team no, telecaller only Enquiry.
select pg_temp.act_as((select team_manager from who));
select pg_temp.expect(pg_temp.error_of(format(
  'select public.save_staff_targets(%L, %L::jsonb, gen_random_uuid())',
  (select month from ctx),
  json_build_array(
    json_build_object('user_id', (select consultant from who), 'metric', 'BOOKING', 'value', 12),
    json_build_object('user_id', (select consultant from who), 'metric', 'retail', 'value', 8),
    json_build_object('user_id', (select telecaller from who), 'metric', 'ENQUIRY', 'value', 300))
)) is null, 'team manager sets own team');
select pg_temp.expect((select count(*) from public.targets
  where organization_id = (select org from ctx) and period_start = (select month from ctx)
    and user_id in ((select consultant from who), (select telecaller from who))) = 3,
  'three target rows stored, metric upper-cased');
select pg_temp.expect(pg_temp.error_of(format(
  'select public.save_staff_targets(%L, %L::jsonb, gen_random_uuid())', (select month from ctx),
  json_build_array(json_build_object('user_id', (select outsider from who), 'metric', 'BOOKING', 'value', 5))
)) = 'STAFF_TARGET_USER_OUT_OF_SCOPE', 'team manager cannot set another team');
select pg_temp.expect(pg_temp.error_of(format(
  'select public.save_staff_targets(%L, %L::jsonb, gen_random_uuid())', (select month from ctx),
  json_build_array(json_build_object('user_id', (select telecaller from who), 'metric', 'BOOKING', 'value', 5))
)) = 'TELECALLER_TARGET_ENQUIRY_ONLY', 'telecaller gets Enquiry only');
select pg_temp.expect(pg_temp.error_of(format(
  'select public.save_staff_targets(%L, %L::jsonb, gen_random_uuid())', (select month from ctx),
  json_build_array(json_build_object('user_id', (select consultant from who), 'metric', 'BOOKING', 'value', 2.5))
)) = 'INVALID_STAFF_TARGET_VALUE', 'whole numbers only');
select pg_temp.expect(pg_temp.error_of(format(
  'select public.save_staff_targets(%L, %L::jsonb, gen_random_uuid())', ((select month from ctx) - interval '3 months')::date,
  json_build_array(json_build_object('user_id', (select consultant from who), 'metric', 'BOOKING', 'value', 5))
)) = 'STAFF_TARGET_MONTH_OUT_OF_RANGE', 'old months are closed');
select pg_temp.expect((select count(*) from public.audit_logs
  where organization_id = (select org from ctx) and action = 'target.staff_set'
    and actor_id = (select team_manager from who)) >= 1, 'target change audited');

-- The report shows the target beside the actual.
select pg_temp.expect((
  select (person->'metrics'->'BOOKING'->>'target')::numeric = 12
    and (person->'metrics'->'RETAIL'->>'target')::numeric = 8
  from jsonb_array_elements(public.get_staff_target_report((select month from ctx))->'people') person
  where person->>'user_id' = (select consultant from who)::text), 'report shows consultant targets');
select pg_temp.expect((
  select person->'metrics' ? 'ENQUIRY' and not person->'metrics' ? 'BOOKING' and person->'handoffs' ? 'retailed'
  from jsonb_array_elements(public.get_staff_target_report((select month from ctx))->'people') person
  where person->>'user_id' = (select telecaller from who)::text), 'telecaller row: Enquiry plus handoff status');
select pg_temp.expect(not exists (
  select 1 from jsonb_array_elements(public.get_staff_target_report((select month from ctx))->'people') person
  where person->>'user_id' = (select outsider from who)::text), 'team manager report is their team only');

-- Booking actual matches a direct count for the consultant.
select pg_temp.expect((
  select (person->'metrics'->'BOOKING'->>'actual')::bigint
  from jsonb_array_elements(public.get_staff_target_report((select month from ctx))->'people') person
  where person->>'user_id' = (select consultant from who)::text
) = (
  select count(*) from public.bookings booking_row
  where booking_row.organization_id = (select org from ctx)
    and booking_row.assigned_user_id = (select consultant from who)
    and booking_row.deleted_at is null and booking_row.status <> 'CANCELLED'
    and booking_row.created_at >= timezone('Asia/Kolkata', (select month from ctx)::timestamp)
    and booking_row.created_at < timezone('Asia/Kolkata', ((select month from ctx) + interval '1 month')::timestamp)
), 'booking actual matches bookings');

-- Zero clears a target.
select public.save_staff_targets((select month from ctx), json_build_array(
  json_build_object('user_id', (select consultant from who), 'metric', 'RETAIL', 'value', 0))::jsonb, gen_random_uuid());
select pg_temp.expect(not exists (select 1 from public.targets
  where user_id = (select consultant from who) and metric = 'RETAIL' and period_start = (select month from ctx)),
  'zero clears the target');

-- Sales Manager sets across the branch, including the other team.
select pg_temp.act_as((select sales_manager from who));
select pg_temp.expect(pg_temp.error_of(format(
  'select public.save_staff_targets(%L, %L::jsonb, gen_random_uuid())', (select month from ctx),
  json_build_array(json_build_object('user_id', (select outsider from who), 'metric', 'TEST_DRIVE', 'value', 20))
)) is null, 'sales manager sets any team in their branches');
select pg_temp.expect((public.get_staff_target_report((select month from ctx))->>'can_edit')::boolean,
  'sales manager can edit');

-- GM and Business Owner read, never write.
select pg_temp.act_as((select gm from who));
select pg_temp.expect(pg_temp.error_of(format(
  'select public.save_staff_targets(%L, %L::jsonb, gen_random_uuid())', (select month from ctx),
  json_build_array(json_build_object('user_id', (select consultant from who), 'metric', 'BOOKING', 'value', 1))
)) = 'STAFF_TARGET_ASSIGN_REQUIRED', 'GM cannot set targets');
select pg_temp.expect(jsonb_array_length(public.get_staff_target_report((select month from ctx))->'people') > 0
  and not (public.get_staff_target_report((select month from ctx))->>'can_edit')::boolean, 'GM reads the report');
select pg_temp.act_as((select owner from who));
select pg_temp.expect(jsonb_array_length(public.get_staff_target_report((select month from ctx))->'people') > 0,
  'Business Owner reads the report');

-- A consultant sees only their own row.
select pg_temp.act_as((select consultant from who));
select pg_temp.expect((
  select jsonb_array_length(report->'people') = 1
    and report->'people'->0->>'user_id' = (select consultant from who)::text
    and not (report->>'can_edit')::boolean
  from public.get_staff_target_report((select month from ctx)) report), 'consultant sees own row only');
select pg_temp.expect(pg_temp.error_of(format(
  'select public.save_staff_targets(%L, %L::jsonb, gen_random_uuid())', (select month from ctx),
  json_build_array(json_build_object('user_id', (select consultant from who), 'metric', 'BOOKING', 'value', 99))
)) = 'STAFF_TARGET_ASSIGN_REQUIRED', 'consultant cannot set targets');

select 'staff targets: all passed';
rollback;
