-- Reports for every role:
--   * a report can carry a period (period_from / period_to, IST dates, both optional);
--   * request_report_export takes the period, and a branch-scoped person may ask for an
--     Inventory report across "all my branches" (branch null): those rows are already limited
--     to the requester's branches by app_private.report_branch_ids. Other report kinds still
--     need organization-wide scope for "all branches", as before;
--   * the Inventory report rows use the period where it means something (requests,
--     replacements and releases, transfers, team work);
--   * the history list returns the period and the branch name.
-- Functions are patched from their live bodies; signature changes recreate and drop the old.

alter table public.report_exports
  add column if not exists period_from date,
  add column if not exists period_to date;
do $constraint$
begin
  if not exists (select 1 from pg_constraint where conname = 'report_exports_period_order') then
    alter table public.report_exports add constraint report_exports_period_order
      check (period_from is null or period_to is null or period_from <= period_to);
  end if;
end;
$constraint$;

do $migration$
declare
  definition text;
  edits text[][];
  edit text[];
begin
  -- request_report_export: period parameters, period stored, inventory "all my branches".
  if to_regprocedure('public.request_report_export(text, uuid, uuid, text, date, date)') is null then
    definition := pg_get_functiondef('public.request_report_export(text, uuid, uuid, text)'::regprocedure);
    edits := array[
      array[$o$target_file_format text DEFAULT 'CSV'::text)$o$,
            $n$target_file_format text DEFAULT 'CSV'::text, target_from date DEFAULT NULL::date, target_to date DEFAULT NULL::date)$n$],
      array[$o$  if target_branch_id is null then
    if not app_private.has_organization_wide_scope(current_organization_id) then$o$,
            $n$  if target_from is not null and target_to is not null and target_from > target_to then
    raise exception using errcode = '22023', message = 'INVALID_REPORT_PERIOD';
  end if;
  if target_branch_id is null then
    if not app_private.has_organization_wide_scope(current_organization_id)
       and normalized_key not like 'INVENTORY\_%' then$n$],
      array[$o$    organization_id, branch_id, report_key, requested_by, request_id, file_format
  ) values ($o$,
            $n$    organization_id, branch_id, report_key, requested_by, request_id, file_format,
    period_from, period_to
  ) values ($n$],
      array[$o$    upper(btrim(coalesce(target_file_format, 'CSV')))
  ) on conflict$o$,
            $n$    upper(btrim(coalesce(target_file_format, 'CSV'))), target_from, target_to
  ) on conflict$n$]
    ];
    foreach edit slice 1 in array edits loop
      if position(edit[1] in definition) = 0 then
        raise exception 'request_report_export anchor not found: %', left(edit[1], 60);
      end if;
      definition := replace(definition, edit[1], edit[2]);
    end loop;
    execute definition;
    drop function public.request_report_export(text, uuid, uuid, text);
    revoke all on function public.request_report_export(text, uuid, uuid, text, date, date) from public, anon;
    grant execute on function public.request_report_export(text, uuid, uuid, text, date, date) to authenticated;
  end if;

  -- Inventory report rows: honour the period.
  definition := pg_get_functiondef('app_private.inventory_report_rows(public.report_exports)'::regprocedure);
  if position('export_row.period_from' in definition) = 0 then
    edits := array[
      array[$o$        and request_row.created_at >= now() - interval '90 days'$o$,
            $n$        and (request_row.created_at at time zone 'Asia/Kolkata')::date
            between coalesce(export_row.period_from, current_date - 90) and coalesce(export_row.period_to, current_date)$n$],
      array[$o$        and audit_row.action in ('inventory.allocation_replaced', 'inventory.allocation_released')$o$,
            $n$        and audit_row.action in ('inventory.allocation_replaced', 'inventory.allocation_released')
        and (export_row.period_from is null or (audit_row.created_at at time zone 'Asia/Kolkata')::date >= export_row.period_from)
        and (export_row.period_to is null or (audit_row.created_at at time zone 'Asia/Kolkata')::date <= export_row.period_to)$n$],
      array[$o$        and (transfer_row.from_branch_id = any(branch_ids) or transfer_row.to_branch_id = any(branch_ids))$o$,
            $n$        and (transfer_row.from_branch_id = any(branch_ids) or transfer_row.to_branch_id = any(branch_ids))
        and (export_row.period_from is null or (transfer_row.requested_at at time zone 'Asia/Kolkata')::date >= export_row.period_from)
        and (export_row.period_to is null or (transfer_row.requested_at at time zone 'Asia/Kolkata')::date <= export_row.period_to)$n$]
    ];
    foreach edit slice 1 in array edits loop
      if position(edit[1] in definition) = 0 then
        raise exception 'inventory_report_rows anchor not found: %', left(edit[1], 60);
      end if;
      definition := replace(definition, edit[1], edit[2]);
    end loop;
    -- Team work: the 30-day window becomes the period (default still the last 30 days).
    if position($o$request_row.claimed_at >= now() - interval '30 days'$o$ in definition) = 0
       or position($o$request_row.closed_at >= now() - interval '30 days'$o$ in definition) = 0 then
      raise exception 'inventory_report_rows team anchors not found';
    end if;
    definition := replace(definition, $o$request_row.claimed_at >= now() - interval '30 days'$o$,
      $n$(request_row.claimed_at at time zone 'Asia/Kolkata')::date between coalesce(export_row.period_from, current_date - 30) and coalesce(export_row.period_to, current_date)$n$);
    definition := replace(definition, $o$request_row.closed_at >= now() - interval '30 days'$o$,
      $n$(request_row.closed_at at time zone 'Asia/Kolkata')::date between coalesce(export_row.period_from, current_date - 30) and coalesce(export_row.period_to, current_date)$n$);
    execute definition;
  end if;

  -- History list: period and branch name.
  definition := pg_get_functiondef('public.get_report_exports_page(text, integer, integer)'::regprocedure);
  if position('period_from' in definition) = 0 then
    edits := array[
      array[$o$        'created_at', created_at
      ) order by created_at desc, id desc) from page_rows)$o$,
            $n$        'created_at', created_at, 'period_from', period_from, 'period_to', period_to,
        'branch_name', (select branch_row.name from public.branches branch_row where branch_row.id = page_rows.branch_id)
      ) order by created_at desc, id desc) from page_rows)$n$]
    ];
    foreach edit slice 1 in array edits loop
      if position(edit[1] in definition) = 0 then
        raise exception 'get_report_exports_page anchor not found: %', left(edit[1], 60);
      end if;
      definition := replace(definition, edit[1], edit[2]);
    end loop;
    execute definition;
  end if;
end;
$migration$;
