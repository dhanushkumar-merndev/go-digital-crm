-- Round-robin assignment serialises on the team row. It took `FOR UPDATE`, which also
-- blocks the `FOR KEY SHARE` lock every new lead, follow-up or assignment row in that
-- team takes for its foreign key. In the 2026-11-18 stress run 54 connections waited on
-- that tuple lock at 300 writers in one team.
--
-- `FOR NO KEY UPDATE` still serialises two round-robin picks on the same team (the two
-- locks conflict with each other) but no longer blocks foreign-key checks.
--
-- The functions are patched from their deployed definition rather than re-created from a
-- copy, so a later change to any of them is kept. In each, the statements that read
-- `from public.teams` are found; exactly one of them must end in `for update;`, and only
-- that one is changed. Anything else stops the migration.
do $migration$
declare
  target regprocedure;
  definition text;
  search_from integer;
  team_at integer;
  statement_end integer;
  statement_text text;
  patched integer;
begin
  for target in
    select p.oid::regprocedure
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname, p.proname) in (
      ('app_private', 'claim_least_assigned_member'),
      ('public', 'assign_lead'),
      ('public', 'create_lead'),
      ('public', 'ingest_provider_lead'),
      ('public', 'transfer_lead_to_sales')
    )
  loop
    definition := pg_get_functiondef(target);
    patched := 0;
    search_from := 1;
    loop
      team_at := position('from public.teams' in substr(definition, search_from));
      exit when team_at = 0;
      team_at := search_from + team_at - 1;
      statement_end := position(';' in substr(definition, team_at));
      if statement_end = 0 then
        raise exception 'team lock patch: % has an unterminated team read', target;
      end if;
      statement_text := substr(definition, team_at, statement_end);
      if statement_text ~ '\sfor update;$' then
        definition := substr(definition, 1, team_at - 1)
          || regexp_replace(statement_text, 'for update;$', 'for no key update;')
          || substr(definition, team_at + statement_end);
        patched := patched + 1;
      end if;
      search_from := team_at + length('from public.teams');
    end loop;
    if patched <> 1 then
      raise exception 'team lock patch: % has % team-row locks, expected 1', target, patched;
    end if;
    execute definition;
  end loop;
end
$migration$;
