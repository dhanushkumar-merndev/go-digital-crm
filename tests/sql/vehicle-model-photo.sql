-- Photos of the catalogue's models (migration 202612280009). Rolled back.
--
--   npm run test:model-photo:sql

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
begin;
create function pg_temp.expect(ok boolean, label text) returns text language plpgsql as $$
begin if ok is not true then raise exception 'FAILED: %', label; end if; return 'ok  ' || label; end $$;
create function pg_temp.act_as(user_id uuid) returns void language plpgsql as $$
declare session uuid := gen_random_uuid();
begin
  insert into auth.sessions (id, user_id, created_at, updated_at, aal) values (session, user_id, now(), now(), 'aal2'::auth.aal_level);
  perform set_config('request.jwt.claims', json_build_object('sub', user_id, 'role', 'authenticated', 'aal', 'aal2', 'session_id', session)::text, true);
end $$;
create function pg_temp.error_of(statement text) returns text language plpgsql as $$
begin execute statement; return null; exception when others then return sqlerrm; end $$;
create function pg_temp.user_with(target_org uuid, target_role text) returns uuid language sql as $$
  select p.id from public.profiles p join public.user_role_assignments a on a.user_id = p.id and a.active
  join public.roles r on r.id = a.role_id and r.role_key = target_role
  where p.organization_id = target_org and p.active order by p.email limit 1 $$;

select id as org from public.organizations where name = 'Go Digital Demo Motors (Test Only)' \gset
select id as other_org from public.organizations where id <> :'org' limit 1 \gset
select m.id as model from public.vehicle_models m join public.vehicle_variants v on v.model_id = m.id where m.organization_id = :'org' and m.active limit 1 \gset
select m.id as other_model from public.vehicle_models m where m.organization_id = :'other_org' limit 1 \gset
select gen_random_uuid() as photo, gen_random_uuid() as pdf, gen_random_uuid() as foreign_photo \gset
insert into public.object_files (id, organization_id, resource_type, resource_id, bucket, object_key, mime_type, size_bytes, checksum) values
  (:'photo', :'org', 'organization', :'org', 'test', 'test/a', 'image/png', 1, 'a'), (:'pdf', :'org', 'organization', :'org', 'test', 'test/b', 'application/pdf', 1, 'b'),
  (:'foreign_photo', :'other_org', 'organization', :'other_org', 'test', 'test/c', 'image/png', 1, 'c');

select pg_temp.act_as(pg_temp.user_with(:'org', 'client_admin'));
select public.set_vehicle_model_photo(:'model', :'photo');
create temp table seen as select public.get_master_data_workspace('MODELS', 1, 100) as m, public.get_master_data_workspace('VARIANTS', 1, 100) as v;
select pg_temp.expect((select r->>'photo_object_file_id' from jsonb_array_elements(m->'records') r where r->>'id' = :'model') = :'photo', 'the model has its photo') from seen;
select pg_temp.expect((select (r->>'variant_count')::int from jsonb_array_elements(m->'records') r where r->>'id' = :'model') = (select count(*) from public.vehicle_variants where model_id = :'model' and active), 'and its variants are counted') from seen;
select pg_temp.expect((select bool_and(r->>'photo_object_file_id' = :'photo') from jsonb_array_elements(v->'records') r where r->>'model_id' = :'model'), 'variants show the photo of their model') from seen;
select pg_temp.expect(jsonb_array_length(public.get_master_data_workspace(c)->'records') >= 0, 'still opens: ' || c) from unnest(array['BRANDS', 'COLOURS', 'LEAD_SOURCES']) c;
select pg_temp.expect(pg_temp.error_of(format('select public.set_vehicle_model_photo(%L, %L)', :'model', :'pdf')) = 'INVALID_VEHICLE_MODEL_PHOTO', 'a PDF is refused');
select pg_temp.expect(pg_temp.error_of(format('select public.set_vehicle_model_photo(%L, %L)', :'model', :'foreign_photo')) = 'INVALID_VEHICLE_MODEL_PHOTO', 'another dealership''s photo is refused');
select pg_temp.expect(pg_temp.error_of(format('select public.set_vehicle_model_photo(%L, %L)', :'other_model', :'photo')) = 'VEHICLE_MODEL_NOT_FOUND', 'another dealership''s model is refused');
select public.set_vehicle_model_photo(:'model');
select pg_temp.expect((select photo_object_file_id is null from public.vehicle_models where id = :'model'), 'the photo can be removed');
select pg_temp.expect(count(*) = 2, 'both changes are in the audit log') from public.audit_logs where organization_id = :'org' and resource_id = :'model' and action like 'vehicle_model.photo%' and created_at = now();
select pg_temp.act_as(pg_temp.user_with(:'org', 'telecaller_bdc'));
select pg_temp.expect(pg_temp.error_of(format('select public.set_vehicle_model_photo(%L, %L)', :'model', :'photo')) = 'MASTER_DATA_MANAGE_PERMISSION_REQUIRED', 'a telecaller is refused');
rollback;
