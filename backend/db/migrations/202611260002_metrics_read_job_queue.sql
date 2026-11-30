-- Lets the read-only crm_metrics login (postgres-exporter) count the job queue for the
-- Grafana "Worker & jobs" board and the JobQueueStuck / JobsFailing alerts. Only the columns
-- the counts need: never payload, result or last_error, which can carry customer data.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_metrics') then
    grant usage on schema jobs to crm_metrics;
    grant select (task, status, run_after, finished_at) on jobs.jobs to crm_metrics;
  end if;
end
$$;
