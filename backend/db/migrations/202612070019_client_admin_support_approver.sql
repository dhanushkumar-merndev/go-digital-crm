-- Client Admin, phase 7: support approvals (§31, §54.9 §35).
--
-- A support request is emailed to every Business Owner and Client Admin holding
-- support.approve (list_support_approver_contacts), and both may hold the support control
-- screen (is_tenant_support_controller), but decide_support_session_request and the
-- workspace's can_decide accepted only the Business Owner, so a Client Admin approver opened
-- the email and could not act on it. Both now accept the same two roles. The error code is
-- unchanged so existing clients keep their message mapping.

do $patch$
declare
  definition text;
  anchor text;
begin
  definition := pg_get_functiondef('public.decide_support_session_request(uuid,text,text)'::regprocedure);
  anchor := $a$        and profile_row.deleted_at is null
        and role_row.role_key = 'business_owner'$a$;
  if position(anchor in definition) > 0 then
    execute replace(definition, anchor, $r$        and profile_row.deleted_at is null
        and role_row.role_key in ('business_owner', 'client_admin')$r$);
  elsif position($a$role_row.role_key in ('business_owner', 'client_admin')$a$ in definition) = 0 then
    raise exception 'decide_support_session_request anchor not found';
  end if;

  definition := pg_get_functiondef(
    'public.get_support_workspace_page(text,text,integer,integer,text)'::regprocedure);
  anchor := $a$        and assignment_row.data_scope in ('ORGANIZATION', 'ALL_BRANCHES')
        and role_row.role_key = 'business_owner'
    ) into tenant_can_decide;$a$;
  if position(anchor in definition) > 0 then
    execute replace(definition, anchor, $r$        and assignment_row.data_scope in ('ORGANIZATION', 'ALL_BRANCHES')
        and role_row.role_key in ('business_owner', 'client_admin')
    ) into tenant_can_decide;$r$);
  elsif position($a$role_row.role_key in ('business_owner', 'client_admin')
    ) into tenant_can_decide;$a$ in definition) = 0 then
    raise exception 'get_support_workspace_page anchor not found';
  end if;
end;
$patch$;
