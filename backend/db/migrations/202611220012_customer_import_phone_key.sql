-- import_customers matched phones on bare digits, but customers.normalized_phone holds the
-- canonical form create_lead writes (+91XXXXXXXXXX for an Indian mobile). So "+91 98765 00071"
-- and "9876500071" were not seen as the same number, and an existing customer was missed.
-- The import now uses the same key as create_lead for matching, the in-file duplicate check
-- and the stored normalized phone.

do $patch$
declare
  definition text := pg_get_functiondef('public.import_customers(jsonb, boolean)'::regprocedure);
  phone_key constant text :=
    'app_private.canonical_indian_mobile(regexp_replace(phone_value, ''[^0-9+]'', '''', ''g''))';
  anchors constant text[] := array[
    'elsif phone_digits = any(seen_phones) then',
    '(c.normalized_phone = phone_digits',
    'values (org, name_value, phone_value, phone_digits, email_value,',
    'seen_phones := seen_phones || phone_digits;',
    'values (org, new_id, ''PHONE'', phone_value, phone_digits, true);'
  ];
  anchor text;
begin
  foreach anchor in array anchors loop
    if position(anchor in definition) = 0 then
      raise exception 'import_customers anchor not found: %', anchor;
    end if;
    definition := replace(definition, anchor, replace(anchor, 'phone_digits', phone_key));
  end loop;
  execute definition;
end;
$patch$;
