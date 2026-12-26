-- An Executive can open a case nobody has taken: every "permissions" answer is true or false,
-- never empty (an empty one makes the page refuse the whole case). Rolled back.
begin;
create function pg_temp.act(e text) returns void language plpgsql as $$ declare u uuid; sid uuid:=gen_random_uuid(); begin select id into u from public.profiles where email=e; insert into auth.sessions(id,user_id,aal,created_at,updated_at) values(sid,u,'aal2',now(),now()); perform set_config('request.jwt.claims',json_build_object('sub',u,'role','authenticated','aal','aal2','session_id',sid)::text,true); end $$;
create temp table result (desk text, checked int, bad int);
do $$
declare
  desk record;
  target uuid;
  answer jsonb;
  n int;
  bad int;
begin
  for desk in select * from (values
    ('finance', 'finance_cases', 'get_finance_case_detail', 'finance-executive'),
    ('insurance', 'insurance_cases', 'get_insurance_case_detail', 'insurance-executive'),
    ('rto', 'rto_cases', 'get_rto_case_detail', 'rto-executive'),
    ('exchange', 'exchange_cases', 'get_exchange_case_detail', 'exchange-executive'),
    ('delivery', 'delivery_cases', 'get_delivery_case_detail', 'delivery-executive'),
    ('care', 'customer_care_cases', 'get_care_case_detail', 'customer-relationship-executive'),
    ('accessories', 'accessory_fitment_jobs', 'get_accessory_job_detail', 'accessories-executive')
  ) d(name, tbl, fn, who) loop
    perform pg_temp.act(desk.who || '@demo.go-digital.invalid');
    n := 0; bad := 0;
    for target in execute format(
      'select c.id from public.%I c join public.profiles p on p.id = auth.uid()
        where c.organization_id = p.organization_id and c.assigned_user_id is null
          and app_private.can_access_branch(c.organization_id, c.branch_id) limit 40', desk.tbl) loop
      execute format('select public.%I($1)', desk.fn) into answer using target;
      n := n + 1;
      -- The accessories job keeps its rights at the top level, the other desks under "permissions".
      if exists (select 1 from jsonb_each(answer || coalesce(answer->'permissions', '{}'))  p
                  where p.key ~ '^(can|is)_' and p.value = 'null'::jsonb)
        or not (answer || coalesce(answer->'permissions', '{}')) ? 'can_work' then
        bad := bad + 1;
      end if;
    end loop;
    insert into result values (desk.name, n, bad);
  end loop;
  perform pg_temp.act('rto-executive@demo.go-digital.invalid');
  if exists (select 1 from jsonb_path_query(public.get_rto_plate_rc_page(), '$.**.can_work') w
              where w = 'null'::jsonb) then
    raise exception 'the Plates & RC list has an empty can_work';
  end if;
  if exists (select 1 from result where result.bad > 0) then
    raise exception 'untaken cases cannot be opened: %',
      (select string_agg(r.desk || ' ' || r.bad, ', ') from result r where r.bad > 0);
  end if;
  if (select count(*) from result where checked > 0) < 4 then
    raise exception 'too few desks have an untaken case to check';
  end if;
end $$;
select * from result;
rollback;
