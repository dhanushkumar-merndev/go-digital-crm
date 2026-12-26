-- Customer Relationship owns the Google review, but "Invite to review" also asked for the general
-- right to send email, which neither of its roles has, so the button was always refused.
do $$
declare
  body text := pg_get_functiondef('public.approve_feedback_review_invite(uuid,text,uuid)'::regprocedure);
  mark text := '(app_private.has_permission(current_organization_id, ''customer_care.manage'')
        and app_private.has_permission(current_organization_id, ''email.send''))';
begin
  if (length(body) - length(replace(body, mark, ''))) / length(mark) <> 1 then
    raise exception 'patch missed: approve_feedback_review_invite';
  end if;
  execute replace(body, mark, 'app_private.has_permission(current_organization_id, ''customer_care.manage'')');
end $$;
