-- Replacing a showroom's Google review link from a Business Profile listing (owner review
-- 2026-12-21). Mapping a listing fills the link only when it is empty, so a showroom that already
-- had one kept it with no sign. The mapping dialog now shows the current link and offers to
-- replace it; this does the replacing. The new link comes from the saved mapping, never from the
-- browser, and the change is audited with the old and new link.
create or replace function public.replace_branch_review_url_from_gbp(
  target_connected_account_id uuid,
  target_location_id text,
  target_branch_id uuid
) returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  mapping_row public.integration_branch_mappings;
  previous_url text;
  review_url text;
begin
  select * into mapping_row
  from public.integration_branch_mappings
  where connected_account_id = target_connected_account_id
    and external_resource_type = 'GBP_LOCATION'
    and external_resource_id = target_location_id
    and branch_id = target_branch_id
    and deleted_at is null
  limit 1;
  if not found then
    raise exception using errcode = 'P0002', message = 'GBP_LOCATION_NOT_MAPPED';
  end if;
  if not public.authorize_action(mapping_row.organization_id, 'integration.manage', target_branch_id) then
    raise exception using errcode = '42501', message = 'INTEGRATION_MANAGE_PERMISSION_REQUIRED';
  end if;
  review_url := nullif(btrim(mapping_row.mapping_metadata ->> 'review_url'), '');
  if review_url is null
    or char_length(review_url) > 2048
    or review_url !~* '^https://([a-z0-9-]+\.)*(google\.com|g\.page)/' then
    raise exception using errcode = '22023', message = 'GBP_LOCATION_HAS_NO_REVIEW_URL';
  end if;

  select google_review_url into previous_url
  from public.branches
  where id = target_branch_id and organization_id = mapping_row.organization_id
    and deleted_at is null
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'BRANCH_NOT_FOUND';
  end if;
  if previous_url is not distinct from review_url then
    return jsonb_build_object('branch_id', target_branch_id, 'review_url', review_url, 'changed', false);
  end if;

  update public.branches set google_review_url = review_url
  where id = target_branch_id and organization_id = mapping_row.organization_id;

  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, branch_id, metadata
  ) values (
    mapping_row.organization_id, auth.uid(), 'branch.google_review_url_replaced', 'branch',
    target_branch_id::text, target_branch_id,
    jsonb_build_object(
      'source', 'GOOGLE_BUSINESS_PROFILE',
      'location', target_location_id,
      'connected_account_id', target_connected_account_id,
      'previous_url', previous_url,
      'review_url', review_url
    )
  );
  return jsonb_build_object('branch_id', target_branch_id, 'review_url', review_url, 'changed', true);
end;
$$;

revoke all on function public.replace_branch_review_url_from_gbp(uuid, text, uuid) from public, anon;
grant execute on function public.replace_branch_review_url_from_gbp(uuid, text, uuid) to authenticated;
