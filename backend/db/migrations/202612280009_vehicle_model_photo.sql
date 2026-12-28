-- The catalogue in CRM Configuration shows a picture of each model. The dealership's own photo wins
-- over the shared catalogue's cover; variants show the photo of their model.
alter table public.vehicle_models
  add column if not exists photo_object_file_id uuid references public.object_files (id) on delete set null;

select app_private.patch_function('public.get_master_data_workspace(text,integer,integer,text)',
  'projection || '', r.brand_id, b.name as brand_name'';',
  'projection || '', r.brand_id, b.name as brand_name, r.photo_object_file_id, app_private.vehicle_cover_image_id(r.catalog_entry_id) as cover_image_id,
      (select count(*) from public.vehicle_variants v where v.model_id=r.id and v.active) as variant_count,
      (select min(v.ex_showroom_price) from public.vehicle_variants v where v.model_id=r.id and v.active and v.ex_showroom_price > 0) as price_from'';',
  'r.model_id, m.name as model_name, b.name as brand_name,',
  'r.model_id, m.name as model_name, b.name as brand_name, m.photo_object_file_id, app_private.vehicle_cover_image_id(m.catalog_entry_id) as cover_image_id,');

create or replace function public.set_vehicle_model_photo(target_model_id uuid, target_photo_object_file_id uuid default null)
returns void language plpgsql security definer set search_path to '' as $$
declare
  org uuid := app_private.current_tenant_organization();
  old public.vehicle_models;
begin
  if auth.uid() is null or org is null or not app_private.has_permission(org, 'integration.manage') then
    raise exception using errcode = '42501', message = 'MASTER_DATA_MANAGE_PERMISSION_REQUIRED';
  end if;
  select * into old from public.vehicle_models m where m.id = target_model_id and m.organization_id = org for update;
  if not found then raise exception using errcode = 'P0002', message = 'VEHICLE_MODEL_NOT_FOUND'; end if;
  if target_photo_object_file_id is not null and not exists (
    select 1 from public.object_files f where f.id = target_photo_object_file_id and f.organization_id = org and f.deleted_at is null
      and f.resource_type = 'organization' and f.branch_id is null and f.mime_type in ('image/jpeg', 'image/png', 'image/webp')) then
    raise exception using errcode = '22023', message = 'INVALID_VEHICLE_MODEL_PHOTO';
  end if;
  update public.vehicle_models set photo_object_file_id = target_photo_object_file_id where id = old.id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), case when target_photo_object_file_id is null then 'vehicle_model.photo_removed' else 'vehicle_model.photo_set' end,
    'vehicle_model', old.id::text, jsonb_build_object('name', old.name, 'before', old.photo_object_file_id, 'after', target_photo_object_file_id));
end $$;
revoke all on function public.set_vehicle_model_photo(uuid, uuid) from public, anon;
grant execute on function public.set_vehicle_model_photo(uuid, uuid) to authenticated;
