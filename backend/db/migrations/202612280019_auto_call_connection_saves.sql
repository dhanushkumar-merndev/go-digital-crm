-- Adding an Auto call connection, or changing its branches, always failed: the guard on connected
-- accounts lets nobody write a connection as CONNECTED. This one has no key to check (it is our own voice
-- service), so its own save, after its own permission and branch checks, may.
select app_private.patch_function('app_private.validate_connected_account_write()',
$a$  if tg_op = 'INSERT' then
    if new.created_by is distinct from auth.uid()$a$,
$b$  if new.provider_key = 'voice_ai' and current_setting('app.voice_ai_save', true) = 'on'
    and (tg_op = 'INSERT' or (new.id = old.id and new.organization_id = old.organization_id and new.provider_key = old.provider_key))
  then
    null;
  elsif tg_op = 'INSERT' then
    if new.created_by is distinct from auth.uid()$b$);
select app_private.patch_function('public.save_voice_ai_connection(uuid,uuid,text,branch_scope_mode,uuid[],text)',
$a$  config := jsonb_build_object($a$,
$b$  perform set_config('app.voice_ai_save', 'on', true);
  config := jsonb_build_object($b$,
$a$  update public.integration_branch_mappings set deleted_at = now()$a$,
$b$  perform set_config('app.voice_ai_save', '', true);
  update public.integration_branch_mappings set deleted_at = now()$b$);
