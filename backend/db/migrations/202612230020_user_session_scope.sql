-- Signed-in devices follow the same rule as the rest of user administration: an all-branches
-- System Administrator manages a Client Admin's devices, and an admin of one or selected
-- branches no longer reaches people outside those branches.
do $patch$
declare
  definition text := pg_get_functiondef('app_private.can_manage_user_sessions(uuid)'::regprocedure);
  old_text constant text := 'return actor_authority > target_authority;';
begin
  if position('can_administer_tenant_user' in definition) = 0 then
    if position(old_text in definition) = 0 then
      raise exception 'can_manage_user_sessions changed; patch it by hand';
    end if;
    execute replace(definition, old_text,
      $new$return (actor_authority > target_authority and app_private.has_organization_wide_scope(target_org))
    or app_private.can_administer_tenant_user(auth.uid(), target_user_id, 'USER_ADMIN');$new$);
  end if;
end
$patch$;
