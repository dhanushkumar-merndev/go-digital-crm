-- A booking payment can carry a reference picture: the receipt, UPI screenshot or
-- cheque photo (owner, 2026-12-11). The file is uploaded to the booking through the
-- usual presign-upload / object-upload-finalize flow (resource_type 'booking', already
-- allowed by authorize_object_action), then named when the payment is recorded.
--
-- record_booking_payment gains an optional last argument, so it is rebuilt from its
-- live definition under the new signature and the old one dropped. get_booking_payments
-- returns the file id per payment. Nothing else in either body changes.

alter table public.booking_payments
  add column if not exists reference_file_id uuid references public.object_files (id);

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.record_booking_payment(uuid, numeric, text, text, timestamptz, text, uuid)'::regprocedure);
  header_old constant text := 'target_notes text, target_request_id uuid)';
  header_new constant text :=
    'target_notes text, target_request_id uuid, target_reference_file_id uuid DEFAULT NULL::uuid)';
  check_anchor constant text := '  summary := app_private.booking_payment_summary(booking_row);
  if round(target_amount, 2) > (summary ->> ''balance'')::numeric then';
  check_text constant text := '  if target_reference_file_id is not null and not exists (
    select 1 from public.object_files file_row
    where file_row.id = target_reference_file_id
      and file_row.organization_id = org
      and file_row.resource_type = ''booking''
      and file_row.resource_id = booking_row.id
      and file_row.deleted_at is null
      and file_row.mime_type in (''image/jpeg'', ''image/png'', ''image/webp'', ''image/heic'', ''application/pdf'')
  ) then
    raise exception using errcode = ''22023'', message = ''PAYMENT_REFERENCE_FILE_INVALID'';
  end if;
';
  columns_old constant text := '    received_at, received_by, request_id
  ) values (';
  columns_new constant text := '    received_at, received_by, request_id, reference_file_id
  ) values (';
  values_old constant text := '    target_received_at, auth.uid(), target_request_id
  ) returning * into inserted;';
  values_new constant text := '    target_received_at, auth.uid(), target_request_id, target_reference_file_id
  ) returning * into inserted;';
begin
  if position(header_old in definition) = 0 or position(check_anchor in definition) = 0
    or position(columns_old in definition) = 0 or position(values_old in definition) = 0 then
    raise exception 'record_booking_payment anchors not found';
  end if;
  definition := replace(definition, header_old, header_new);
  definition := replace(definition, check_anchor, check_text || check_anchor);
  definition := replace(definition, columns_old, columns_new);
  definition := replace(definition, values_old, values_new);
  drop function public.record_booking_payment(uuid, numeric, text, text, timestamptz, text, uuid);
  execute definition;
end;
$patch$;

revoke all on function public.record_booking_payment(uuid, numeric, text, text, timestamptz, text, uuid, uuid)
  from public, anon;
grant execute on function public.record_booking_payment(uuid, numeric, text, text, timestamptz, text, uuid, uuid)
  to authenticated, service_role;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_booking_payments(uuid)'::regprocedure);
  old_text constant text := '''reference'', p.reference,';
begin
  if position('reference_file_id' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_booking_payments anchor not found';
  end if;
  execute replace(definition, old_text,
    old_text || chr(10) || '        ''reference_file_id'', p.reference_file_id,');
end;
$patch$;
