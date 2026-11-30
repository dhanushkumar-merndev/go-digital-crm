-- The sales-role lead page (get_lead_workspace_page_v2 for Telecaller, Sales Consultant,
-- Team Manager, Sales Manager and GM) got slower as one user's scope grew: on a 17k-lead
-- telecaller scope about 88 ms, most of it two sorts of every lead in scope by phone.
--
-- 1. The same-mobile count shown on each row (phone_lead_count) was a window over the whole
--    scope. It is now a hash count over the scope for only the phone groups on the page.
-- 2. The phone-group head pick sorts by the phone key in byte order (COLLATE "C"). The key
--    is only compared for equality, which is byte equality under the database collation
--    too, so every group and its head are unchanged.
--
-- Verified before shipping: 23 parameter combinations (sorts, pages, search, filters,
-- records-only, KPIs-only) for a Telecaller, Sales Consultant, Team Manager and Sales
-- Manager returned byte-identical JSON before and after; time per call fell 24-34%
-- (telecaller 88 -> 65 ms, Sales Manager 101 -> 67 ms).

do $migration$
declare
  signature constant regprocedure := 'app_private.get_sales_role_lead_workspace_page(uuid,uuid,boolean,uuid[],uuid[],boolean,uuid[],integer,integer,text,text,text,text,text,text,text,date,date,boolean,boolean,text,date,date)'::regprocedure;
  definition text := pg_get_functiondef(signature);
  edit record;
  at integer;
begin
  for edit in
    select * from (values
    ($anchor$        lead_row.buyer_type,
        count(*) over (partition by coalesce(
          nullif(lead_row.normalized_phone, ''),
          lead_row.id::text
        )) as phone_lead_count,
        lead_row.next_followup_at,$anchor$,
     $anchor$        lead_row.buyer_type,
        lead_row.next_followup_at,$anchor$),
    ($anchor$      select distinct on (
        coalesce(nullif(lead_row.normalized_phone, ''), lead_row.id::text)
      )$anchor$,
     $anchor$      select distinct on (
        coalesce(nullif(lead_row.normalized_phone, ''), lead_row.id::text) collate "C"
      )$anchor$),
    ($anchor$      order by
        coalesce(nullif(lead_row.normalized_phone, ''), lead_row.id::text),
        case$anchor$,
     $anchor$      order by
        coalesce(nullif(lead_row.normalized_phone, ''), lead_row.id::text) collate "C",
        case$anchor$),
    ($anchor$    ), page_rows as materialized (
      select
        lead_row.id,$anchor$,
     $anchor$    ), page_phone_counts as materialized (
      -- Same-mobile leads in the caller's scope, counted only for the phone groups on
      -- this page (a hash count, not a sort of the whole scope).
      select
        coalesce(nullif(lead_row.normalized_phone, ''), lead_row.id::text) as phone_key,
        count(*) as phone_lead_count
      from scoped_leads lead_row
      where coalesce(nullif(lead_row.normalized_phone, ''), lead_row.id::text) in (
        select coalesce(nullif(page_lead.normalized_phone, ''), page_lead.id::text)
        from scoped_leads page_lead
        join page_ids page_id on page_id.id = page_lead.id
      )
      group by 1
    ), page_rows as materialized (
      select
        lead_row.id,$anchor$),
    ($anchor$          when actor_is_sales_consultant and lead_row.normalized_phone <> '' then greatest(
            stage_row.phone_lead_count,$anchor$,
     $anchor$          when actor_is_sales_consultant and lead_row.normalized_phone <> '' then greatest(
            coalesce((
              select count_row.phone_lead_count
              from page_phone_counts count_row
              where count_row.phone_key = coalesce(nullif(lead_row.normalized_phone, ''), lead_row.id::text)
            ), 1),$anchor$),
    ($anchor$          else stage_row.phone_lead_count
        end as phone_lead_count,$anchor$,
     $anchor$          else coalesce((
            select count_row.phone_lead_count
            from page_phone_counts count_row
            where count_row.phone_key = coalesce(nullif(lead_row.normalized_phone, ''), lead_row.id::text)
          ), 1)
        end as phone_lead_count,$anchor$)
    ) as edits(anchor, replacement)
  loop
    at := position(edit.anchor in definition);
    if at = 0 or position(edit.anchor in substr(definition, at + 1)) > 0 then
      raise exception 'lead page phone count: anchor not found exactly once: %', left(edit.anchor, 80);
    end if;
    definition := replace(definition, edit.anchor, edit.replacement);
  end loop;
  execute definition;
end
$migration$;
