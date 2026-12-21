-- AI Studio listed only the retired 'openai' connection type, so a dealership's OpenRouter
-- connection (the one ai-image-generate actually uses) never appeared and Generate stayed off.
-- Patched from the live body: only the provider filter changes.
CREATE OR REPLACE FUNCTION public.get_ai_image_generation_workspace()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare current_organization_id uuid;
begin
  if auth.uid() is null then raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED'; end if;
  current_organization_id := app_private.current_tenant_organization();
  if current_organization_id is null
    or not app_private.has_permission(current_organization_id, 'marketing.social.manage')
  then raise exception using errcode = '42501', message = 'AI_IMAGE_GENERATION_PERMISSION_REQUIRED'; end if;
  return jsonb_build_object(
    'connections', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', connection_row.id,
        'name', connection_row.display_name,
        'provider_key', connection_row.provider_key,
        'image_model', connection_row.connection_config -> 'models' ->> 'image_model'
      ) order by connection_row.display_name, connection_row.id)
      from public.connected_accounts connection_row
      where connection_row.organization_id = current_organization_id
        and connection_row.deleted_at is null
        and connection_row.status = 'CONNECTED'
        and connection_row.provider_key = 'openrouter'
        and connection_row.connection_config -> 'capabilities' ? 'IMAGE_GENERATION'
    ), '[]'::jsonb),
    'recent', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', generation_row.id,
        'prompt', generation_row.prompt,
        'template_key', generation_row.template_key,
        'style_key', generation_row.style_key,
        'status', generation_row.status,
        'output_count', generation_row.output_count,
        'safe_error_code', generation_row.safe_error_code,
        'created_at', generation_row.created_at,
        'completed_at', generation_row.completed_at,
        'outputs', coalesce((select jsonb_agg(jsonb_build_object(
          'object_file_id', output_row.object_file_id,
          'ordinal', output_row.ordinal
        ) order by output_row.ordinal)
          from public.ai_image_generation_outputs output_row
          where output_row.generation_id = generation_row.id), '[]'::jsonb)
      ) order by generation_row.created_at desc, generation_row.id desc)
      from (select * from public.ai_image_generations
        where organization_id = current_organization_id order by created_at desc, id desc limit 12) generation_row
    ), '[]'::jsonb)
  );
end;
$function$

;
