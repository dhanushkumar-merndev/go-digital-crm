-- Credits & Usage: "Usage by feature" listed every ledger feature in the period, so a period
-- with only allocations showed `ai_credit_allocation` as a usage slice of 0. Only features
-- that actually consumed Credits are listed now. Patched from the live definition.
do $patch$
declare
  definition text := pg_get_functiondef('public.get_platform_ai_usage_workspace'::regproc);
  old_text text := $o$        group by 1 order by used desc, feature_name limit 8$o$;
  new_text text := $n$        group by 1 having sum(-least(ledger_row.amount, 0)) > 0
        order by used desc, feature_name limit 8$n$;
begin
  if position('having sum(-least(ledger_row.amount, 0)) > 0' in definition) > 0 then
    return;
  end if;
  if position(old_text in definition) = 0 then
    raise exception 'get_platform_ai_usage_workspace anchor not found: feature usage patch not applied';
  end if;
  execute replace(definition, old_text, new_text);
end;
$patch$;
