-- One stored form for an Indian mobile that arrives as 91XXXXXXXXXX (found 2026-12-19).
--
-- canonical_indian_mobile turned 7075869910 and 07075869910 into +917075869910 but left
-- 917075869910 (country code, no plus) as it was, which is what provider and website intake
-- passes on after stripping everything but digits. The same mobile was then stored two ways,
-- so every check that compares stored phones directly missed: the same-customer owner for a
-- returning customer's new enquiry (rule 15), the company offered for another lead on the
-- same mobile, the leads grouped under a call, and the phone group on My Leads.
--
-- 1. canonical_indian_mobile also reads 91XXXXXXXXXX and 091XXXXXXXXXX as an Indian mobile.
-- 2. Leads and customers already stored that way are rewritten. Only the stored form changes,
--    so this runs without the row triggers (no edit-history or audit rows for a format fix).

create or replace function app_private.canonical_indian_mobile(input_value text)
 returns text
 language sql
 immutable parallel safe
 set search_path to ''
as $function$
  select case
    when input_value is null then null
    when btrim(input_value) !~ '^[+]'
      and regexp_replace(input_value, '[^0-9]', '', 'g') ~ '^(0|91|091)?[6-9][0-9]{9}$'
      then '+91' || right(regexp_replace(input_value, '[^0-9]', '', 'g'), 10)
    else input_value
  end;
$function$;

set local session_replication_role = replica;

update public.leads
set normalized_phone = app_private.canonical_indian_mobile(normalized_phone)
where normalized_phone is not null
  and normalized_phone !~ '^[+]'
  and app_private.canonical_indian_mobile(normalized_phone) <> normalized_phone;

update public.customers
set normalized_phone = app_private.canonical_indian_mobile(normalized_phone)
where normalized_phone is not null
  and normalized_phone !~ '^[+]'
  and app_private.canonical_indian_mobile(normalized_phone) <> normalized_phone;

set local session_replication_role = origin;
