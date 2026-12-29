-- Nearly every access check asks "is this a support visit?". Outside one the answer is no at once,
-- without starting the ten-table question behind it.
select app_private.patch_function('app_private.has_active_approved_support_session(uuid)',
$a$ begin return (
  select app_private.support_call_session() is not null and app_private.is_platform_admin()$a$,
$b$ begin
  if nullif(current_setting('app.support_session', true), '') is null then return false; end if;
  return (
  select app_private.support_call_session() is not null and app_private.is_platform_admin()$b$);
