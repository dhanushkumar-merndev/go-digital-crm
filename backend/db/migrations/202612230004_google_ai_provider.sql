-- Google AI (Gemini) is a second AI provider next to OpenRouter (text and images).
-- AI Studio lists either one, and the public review form offers AI drafts when either is
-- connected for the whole dealership. Patched from the live bodies: only the provider filters change.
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
        and connection_row.provider_key in ('openrouter', 'google_ai')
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

CREATE OR REPLACE FUNCTION public.get_public_feedback_form(target_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  feedback_row public.feedback_requests%rowtype;
  branch_row public.branches%rowtype;
  organization_name text;
  sender_first_name text;
  ai_ready boolean;
begin
  if target_token !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('status', 'INVALID');
  end if;
  select * into feedback_row from public.feedback_requests
  where public_token = target_token;
  if not found then return jsonb_build_object('status', 'INVALID'); end if;
  if feedback_row.token_expires_at is null or feedback_row.token_expires_at <= now() then
    return jsonb_build_object('status', 'EXPIRED');
  end if;
  if feedback_row.status = 'COMPLETED' then
    return jsonb_build_object('status', 'ALREADY_SUBMITTED');
  end if;
  select * into branch_row from public.branches where id = feedback_row.branch_id;
  select name into organization_name from public.organizations
  where id = feedback_row.organization_id;
  select nullif(split_part(btrim(coalesce(profile_row.full_name, '')), ' ', 1), '')
  into sender_first_name
  from public.profiles profile_row where profile_row.id = feedback_row.requested_by;
  select exists (
    select 1 from public.connected_accounts account_row
    where account_row.organization_id = feedback_row.organization_id
      and account_row.provider_key in ('openrouter', 'google_ai')
      and account_row.scope_mode = 'ALL_BRANCHES'
      and account_row.status = 'CONNECTED'
      and account_row.deleted_at is null
      and account_row.connection_config -> 'capabilities' ? 'TEXT_GENERATION'
      and nullif(account_row.connection_config #>> '{models,text_model}', '') is not null
  ) into ai_ready;
  return jsonb_build_object(
    'status', 'OPEN', 'branch', branch_row.name, 'organization', organization_name,
    'brand_color', branch_row.feedback_brand_color,
    'has_logo', branch_row.feedback_logo_object_file_id is not null,
    'sender_first_name', sender_first_name,
    'keywords', to_jsonb(app_private.review_keyword_options()),
    'ai_available', feedback_row.ai_rephrase_count < 30,
    'ai_remaining', greatest(30 - feedback_row.ai_rephrase_count, 0),
    'ai_round_remaining', case
      when feedback_row.ai_rephrase_count >= 30 then 0
      else 10 - feedback_row.ai_rephrase_count % 10
    end,
    'ai_locked_until', case
      when feedback_row.ai_rephrase_locked_until > now() then feedback_row.ai_rephrase_locked_until
    end,
    'ai_dealer_model', ai_ready
  );
end;
$function$

;

