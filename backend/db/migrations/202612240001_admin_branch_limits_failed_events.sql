-- System Administrator operations, part 1 (product decision 2026-12-23).
--
--  * An admin of one or selected branches changes alert rules only for those branches. Settings every
--    branch shares (templates, lead response time) are view only for them.
--  * System Health counts only the connections and branches the caller may see.
--  * Failed and unmatched provider events can be retried or ignored by the dealership's own admins.
--
-- Big functions are patched from their deployed text, never re-emitted.

-- ------------------------------------------------------------------ patch helper
create function pg_temp.patch(target regprocedure, old_text text, new_text text, done_marker text default null)
returns void language plpgsql as $$
declare
  definition text := pg_get_functiondef(target);
  hits integer;
begin
  if position(coalesce(done_marker, new_text) in definition) > 0 then
    return;
  end if;
  hits := (length(definition) - length(replace(definition, old_text, ''))) / length(old_text);
  if hits <> 1 then
    raise exception 'patch of % expected its text once, found % times', target, hits;
  end if;
  execute replace(definition, old_text, new_text);
end;
$$;

-- ------------------------------------------------------------------ one rule for branch writes
-- No branch means the setting is shared by the whole dealership.
create or replace function app_private.assert_admin_branch_write(target_organization_id uuid, target_branch_id uuid)
returns void
language plpgsql
stable security definer
set search_path to ''
as $$
begin
  if target_branch_id is null then
    if not app_private.has_organization_wide_scope(target_organization_id) then
      raise exception using errcode = '42501', message = 'ALL_BRANCHES_REQUIRED';
    end if;
  elsif not app_private.can_access_branch(target_organization_id, target_branch_id) then
    raise exception using errcode = '42501', message = 'BRANCH_NOT_IN_SCOPE';
  end if;
end;
$$;
revoke all on function app_private.assert_admin_branch_write(uuid, uuid) from public, anon, authenticated;

-- ------------------------------------------------------------------ templates and lead response time
do $$
begin
  perform pg_temp.patch('public.create_draft_template(text,text,text,uuid,text)',
    E'  if target_request_id is null or char_length(normalized_name) not between 2 and 120',
    E'  perform app_private.assert_admin_branch_write(current_organization_id, null);\n'
    '  if target_request_id is null or char_length(normalized_name) not between 2 and 120');

  perform pg_temp.patch('public.reject_template(uuid,text,uuid)',
    E'  if target_template_id is null or target_request_id is null',
    E'  perform app_private.assert_admin_branch_write(current_organization_id, null);\n'
    '  if target_template_id is null or target_request_id is null');

  -- Marketing keeps its own MARKETING templates; only the admin route needs all branches.
  perform pg_temp.patch('public.approve_template(uuid,text,uuid)',
    E'  if target_template_id is null or target_request_id is null',
    E'  if app_private.has_permission(current_organization_id, ''integration.manage'') then\n'
    '    perform app_private.assert_admin_branch_write(current_organization_id, null);\n'
    '  end if;\n'
    '  if target_template_id is null or target_request_id is null');

  perform pg_temp.patch('public.archive_template(uuid)',
    E'  update public.templates set status = ''ARCHIVED''',
    E'  if app_private.has_permission(current_organization_id, ''integration.manage'') then\n'
    '    perform app_private.assert_admin_branch_write(current_organization_id, null);\n'
    '  end if;\n'
    '  update public.templates set status = ''ARCHIVED''');

  perform pg_temp.patch('public.save_personal_whatsapp_template(text,text,uuid)',
    E'  if char_length(btrim(coalesce(target_name,'''')))',
    E'  perform app_private.assert_admin_branch_write(org, null);\n'
    '  if char_length(btrim(coalesce(target_name,'''')))');

  perform pg_temp.patch('public.update_lead_alert_settings(integer)',
    E'  if target_first_call_alert_minutes is null',
    E'  perform app_private.assert_admin_branch_write(org, null);\n'
    '  if target_first_call_alert_minutes is null');

  perform pg_temp.patch('public.update_lead_sla_minutes(integer)',
    E'  if target_lead_sla_minutes is null',
    E'  perform app_private.assert_admin_branch_write(org, null);\n'
    '  if target_lead_sla_minutes is null');
end;
$$;

-- ------------------------------------------------------------------ alert rules
do $$
begin
  perform pg_temp.patch('public.save_alert_rule(uuid,bigint,jsonb)',
    E'  if exists (\n    select 1 from unnest(rule_roles) key',
    E'  perform app_private.assert_admin_branch_write(org, rule_branch);\n'
    '  if exists (\n    select 1 from unnest(rule_roles) key');

  perform pg_temp.patch('public.save_alert_rule(uuid,bigint,jsonb)',
    E'    if expected_version is distinct from before_row.version then',
    E'    perform app_private.assert_admin_branch_write(org, before_row.branch_id);\n'
    '    if expected_version is distinct from before_row.version then');

  perform pg_temp.patch('public.delete_alert_rule(uuid,bigint)',
    E'  update public.alert_rules r\n  set deleted_at = now()',
    E'  perform app_private.assert_admin_branch_write(org, r.branch_id)\n'
    '  from public.alert_rules r\n'
    '  where r.id = target_rule_id and r.organization_id = org and r.deleted_at is null;\n'
    '  update public.alert_rules r\n  set deleted_at = now()');

  -- Dealership-wide rules stay visible (they reach people in every branch) but are not editable.
  perform pg_temp.patch('public.get_alert_rules()',
    E'jsonb_agg(app_private.alert_rule_json(r) order by r.created_at, r.id)',
    E'jsonb_agg(app_private.alert_rule_json(r) || jsonb_build_object(''can_edit'',\n'
    '        r.branch_id is not null or app_private.has_organization_wide_scope(org))\n'
    '        order by r.created_at, r.id)');
  perform pg_temp.patch('public.get_alert_rules()',
    E'where r.organization_id = org and r.deleted_at is null\n    ), ''[]''::jsonb),',
    E'where r.organization_id = org and r.deleted_at is null\n'
    '        and (r.branch_id is null or app_private.can_access_branch(org, r.branch_id))\n'
    '    ), ''[]''::jsonb),\n'
    '    ''can_use_all_branches'', app_private.has_organization_wide_scope(org),');
  perform pg_temp.patch('public.get_alert_rules()',
    E'where b.organization_id = org and b.active and b.deleted_at is null',
    E'where b.organization_id = org and b.active and b.deleted_at is null\n'
    '        and app_private.can_access_branch(org, b.id)');
end;
$$;

-- ------------------------------------------------------------------ health figures by branch
do $$
begin
  perform pg_temp.patch('public.get_tenant_system_health_extras()',
    E'  result jsonb;\nbegin\n',
    E'  result jsonb;\n'
    '  wide boolean := app_private.has_organization_wide_scope(caller_org);\n'
    '  seen_connections uuid[];\n'
    '  seen_branches uuid[];\n'
    'begin\n'
    '  if not wide then\n'
    '    select coalesce(array_agg(c.id), ''{}'') into seen_connections\n'
    '    from public.connected_accounts c\n'
    '    where c.organization_id = caller_org and c.deleted_at is null\n'
    '      and app_private.can_access_connection(caller_org, c.id);\n'
    '    select coalesce(array_agg(b.id), ''{}'') into seen_branches\n'
    '    from public.branches b\n'
    '    where b.organization_id = caller_org and app_private.can_access_branch(caller_org, b.id);\n'
    '  end if;\n');
  perform pg_temp.patch('public.get_tenant_system_health_extras()',
    E'    from public.provider_events where organization_id = caller_org\n',
    E'    from public.provider_events where organization_id = caller_org\n'
    '      and (wide or connected_account_id = any (seen_connections))\n');
  perform pg_temp.patch('public.get_tenant_system_health_extras()',
    E'    from public.sync_runs where organization_id = caller_org\n',
    E'    from public.sync_runs where organization_id = caller_org\n'
    '      and (wide or connected_account_id = any (seen_connections))\n');
  perform pg_temp.patch('public.get_tenant_system_health_extras()',
    E'    from public.automation_runs where organization_id = caller_org\n',
    E'    from public.automation_runs where organization_id = caller_org\n'
    '      and (wide or branch_id = any (seen_branches))\n');
  perform pg_temp.patch('public.get_tenant_system_health_extras()',
    E'    from public.report_exports where organization_id = caller_org\n',
    E'    from public.report_exports where organization_id = caller_org\n'
    '      and (wide or branch_id = any (seen_branches))\n');
  -- An error log row names no branch, so only an all-branches admin counts it.
  perform pg_temp.patch('public.get_tenant_system_health_extras()',
    E'        where organization_id = caller_org and created_at > now() - interval ''24 hours''),',
    E'        where wide and organization_id = caller_org and created_at > now() - interval ''24 hours''),');
  perform pg_temp.patch('public.get_tenant_system_health_extras()',
    E'        select coalesce(sum(size_bytes), 0) from public.object_files\n'
    '        where organization_id = caller_org and deleted_at is null),',
    E'        select coalesce(sum(size_bytes), 0) from public.object_files\n'
    '        where organization_id = caller_org and deleted_at is null\n'
    '          and (wide or branch_id = any (seen_branches))),');
  perform pg_temp.patch('public.get_tenant_system_health_extras()',
    E'        select count(*) from public.object_files\n'
    '        where organization_id = caller_org and deleted_at is null)',
    E'        select count(*) from public.object_files\n'
    '        where organization_id = caller_org and deleted_at is null\n'
    '          and (wide or branch_id = any (seen_branches)))');
  perform pg_temp.patch('public.get_tenant_system_health_extras()',
    E'          where organization_id = caller_org and created_at > now() - interval ''7 days''',
    E'          where wide and organization_id = caller_org and created_at > now() - interval ''7 days''');
  perform pg_temp.patch('public.get_tenant_system_health_extras()',
    E'          where event_row.organization_id = caller_org and upper(event_row.status) = ''FAILED''',
    E'          where event_row.organization_id = caller_org and upper(event_row.status) = ''FAILED''\n'
    '            and (wide or event_row.connected_account_id = any (seen_connections))');
end;
$$;

-- ------------------------------------------------------------------ failed and unmatched events
alter table public.provider_events drop constraint provider_events_status_check;
alter table public.provider_events add constraint provider_events_status_check check (
  status = any (array['RECEIVED', 'PROCESSING', 'RETRY', 'PROCESSED', 'UNMAPPED', 'FAILED',
    'TEST_VALIDATED', 'PENDING_RECONCILIATION', 'IGNORED'])) not valid;

create index if not exists provider_events_tenant_issue_idx
  on public.provider_events (organization_id, received_at desc, id desc)
  where status in ('FAILED', 'UNMAPPED');

-- The payload is never returned: it can hold a customer's name, phone and message.
create or replace function public.get_tenant_provider_event_issues(
  target_page integer default 1,
  target_page_size integer default 25,
  target_connection_id uuid default null
)
returns jsonb
language plpgsql
stable security definer
set search_path to ''
as $$
declare
  org uuid := app_private.caller_tenant_admin_org(array['integration.view']);
  seen_connections uuid[];
begin
  if target_page is null or target_page not between 1 and 100000
    or target_page_size is null or target_page_size not in (25, 50, 100) then
    raise exception using errcode = '22023', message = 'INVALID_PROVIDER_EVENT_PAGE';
  end if;
  select coalesce(array_agg(c.id), '{}') into seen_connections
  from public.connected_accounts c
  where c.organization_id = org and app_private.can_access_connection(org, c.id);

  return jsonb_build_object(
    'can_manage', app_private.has_permission(org, 'integration.manage'),
    'total', (
      select count(*) from public.provider_events e
      where e.organization_id = org and e.status in ('FAILED', 'UNMAPPED')
        and e.connected_account_id = any (seen_connections)
        and (target_connection_id is null or e.connected_account_id = target_connection_id)),
    'connections', coalesce((
      select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.display_name,
        'provider_key', c.provider_key, 'failed', counted.failed, 'unmatched', counted.unmatched)
        order by c.display_name, c.id)
      from (
        select e.connected_account_id,
          count(*) filter (where e.status = 'FAILED') as failed,
          count(*) filter (where e.status = 'UNMAPPED') as unmatched
        from public.provider_events e
        where e.organization_id = org and e.status in ('FAILED', 'UNMAPPED')
          and e.connected_account_id = any (seen_connections)
        group by e.connected_account_id
      ) counted
      join public.connected_accounts c on c.id = counted.connected_account_id
    ), '[]'::jsonb),
    'records', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', e.id, 'event_type', e.event_type, 'status', e.status,
        'error_code', e.safe_error_code, 'attempt_count', e.attempt_count,
        'received_at', e.received_at, 'processed_at', e.processed_at,
        'connection_id', c.id, 'connection_name', c.display_name, 'provider_key', c.provider_key,
        'branches', case when c.scope_mode = 'ALL_BRANCHES' then '[]'::jsonb else coalesce((
          select jsonb_agg(b.name order by b.name)
          from public.integration_branch_mappings m
          join public.branches b on b.id = m.branch_id
          where m.connected_account_id = c.id and m.external_resource_type = 'CONNECTION_SCOPE'
            and m.deleted_at is null), '[]'::jsonb) end
      ) order by e.received_at desc, e.id desc)
      from (
        select event_row.id, event_row.event_type, event_row.status, event_row.safe_error_code,
          event_row.attempt_count, event_row.received_at, event_row.processed_at,
          event_row.connected_account_id
        from public.provider_events event_row
        where event_row.organization_id = org and event_row.status in ('FAILED', 'UNMAPPED')
          and event_row.connected_account_id = any (seen_connections)
          and (target_connection_id is null or event_row.connected_account_id = target_connection_id)
        order by event_row.received_at desc, event_row.id desc
        limit target_page_size offset (target_page - 1) * target_page_size
      ) e
      join public.connected_accounts c on c.id = e.connected_account_id
    ), '[]'::jsonb)
  );
end;
$$;

-- One event, or every failed and unmatched event of one connection (at most 500 a call).
create or replace function public.retry_tenant_provider_events(
  target_event_id uuid,
  target_connection_id uuid,
  target_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  org uuid := app_private.caller_tenant_admin_org(array['integration.manage']);
  connection_id uuid;
  moved integer;
begin
  if (target_event_id is null) = (target_connection_id is null) or target_request_id is null then
    raise exception using errcode = '22023', message = 'INVALID_PROVIDER_EVENT_RETRY';
  end if;
  if target_event_id is null then
    connection_id := target_connection_id;
  else
    select e.connected_account_id into connection_id from public.provider_events e
    where e.id = target_event_id and e.organization_id = org;
  end if;
  if connection_id is null
    or not public.authorize_integration_connection_action(org, connection_id, 'integration.manage') then
    raise exception using errcode = 'P0002', message = 'PROVIDER_EVENT_NOT_FOUND';
  end if;

  with chosen as (
    select e.id from public.provider_events e
    where e.organization_id = org and e.connected_account_id = connection_id
      and e.status in ('FAILED', 'UNMAPPED')
      and (target_event_id is null or e.id = target_event_id)
    order by e.received_at, e.id
    limit 500
    for update skip locked
  )
  update public.provider_events e
  set status = 'RETRY', attempt_count = 0, next_attempt_at = now(), processed_at = null
  from chosen where e.id = chosen.id;
  get diagnostics moved = row_count;
  if moved = 0 then
    raise exception using errcode = 'PT409', message = 'PROVIDER_EVENT_NOT_FAILED';
  end if;

  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    request_id, metadata)
  values (org, auth.uid(), 'integration.events_retried',
    case when target_event_id is null then 'connected_account' else 'provider_event' end,
    coalesce(target_event_id, connection_id)::text, target_request_id,
    jsonb_build_object('connection_id', connection_id, 'events', moved));
  return jsonb_build_object('retried', moved);
end;
$$;

create or replace function public.ignore_tenant_provider_event(
  target_event_id uuid,
  target_reason text,
  target_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  org uuid := app_private.caller_tenant_admin_org(array['integration.manage']);
  clean_reason text := btrim(coalesce(target_reason, ''));
  event_row public.provider_events;
begin
  if target_request_id is null or char_length(clean_reason) not between 5 and 500 then
    raise exception using errcode = '22023', message = 'REASON_REQUIRED';
  end if;
  select * into event_row from public.provider_events e
  where e.id = target_event_id and e.organization_id = org for update;
  if event_row.id is null or not public.authorize_integration_connection_action(
    org, event_row.connected_account_id, 'integration.manage') then
    raise exception using errcode = 'P0002', message = 'PROVIDER_EVENT_NOT_FOUND';
  end if;
  if event_row.status not in ('FAILED', 'UNMAPPED') then
    raise exception using errcode = 'PT409', message = 'PROVIDER_EVENT_NOT_FAILED';
  end if;
  update public.provider_events
  set status = 'IGNORED', next_attempt_at = null, processed_at = coalesce(processed_at, now())
  where id = event_row.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
    request_id, metadata)
  values (org, auth.uid(), 'integration.event_ignored', 'provider_event', event_row.id::text,
    target_request_id, jsonb_build_object('connection_id', event_row.connected_account_id,
      'error_code', event_row.safe_error_code, 'reason', clean_reason));
  return jsonb_build_object('id', event_row.id, 'status', 'IGNORED');
end;
$$;

revoke all on function public.get_tenant_provider_event_issues(integer, integer, uuid) from public, anon;
revoke all on function public.retry_tenant_provider_events(uuid, uuid, uuid) from public, anon;
revoke all on function public.ignore_tenant_provider_event(uuid, text, uuid) from public, anon;
grant execute on function public.get_tenant_provider_event_issues(integer, integer, uuid) to authenticated;
grant execute on function public.retry_tenant_provider_events(uuid, uuid, uuid) to authenticated;
grant execute on function public.ignore_tenant_provider_event(uuid, text, uuid) to authenticated;
