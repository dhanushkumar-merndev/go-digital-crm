-- Report exports in Excel and PDF as well as CSV.
--
-- The QA checklist asks for exports in Excel and PDF. A report export now carries
-- file_format (CSV default, XLSX, PDF). request_report_export takes it as a fourth,
-- optional argument; the payload and the exports page return it, and crm-worker renders
-- the file in that format. Existing callers that pass three arguments still get CSV.

alter table public.report_exports
  add column file_format text not null default 'CSV'
  constraint report_exports_file_format_check check (file_format in ('CSV', 'XLSX', 'PDF'));

do $patch$
declare
  definition text := pg_get_functiondef('public.request_report_export(text, uuid, uuid)'::regprocedure);
  header constant text :=
    'target_request_id uuid DEFAULT gen_random_uuid())';
  insert_columns constant text :=
    '    organization_id, branch_id, report_key, requested_by, request_id' || chr(10) ||
    '  ) values (' || chr(10) ||
    '    current_organization_id, target_branch_id, normalized_key, auth.uid(), target_request_id' || chr(10) ||
    '  )';
  guard constant text :=
    '  current_organization_id := app_private.current_tenant_organization();';
begin
  if position(header in definition) = 0 or position(insert_columns in definition) = 0
    or position(guard in definition) = 0 then
    raise exception 'request_report_export anchors not found';
  end if;
  definition := replace(definition, header,
    'target_request_id uuid DEFAULT gen_random_uuid(), target_file_format text DEFAULT ''CSV''::text)');
  definition := replace(definition, insert_columns,
    '    organization_id, branch_id, report_key, requested_by, request_id, file_format' || chr(10) ||
    '  ) values (' || chr(10) ||
    '    current_organization_id, target_branch_id, normalized_key, auth.uid(), target_request_id,' || chr(10) ||
    '    upper(btrim(coalesce(target_file_format, ''CSV'')))' || chr(10) ||
    '  )');
  definition := replace(definition, guard,
    '  if upper(btrim(coalesce(target_file_format, ''CSV''))) not in (''CSV'', ''XLSX'', ''PDF'') then' || chr(10) ||
    '    raise exception using errcode = ''22023'', message = ''INVALID_REPORT_FORMAT'';' || chr(10) ||
    '  end if;' || chr(10) || guard);
  execute definition;
end;
$patch$;

-- The three-argument version would make three-argument calls ambiguous.
drop function public.request_report_export(text, uuid, uuid);
revoke all on function public.request_report_export(text, uuid, uuid, text) from public, anon;
grant execute on function public.request_report_export(text, uuid, uuid, text) to authenticated, service_role;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_report_export_payload(uuid)'::regprocedure);
  anchor constant text := 'jsonb_build_object(''report_key'', export_row.report_key, ''branch_id'', export_row.branch_id,';
begin
  if position(anchor in definition) = 0 then
    raise exception 'get_report_export_payload anchor not found';
  end if;
  execute replace(definition, anchor,
    'jsonb_build_object(''report_key'', export_row.report_key, ''file_format'', export_row.file_format, ''branch_id'', export_row.branch_id,');

  definition := pg_get_functiondef('public.get_report_exports_page(text, integer, integer)'::regprocedure);
  if position('''id'', id, ''report_key'', report_key,' in definition) = 0 then
    raise exception 'get_report_exports_page anchor not found';
  end if;
  execute replace(definition, '''id'', id, ''report_key'', report_key,',
    '''id'', id, ''report_key'', report_key, ''file_format'', file_format,');
end;
$patch$;
