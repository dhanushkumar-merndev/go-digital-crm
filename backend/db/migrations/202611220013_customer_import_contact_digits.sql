-- customer_contacts.normalized_value holds the phone as plain digits (as resolve_lead_customer
-- writes it); 202611220012 wrote the +91 form there. Put the contact back to digits only.

do $patch$
declare
  definition text := pg_get_functiondef('public.import_customers(jsonb, boolean)'::regprocedure);
  anchor constant text :=
    'values (org, new_id, ''PHONE'', phone_value, app_private.canonical_indian_mobile(regexp_replace(phone_value, ''[^0-9+]'', '''', ''g'')), true);';
begin
  if position(anchor in definition) = 0 then
    raise exception 'import_customers contact anchor not found';
  end if;
  execute replace(definition, anchor,
    'values (org, new_id, ''PHONE'', phone_value, app_private.normalize_phone_digits(app_private.canonical_indian_mobile(regexp_replace(phone_value, ''[^0-9+]'', '''', ''g''))), true);');
end;
$patch$;
