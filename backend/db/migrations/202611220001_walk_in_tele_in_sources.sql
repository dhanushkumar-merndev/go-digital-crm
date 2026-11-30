-- Walk-in and Tele-in as lead sources.
--
-- The QA checklist lists Tele-in and Walk-in leads next to the portal and ad sources. Both
-- are created by hand (a customer at the showroom, an inbound phone call), so they sit with
-- Manual in the source list. Provider ingestion (ingest_provider_lead) and marketing
-- campaigns keep their own narrower lists: neither source arrives from a provider or an ad.
--
-- 1. The three CHECK constraints that hold the canonical list accept the two new values.
--    They are added NOT VALID and then validated, so the table is not locked for a scan.
-- 2. The three functions that repeat the list are patched in place from their live
--    definitions, never re-emitted: create_lead, request_lead_bulk_import and
--    app_private.drip_lead_sources. Each patch must change exactly what it expects or the
--    migration stops.

-- 1 -----------------------------------------------------------------------------------
alter table public.leads drop constraint leads_source_check;
alter table public.leads add constraint leads_source_check check (
  source = any (array[
    'Facebook', 'Instagram', 'Google Ads', 'Website', 'WhatsApp Business', 'CarWale',
    'CarDekho', 'Justdial', 'IndiaMART', 'Manual', 'Walk-in', 'Tele-in', 'Other'
  ]::text[])
) not valid;
alter table public.leads validate constraint leads_source_check;

alter table public.lead_sources drop constraint lead_sources_canonical_source_check;
alter table public.lead_sources add constraint lead_sources_canonical_source_check check (
  canonical_source = any (array[
    'Facebook', 'Instagram', 'Google Ads', 'Website', 'WhatsApp Business', 'CarWale',
    'CarDekho', 'Justdial', 'IndiaMART', 'Manual', 'Walk-in', 'Tele-in', 'Other'
  ]::text[])
) not valid;
alter table public.lead_sources validate constraint lead_sources_canonical_source_check;

-- 2 -----------------------------------------------------------------------------------
do $patch$
declare
  target record;
  definition text;
  patched text;
  expected_old constant text := '''Manual'', ''Other''';
  expected_new constant text := '''Manual'', ''Walk-in'', ''Tele-in'', ''Other''';
  changed integer := 0;
begin
  for target in
    select p.oid, n.nspname, p.proname
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname, p.proname) in (
      ('public', 'create_lead'),
      ('public', 'request_lead_bulk_import'),
      ('app_private', 'drip_lead_sources')
    )
  loop
    definition := pg_get_functiondef(target.oid);
    if position(expected_old in definition) = 0 then
      raise exception 'source list not found in %.%', target.nspname, target.proname;
    end if;
    patched := replace(definition, expected_old, expected_new);
    execute patched;
    changed := changed + 1;
  end loop;
  if changed < 3 then
    raise exception 'expected to patch at least 3 functions, patched %', changed;
  end if;
end;
$patch$;
