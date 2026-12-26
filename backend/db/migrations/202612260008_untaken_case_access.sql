-- A case nobody has taken has no owner, so "owner = me" was empty instead of false. The Finance,
-- Insurance and RTO case sheets and the Plates & RC list then sent an empty "can work" and an
-- Executive could not open the case; the plate update also let the same case through its check.
do $$
declare
  step record;
  body text;
begin
  for step in select * from (values
    ('public.get_finance_case_detail(uuid)', 'lead or case_row.assigned_user_id = auth.uid()'),
    ('public.get_insurance_case_detail(uuid)', 'lead or case_row.assigned_user_id = auth.uid()'),
    ('public.get_rto_case_detail(uuid)', 'lead or case_row.assigned_user_id = auth.uid()'),
    ('public.get_rto_plate_rc_page(text,uuid,text,integer,integer)', 'lead or paged.assigned_user_id = auth.uid()'),
    ((select oid::regprocedure::text from pg_proc
       where proname = 'update_rto_plate_rc' and pronamespace = 'public'::regnamespace),
     'lead or case_row.assigned_user_id = auth.uid()')
  ) s(signature, mark) loop
    body := pg_get_functiondef(step.signature::regprocedure);
    if (length(body) - length(replace(body, step.mark, ''))) / length(step.mark) <> 1 then
      raise exception 'patch missed: %', step.signature;
    end if;
    execute replace(body, step.mark,
      regexp_replace(step.mark, '(\S+) = auth\.uid\(\)', 'coalesce(\1 = auth.uid(), false)'));
  end loop;
end $$;
