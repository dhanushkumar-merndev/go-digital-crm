-- Dealerships: "1 failing connection" said nothing about which one or why. Each row now
-- carries its failing connections (provider, name, status, safe error code, last good sync,
-- last test), at most 10, and never any credential. Patched from the live definition.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_platform_dealership_page(text, text, uuid, text, date, date, text, integer, integer, text)'::regprocedure);
  old_text text := $o$      'failing_connections', page_rows.failing_connections,$o$;
  new_text text := $n$      'failing_connections', page_rows.failing_connections,
      'failing_connection_list', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', account_row.id,
          'provider_key', account_row.provider_key,
          'display_name', account_row.display_name,
          'status', account_row.status,
          'error_code', account_row.last_error_code,
          'last_sync_at', account_row.last_sync_at,
          'last_tested_at', account_row.last_tested_at,
          'updated_at', account_row.updated_at
        ) order by account_row.updated_at desc)
        from (
          select * from public.connected_accounts candidate_row
          where candidate_row.organization_id = page_rows.id and candidate_row.deleted_at is null
            and candidate_row.status::text <> 'DISABLED'
            and (candidate_row.status::text in ('ERROR', 'DISCONNECTED') or candidate_row.last_error_code is not null)
          order by candidate_row.updated_at desc
          limit 10
        ) account_row
      ), '[]'::jsonb),$n$;
begin
  if position('failing_connection_list' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_platform_dealership_page anchor not found: failing connection list not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
