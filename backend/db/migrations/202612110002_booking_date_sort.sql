-- Bookings can be sorted by booking date (created_at) both ways, so the Booking
-- date column header sorts like every other date column (owner, 2026-12-11).
--
-- Both list implementations are patched from their live definitions: each place
-- that orders by updated:asc gains created:desc and created:asc next to it, and the
-- sort whitelist accepts the two new keys. Nothing else in the bodies changes.

do $migration$
declare
  target regprocedure;
  body text;
  patched text;
begin
  foreach target in array array[
    'app_private.get_sales_consultant_booking_workspace_page(uuid,uuid,uuid[],boolean,text,text,integer,integer,text,text,uuid,date,date)'::regprocedure,
    'public.get_sales_booking_workspace_page_legacy(text,text,integer,integer,text,text,uuid,date,date)'::regprocedure
  ] loop
    body := pg_get_functiondef(target);
    if position('created:desc' in body) > 0 then
      continue;
    end if;
    patched := regexp_replace(
      body,
      E'( *)case when target_sort = ''updated:asc'' then ([a-z_]+)\\.updated_at end asc,',
      E'\\1case when target_sort = ''updated:asc'' then \\2.updated_at end asc,\n'
        || E'\\1case when target_sort = ''created:desc'' then \\2.created_at end desc,\n'
        || E'\\1case when target_sort = ''created:asc'' then \\2.created_at end asc,',
      'g'
    );
    patched := replace(
      patched,
      E'''delivery:asc'', ''delivery:desc'', ''customer:asc'', ''customer:desc''\n',
      E'''delivery:asc'', ''delivery:desc'', ''customer:asc'', ''customer:desc'',\n      ''created:desc'', ''created:asc''\n'
    );
    if patched = body
      or position('''created:asc''' in patched) = 0
      or position('created_at end desc' in patched) = 0 then
      raise exception 'booking date sort patch did not apply to %', target;
    end if;
    execute patched;
  end loop;
end
$migration$;
