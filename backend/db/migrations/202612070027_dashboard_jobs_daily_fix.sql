-- get_platform_dashboard_insights (202612070026, custom ranges) counted jobs inside jsonb_agg,
-- which Postgres refuses ("aggregate function calls cannot be nested", 42803), so the Super
-- Admin dashboard failed to load. Count per bucket in a subquery first, then aggregate.
-- Patched from the live definition.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_platform_dashboard_insights(integer, date, date)'::regprocedure);
  old_head text := $o$      select jsonb_agg(jsonb_build_object(
        'name', to_char(bucket.day, case when effective_days > 90 then 'Mon YY' else 'DD Mon' end),
        'done', count(job_row.id) filter (where job_row.status = 'succeeded'),
        'failed', count(job_row.id) filter (where job_row.status = 'failed')
      ) order by bucket.day)
      from (
        select gs::date as day$o$;
  new_head text := $n$      select jsonb_agg(jsonb_build_object(
        'name', to_char(job_days.day, case when effective_days > 90 then 'Mon YY' else 'DD Mon' end),
        'done', job_days.done,
        'failed', job_days.failed
      ) order by job_days.day)
      from (
      select bucket.day,
        count(job_row.id) filter (where job_row.status = 'succeeded') as done,
        count(job_row.id) filter (where job_row.status = 'failed') as failed
      from (
        select gs::date as day$n$;
  old_tail text := $o$      group by bucket.day
    ), '[]'::jsonb),
    'feed'$o$;
  new_tail text := $n$      group by bucket.day
      ) job_days
    ), '[]'::jsonb),
    'feed'$n$;
begin
  if position(') job_days' in definition) > 0 then
    return;
  end if;
  if position(old_head in definition) = 0 or position(old_tail in definition) = 0 then
    raise exception 'get_platform_dashboard_insights anchor not found: jobs_daily fix not applied';
  end if;
  execute replace(replace(definition, old_head, new_head), old_tail, new_tail);
end;
$patch$;
