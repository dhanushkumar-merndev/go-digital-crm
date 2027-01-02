-- The Sales Manager's dashboard card said "no target is set" while the GM, the owner and their own Showroom
-- Targets page showed the number the Client Admin planned. The card's total now comes from the same place.
select app_private.patch_function('public.get_target_progress(date)',
$a$      'planned', level = 'BRANCHES' and exists$a$,
$b$      'planned', level in ('TEAMS', 'BRANCHES') and exists$b$,
$a$        from (select cells.metric, sum(cells.target) as target, sum(cells.actual) as actual from cells group by 1) t), '{}'::jsonb),$a$,
$b$        from (select cells.metric, case when level = 'TEAMS' and cells.metric in ('BOOKING', 'RETAIL', 'TEST_DRIVE')
            then coalesce((select sum(case cells.metric when 'BOOKING' then s.booking when 'RETAIL' then s.retail else s.test_drive end)
              from app_private.showroom_targets(org, month_start) s where s.branch_id = any(scope_ids)), 0)
            else sum(cells.target) end as target, sum(cells.actual) as actual from cells group by 1) t), '{}'::jsonb),$b$);
