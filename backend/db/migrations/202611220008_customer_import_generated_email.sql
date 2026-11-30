-- import_customers wrote customers.normalized_email, which is a generated column, so every
-- real (non-preview) import failed. The column fills itself from primary_email.

do $patch$
declare
  definition text := pg_get_functiondef('public.import_customers(jsonb, boolean)'::regprocedure);
  columns_anchor constant text :=
    'primary_email, normalized_email, whatsapp_phone, normalized_whatsapp_phone, created_by)';
  values_anchor constant text := 'values (org, name_value, phone_value, phone_digits, email_value, email_value,';
begin
  if position(columns_anchor in definition) = 0 or position(values_anchor in definition) = 0 then
    raise exception 'import_customers anchors not found';
  end if;
  definition := replace(definition, columns_anchor,
    'primary_email, whatsapp_phone, normalized_whatsapp_phone, created_by)');
  definition := replace(definition, values_anchor,
    'values (org, name_value, phone_value, phone_digits, email_value,');
  execute definition;
end;
$patch$;
