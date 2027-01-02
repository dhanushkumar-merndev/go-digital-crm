-- A telecaller or sales consultant added from Users joined the team with both lead switches off, so in a new
-- dealership no lead reached anyone until an admin opened each person in the team. New people now start with
-- leads on: telecallers get new leads, consultants get the leads sent to Sales. A switch somebody already set
-- stays as it is, unless the person's job in the team changes.
select app_private.patch_function(
  'app_private.apply_tenant_user_entitlements(uuid,uuid,uuid,text,data_scope,uuid,uuid[],uuid[],boolean)',
$a$      target_member_type,
      false,
      false,
      target_active$a$,
$b$      target_member_type,
      target_member_type::text = 'TELECALLER_BDC',
      target_member_type::text = 'SALES_CONSULTANT',
      target_active$b$,
$a$    set organization_id = excluded.organization_id,
        member_type = excluded.member_type,
        active = excluded.active;
  end if;$a$,
$b$    set organization_id = excluded.organization_id,
        member_type = excluded.member_type,
        eligible_for_fresh_leads = case
          when public.team_members.member_type is distinct from excluded.member_type
          then excluded.eligible_for_fresh_leads else public.team_members.eligible_for_fresh_leads end,
        eligible_for_qualified_leads = case
          when public.team_members.member_type is distinct from excluded.member_type
          then excluded.eligible_for_qualified_leads else public.team_members.eligible_for_qualified_leads end,
        active = excluded.active;
  end if;$b$);

-- Nobody's turn comes before they have joined: a person who was invited and has not accepted yet is away, the
-- same as on leave. Every "by turn" choice and every handover already asks this one function.
create or replace function app_private.is_on_leave(target_user_id uuid)
returns boolean language sql stable security definer set search_path to '' as $$
  select exists (select 1 from public.staff_leave l
    where l.user_id = target_user_id and l.cancelled_at is null
      and (now() at time zone 'Asia/Kolkata')::date between l.starts_on and l.ends_on)
  or exists (select 1 from auth.users u where u.id = target_user_id and u.email_confirmed_at is null);
$$;
