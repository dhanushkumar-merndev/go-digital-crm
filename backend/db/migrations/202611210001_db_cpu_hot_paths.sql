-- Cuts database CPU on the calls a busy CRM makes most, found with pg_stat_statements under
-- an 800-user stress run (stress-results/2026-11-21-1112-8x32). Every response stays the
-- same; only how Postgres gets there changes.
--
-- 1. Dashboard cache bumps move to commit time. Every lead, follow-up, call and case write
--    updated one row per organisation (workspace_cache_versions) as soon as the row changed,
--    then held that row lock until its transaction ended, so all writes in a dealership
--    queued behind each other (and organisation or onboarding writes on the single
--    platform row). As a deferred constraint trigger the bump still happens
--    inside the same transaction, but the lock is held only while it commits.
-- 2. The customer match in resolve_lead_customer read every customer in the organisation
--    and ran a regular expression on each phone (about 30 ms on 13k customers). The phone
--    index is partial on normalized_phone is not null; saying so lets the planner use it.
--    The added condition changes nothing: a null phone normalises to '', which never
--    equals the non-empty digits being matched.
-- 3. The live call bar had no index starting with the user, so it read all of the user's
--    past calls to find none live. Two small partial indexes cover the three cases it
--    looks for, and the function becomes plpgsql so its plan is cached instead of being
--    planned on every call (0.9 ms to 0.02 ms).
-- 4. current_session_expires_at, under every permission check, becomes plpgsql for the
--    same reason (0.08 ms to 0.01 ms; each has_permission call is about a third cheaper).
-- 5. The idempotency replay lookup (replay_work_request and its siblings) had no index for
--    actor + action + request id and scanned the organisation's audit log on every write.
-- 6. JIT is switched off for this database. The list queries' row estimates are far too high
--    (192k estimated, 9k real), which pushed them over the JIT cost threshold: the
--    Team Manager follow-ups page spent 913 ms of 960 ms compiling a 50 ms query.
-- 7. The sales-role lead page switches its main statement to a custom plan when it computes
--    KPIs or the caller is a telecaller. After five calls on a pooled connection Postgres
--    moves it to a generic plan, which on a 17k-lead telecaller scope took 560 ms instead
--    of 85 ms. Records-only calls for other roles keep the cached plan, which is faster
--    for them.

-- 1 -----------------------------------------------------------------------------------
do $migration$
declare
  trigger_row record;
  converted integer := 0;
begin
  for trigger_row in
    select trigger_def.oid, trigger_def.tgname, trigger_def.tgrelid::regclass as table_name,
      pg_get_triggerdef(trigger_def.oid) as definition
    from pg_trigger trigger_def
    where trigger_def.tgname like 'workspace\_cache\_%'
      and not trigger_def.tgisinternal
      and trigger_def.tgconstraint = 0
  loop
    if trigger_row.definition !~ '^CREATE TRIGGER \S+ AFTER [A-Z ]+ ON \S+ FOR EACH ROW EXECUTE FUNCTION app_private\.bump_(workspace_cache_versions|platform_cache_version)_from_row\(' then
      raise exception 'cache bump trigger %.% has an unexpected shape: %',
        trigger_row.table_name, trigger_row.tgname, trigger_row.definition;
    end if;
    execute format('drop trigger %I on %s', trigger_row.tgname, trigger_row.table_name);
    execute replace(
      replace(trigger_row.definition, 'CREATE TRIGGER ', 'CREATE CONSTRAINT TRIGGER '),
      ' FOR EACH ROW ', ' DEFERRABLE INITIALLY DEFERRED FOR EACH ROW '
    );
    converted := converted + 1;
  end loop;
  if converted = 0 then
    raise exception 'cache bump triggers: none found';
  end if;
end
$migration$;

-- 2 -----------------------------------------------------------------------------------
do $migration$
declare
  definition text := pg_get_functiondef(
    'public.resolve_lead_customer(uuid,timestamp with time zone,text,text,uuid,uuid,jsonb)'::regprocedure
  );
  count_block constant text := $old$      (
        phone_digits <> ''
        and app_private.normalize_phone_digits(customer_row.normalized_phone) = phone_digits
      )$old$;
  link_block constant text := $old$        (
          phone_digits <> ''
          and app_private.normalize_phone_digits(customer_row.normalized_phone) = phone_digits
        )$old$;
  count_at integer := position(count_block in definition);
  link_at integer := position(link_block in definition);
begin
  if count_at = 0 or position(count_block in substr(definition, count_at + 1)) > 0
    or link_at = 0 or position(link_block in substr(definition, link_at + 1)) > 0 then
    raise exception 'customer match index: phone blocks not found exactly once each';
  end if;
  definition := replace(definition, count_block, $new$      (
        phone_digits <> ''
        and customer_row.normalized_phone is not null
        and app_private.normalize_phone_digits(customer_row.normalized_phone) = phone_digits
      )$new$);
  definition := replace(definition, link_block, $new$        (
          phone_digits <> ''
          and customer_row.normalized_phone is not null
          and app_private.normalize_phone_digits(customer_row.normalized_phone) = phone_digits
        )$new$);
  execute definition;
end
$migration$;

-- 3 -----------------------------------------------------------------------------------
create index if not exists calls_assignee_live_provider_idx
  on public.calls (assigned_user_id, started_at desc)
  where call_source = 'PROVIDER' and status in ('PENDING', 'RINGING', 'IN_PROGRESS');
create index if not exists calls_assignee_ended_provider_idx
  on public.calls (assigned_user_id, ended_at desc)
  where call_source = 'PROVIDER' and ended_at is not null;

do $migration$
declare
  definition text := pg_get_functiondef('public.get_active_call_status()'::regprocedure);
begin
  if position(' LANGUAGE sql' in definition) = 0
    or position(E'AS $function$\n  select jsonb_build_object(' in definition) = 0
    or position(E'  limit 1;\n$function$' in definition) = 0 then
    raise exception 'call bar plpgsql: anchors not found';
  end if;
  definition := replace(definition, ' LANGUAGE sql', ' LANGUAGE plpgsql');
  definition := replace(definition, E'AS $function$\n  select jsonb_build_object(',
    E'AS $function$ begin return (\n  select jsonb_build_object(');
  definition := replace(definition, E'  limit 1;\n$function$', E'  limit 1); end;\n$function$');
  execute definition;
end
$migration$;

-- 4 -----------------------------------------------------------------------------------
do $migration$
declare
  definition text := pg_get_functiondef('app_private.current_session_expires_at(uuid)'::regprocedure);
begin
  if position(' LANGUAGE sql' in definition) = 0
    or position(E'AS $function$\n  select session_row.created_at + case' in definition) = 0
    or position(E'  limit 1;\n$function$' in definition) = 0 then
    raise exception 'session expiry plpgsql: anchors not found';
  end if;
  definition := replace(definition, ' LANGUAGE sql', ' LANGUAGE plpgsql');
  definition := replace(definition, E'AS $function$\n  select session_row.created_at + case',
    E'AS $function$ begin return (\n  select session_row.created_at + case');
  definition := replace(definition, E'  limit 1;\n$function$', E'  limit 1); end;\n$function$');
  execute definition;
end
$migration$;

-- 5 -----------------------------------------------------------------------------------
create index if not exists audit_logs_actor_request_idx
  on public.audit_logs (organization_id, actor_id, action, request_id)
  where request_id is not null;

-- 6 -----------------------------------------------------------------------------------
do $migration$
begin
  execute format('alter database %I set jit = off', current_database());
end
$migration$;

-- 7 -----------------------------------------------------------------------------------
do $migration$
declare
  signature constant regprocedure := 'app_private.get_sales_role_lead_workspace_page(uuid,uuid,boolean,uuid[],uuid[],boolean,uuid[],integer,integer,text,text,text,text,text,text,text,date,date,boolean,boolean,text,date,date)'::regprocedure;
  definition text := pg_get_functiondef(signature);
  anchor constant text := E'\n    result := (\n    with pinned_leads as materialized (';
  at integer := position(anchor in definition);
begin
  if at = 0 or position(anchor in substr(definition, at + 1)) > 0 then
    raise exception 'lead page custom plan: anchor not found exactly once';
  end if;
  execute replace(definition, anchor,
    E'\n    -- A generic plan for this statement is several times slower once the scope holds'
    || E'\n    -- thousands of leads; a pooled connection reaches it after five calls.'
    || E'\n    if target_include_kpis or actor_is_telecaller then'
    || E'\n      perform pg_catalog.set_config(\'plan_cache_mode\', \'force_custom_plan\', true);'
    || E'\n    end if;' || anchor);
  -- A SET LOCAL on a variable the function itself sets is undone when it returns, so the
  -- switch above never leaks into the rest of the request.
  execute format('alter function %s set plan_cache_mode = auto', signature);
end
$migration$;
