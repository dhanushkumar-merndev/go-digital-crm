-- Booking payments: the "Payment" step of the checklist journey (Booking → Stock → Payment).
--
-- A booking stored only its token amount (booking_amount) and on-road value (total_value),
-- with nowhere to record money actually received. booking_payments is an append-only ledger:
-- a payment is never edited, and a mistake is voided with a reason (soft delete), so the
-- history stays complete. The booking's payment status is derived from the ledger, never
-- stored: UNPAID, PARTIAL or PAID against total_value (booking_amount when no total is set).
--
-- Writes go only through the RPCs below (booking.manage, the booking's record scope,
-- idempotent on request_id, audited, written to the customer timeline). Reads need
-- booking.view and the same scope.
--
-- Also fixed alongside: add_booking_accessory accepted any booking id, so an accessory row
-- of this organisation could point at another organisation's booking. It now requires the
-- booking to belong to the caller's organisation.

create table public.booking_payments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  branch_id uuid not null references public.branches (id),
  booking_id uuid not null references public.bookings (id),
  amount numeric(14, 2) not null check (amount > 0),
  payment_mode text not null check (payment_mode in (
    'CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'FINANCE_DISBURSEMENT', 'OTHER'
  )),
  reference text check (char_length(reference) <= 120),
  notes text check (char_length(notes) <= 500),
  received_at timestamptz not null,
  received_by uuid not null,
  request_id uuid not null,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  deleted_by uuid,
  deletion_reason text check (char_length(deletion_reason) <= 500),
  constraint booking_payments_void_complete check (
    (deleted_at is null) = (deleted_by is null) and (deleted_at is null) = (deletion_reason is null)
  )
);

create unique index booking_payments_request_idx
  on public.booking_payments (organization_id, request_id);
create index booking_payments_booking_idx
  on public.booking_payments (organization_id, booking_id, received_at desc)
  where deleted_at is null;

alter table public.booking_payments enable row level security;
-- Rows are read and written through the RPCs; direct access sees only the caller's tenant.
create policy booking_payments_tenant_read on public.booking_payments
  for select to authenticated
  using (organization_id = app_private.current_tenant_organization()
    and app_private.has_permission(organization_id, 'booking.view'));
create policy block_authenticated_hard_delete on public.booking_payments
  as restrictive for delete to authenticated using (false);
revoke all on table public.booking_payments from anon;
grant select on table public.booking_payments to authenticated;
grant all on table public.booking_payments to service_role;

-- One summary shape for both RPCs.
create function app_private.booking_payment_summary(target_booking public.bookings)
returns jsonb
language sql stable security definer set search_path to ''
as $$
  with paid as (
    select coalesce(sum(p.amount), 0)::numeric(14, 2) as total
    from public.booking_payments p
    where p.organization_id = target_booking.organization_id
      and p.booking_id = target_booking.id and p.deleted_at is null
  ), due as (
    select coalesce(target_booking.total_value, target_booking.booking_amount)::numeric(14, 2) as total
  )
  select jsonb_build_object(
    'booking_id', target_booking.id,
    'payable', due.total,
    'paid', paid.total,
    'balance', greatest(due.total - paid.total, 0),
    'status', case when paid.total <= 0 then 'UNPAID'
                   when paid.total >= due.total then 'PAID'
                   else 'PARTIAL' end
  ) from paid, due
$$;

create function public.get_booking_payments(target_booking_id uuid)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  booking_row public.bookings%rowtype;
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'booking.view') then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  select * into booking_row from public.bookings b
  where b.id = target_booking_id and b.organization_id = org and b.deleted_at is null;
  if not found then
    raise exception using errcode = 'P0002', message = 'BOOKING_NOT_FOUND';
  end if;
  if not app_private.can_access_record(org, booking_row.branch_id, booking_row.team_id,
      booking_row.assigned_user_id) then
    raise exception using errcode = '42501', message = 'BOOKING_SCOPE_DENIED';
  end if;
  return app_private.booking_payment_summary(booking_row) || jsonb_build_object(
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id,
        'amount', p.amount,
        'payment_mode', p.payment_mode,
        'reference', p.reference,
        'notes', p.notes,
        'received_at', p.received_at,
        'received_by_name', coalesce(pr.full_name, 'User'),
        'voided', p.deleted_at is not null,
        'deletion_reason', p.deletion_reason
      ) order by p.received_at desc, p.id)
      from public.booking_payments p
      left join public.profiles pr on pr.id = p.received_by
      where p.organization_id = org and p.booking_id = booking_row.id
    ), '[]'::jsonb)
  );
end;
$$;

create function public.record_booking_payment(
  target_booking_id uuid,
  target_amount numeric,
  target_payment_mode text,
  target_reference text,
  target_received_at timestamptz,
  target_notes text,
  target_request_id uuid
)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  booking_row public.bookings%rowtype;
  existing public.booking_payments%rowtype;
  inserted public.booking_payments%rowtype;
  mode text := upper(btrim(coalesce(target_payment_mode, '')));
  reference text := nullif(btrim(coalesce(target_reference, '')), '');
  notes text := nullif(btrim(coalesce(target_notes, '')), '');
  summary jsonb;
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'booking.manage') then
    raise exception using errcode = '42501', message = 'BOOKING_MANAGE_PERMISSION_REQUIRED';
  end if;
  if target_booking_id is null or target_request_id is null
    or target_amount is null or target_amount <= 0 or target_amount > 999999999999
    or mode not in ('CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'FINANCE_DISBURSEMENT', 'OTHER')
    or char_length(coalesce(reference, '')) > 120 or char_length(coalesce(notes, '')) > 500
    or target_received_at is null or target_received_at > now() + interval '5 minutes'
    or target_received_at < now() - interval '3 years'
  then
    raise exception using errcode = '22023', message = 'INVALID_BOOKING_PAYMENT';
  end if;

  perform pg_advisory_xact_lock(pg_catalog.hashtextextended(
    org::text || ':booking:' || target_booking_id::text, 0));

  select * into existing from public.booking_payments p
  where p.organization_id = org and p.request_id = target_request_id;
  if found then
    if existing.booking_id <> target_booking_id or existing.amount <> round(target_amount, 2)
      or existing.payment_mode <> mode then
      raise exception using errcode = 'PT409', message = 'IDEMPOTENCY_KEY_REUSED';
    end if;
    select * into booking_row from public.bookings b where b.id = existing.booking_id;
    return app_private.booking_payment_summary(booking_row)
      || jsonb_build_object('payment_id', existing.id, 'replayed', true);
  end if;

  select * into booking_row from public.bookings b
  where b.id = target_booking_id and b.organization_id = org and b.deleted_at is null
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'BOOKING_NOT_FOUND';
  end if;
  if not app_private.can_access_record(org, booking_row.branch_id, booking_row.team_id,
      booking_row.assigned_user_id) then
    raise exception using errcode = '42501', message = 'BOOKING_SCOPE_DENIED';
  end if;
  if booking_row.status = 'CANCELLED' then
    raise exception using errcode = '23514', message = 'BOOKING_CANCELLED';
  end if;
  summary := app_private.booking_payment_summary(booking_row);
  if round(target_amount, 2) > (summary ->> 'balance')::numeric then
    raise exception using errcode = '23514', message = 'PAYMENT_EXCEEDS_BALANCE';
  end if;

  insert into public.booking_payments (
    organization_id, branch_id, booking_id, amount, payment_mode, reference, notes,
    received_at, received_by, request_id
  ) values (
    org, booking_row.branch_id, booking_row.id, round(target_amount, 2), mode, reference, notes,
    target_received_at, auth.uid(), target_request_id
  ) returning * into inserted;

  summary := app_private.booking_payment_summary(booking_row);
  insert into public.activities (organization_id, customer_id, lead_id, activity_type, actor_id, metadata)
  values (org, booking_row.customer_id, booking_row.lead_id, 'BOOKING_PAYMENT_RECORDED', auth.uid(),
    jsonb_build_object('booking_id', booking_row.id, 'payment_id', inserted.id,
      'amount', inserted.amount, 'payment_mode', mode, 'payment_status', summary ->> 'status'));
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    branch_id, request_id, metadata)
  values (org, auth.uid(), 'booking.payment_recorded', 'booking', booking_row.id::text,
    booking_row.branch_id, target_request_id,
    jsonb_build_object('payment_id', inserted.id, 'amount', inserted.amount,
      'payment_mode', mode, 'reference', reference, 'summary', summary));
  return summary || jsonb_build_object('payment_id', inserted.id, 'replayed', false);
end;
$$;

create function public.void_booking_payment(target_payment_id uuid, target_reason text)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  payment_row public.booking_payments%rowtype;
  booking_row public.bookings%rowtype;
  reason text := nullif(btrim(coalesce(target_reason, '')), '');
  summary jsonb;
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'booking.manage') then
    raise exception using errcode = '42501', message = 'BOOKING_MANAGE_PERMISSION_REQUIRED';
  end if;
  if target_payment_id is null or reason is null or char_length(reason) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_PAYMENT_VOID';
  end if;
  select * into payment_row from public.booking_payments p
  where p.id = target_payment_id and p.organization_id = org for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'PAYMENT_NOT_FOUND';
  end if;
  select * into booking_row from public.bookings b
  where b.id = payment_row.booking_id and b.organization_id = org;
  if not app_private.can_access_record(org, booking_row.branch_id, booking_row.team_id,
      booking_row.assigned_user_id) then
    raise exception using errcode = '42501', message = 'BOOKING_SCOPE_DENIED';
  end if;
  if payment_row.deleted_at is not null then
    return app_private.booking_payment_summary(booking_row) || jsonb_build_object('replayed', true);
  end if;
  update public.booking_payments set deleted_at = now(), deleted_by = auth.uid(),
    deletion_reason = reason where id = payment_row.id;
  summary := app_private.booking_payment_summary(booking_row);
  insert into public.activities (organization_id, customer_id, lead_id, activity_type, actor_id, metadata)
  values (org, booking_row.customer_id, booking_row.lead_id, 'BOOKING_PAYMENT_VOIDED', auth.uid(),
    jsonb_build_object('booking_id', booking_row.id, 'payment_id', payment_row.id,
      'amount', payment_row.amount, 'reason', reason));
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    branch_id, metadata)
  values (org, auth.uid(), 'booking.payment_voided', 'booking', booking_row.id::text,
    booking_row.branch_id, jsonb_build_object('payment_id', payment_row.id,
      'amount', payment_row.amount, 'reason', reason, 'summary', summary));
  return summary || jsonb_build_object('replayed', false);
end;
$$;

revoke all on function app_private.booking_payment_summary(public.bookings) from public, anon, authenticated;
revoke all on function public.get_booking_payments(uuid) from public, anon;
revoke all on function public.record_booking_payment(uuid, numeric, text, text, timestamptz, text, uuid)
  from public, anon;
revoke all on function public.void_booking_payment(uuid, text) from public, anon;
grant execute on function public.get_booking_payments(uuid) to authenticated, service_role;
grant execute on function public.record_booking_payment(uuid, numeric, text, text, timestamptz, text, uuid)
  to authenticated, service_role;
grant execute on function public.void_booking_payment(uuid, text) to authenticated, service_role;

-- Fixed alongside: the booking must belong to the caller's organisation.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.add_booking_accessory(uuid, uuid, integer, numeric)'::regprocedure);
  anchor constant text := '  final_price := coalesce(target_unit_price, accessory_row.price);';
begin
  if position(anchor in definition) = 0 then
    raise exception 'add_booking_accessory anchor not found';
  end if;
  execute replace(definition, anchor,
    '  if not exists (select 1 from public.bookings b where b.id = target_booking_id' || chr(10) ||
    '      and b.organization_id = current_organization_id and b.deleted_at is null) then' || chr(10) ||
    '    raise exception using errcode = ''P0002'', message = ''BOOKING_NOT_FOUND'';' || chr(10) ||
    '  end if;' || chr(10) || anchor);
end;
$patch$;
