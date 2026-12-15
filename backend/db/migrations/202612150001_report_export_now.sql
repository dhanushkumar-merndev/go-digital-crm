-- Reports: a requested export is built at once. Until now the worker only built exports in its
-- per-minute pass, so a report took up to a minute and the page looked stuck until a refresh.
-- request_report_export now queues the worker's `report-export-now` job (crm-worker); the minute
-- pass still sweeps up anything left queued. A replayed request queues nothing new (the job's
-- idempotency key is the export id). Patched from the live definition (never re-emitted).

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.request_report_export(text, uuid, uuid, text, date, date)'::regprocedure);
  old_text text := '  returning * into report_row;
';
begin
  if array_length(string_to_array(definition, old_text), 1) <> 2 then
    raise exception 'report patch: expected one match in request_report_export';
  end if;
  execute replace(definition, old_text, old_text || '  if report_row.status = ''QUEUED'' then
    perform jobs.enqueue(''report-export-now'', jsonb_build_object(''exportId'', report_row.id),
      ''report-export:'' || report_row.id, null, 2, 300);
  end if;
');
end
$patch$;
