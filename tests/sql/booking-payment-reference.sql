-- Payment reference picture (migration 202612110004). Rolled back; run locally:
--   docker exec -i gdm-local-db-1 psql -X -U postgres -q < tests/sql/booking-payment-reference.sql
begin;
create function pg_temp.expect(ok boolean, label text) returns void language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
end;
$$;
create function pg_temp.act_as(user_id uuid) returns void language plpgsql as $$
declare session uuid := gen_random_uuid();
begin
  insert into auth.sessions (id, user_id, created_at, updated_at, aal)
  values (session, user_id, now(), now(), 'aal2'::auth.aal_level);
  perform set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', session)::text, true);
end;
$$;
create function pg_temp.error_of(statement text) returns text language plpgsql as $$
begin
  execute statement;
  return null;
exception when others then
  return sqlerrm;
end;
$$;

-- Two open bookings of one consultant in the demo dealership, each with a balance.
create temp table pick as
select booking_row.id as booking, booking_row.organization_id as org,
  booking_row.branch_id, booking_row.assigned_user_id as consultant,
  (select other.id from public.bookings other
   where other.organization_id = booking_row.organization_id
     and other.assigned_user_id = booking_row.assigned_user_id
     and other.id <> booking_row.id and other.deleted_at is null limit 1) as other_booking
from public.bookings booking_row
join public.organizations organization_row on organization_row.id = booking_row.organization_id
join public.user_role_assignments assignment_row
  on assignment_row.user_id = booking_row.assigned_user_id and assignment_row.active
join public.roles role_row on role_row.id = assignment_row.role_id and role_row.role_key = 'sales_consultant'
where organization_row.name = 'Go Digital Demo Motors (Test Only)'
  and booking_row.deleted_at is null and booking_row.status <> 'CANCELLED'
  and coalesce(booking_row.total_value, booking_row.booking_amount) > 1000
  and coalesce(booking_row.total_value, booking_row.booking_amount) > coalesce((
    select sum(payment_row.amount) from public.booking_payments payment_row
    where payment_row.booking_id = booking_row.id and payment_row.deleted_at is null), 0) + 1000
order by booking_row.created_at desc
limit 1;
select pg_temp.expect((select count(*) from pick where other_booking is not null) = 1, 'test bookings found');

-- Uploaded files: one on the booking, one on another booking, one that is not an image.
create temp table files as
select gen_random_uuid() as on_booking, gen_random_uuid() as on_other, gen_random_uuid() as text_file;
insert into public.object_files (id, organization_id, branch_id, resource_type, resource_id, bucket,
  object_key, mime_type, size_bytes, checksum, uploaded_by)
select files.on_booking, pick.org, pick.branch_id, 'booking', pick.booking, 'test', 'k1', 'image/jpeg', 10, 'c', pick.consultant
from pick, files
union all
select files.on_other, pick.org, pick.branch_id, 'booking', pick.other_booking, 'test', 'k2', 'image/png', 10, 'c', pick.consultant
from pick, files
union all
select files.text_file, pick.org, pick.branch_id, 'booking', pick.booking, 'test', 'k3', 'text/plain', 10, 'c', pick.consultant
from pick, files;

select pg_temp.act_as((select consultant from pick));
select pg_temp.expect(pg_temp.error_of(format(
  'select public.record_booking_payment(%L, 500, %L, %L, now(), null, gen_random_uuid(), %L)',
  (select booking from pick), 'UPI', 'UTR-T1', (select on_other from files)
)) = 'PAYMENT_REFERENCE_FILE_INVALID', 'a file from another booking is refused');
select pg_temp.expect(pg_temp.error_of(format(
  'select public.record_booking_payment(%L, 500, %L, %L, now(), null, gen_random_uuid(), %L)',
  (select booking from pick), 'UPI', 'UTR-T2', (select text_file from files)
)) = 'PAYMENT_REFERENCE_FILE_INVALID', 'only pictures and PDFs');
select pg_temp.expect(pg_temp.error_of(format(
  'select public.record_booking_payment(%L, 500, %L, %L, now(), null, gen_random_uuid(), %L)',
  (select booking from pick), 'UPI', 'UTR-T3', (select on_booking from files)
)) is null, 'payment with its booking''s picture is recorded');
select pg_temp.expect(pg_temp.error_of(format(
  'select public.record_booking_payment(%L, 100, %L, null, now(), null, gen_random_uuid())',
  (select booking from pick), 'CASH'
)) is null, 'a payment without a picture still works (seven arguments)');
select pg_temp.expect((
  select count(*) filter (where payment->>'reference_file_id' = (select on_booking from files)::text) = 1
  from jsonb_array_elements(public.get_booking_payments((select booking from pick))->'payments') payment
), 'the ledger returns the picture');

select 'booking payment reference: all passed';
rollback;
