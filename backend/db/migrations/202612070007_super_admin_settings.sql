-- Super Admin, phase 7: Platform Settings.
--
-- One validated setter for the platform-wide keys, a read model for the settings page, and
-- a writer for the seat defaults new dealerships start with (platform_role_seat_defaults had
-- no writer). Settings that change behaviour:
--   support_session_max_minutes  caps request_support_session (the 60-minute CHECK stays the
--                                hard ceiling)
--   low_credit_threshold         the "low on Credits" line on the Credits pages
--   onboarding_review_days       promised on the owner's under-review screen
--   support_contact              shown on the under-review screen
--   default_retention_days       the default in the soft-delete request form

insert into public.platform_settings (key, value) values
  ('support_session_max_minutes', '60'::jsonb),
  ('default_retention_days', '90'::jsonb)
on conflict (key) do nothing;
-- An earlier draft of this file seeded a sender name nothing read.
delete from public.platform_settings where key = 'platform_sender_name';

create or replace function app_private.valid_platform_setting(target_key text, target_value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case target_key
    when 'support_contact' then
      jsonb_typeof(target_value) = 'object'
      and (target_value - array['email', 'phone', 'hours']) = '{}'::jsonb
      and coalesce(char_length(target_value ->> 'email'), 0) <= 254
      and coalesce(char_length(target_value ->> 'phone'), 0) <= 30
      and coalesce(char_length(target_value ->> 'hours'), 0) <= 120
      and (target_value ->> 'email' is null or target_value ->> 'email' like '%_@_%')
    when 'onboarding_review_days' then
      jsonb_typeof(target_value) = 'number' and (target_value)::numeric between 1 and 30
      and (target_value)::numeric = trunc((target_value)::numeric)
    when 'low_credit_threshold' then
      jsonb_typeof(target_value) = 'number' and (target_value)::numeric between 0 and 10000000
      and (target_value)::numeric = trunc((target_value)::numeric)
    when 'support_session_max_minutes' then
      jsonb_typeof(target_value) = 'number' and (target_value)::numeric between 5 and 60
      and (target_value)::numeric = trunc((target_value)::numeric)
    when 'default_retention_days' then
      jsonb_typeof(target_value) = 'number' and (target_value)::numeric between 30 and 3650
      and (target_value)::numeric = trunc((target_value)::numeric)
    else false
  end;
$$;

create or replace function public.get_platform_settings()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform app_private.require_platform_admin();
  return jsonb_build_object(
    'settings', coalesce((
      select jsonb_object_agg(setting_row.key, jsonb_build_object(
        'value', setting_row.value,
        'updated_at', setting_row.updated_at,
        'updated_by', (select full_name from public.profiles where id = setting_row.updated_by)
      ))
      from public.platform_settings setting_row
    ), '{}'::jsonb),
    'document_types', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', type_row.key, 'label', type_row.label, 'description', type_row.description,
        'required', type_row.required, 'active', type_row.active, 'sort_order', type_row.sort_order
      ) order by type_row.sort_order, type_row.key)
      from public.platform_onboarding_document_types type_row
    ), '[]'::jsonb),
    'seat_defaults', coalesce((
      select jsonb_agg(jsonb_build_object(
        'role_key', seat_row.role_key, 'role_group', seat_row.role_group,
        'limit_scope', seat_row.limit_scope, 'max_users', seat_row.max_users,
        'role_name', coalesce((select name from public.roles
                               where role_key = seat_row.role_key and organization_id is null
                               limit 1), initcap(replace(seat_row.role_key, '_', ' ')))
      ) order by seat_row.sort_order, seat_row.role_key)
      from public.platform_role_seat_defaults seat_row
    ), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.get_platform_settings() from public, anon;
grant execute on function public.get_platform_settings() to authenticated;

create or replace function public.set_platform_setting(
  target_key text,
  target_value jsonb,
  target_request_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  previous jsonb;
begin
  perform app_private.require_platform_admin();
  if not app_private.valid_platform_setting(target_key, target_value) then
    raise exception using errcode = '22023', message = 'INVALID_PLATFORM_SETTING';
  end if;
  select value into previous from public.platform_settings where key = target_key for update;
  insert into public.platform_settings (key, value, updated_by, updated_at)
  values (target_key, target_value, auth.uid(), now())
  on conflict (key) do update
    set value = excluded.value, updated_by = excluded.updated_by, updated_at = now();
  insert into public.audit_logs (actor_id, action, resource_type, resource_id, request_id, metadata)
  values (auth.uid(), 'platform.setting_changed', 'platform_setting', target_key, target_request_id,
          jsonb_build_object('platform', true, 'before', previous, 'after', target_value));
  return jsonb_build_object('key', target_key, 'value', target_value);
end;
$$;
revoke all on function public.set_platform_setting(text, jsonb, uuid) from public, anon;
grant execute on function public.set_platform_setting(text, jsonb, uuid) to authenticated;

-- The seat limit a new dealership starts with for one role; null means no limit. Existing
-- dealerships keep their own limits (set on the dealership page).
create or replace function public.save_platform_role_seat_default(
  target_role_key text,
  target_max_users integer,
  target_request_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  previous integer;
begin
  perform app_private.require_platform_admin();
  if target_max_users is not null and target_max_users not between 1 and 100000 then
    raise exception using errcode = '22023', message = 'INVALID_SEAT_LIMIT';
  end if;
  select max_users into previous from public.platform_role_seat_defaults
  where role_key = target_role_key for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'ROLE_NOT_FOUND';
  end if;
  update public.platform_role_seat_defaults set max_users = target_max_users
  where role_key = target_role_key;
  insert into public.audit_logs (actor_id, action, resource_type, resource_id, request_id, metadata)
  values (auth.uid(), 'platform.seat_default_changed', 'platform_role_seat_default', target_role_key,
          target_request_id,
          jsonb_build_object('platform', true, 'before', previous, 'after', target_max_users));
  return jsonb_build_object('role_key', target_role_key, 'max_users', target_max_users);
end;
$$;
revoke all on function public.save_platform_role_seat_default(text, integer, uuid) from public, anon;
grant execute on function public.save_platform_role_seat_default(text, integer, uuid) to authenticated;

-- Support requests respect the configured maximum.
do $patch$
declare
  definition text := pg_get_functiondef('public.request_support_session(uuid, text, text[], integer)'::regprocedure);
  anchor text := 'if requested_minutes not between 5 and 60 then';
  replacement text := $r$if requested_minutes not between 5 and least(60, coalesce((
    select (setting_row.value #>> '{}')::integer from public.platform_settings setting_row
    where setting_row.key = 'support_session_max_minutes'), 60)) then$r$;
begin
  if position('support_session_max_minutes' in definition) > 0 then
    return;
  end if;
  if position(anchor in definition) = 0 then
    raise exception 'request_support_session anchor not found';
  end if;
  execute replace(definition, anchor, replacement);
end;
$patch$;
