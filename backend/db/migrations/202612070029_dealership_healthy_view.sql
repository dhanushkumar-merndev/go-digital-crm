-- Dealerships: a "Healthy" tab next to "Needs attention", so the health axis is complete.
-- A healthy dealership is live with no failing connection, enough Credits and a sign-in in
-- the last 7 days (health = GREEN). Patched from the live definition.
do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_platform_dealership_page(text, text, uuid, text, date, date, text, integer, integer, text)'::regprocedure);
  edits text[][] := array[
    array[$a$  if view_key not in ('ALL', 'ATTENTION', 'QUIET', 'LOW_CREDITS', 'ONBOARDING', 'SUSPENDED') then$a$,
          $r$  if view_key not in ('ALL', 'ATTENTION', 'HEALTHY', 'QUIET', 'LOW_CREDITS', 'ONBOARDING', 'SUSPENDED') then$r$],
    array[$a$      or (view_key = 'SUSPENDED' and graded.deleted_at is null and graded.status::text = 'SUSPENDED')$a$,
          $r$      or (view_key = 'SUSPENDED' and graded.deleted_at is null and graded.status::text = 'SUSPENDED')
      or (view_key = 'HEALTHY' and graded.health = 'GREEN')$r$],
    array[$a$    'SUSPENDED', (select count(*) from flags where status = 'SUSPENDED')$a$,
          $r$    'SUSPENDED', (select count(*) from flags where status = 'SUSPENDED'),
    'HEALTHY', (select count(*) from flags where live and not failing and not quiet
                  and balance >= low_threshold)$r$]
  ];
  edit text[];
begin
  if position($c$'HEALTHY', 'QUIET'$c$ in definition) > 0 then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if position(edit[1] in definition) = 0 then
      raise exception 'get_platform_dealership_page anchor not found: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  execute definition;
end;
$patch$;
