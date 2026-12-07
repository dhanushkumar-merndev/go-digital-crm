-- Client Admin, custom fields: move one field up or down inside its module.
--
-- The list page is paginated, so reorder_custom_fields (which needs every id of the module)
-- is awkward from a table row. This renumbers the module in its current display order
-- (sort_order, label, id) and swaps the field with its neighbour. Audited as
-- custom_field.reordered.

create or replace function public.move_custom_field_definition(
  target_definition_id uuid,
  target_direction text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_organization_id uuid := app_private.assert_custom_field_manager();
  normalized_direction text := upper(btrim(coalesce(target_direction, '')));
  definition_row public.custom_field_definitions%rowtype;
  current_position integer;
  neighbour_id uuid;
begin
  if normalized_direction not in ('UP', 'DOWN') then
    raise exception using errcode = '22023', message = 'INVALID_CUSTOM_FIELD_ORDER';
  end if;
  select * into definition_row from public.custom_field_definitions
  where id = target_definition_id and organization_id = current_organization_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'CUSTOM_FIELD_NOT_FOUND';
  end if;

  -- Lock the module's rows so two moves cannot interleave.
  perform 1 from public.custom_field_definitions
  where organization_id = current_organization_id and module = definition_row.module
  for update;

  with ordered as (
    select id, row_number() over (order by sort_order, label, id) as position
    from public.custom_field_definitions
    where organization_id = current_organization_id and module = definition_row.module
  )
  update public.custom_field_definitions target
  set sort_order = ordered.position * 10
  from ordered
  where target.id = ordered.id and target.sort_order is distinct from ordered.position * 10;

  select sort_order / 10 into current_position
  from public.custom_field_definitions where id = definition_row.id;
  select id into neighbour_id
  from public.custom_field_definitions
  where organization_id = current_organization_id
    and module = definition_row.module
    and sort_order = (current_position + case when normalized_direction = 'UP' then -1 else 1 end) * 10;
  if neighbour_id is null then
    return jsonb_build_object('id', definition_row.id, 'moved', false);
  end if;

  update public.custom_field_definitions
  set sort_order = case
    when id = definition_row.id
      then (current_position + case when normalized_direction = 'UP' then -1 else 1 end) * 10
    else current_position * 10
  end
  where id in (definition_row.id, neighbour_id);

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, metadata
  ) values (
    current_organization_id, auth.uid(), 'custom_field.reordered', 'custom_field_definition',
    definition_row.id::text, jsonb_build_object(
      'module', definition_row.module, 'direction', normalized_direction, 'label', definition_row.label)
  );
  return jsonb_build_object('id', definition_row.id, 'moved', true);
end;
$$;
revoke all on function public.move_custom_field_definition(uuid, text) from public, anon;
grant execute on function public.move_custom_field_definition(uuid, text) to authenticated;
