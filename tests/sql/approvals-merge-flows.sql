-- Discount limits by role, approval rules, own call outcomes, department custom fields and merging
-- customers (2026-12-26). Runs as demo users, rolled back.
--
--   npm run test:approvals:sql

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;
create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin if ok is not true then raise exception 'FAILED: %', label; end if; return 'ok  ' || label; end $$;
create function pg_temp.expect_error(statement text, message text, label text) returns text language plpgsql as $$
begin
  begin execute statement; exception when others then
    if sqlerrm = message then return 'ok  ' || label; end if;
    raise exception 'FAILED: % (got %)', label, sqlerrm; end;
  raise exception 'FAILED: % (no error)', label;
end $$;
create function pg_temp.act_as(user_id uuid) returns void language plpgsql as $$
declare sid uuid := gen_random_uuid();
begin
  insert into auth.sessions (id, user_id, aal, created_at, updated_at) values (sid, act_as.user_id, 'aal2', now(), now());
  perform set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated', 'aal', 'aal2', 'session_id', sid)::text, true);
end $$;

select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)' \gset
select id as ca from public.profiles where email = 'client-admin@demo.go-digital.invalid' \gset
select id as gm from public.profiles where email like 'gm-sales%@demo.go-digital.invalid' and organization_id = :'org' limit 1 \gset
select id as sm from public.profiles where email like 'showroom-manager%@demo.go-digital.invalid' and organization_id = :'org' limit 1 \gset
delete from public.approval_rules where organization_id = :'org';
delete from public.call_outcome_lists where organization_id = :'org';

-- A consultant with an open lead whose team has a Team Manager and a second consultant.
select l.id as lead, l.assigned_user_id as sc, l.branch_id as branch, l.team_id as team, tm.user_id as tm, other.user_id as sc2
from public.leads l
join lateral (select m.user_id from public.team_members m join public.user_role_assignments a on a.user_id = m.user_id and a.active
  join public.roles r on r.id = a.role_id and r.role_key = 'team_manager' join public.profiles p on p.id = m.user_id and p.active
  where m.team_id = l.team_id and m.active limit 1) tm on true
join lateral (select m.user_id from public.team_members m join public.user_role_assignments a on a.user_id = m.user_id and a.active
  join public.roles r on r.id = a.role_id and r.role_key = 'sales_consultant' join public.profiles p on p.id = m.user_id and p.active
  where m.team_id = l.team_id and m.active and m.eligible_for_qualified_leads and m.user_id <> l.assigned_user_id limit 1) other on true
join public.user_role_assignments a on a.user_id = l.assigned_user_id and a.active join public.roles r on r.id = a.role_id and r.role_key = 'sales_consultant'
where l.organization_id = :'org' and l.deleted_at is null and l.lifecycle_status = 'Transferred to Sales' and l.customer_id is not null
  and exists (select 1 from public.user_role_assignments s where s.user_id = :'sm' and s.active
    and (s.data_scope in ('ORGANIZATION','ALL_BRANCHES') or s.scope_branch_id = l.branch_id or l.branch_id = any (s.selected_branch_ids)))
order by l.created_at desc limit 1 \gset
select pg_temp.expect(:'tm' <> '' and :'sc2' <> '', 'demo people found');

-- ------------------------------------------------------------------ discount limits by role
create function pg_temp.quote(lead uuid, discount numeric) returns jsonb language sql as $$
  select public.save_quotation(null, null, lead, jsonb_build_array(
    jsonb_build_object('item_type','VEHICLE','description','Car','quantity',1,'unit_price',1000000,'adjustment',0),
    jsonb_build_object('item_type','DISCOUNT','description','Offer','quantity',1,'unit_price',0,'adjustment',-discount)), gen_random_uuid());
$$;
select pg_temp.act_as(:'sc');
select pg_temp.expect(pg_temp.quote(:'lead', 60000) ->> 'approval_status' = 'NOT_REQUIRED', 'without role limits the 10% share still applies');
select pg_temp.expect_error(format('select public.save_approval_rule(null,null,null,10,true,gen_random_uuid(),%L)',
  '{"sales_consultant":1,"team_manager":2,"showroom_manager":3,"gm_sales":4}'), 'APPROVAL_RULES_MANAGE_REQUIRED', 'a consultant cannot set limits');
select pg_temp.act_as(:'ca');
select pg_temp.expect_error($$select public.save_approval_rule(null,null,null,10,true,gen_random_uuid(),'{"sales_consultant":30000,"team_manager":2,"showroom_manager":3,"gm_sales":4}')$$,
  'INVALID_ROLE_LIMITS', 'a manager cannot have a lower limit than the role below');
select public.save_approval_rule(null,null,null,10,true,gen_random_uuid(),
  '{"sales_consultant":10000,"team_manager":20000,"showroom_manager":25000,"gm_sales":50000}') ->> 'id' as rule \gset
select pg_temp.expect((public.get_approval_rules() -> 'rules' -> 0 -> 'role_limits' ->> 'gm_sales')::int = 50000, 'limits are saved and read back');
select pg_temp.act_as(:'sc');
select pg_temp.expect(pg_temp.quote(:'lead', 10000) ->> 'approval_status' = 'NOT_REQUIRED', 'consultant gives up to their limit');
select pg_temp.quote(:'lead', 24000) as q24 \gset
select pg_temp.quote(:'lead', 60000) as q60 \gset
select pg_temp.expect((:'q24'::jsonb) ->> 'approval_status' = 'PENDING', 'above the limit asks for approval');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'sm' and event_type = 'approval.requested'
  and resource_id = (select id from public.approvals where resource_id = ((:'q24'::jsonb) ->> 'id')::uuid)), 'the Sales Manager is told about 24,000');
select pg_temp.expect(not exists (select 1 from public.notifications where user_id = :'tm' and event_type = 'approval.requested'
  and resource_id = (select id from public.approvals where resource_id = ((:'q24'::jsonb) ->> 'id')::uuid)), 'the Team Manager is not, it is above their limit');
create function pg_temp.decide(q jsonb, d text) returns jsonb language sql as $$
  select public.decide_quotation_approval((q ->> 'id')::uuid, (q ->> 'version')::bigint, d, 'test', gen_random_uuid()) $$;
select pg_temp.expect_error(format('select pg_temp.decide(%L, ''APPROVED'')', :'q24'), 'DISTINCT_APPROVER_REQUIRED', 'nobody approves their own discount');
select pg_temp.act_as(:'tm');
select pg_temp.expect_error(format('select pg_temp.decide(%L, ''APPROVED'')', :'q24'), 'DISCOUNT_ABOVE_YOUR_LIMIT', 'Team Manager cannot approve 24,000');
select pg_temp.act_as(:'sm');
select pg_temp.expect((public.get_discount_approval_needs(array[((:'q24'::jsonb) ->> 'id')::uuid, ((:'q60'::jsonb) ->> 'id')::uuid])
  -> ((:'q60'::jsonb) ->> 'id') ->> 'approver_role') = 'client_admin', '60,000 needs the Client Admin');
select pg_temp.expect(pg_temp.decide(:'q24', 'APPROVED') ->> 'approval_status' = 'APPROVED', 'Sales Manager approves 24,000');
select pg_temp.expect_error(format('select pg_temp.decide(%L, ''APPROVED'')', :'q60'), 'DISCOUNT_ABOVE_YOUR_LIMIT', 'Sales Manager cannot approve 60,000');
select pg_temp.act_as(:'gm');
select pg_temp.expect_error(format('select pg_temp.decide(%L, ''APPROVED'')', :'q60'), 'DISCOUNT_ABOVE_YOUR_LIMIT', 'GM cannot approve 60,000');
select pg_temp.act_as(:'ca');
select pg_temp.expect(pg_temp.decide(:'q60', 'APPROVED') ->> 'approval_status' = 'APPROVED', 'Client Admin approves 60,000');
select pg_temp.expect(exists (select 1 from public.notifications where user_id = :'sc' and event_type = 'approval.approved'), 'the consultant is told');
select public.save_approval_rule(:'rule', 1, null, 10, true, gen_random_uuid(), null) is not null;
select pg_temp.act_as(:'sc');
select pg_temp.expect(pg_temp.quote(:'lead', 60000) ->> 'approval_status' = 'NOT_REQUIRED', 'back to a share of the price');

-- ------------------------------------------------------------------ booking cancellation
select b.id as booking, b.version as bver, b.lead_id as blead, b.assigned_user_id as bsc, btm.user_id as btm from public.bookings b join public.leads l on l.id = b.lead_id
join lateral (select m.user_id from public.team_members m join public.user_role_assignments a on a.user_id = m.user_id and a.active
  join public.roles r on r.id = a.role_id and r.role_key = 'team_manager' join public.profiles p on p.id = m.user_id and p.active
  where m.team_id = b.team_id and m.active limit 1) btm on true
join public.user_role_assignments a on a.user_id = b.assigned_user_id and a.active join public.roles r on r.id = a.role_id and r.role_key = 'sales_consultant'
where b.organization_id = :'org' and b.status in ('CONFIRMED', 'AWAITING_ALLOCATION') and b.deleted_at is null and l.lifecycle_status <> 'Lost'
  and b.cancel_requested_at is null and not exists (select 1 from public.stock_allocations s where s.booking_id = b.id and s.status in ('RESERVED','ALLOCATED'))
  and exists (select 1 from public.user_role_assignments s where s.user_id = :'sm' and s.active
    and (s.data_scope in ('ORGANIZATION','ALL_BRANCHES') or s.scope_branch_id = b.branch_id or b.branch_id = any (s.selected_branch_ids)))
  and (select count(*) from public.bookings o where o.lead_id = b.lead_id) = 1
order by b.created_at desc limit 1 \gset
select pg_temp.act_as(:'ca');
select pg_temp.expect_error($$select public.save_action_approval_rule('BOOKING_CANCELLATION', null, 'telecaller_bdc', 0)$$, 'INVALID_APPROVAL_RULE', 'only a manager role can approve');
select pg_temp.expect(public.save_action_approval_rule('BOOKING_CANCELLATION', null, 'showroom_manager', 0) ->> 'approver_role' = 'showroom_manager', 'cancelling needs the Sales Manager');
select pg_temp.expect_error($$select public.save_action_approval_rule('BOOKING_CANCELLATION', null, null, 0)$$, 'APPROVAL_RULE_VERSION_CONFLICT', 'an old copy of the rule is refused');
select pg_temp.act_as(:'bsc');
select pg_temp.expect_error(format('select public.transition_booking_status(%L,%s,''CANCELLED'',''Changed mind'',null,gen_random_uuid())', :'booking', :'bver'),
  'BOOKING_CANCEL_APPROVAL_REQUIRED', 'a consultant cannot cancel directly');
select pg_temp.expect_error(format('update public.leads set lifecycle_status = ''Lost'', lost_reason = ''Price'' where id = %L', :'blead'),
  'BOOKING_CANCEL_APPROVAL_REQUIRED', 'marking the lead Lost is not a way around it');
select public.request_action_approval('BOOKING_CANCELLATION', :'booking', '{"reason":"Customer changed their mind"}') ->> 'id' as req \gset
select pg_temp.expect_error(format('select public.request_action_approval(''BOOKING_CANCELLATION'', %L, ''{"reason":"Again please"}'')', :'booking'),
  'APPROVAL_ALREADY_REQUESTED', 'one request at a time');
select pg_temp.expect((public.get_pending_action_approval('booking', :'booking') ->> 'mine')::boolean, 'the consultant sees it waiting');
select pg_temp.expect_error(format('select public.decide_action_approval(%L, ''APPROVED'', null)', :'req'), 'DISTINCT_APPROVER_REQUIRED', 'not by the person who asked');
select pg_temp.act_as(:'btm');
select pg_temp.expect_error(format('select public.decide_action_approval(%L, ''APPROVED'', null)', :'req'), 'APPROVAL_ABOVE_YOUR_ROLE', 'Team Manager is below the rule');
select pg_temp.act_as(:'sm');
select pg_temp.expect(exists (select 1 from jsonb_array_elements(public.get_action_approvals('PENDING', 1, 25) -> 'records') r
  where r ->> 'id' = :'req' and (r ->> 'can_decide')::boolean), 'it is on the Sales Manager''s list');
select pg_temp.expect_error(format('select public.decide_action_approval(%L, ''REJECTED'', '''')', :'req'), 'INVALID_APPROVAL_DECISION', 'a refusal needs a reason');
select pg_temp.expect(public.decide_action_approval(:'req', 'APPROVED', null) ->> 'status' = 'APPROVED', 'Sales Manager approves');
select pg_temp.expect((select status from public.bookings where id = :'booking') = 'CANCELLED', 'and the booking really is cancelled');
select pg_temp.expect(coalesce(current_setting('app.approved_action', true), '') = '', 'the permission to skip the rule ends with it');
select pg_temp.expect_error(format('select public.decide_action_approval(%L, ''APPROVED'', null)', :'req'), 'APPROVAL_ALREADY_DECIDED', 'decided once only');

-- ------------------------------------------------------------------ lead transfer
select pg_temp.act_as(:'ca');
select public.save_action_approval_rule('LEAD_TRANSFER', null, 'showroom_manager', 0) is not null;
select pg_temp.act_as(:'tm');
select pg_temp.expect_error(format('select public.assign_lead(%L,%L,''QUALIFIED'',''Workload'')', :'lead', :'sc2'), 'LEAD_TRANSFER_APPROVAL_REQUIRED', 'Team Manager must ask to move a lead');
select public.request_action_approval('LEAD_TRANSFER', :'lead', jsonb_build_object('kind','ASSIGN','user_id',:'sc2','assignment_kind','QUALIFIED','reason','Workload')) ->> 'id' as req2 \gset
select pg_temp.expect((select assigned_user_id from public.leads where id = :'lead') = :'sc', 'nothing moves while it waits');
select pg_temp.act_as(:'sm');
select pg_temp.expect(public.decide_action_approval(:'req2', 'REJECTED', 'Keep the owner') ->> 'status' = 'REJECTED', 'Sales Manager refuses');
select pg_temp.expect((select assigned_user_id from public.leads where id = :'lead') = :'sc', 'the owner stays');
select pg_temp.act_as(:'tm');
select public.request_action_approval('LEAD_TRANSFER', :'lead', jsonb_build_object('kind','ASSIGN','user_id',:'sc2','assignment_kind','QUALIFIED','reason','Workload')) ->> 'id' as req3 \gset
select public.withdraw_action_approval(:'req3');
select public.request_action_approval('LEAD_TRANSFER', :'lead', jsonb_build_object('kind','ASSIGN','user_id',:'sc2','assignment_kind','QUALIFIED','reason','Workload')) ->> 'id' as req4 \gset
select pg_temp.act_as(:'sm');
select public.decide_action_approval(:'req4', 'APPROVED', null) is not null;
select pg_temp.expect((select assigned_user_id from public.leads where id = :'lead') = :'sc2', 'approved: the lead has its new owner');

-- The telecaller's own transfer
select l.id as tlead, h.previous_owner_id as tc, l.assigned_user_id as tsc, o.user_id as tsc2 from public.leads l
join lateral (select h.previous_owner_id from public.lead_assignment_history h join public.user_role_assignments a on a.user_id = h.previous_owner_id and a.active
  join public.roles r on r.id = a.role_id and r.role_key = 'telecaller_bdc' join public.profiles p on p.id = h.previous_owner_id and p.active
  where h.lead_id = l.id and h.new_owner_id is not null order by h.created_at desc limit 1) h on true
join public.team_members tm on tm.team_id = l.team_id and tm.user_id = h.previous_owner_id and tm.active
join lateral (select m.user_id from public.team_members m join public.user_role_assignments a on a.user_id = m.user_id and a.active
  join public.roles r on r.id = a.role_id and r.role_key = 'sales_consultant' join public.profiles p on p.id = m.user_id and p.active and p.deleted_at is null
  where m.team_id = l.team_id and m.active and m.eligible_for_qualified_leads and m.user_id <> l.assigned_user_id limit 1) o on true
where l.organization_id = :'org' and l.deleted_at is null and l.lifecycle_status = 'Transferred to Sales' and l.assigned_user_id is not null and l.id <> :'lead'
  and app_private.is_telecaller_handoff_viewer(l.organization_id, l.id, h.previous_owner_id)
  and exists (select 1 from public.user_role_assignments s where s.user_id = :'sm' and s.active
    and (s.data_scope in ('ORGANIZATION','ALL_BRANCHES') or s.scope_branch_id = l.branch_id or l.branch_id = any (s.selected_branch_ids)))
order by l.created_at desc limit 1 \gset
select pg_temp.act_as(:'tc');
select pg_temp.expect_error(format('select public.cancel_sales_handoff(%L, ''Wrong person'')', :'tlead'), 'LEAD_TRANSFER_APPROVAL_REQUIRED', 'a telecaller must ask to take a lead back');
select public.request_action_approval('LEAD_TRANSFER', :'tlead', jsonb_build_object('kind','MOVE','user_id',:'tsc2','reason','Speaks Tamil')) ->> 'id' as req5 \gset
select pg_temp.act_as(:'sm');
select public.decide_action_approval(:'req5', 'APPROVED', null) is not null;
select pg_temp.expect((select assigned_user_id from public.leads where id = :'tlead') = :'tsc2', 'approved: moved to the other consultant');
select pg_temp.act_as(:'tc');
select public.request_action_approval('LEAD_TRANSFER', :'tlead', '{"kind":"TAKE_BACK","reason":"Not ready to buy"}') ->> 'id' as req6 \gset
select pg_temp.act_as(:'sm');
select public.decide_action_approval(:'req6', 'APPROVED', null) is not null;
select pg_temp.expect((select assigned_user_id = :'tc' and lifecycle_status = 'Contacted' from public.leads where id = :'tlead'), 'approved: back with the telecaller, not the manager');
select pg_temp.act_as(:'ca');
select public.save_action_approval_rule('LEAD_TRANSFER', null, null, 1) is not null;
select pg_temp.act_as(:'tm');
select pg_temp.expect(public.assign_lead(:'lead', :'sc', 'QUALIFIED', 'Back again') is not null, 'rule off: the Team Manager moves leads again');

-- ------------------------------------------------------------------ own call outcomes
select pg_temp.act_as(:'ca');
select pg_temp.expect_error($$select public.save_call_outcomes('[{"label":"No reply","counts_as":"NO_ANSWER"}]', 0)$$, 'CONNECTED_OUTCOME_REQUIRED', 'one outcome must mean the customer answered');
select pg_temp.expect((public.save_call_outcomes('[{"label":"Interested, send price","counts_as":"CONNECTED"},{"label":"Ringing, no reply","counts_as":"NO_ANSWER"}]', 0) ->> 'version')::int = 1, 'the dealership saves its own list');
select pg_temp.act_as(:'sc');
select public.create_manual_call(:'org', :'branch', :'team', :'lead', null, 'OUTBOUND', now() - interval '5 minutes', null, gen_random_uuid()) ->> 'call_id' as call \gset
select pg_temp.expect_error(format('select public.finalize_manual_call(%L,1,now(),''NO_ANSWER'',null,gen_random_uuid(),''Interested, send price'')', :'call'), 'INVALID_CALL_OUTCOME', 'a label cannot be filed under another result');
select public.finalize_manual_call(:'call', 1, now(), 'CONNECTED', null, gen_random_uuid(), 'Interested, send price') is not null;
select pg_temp.expect(public.get_call_detail(:'call') ->> 'outcome' = 'CONNECTED' and public.get_call_detail(:'call') ->> 'outcome_label' = 'Interested, send price', 'the call keeps both');
select pg_temp.expect(exists (select 1 from jsonb_array_elements(public.get_call_workspace_page(target_view => 'TODAY') -> 'records') r where r ->> 'outcome_label' = 'Interested, send price')
  or exists (select 1 from jsonb_array_elements(public.get_call_workspace_page() -> 'records') r where r ->> 'outcome_label' = 'Interested, send price'), 'and the list shows it');

-- ------------------------------------------------------------------ custom fields on department records
create temp table desks (type text, module text, manager text, executive text, tbl text);
insert into desks values ('FINANCE_CASE','FINANCE_CASES','finance_manager','finance_executive','finance_cases'),
  ('INSURANCE_CASE','INSURANCE_CASES','insurance_manager','insurance_executive','insurance_cases'),
  ('RTO_CASE','RTO_CASES','rto_manager','rto_executive','rto_cases'), ('EXCHANGE_CASE','EXCHANGE_CASES','exchange_manager','exchange_executive','exchange_cases'),
  ('DELIVERY_CASE','DELIVERY_CASES','delivery_manager','delivery_executive','delivery_cases'),
  ('CARE_CASE','CARE_CASES','customer_relationship_manager','customer_relationship_executive','customer_care_cases'),
  ('ACCESSORY_JOB','ACCESSORY_JOBS','accessories_manager','accessories_executive','accessory_fitment_jobs'),
  ('STOCK_UNIT','STOCK_UNITS','inventory_manager','inventory_executive','stock_units');
create function pg_temp.person(org uuid, role text) returns uuid language sql as $$
  select a.user_id from public.user_role_assignments a join public.roles r on r.id = a.role_id join public.profiles p on p.id = a.user_id and p.active and p.deleted_at is null
  where r.organization_id = org and r.role_key = role and a.active order by p.email like '%@demo%' desc, p.created_at limit 1 $$;
do $$
declare
  d record; org uuid; ca uuid; boss uuid; field uuid; rec uuid; saved jsonb; tries record; done boolean;
begin
  select id into org from public.organizations where name = 'Go Digital Demo Motors (Test Only)';
  select id into ca from public.profiles where email = 'client-admin@demo.go-digital.invalid';
  for d in select * from desks loop
    perform pg_temp.act_as(ca);
    field := (public.create_custom_field_definition(d.module, 'zz_note', 'ZZ note', 'TEXT', '[]', false, gen_random_uuid()) ->> 'id')::uuid;
    boss := pg_temp.person(org, d.manager);
    perform pg_temp.act_as(boss);
    done := false;
    for tries in execute format('select id from public.%I where organization_id = $1 %s order by created_at desc limit 60', d.tbl,
      case d.type when 'CARE_CASE' then 'and status in (''NEW'',''IN_PROGRESS'')' else '' end) using org loop
      begin
        saved := public.save_record_custom_fields(d.type, tries.id, jsonb_build_object(field, 'hello'));
        rec := tries.id; done := true; exit;
      exception when others then if sqlerrm !~ '(NOT_FOUND|PERMISSION_DENIED|ACCESS)' then raise; end if; end;
    end loop;
    if not done then raise exception 'FAILED: % field could not be saved by its manager', d.type; end if;
    if not exists (select 1 from jsonb_array_elements(public.get_record_custom_fields(d.type, rec)) f where f ->> 'value' = 'hello' and (f ->> 'editable')::boolean) then
      raise exception 'FAILED: % field is not read back', d.type; end if;
    perform pg_temp.act_as((select user_id from public.user_role_assignments a join public.roles r on r.id = a.role_id
      where r.organization_id = org and r.role_key = 'telecaller_bdc' and a.active limit 1));
    begin
      perform public.save_record_custom_fields(d.type, rec, jsonb_build_object(field, 'no'));
      raise exception 'FAILED: % field changed by a telecaller', d.type;
    exception when others then if sqlerrm like 'FAILED%' then raise; end if; end;
    raise notice 'ok  % fields: the desk fills them, a telecaller cannot', d.type;
  end loop;
end $$;

-- ------------------------------------------------------------------ merging customers
select a.customer_id as gone, b.customer_id as keep from
  (select customer_id, count(*) n from public.leads where organization_id = :'org' and customer_id is not null and deleted_at is null group by 1) a,
  (select customer_id from public.leads where organization_id = :'org' and customer_id is not null and deleted_at is null) b
where a.customer_id <> b.customer_id and exists (select 1 from public.followups f where f.customer_id = a.customer_id)
  and exists (select 1 from public.bookings k join public.delivery_cases c on c.booking_id = k.id where k.customer_id = a.customer_id)
  and exists (select 1 from public.customer_vehicles v where v.customer_id = a.customer_id)
  and (select deleted_at is null from public.customers where id = a.customer_id) and (select deleted_at is null from public.customers where id = b.customer_id)
limit 1 \gset
create function pg_temp.owned(c uuid) returns jsonb language plpgsql as $$
declare t record; n bigint; r jsonb := '{}'; begin
  for t in select table_name from app_private.customer_child_tables() loop
    execute format('select count(*) from public.%I where customer_id = $1', t.table_name) into n using c;
    if n > 0 and t.table_name <> 'activities' then r := r || jsonb_build_object(t.table_name, n); end if;
  end loop; return r; end $$;
update public.customers set additional_fields = '[{"label":"Company","value":"Old"}]' where id = :'keep';
update public.customers set additional_fields = '[{"label":"company","value":"New"},{"label":"Hobby","value":"Cricket"}]' where id = :'gone';
select pg_temp.owned(:'gone') as before_gone, pg_temp.owned(:'keep') as before_keep, (select to_jsonb(c) - 'updated_at' from public.customers c where id = :'keep') as keep_row,
  (select to_jsonb(c) - 'updated_at' from public.customers c where id = :'gone') as gone_row \gset
select pg_temp.act_as(:'sm');
select pg_temp.expect_error(format('select public.merge_customers(%L,%L,''Same person'')', :'keep', :'gone'), 'CUSTOMER_MERGE_ADMIN_REQUIRED', 'a Sales Manager cannot merge');
select pg_temp.act_as(:'ca');
select pg_temp.expect_error(format('select public.merge_customers(%L,%L,''Same person'')', :'keep', :'keep'), 'INVALID_CUSTOMER_MERGE', 'not with itself');
select public.merge_customers(:'keep', :'gone', 'Same person, new number') ->> 'merge_id' as merge \gset
select pg_temp.expect(pg_temp.owned(:'gone') - 'customer_marketing_opt_outs' - 'bulk_campaign_recipients' = '{}', 'nothing is left on the removed record');
select pg_temp.expect((pg_temp.owned(:'keep') ->> 'leads')::int = coalesce((:'before_gone'::jsonb ->> 'leads')::int, 0) + coalesce((:'before_keep'::jsonb ->> 'leads')::int, 0), 'the kept record has the leads of both');
select pg_temp.expect(not exists (select 1 from public.customers where id = :'gone' and deleted_at is null) and public.get_merged_customer(:'gone') = :'keep', 'old links open the kept record');
select pg_temp.expect(current_setting('session_replication_role') = 'origin', 'the normal checks are back on');
select pg_temp.expect(not exists (select 1 from public.test_drives t join public.leads l on l.id = t.lead_id where l.customer_id = :'keep' and t.customer_id <> l.customer_id)
  and not exists (select 1 from public.delivery_cases d join public.bookings b on b.id = d.booking_id where b.customer_id = :'keep' and d.customer_id <> b.customer_id), 'cases and visits match their lead and booking');
select pg_temp.expect((select additional_fields @> '[{"label":"Company","value":"Old"},{"label":"Hobby","value":"Cricket"}]' and jsonb_array_length(additional_fields) = 2 from public.customers where id = :'keep'), 'extra details are joined, the kept value wins');
select public.undo_customer_merge(:'merge');
select pg_temp.expect(pg_temp.owned(:'gone') = :'before_gone'::jsonb and pg_temp.owned(:'keep') = :'before_keep'::jsonb, 'undo gives everything back');
select pg_temp.expect((select to_jsonb(c) - 'updated_at' from public.customers c where id = :'keep') = :'keep_row'::jsonb
  and (select to_jsonb(c) - 'updated_at' from public.customers c where id = :'gone') = :'gone_row'::jsonb, 'and both records are exactly as before');
select pg_temp.expect_error(format('select public.undo_customer_merge(%L)', :'merge'), 'MERGE_CANNOT_BE_UNDONE', 'undone once only');
select (r -> 'first' ->> 'id') as d1, (r -> 'second' ->> 'id') as d2, (public.get_duplicate_customers('', 1, 25) ->> 'total')::int as dups
  from jsonb_array_elements(public.get_duplicate_customers('', 1, 25) -> 'records') r limit 1 \gset
select public.set_customers_not_duplicate(:'d2', :'d1');
select pg_temp.expect((public.get_duplicate_customers('', 1, 25) ->> 'total')::int = :dups - 1, 'a pair marked "not the same person" leaves the list');
-- ------------------------------------------------------------------ the call picker and call.update
select set_config('request.jwt.claims', '', true);
select pg_temp.expect(not exists (select 1 from public.roles r where r.role_key = 'telecaller_bdc' and r.system_role and r.organization_id is not null
  and not exists (select 1 from public.role_permissions rp join public.permissions p on p.id = rp.permission_id where rp.role_id = r.id and p.permission_key = 'call.update')
  and not exists (select 1 from public.role_permission_overrides o join public.permissions p on p.id = o.permission_id where o.role_id = r.id and p.permission_key = 'call.update' and o.change = 'REVOKED')),
  'a telecaller can finish a logged call');
create function pg_temp.picker(term text) returns text language plpgsql as $$
declare started timestamptz := clock_timestamp(); found jsonb := public.get_call_party_options(term, 25); org uuid; wrong int; took int;
begin
  took := extract(epoch from clock_timestamp() - started) * 1000;
  select organization_id into org from public.profiles where id = auth.uid();
  select count(*) into wrong from jsonb_array_elements(found) x where not case when x ->> 'lead_id' is null
    then app_private.can_access_customer(org, (x ->> 'customer_id')::uuid)
    else app_private.can_access_record(org, (x ->> 'branch_id')::uuid, (x ->> 'team_id')::uuid,
      (select assigned_user_id from public.leads where id = (x ->> 'lead_id')::uuid)) end;
  return pg_temp.expect(jsonb_array_length(found) > 0 and wrong = 0 and took < 2000, format('call picker "%s": %s people, all allowed', term, jsonb_array_length(found)));
end $$;
select pg_temp.act_as(:'sc');
select pg_temp.picker('');
select pg_temp.picker((select left(lower(customer_name), 4) from public.leads where id = :'lead'));
select pg_temp.act_as(:'tm');
select pg_temp.picker('');
rollback;
