-- get_personal_whatsapp_contact_records (migration 202612100053). Rolled back; run locally:
--   docker exec -i gdm-local-db-1 psql -X -U postgres -q < tests/sql/personal-whatsapp-contact-records.sql
begin;
create function pg_temp.expect(ok boolean, label text) returns void language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', label; end if;
end;
$$;
create function pg_temp.act_as(user_id uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated',
    'aal', 'aal2', 'session_id', gen_random_uuid())::text, true);
$$;

-- A personal chat whose working lead is linked to a customer.
create temp table ctx as
select c.id as conversation, c.owner_user_id as owner, c.lead_id as lead, l.customer_id as customer,
  c.organization_id as org
from public.personal_whatsapp_conversations c
join public.leads l on l.id = c.lead_id and l.customer_id is not null and l.deleted_at is null
where c.deleted_at is null
order by c.created_at limit 1;
select pg_temp.expect((select count(*) from ctx) = 1, 'a personal chat on a linked lead exists');

-- An older enquiry on the same number that was never linked: a copy of the working lead.
create temp table extra as select gen_random_uuid() as id;
set local session_replication_role = replica;
insert into public.leads
select (jsonb_populate_record(null::public.leads,
  to_jsonb(lead_row) || jsonb_build_object('id', (select id from extra), 'customer_id', null,
    'external_lead_id', null, 'created_at', now() - interval '60 days'))).*
from public.leads lead_row where lead_row.id = (select lead from ctx);
set local session_replication_role = origin;

grant select on ctx, extra to authenticated;
select pg_temp.act_as((select owner from ctx));
set local role authenticated;
create temp table result as
select public.get_personal_whatsapp_contact_records((select conversation from ctx)) as r;
reset role;

select pg_temp.expect((select r->>'customer_id' from result) = (select customer::text from ctx),
  'the chat customer is the working lead''s customer');
select pg_temp.expect(exists (select 1 from result, jsonb_array_elements(r->'unlinked_leads') item
    where item->>'id' = (select id::text from extra)),
  'the unlinked lead on the same number is listed');
select pg_temp.expect(not exists (select 1 from result, jsonb_array_elements(r->'unlinked_leads') item
    where item->>'id' = (select lead::text from ctx)),
  'the working lead itself is not listed');
select pg_temp.expect((select (r->>'other_customer_count')::int from result) >= 0,
  'other customers are counted');

-- Someone who does not own the chat gets nothing.
select pg_temp.act_as((select p.id from public.profiles p
  where p.organization_id = (select org from ctx) and p.id <> (select owner from ctx) limit 1));
set local role authenticated;
do $$
begin
  perform public.get_personal_whatsapp_contact_records((select conversation from ctx));
  raise exception 'FAILED: a non-owner read the chat''s records';
exception when others then
  if position('PERSONAL_WHATSAPP_NOT_FOUND' in sqlerrm) = 0 then raise; end if;
end
$$;
reset role;

do $$ begin raise notice 'personal whatsapp contact records: all passed'; end $$;
rollback;
