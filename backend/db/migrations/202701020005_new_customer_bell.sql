-- A Sales Consultant hears about a customer the moment the lead becomes theirs: a telecaller sent it, a manager
-- gave it, or it came back to them by itself. One bell (and phone push) per lead. Nothing for a lead people keep
-- or take themselves, and nothing for a handover of somebody's open work, which has its own single message.
create function app_private.tell_consultant_of_new_customer() returns trigger
language plpgsql security definer set search_path to '' as $$
declare
  lead_row public.leads;
  sender text;
  note text := nullif(btrim(regexp_replace(coalesce(new.reason, ''), '\s+', ' ', 'g')), '');
begin
  if not new.active or new.assignment_type <> 'QUALIFIED' or new.assigned_user_id is null
    or new.assigned_user_id is not distinct from auth.uid()
    or new.assigned_user_id is not distinct from new.assigned_by
    or coalesce(current_setting('app.work_handover_rpc', true), '') = 'on' then
    return new;
  end if;
  select * into lead_row from public.leads l where l.id = new.lead_id and l.organization_id = new.organization_id;
  if not found or lead_row.deleted_at is not null then
    return new;
  end if;
  select p.full_name into sender from public.profiles p
  where p.id = new.assigned_by and p.organization_id = new.organization_id;
  -- The sentence the page writes by itself ("Assigned by ... from assignment queue.") says nothing new.
  if note ~* '^(auto-)?(assigned|transferred) (by|to) ' then
    note := null;
  end if;
  insert into public.notifications (organization_id, user_id, event_type, title, body, resource_type, resource_id, dedupe_key)
  select new.organization_id, p.id, 'lead.sent_to_you',
    'New customer: ' || coalesce(nullif(btrim(lead_row.customer_name), ''), 'name not known'),
    concat_ws(' ',
      case when sender is null then 'This customer is with you now.' else sender || ' sent this customer to you.' end,
      'Interested in ' || nullif(btrim(lead_row.interested_model), '') || '.',
      'Note: ' || case when char_length(note) > 160 then left(note, 159) || '…' else note end),
    'lead', lead_row.id, 'lead-sent:' || new.id
  from public.profiles p
  where p.id = new.assigned_user_id and p.organization_id = new.organization_id and p.active and p.deleted_at is null
  on conflict do nothing;
  return new;
end $$;
revoke all on function app_private.tell_consultant_of_new_customer() from public, anon, authenticated;

create trigger lead_assignments_tell_consultant after insert on public.lead_assignments
for each row execute function app_private.tell_consultant_of_new_customer();
