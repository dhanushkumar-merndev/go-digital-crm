-- Resuming a campaign was audited as `auto_call.campaign_running`; name it for the action.
do $migration$
declare
  definition text := pg_get_functiondef('public.set_auto_call_campaign_status(uuid,text)'::regprocedure);
  old_text constant text := $old$'auto_call.campaign_' || lower(next_status),$old$;
  new_text constant text := $new$'auto_call.campaign_' || case next_status
      when 'RUNNING' then 'resumed' else lower(next_status) end,$new$;
  at integer := position(old_text in definition);
begin
  if at = 0 or position(old_text in substr(definition, at + 1)) > 0 then
    raise exception 'campaign audit name: text not found exactly once';
  end if;
  execute replace(definition, old_text, new_text);
end
$migration$;
