-- The AI summary list showed the AI model or internal call ID. It now says whose call it was.
do $$
declare
  body text := pg_get_functiondef('public.get_owner_ai_business_summary(integer)'::regprocedure);
  mark text := $m$'summary', left(recent_row.summary, 480),$m$;
  model text := $m$'model_reference', recent_row.model_reference$m$;
begin
  if (length(body) - length(replace(body, mark, ''))) / length(mark) <> 1
    or (length(body) - length(replace(body, model, ''))) / length(model) <> 1 then
    raise exception 'patch missed: get_owner_ai_business_summary';
  end if;
  body := replace(body, mark, $m$'summary', case when length(recent_row.summary) > 480 then left(recent_row.summary, 480) || '…' else recent_row.summary end,$m$);
  -- model_reference stays in the answer, empty, so a page loaded before the update keeps working.
  body := replace(body, model, $m$'model_reference', null,
        'call', (select jsonb_build_object('customer_id', coalesce(call_row.customer_id, lead_row.customer_id),
            'customer', coalesce(customer_row.full_name, lead_row.customer_name), 'branch', branch_row.name, 'staff', person.full_name)
          from public.calls call_row
          left join public.leads lead_row on lead_row.id = call_row.lead_id and lead_row.organization_id = current_organization_id
          left join public.customers customer_row on customer_row.id = coalesce(call_row.customer_id, lead_row.customer_id)
            and customer_row.organization_id = current_organization_id
          left join public.branches branch_row on branch_row.id = call_row.branch_id
          left join public.profiles person on person.id = call_row.assigned_user_id
          where call_row.id = recent_row.call_id and call_row.organization_id = current_organization_id)$m$);
  execute body;
end $$;
