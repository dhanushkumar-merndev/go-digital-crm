-- 202611200003 named a table alias `lead_row` inside claim_auto_call_jobs, where a variable
-- of that name exists, so the campaign pass failed with "column reference is ambiguous".
-- Renames the alias in the deployed function (patched in place, anchors checked).
do $migration$
declare
  definition text := pg_get_functiondef('public.claim_auto_call_jobs(text,integer)'::regprocedure);
  old_block constant text := $old$      outcome = case when lead_row.deleted_at is not null then 'LEAD_DELETED'
        when lead_row.temperature = 'DORMANT' then 'LEAD_DORMANT' else 'PHONE_INVALID' end,
      updated_at = now()
    from public.leads lead_row
    where lead_state.campaign_id = campaign_row.id and lead_state.status = 'QUEUED'
      and lead_row.id = lead_state.lead_id
      and (lead_row.deleted_at is not null or lead_row.temperature = 'DORMANT'
        or char_length(regexp_replace(coalesce(lead_row.phone, ''), '\D', '', 'g')) not between 10 and 15);$old$;
  new_block constant text := $new$      outcome = case when stale_lead.deleted_at is not null then 'LEAD_DELETED'
        when stale_lead.temperature = 'DORMANT' then 'LEAD_DORMANT' else 'PHONE_INVALID' end,
      updated_at = now()
    from public.leads stale_lead
    where lead_state.campaign_id = campaign_row.id and lead_state.status = 'QUEUED'
      and stale_lead.id = lead_state.lead_id
      and (stale_lead.deleted_at is not null or stale_lead.temperature = 'DORMANT'
        or char_length(regexp_replace(coalesce(stale_lead.phone, ''), '\D', '', 'g')) not between 10 and 15);$new$;
  at integer := position(old_block in definition);
begin
  if at = 0 or position(old_block in substr(definition, at + 1)) > 0 then
    raise exception 'campaign alias fix: block not found exactly once';
  end if;
  execute replace(definition, old_block, new_block);
end
$migration$;
