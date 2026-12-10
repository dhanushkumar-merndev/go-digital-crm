-- A new Messenger or Instagram chat has no lead yet, so no owner: the record-scope rule hid it
-- from the Telecallers and Sales Consultants who have the Inbox, and only a branch manager (who
-- has no Inbox page) could read it. Until someone links it to a lead, it is a fresh enquiry:
-- an active Telecaller in a team of that branch, with message.view, may read and link it.
-- Once linked, the lead's owner and scope decide as before. Patched from the live definition.
do $patch$
declare
  body text := pg_get_functiondef('app_private.can_access_conversation'::regproc);
  anchor constant text := E'  ));\nend;';
begin
  if position('TELECALLER_BDC' in body) > 0 then
    return;
  end if;
  if position(anchor in body) = 0 then
    raise exception 'can_access_conversation anchor not found';
  end if;
  execute replace(body, anchor, E'  )) or exists (\n'
    || E'    select 1\n'
    || E'    from public.conversations conversation_row\n'
    || E'    join public.teams team_row\n'
    || E'      on team_row.organization_id = conversation_row.organization_id\n'
    || E'     and team_row.branch_id = conversation_row.branch_id\n'
    || E'     and team_row.active\n'
    || E'    join public.team_members member_row\n'
    || E'      on member_row.organization_id = team_row.organization_id\n'
    || E'     and member_row.team_id = team_row.id\n'
    || E'     and member_row.user_id = auth.uid()\n'
    || E'     and member_row.active\n'
    || E'     and member_row.member_type = ''TELECALLER_BDC''\n'
    || E'    where conversation_row.id = target_conversation_id\n'
    || E'      and conversation_row.organization_id = target_organization_id\n'
    || E'      and conversation_row.channel in (''FACEBOOK_MESSENGER'', ''INSTAGRAM_MESSAGING'')\n'
    || E'      and conversation_row.lead_id is null\n'
    || E'      and conversation_row.assigned_user_id is null\n'
    || E'      and app_private.has_permission(target_organization_id, ''message.view'')\n'
    || E'  );\nend;');
end
$patch$;
