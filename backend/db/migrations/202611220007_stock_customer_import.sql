-- Stock and customer import from a spreadsheet (CSV), up to 500 rows a time.
--
-- The QA checklist asks for stock and customer import. Both run in one call:
--   import_stock_units(target_branch_id, target_rows, target_dry_run)
--   import_customers(target_rows, target_dry_run)
-- With target_dry_run = true nothing is written; every row is checked and the reply lists
-- each row's result, so the user sees the errors before importing. With false, every good
-- row is written and every bad row is reported; one bad row never stops the others.
--
-- Stock rows go through create_stock_unit, so VIN, chassis and engine checks, permissions
-- (inventory.create in the branch), the movement history and the audit are the same as for
-- a vehicle added by hand. A row names its vehicle by model and variant name.
--
-- Customer rows need customer.create. A row whose phone or email matches an existing
-- customer is never merged or overwritten: it is reported as POSSIBLE_EXISTING_CUSTOMER
-- with the matching customer's id for someone to review (AGENTS.md rule 11).
-- Each import writes one audit row with the counts.

create function public.import_stock_units(
  target_branch_id uuid,
  target_rows jsonb,
  target_dry_run boolean default true
)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  row_item jsonb;
  row_number integer := 0;
  results jsonb := '[]'::jsonb;
  imported integer := 0;
  rejected integer := 0;
  variant uuid;
  outcome jsonb;
  error_code text;
begin
  if auth.uid() is null or org is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if not app_private.has_permission(org, 'inventory.create')
    or target_branch_id is null
    or not app_private.can_access_branch(org, target_branch_id) then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  if jsonb_typeof(target_rows) <> 'array' or jsonb_array_length(target_rows) = 0 then
    raise exception using errcode = '22023', message = 'IMPORT_ROWS_REQUIRED';
  end if;
  if jsonb_array_length(target_rows) > 500 then
    raise exception using errcode = '22023', message = 'IMPORT_TOO_MANY_ROWS';
  end if;

  for row_item in select value from jsonb_array_elements(target_rows) loop
    row_number := row_number + 1;
    error_code := null;
    outcome := null;

    select v.id into variant
    from public.vehicle_variants v
    join public.vehicle_models m on m.id = v.model_id and m.organization_id = v.organization_id
    where v.organization_id = org and v.active
      and lower(btrim(m.name)) = lower(btrim(coalesce(row_item ->> 'model', '')))
      and lower(btrim(v.name)) = lower(btrim(coalesce(row_item ->> 'variant', '')))
    limit 1;
    if variant is null then
      error_code := 'UNKNOWN_MODEL_OR_VARIANT';
    else
      begin
        outcome := public.create_stock_unit(
          org, target_branch_id, variant,
          row_item ->> 'vin', row_item ->> 'chassis_number',
          nullif(btrim(coalesce(row_item ->> 'engine_number', '')), ''),
          nullif(btrim(coalesce(row_item ->> 'color', '')), ''),
          coalesce(nullif(upper(btrim(coalesce(row_item ->> 'status', ''))), ''), 'AVAILABLE'),
          case when nullif(btrim(coalesce(row_item ->> 'received_at', '')), '') is null then null
            else (row_item ->> 'received_at')::timestamptz end,
          gen_random_uuid()
        );
        if target_dry_run then
          raise exception using errcode = 'P0001', message = 'DRY_RUN_OK';
        end if;
      exception
        when unique_violation then error_code := 'DUPLICATE_VIN_OR_CHASSIS';
        when invalid_datetime_format or datetime_field_overflow then error_code := 'INVALID_RECEIVED_DATE';
        when others then
          error_code := case when sqlerrm = 'DRY_RUN_OK' then null
            when sqlerrm ~ '^[A-Z_]+$' then sqlerrm else 'INVALID_ROW' end;
      end;
    end if;

    if error_code is null then
      imported := imported + 1;
      results := results || jsonb_build_object('row', row_number, 'ok', true,
        'id', outcome ->> 'id');
    else
      rejected := rejected + 1;
      results := results || jsonb_build_object('row', row_number, 'ok', false, 'code', error_code);
    end if;
  end loop;

  if not target_dry_run then
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, branch_id,
      metadata)
    values (org, auth.uid(), 'inventory.stock_imported', 'stock_units', target_branch_id,
      jsonb_build_object('rows', row_number, 'imported', imported, 'rejected', rejected));
  end if;

  return jsonb_build_object('dry_run', target_dry_run, 'total', row_number,
    'valid', imported, 'rejected', rejected, 'rows', results);
end;
$$;

create function public.import_customers(
  target_rows jsonb,
  target_dry_run boolean default true
)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  row_item jsonb;
  row_number integer := 0;
  results jsonb := '[]'::jsonb;
  imported integer := 0;
  rejected integer := 0;
  name_value text;
  phone_value text;
  phone_digits text;
  email_value text;
  whatsapp_value text;
  address_value text;
  existing uuid;
  new_id uuid;
  error_code text;
  seen_phones text[] := '{}';
begin
  if auth.uid() is null or org is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if not app_private.has_permission(org, 'customer.create') then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  if jsonb_typeof(target_rows) <> 'array' or jsonb_array_length(target_rows) = 0 then
    raise exception using errcode = '22023', message = 'IMPORT_ROWS_REQUIRED';
  end if;
  if jsonb_array_length(target_rows) > 500 then
    raise exception using errcode = '22023', message = 'IMPORT_TOO_MANY_ROWS';
  end if;

  for row_item in select value from jsonb_array_elements(target_rows) loop
    row_number := row_number + 1;
    error_code := null;
    existing := null;
    new_id := null;
    name_value := btrim(coalesce(row_item ->> 'full_name', ''));
    phone_value := btrim(coalesce(row_item ->> 'phone', ''));
    phone_digits := app_private.normalize_phone_digits(phone_value);
    email_value := nullif(lower(btrim(coalesce(row_item ->> 'email', ''))), '');
    whatsapp_value := nullif(btrim(coalesce(row_item ->> 'whatsapp_phone', '')), '');
    address_value := nullif(btrim(coalesce(row_item ->> 'address', '')), '');

    if char_length(name_value) not between 2 and 160 then
      error_code := 'INVALID_CUSTOMER_NAME';
    elsif char_length(phone_value) > 24 or phone_value !~ '^[0-9+(). -]+$'
      or coalesce(phone_digits, '') !~ '^[0-9]{7,15}$' then
      error_code := 'INVALID_PHONE';
    elsif email_value is not null and (char_length(email_value) > 254
      or email_value !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$') then
      error_code := 'INVALID_EMAIL';
    elsif whatsapp_value is not null and (char_length(whatsapp_value) > 24
      or coalesce(app_private.normalize_phone_digits(whatsapp_value), '') !~ '^[0-9]{7,15}$') then
      error_code := 'INVALID_WHATSAPP_PHONE';
    elsif address_value is not null and char_length(address_value) > 500 then
      error_code := 'INVALID_ADDRESS';
    elsif phone_digits = any(seen_phones) then
      error_code := 'DUPLICATE_ROW_IN_FILE';
    else
      select c.id into existing
      from public.customers c
      where c.organization_id = org and c.deleted_at is null
        and (c.normalized_phone = phone_digits
          or (email_value is not null and c.normalized_email = email_value))
      limit 1;
      if existing is not null then
        error_code := 'POSSIBLE_EXISTING_CUSTOMER';
      end if;
    end if;

    if error_code is null and not target_dry_run then
      insert into public.customers (organization_id, full_name, primary_phone, normalized_phone,
        primary_email, normalized_email, whatsapp_phone, normalized_whatsapp_phone, created_by)
      values (org, name_value, phone_value, phone_digits, email_value, email_value,
        whatsapp_value,
        case when whatsapp_value is not null then app_private.normalize_phone_digits(whatsapp_value) end,
        auth.uid())
      returning id into new_id;
      insert into public.customer_contacts (organization_id, customer_id, type, value,
        normalized_value, is_primary)
      values (org, new_id, 'PHONE', phone_value, phone_digits, true);
      if email_value is not null then
        insert into public.customer_contacts (organization_id, customer_id, type, value,
          normalized_value, is_primary)
        values (org, new_id, 'EMAIL', email_value, email_value, true);
      end if;
      if address_value is not null then
        insert into public.customer_addresses (organization_id, customer_id, address_type, address)
        values (org, new_id, 'HOME', address_value);
      end if;
    end if;

    if error_code is null then
      imported := imported + 1;
      seen_phones := seen_phones || phone_digits;
      results := results || jsonb_build_object('row', row_number, 'ok', true, 'id', new_id);
    else
      rejected := rejected + 1;
      results := results || jsonb_build_object('row', row_number, 'ok', false, 'code', error_code,
        'existing_customer_id', existing);
    end if;
  end loop;

  if not target_dry_run then
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, metadata)
    values (org, auth.uid(), 'customer.imported', 'customers',
      jsonb_build_object('rows', row_number, 'imported', imported, 'rejected', rejected));
  end if;

  return jsonb_build_object('dry_run', target_dry_run, 'total', row_number,
    'valid', imported, 'rejected', rejected, 'rows', results);
end;
$$;

revoke all on function public.import_stock_units(uuid, jsonb, boolean) from public, anon;
revoke all on function public.import_customers(jsonb, boolean) from public, anon;
grant execute on function public.import_stock_units(uuid, jsonb, boolean) to authenticated, service_role;
grant execute on function public.import_customers(jsonb, boolean) to authenticated, service_role;
