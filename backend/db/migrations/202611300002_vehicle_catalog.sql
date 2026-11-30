-- Global vehicle catalog (QA checklist: car model / variant / colour / specification global
-- configuration). Product decision 2026-11-30:
--
-- * A dealership (master-data permission, i.e. Client Admin) submits a vehicle: brand, model,
--   body type, description, variants with specifications, colours and photos.
-- * Super Admin approves, asks for changes or rejects. Super Admin may also add a vehicle
--   directly; it is approved at once.
-- * Once approved, the submitting dealership chooses PUBLIC (listed for every dealership) or
--   PRIVATE (only their own). Other dealerships never see who published an entry: it is shown
--   only as "Verified".
-- * "Add to my models" copies an approved entry into the dealership's own masters
--   (vehicle_brands/models/variants/colours) and keeps the copy linked. Later approved spec and
--   variant changes flow to linked copies; the dealership's own prices and on/off switches are
--   never touched, and saved quotations and bookings keep their values.
-- * Editing an approved entry as the dealership sends it back for review; copies already made
--   keep the last approved values until it is approved again.
--
-- Photos live in the private bucket under vehicle-catalog/<entry>/; the catalog-image-*
-- functions presign them after app_private.catalog_entry_access says yes.

create table public.vehicle_catalog_entries (
  id uuid primary key default gen_random_uuid(),
  -- The submitting dealership; null for an entry Super Admin added. Never shown to others.
  organization_id uuid references public.organizations(id),
  brand_name text not null check (char_length(btrim(brand_name)) between 1 and 80),
  model_name text not null check (char_length(btrim(model_name)) between 1 and 80),
  body_type text check (body_type is null or char_length(body_type) <= 40),
  description text check (description is null or char_length(description) <= 2000),
  status text not null default 'DRAFT'
    check (status in ('DRAFT', 'SUBMITTED', 'CHANGES_REQUESTED', 'APPROVED', 'REJECTED')),
  visibility text not null default 'PRIVATE' check (visibility in ('PUBLIC', 'PRIVATE')),
  created_by uuid not null references public.profiles(id),
  submitted_at timestamptz,
  reviewed_by uuid references public.profiles(id),
  reviewed_at timestamptz,
  review_note text check (review_note is null or char_length(review_note) <= 1000),
  approved_at timestamptz,
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  deleted_by uuid references public.profiles(id)
);
create index vehicle_catalog_entries_status_idx
  on public.vehicle_catalog_entries (status, updated_at desc, id) where deleted_at is null;
create index vehicle_catalog_entries_org_idx
  on public.vehicle_catalog_entries (organization_id, updated_at desc, id) where deleted_at is null;
-- One verified public listing per brand + model.
create unique index vehicle_catalog_entries_public_unique
  on public.vehicle_catalog_entries (lower(btrim(brand_name)), lower(btrim(model_name)))
  where status = 'APPROVED' and visibility = 'PUBLIC' and deleted_at is null;
create index vehicle_catalog_entries_search_idx
  on public.vehicle_catalog_entries using gin ((brand_name || ' ' || model_name) gin_trgm_ops)
  where deleted_at is null;

create table public.vehicle_catalog_variants (
  id uuid primary key default gen_random_uuid(),
  entry_id uuid not null references public.vehicle_catalog_entries(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  specifications jsonb not null default '{}'::jsonb
    check (jsonb_typeof(specifications) = 'object' and octet_length(specifications::text) <= 16384),
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index vehicle_catalog_variants_entry_idx on public.vehicle_catalog_variants (entry_id, sort_order);
-- Same rule as dealership variants (standard specs filled in or NOT_AVAILABLE), so an approved
-- entry can always be copied into a dealership.
create trigger validate_comparison_specifications
  before insert or update of specifications on public.vehicle_catalog_variants
  for each row execute function app_private.validate_comparison_specifications();

create table public.vehicle_catalog_colours (
  id uuid primary key default gen_random_uuid(),
  entry_id uuid not null references public.vehicle_catalog_entries(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  hex text check (hex is null or hex ~ '^#[0-9A-Fa-f]{6}$'),
  sort_order integer not null default 0
);
create index vehicle_catalog_colours_entry_idx on public.vehicle_catalog_colours (entry_id, sort_order);

create table public.vehicle_catalog_images (
  id uuid primary key default gen_random_uuid(),
  entry_id uuid not null references public.vehicle_catalog_entries(id) on delete cascade,
  bucket text not null,
  object_key text not null unique,
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes bigint not null check (size_bytes > 0 and size_bytes <= 10485760),
  sort_order integer not null default 0,
  uploaded_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index vehicle_catalog_images_entry_idx
  on public.vehicle_catalog_images (entry_id, sort_order) where deleted_at is null;

-- A short-lived upload ticket: catalog-image-presign writes it, catalog-image-finalize uses it.
create table public.vehicle_catalog_image_uploads (
  id uuid primary key default gen_random_uuid(),
  entry_id uuid not null references public.vehicle_catalog_entries(id) on delete cascade,
  bucket text not null,
  object_key text not null unique,
  mime_type text not null,
  size_bytes bigint not null,
  requested_by uuid not null references public.profiles(id),
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.vehicle_catalog_entries enable row level security;
alter table public.vehicle_catalog_variants enable row level security;
alter table public.vehicle_catalog_colours enable row level security;
alter table public.vehicle_catalog_images enable row level security;
alter table public.vehicle_catalog_image_uploads enable row level security;
revoke all on public.vehicle_catalog_entries, public.vehicle_catalog_variants,
  public.vehicle_catalog_colours, public.vehicle_catalog_images,
  public.vehicle_catalog_image_uploads from public, anon, authenticated;
grant all on public.vehicle_catalog_entries, public.vehicle_catalog_variants,
  public.vehicle_catalog_colours, public.vehicle_catalog_images,
  public.vehicle_catalog_image_uploads to service_role;

-- A dealership's copy stays linked to the entry it came from.
alter table public.vehicle_models
  add column catalog_entry_id uuid references public.vehicle_catalog_entries(id) on delete set null;
alter table public.vehicle_variants
  add column catalog_variant_id uuid references public.vehicle_catalog_variants(id) on delete set null;
create unique index vehicle_models_catalog_entry_unique
  on public.vehicle_models (organization_id, catalog_entry_id) where catalog_entry_id is not null;
create index vehicle_variants_catalog_variant_idx
  on public.vehicle_variants (catalog_variant_id) where catalog_variant_id is not null;

-- Tenant purge: the dealership's own entries go with it (a copy elsewhere is unlinked).
insert into app_private.retention_table_allowlist (table_name, disposition, delete_order)
values ('vehicle_catalog_entries', 'DELETE', 17);

-- ---------------------------------------------------------------- access

-- What the caller may do with one entry. Platform admin: everything. The submitting
-- dealership's master-data managers: edit/submit/visibility/delete on their own entry. Any
-- dealership's master-data managers: view and add an approved entry that is public, their
-- own, or added by Super Admin.
create function app_private.catalog_entry_access(target_entry_id uuid, target_action text)
returns boolean
language plpgsql stable security definer set search_path to ''
as $$
declare
  entry public.vehicle_catalog_entries%rowtype;
  org uuid;
begin
  if auth.uid() is null then return false; end if;
  select * into entry from public.vehicle_catalog_entries
   where id = target_entry_id and deleted_at is null;
  if not found then return false; end if;
  if app_private.is_platform_admin() then return true; end if;
  org := app_private.current_tenant_organization();
  if org is null or not app_private.has_permission(org, 'integration.manage') then
    return false;
  end if;
  if entry.organization_id = org then
    return true;
  end if;
  return target_action in ('VIEW', 'ADOPT')
    and entry.status = 'APPROVED'
    and (entry.visibility = 'PUBLIC' or entry.organization_id is null);
end;
$$;

create function app_private.catalog_entry_json(entry public.vehicle_catalog_entries, include_owner boolean)
returns jsonb
language sql stable security definer set search_path to ''
as $$
  select jsonb_build_object(
    'id', entry.id,
    'brand_name', entry.brand_name,
    'model_name', entry.model_name,
    'body_type', entry.body_type,
    'description', entry.description,
    'status', entry.status,
    'visibility', entry.visibility,
    'verified', entry.status = 'APPROVED',
    'review_note', case when include_owner then entry.review_note end,
    'submitted_at', entry.submitted_at,
    'approved_at', entry.approved_at,
    'updated_at', entry.updated_at,
    'version', entry.version,
    'added_by_platform', include_owner and entry.organization_id is null,
    'dealership_name', case when include_owner then
      (select o.name from public.organizations o where o.id = entry.organization_id) end,
    'variant_count', (select count(*) from public.vehicle_catalog_variants v where v.entry_id = entry.id),
    'colour_count', (select count(*) from public.vehicle_catalog_colours c where c.entry_id = entry.id),
    'image_count', (select count(*) from public.vehicle_catalog_images i
                    where i.entry_id = entry.id and i.deleted_at is null),
    'cover_image_id', (select i.id from public.vehicle_catalog_images i
                       where i.entry_id = entry.id and i.deleted_at is null
                       order by i.sort_order, i.created_at limit 1)
  )
$$;

-- ---------------------------------------------------------------- copies (adopt + sync)

-- Brings every linked copy up to date with an approved entry: variant names and specs, and
-- variants added since. Prices, on/off switches and saved documents are left alone.
create function app_private.sync_catalog_entry_copies(target_entry_id uuid)
returns integer
language plpgsql security definer set search_path to ''
as $$
declare
  touched integer := 0;
  n integer;
begin
  update public.vehicle_variants tv
     set name = cv.name, specifications = cv.specifications
    from public.vehicle_catalog_variants cv
   where cv.entry_id = target_entry_id and tv.catalog_variant_id = cv.id
     and (tv.name is distinct from cv.name or tv.specifications is distinct from cv.specifications);
  get diagnostics n = row_count; touched := touched + n;

  insert into public.vehicle_variants (organization_id, model_id, name, specifications, active,
                                       catalog_variant_id)
  select m.organization_id, m.id, cv.name, cv.specifications, true, cv.id
    from public.vehicle_models m
    join public.vehicle_catalog_variants cv on cv.entry_id = m.catalog_entry_id
   where m.catalog_entry_id = target_entry_id
     and not exists (select 1 from public.vehicle_variants tv
                     where tv.organization_id = m.organization_id and tv.catalog_variant_id = cv.id);
  get diagnostics n = row_count; touched := touched + n;

  insert into public.vehicle_colours (organization_id, name, active)
  select distinct m.organization_id, btrim(cc.name), true
    from public.vehicle_models m
    join public.vehicle_catalog_colours cc on cc.entry_id = m.catalog_entry_id
   where m.catalog_entry_id = target_entry_id
     and not exists (select 1 from public.vehicle_colours tc
                     where tc.organization_id = m.organization_id
                       and lower(btrim(tc.name)) = lower(btrim(cc.name)));
  get diagnostics n = row_count; touched := touched + n;
  return touched;
end;
$$;

-- Copies an approved entry into one dealership. Returns the dealership's model id; a second
-- call returns the same model.
create function app_private.adopt_catalog_entry(target_entry_id uuid, target_org uuid, actor uuid)
returns uuid
language plpgsql security definer set search_path to ''
as $$
declare
  entry public.vehicle_catalog_entries%rowtype;
  v_brand uuid;
  v_model uuid;
begin
  select * into entry from public.vehicle_catalog_entries
   where id = target_entry_id and deleted_at is null and status = 'APPROVED' for share;
  if not found then
    raise exception using errcode = '22023', message = 'CATALOG_ENTRY_NOT_APPROVED';
  end if;
  select id into v_model from public.vehicle_models
   where organization_id = target_org and catalog_entry_id = target_entry_id;
  if v_model is not null then
    perform app_private.sync_catalog_entry_copies(target_entry_id);
    return v_model;
  end if;

  select id into v_brand from public.vehicle_brands
   where organization_id = target_org and lower(btrim(name)) = lower(btrim(entry.brand_name))
   order by active desc, created_at limit 1;
  if v_brand is null then
    insert into public.vehicle_brands (organization_id, name, active)
    values (target_org, btrim(entry.brand_name), true) returning id into v_brand;
  end if;

  -- A model the dealership already typed in by hand under the same name is linked, not
  -- duplicated.
  select id into v_model from public.vehicle_models
   where organization_id = target_org and brand_id = v_brand
     and lower(btrim(name)) = lower(btrim(entry.model_name)) and catalog_entry_id is null
   order by active desc, created_at limit 1 for update;
  if v_model is null then
    insert into public.vehicle_models (organization_id, brand_id, name, active, catalog_entry_id)
    values (target_org, v_brand, btrim(entry.model_name), true, target_entry_id)
    returning id into v_model;
  else
    update public.vehicle_models set catalog_entry_id = target_entry_id where id = v_model;
    -- Hand-made variants with the same name become linked copies too.
    update public.vehicle_variants tv set catalog_variant_id = cv.id
      from public.vehicle_catalog_variants cv
     where cv.entry_id = target_entry_id and tv.model_id = v_model
       and tv.organization_id = target_org and tv.catalog_variant_id is null
       and lower(btrim(tv.name)) = lower(btrim(cv.name));
  end if;

  perform app_private.sync_catalog_entry_copies(target_entry_id);
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (target_org, actor, 'vehicle_catalog.adopted', 'vehicle_models', v_model::text,
          jsonb_build_object('catalog_entry_id', target_entry_id,
                             'brand', entry.brand_name, 'model', entry.model_name));
  return v_model;
end;
$$;

-- ---------------------------------------------------------------- RPCs

create function public.get_vehicle_catalog_page(
  target_scope text default 'VERIFIED',
  target_status text default null,
  target_search text default null,
  target_page integer default 1,
  target_page_size integer default 25
)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
declare
  scope text := upper(coalesce(target_scope, 'VERIFIED'));
  status_filter text := nullif(upper(btrim(coalesce(target_status, ''))), '');
  term text := left(btrim(coalesce(target_search, '')), 100);
  platform boolean := app_private.is_platform_admin();
  org uuid := app_private.current_tenant_organization();
  records jsonb;
  total bigint;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if target_page is null or target_page not between 1 and 100000
     or target_page_size not in (25, 50, 100)
     or scope not in ('VERIFIED', 'MINE', 'REVIEW')
     or (status_filter is not null and status_filter not in
         ('DRAFT', 'SUBMITTED', 'CHANGES_REQUESTED', 'APPROVED', 'REJECTED')) then
    raise exception using errcode = '22023', message = 'INVALID_CATALOG_QUERY';
  end if;
  if scope = 'REVIEW' and not platform then
    raise exception using errcode = '42501', message = 'PLATFORM_ADMIN_REQUIRED';
  end if;
  if scope in ('VERIFIED', 'MINE') and not platform
     and (org is null or not app_private.has_permission(org, 'integration.manage')) then
    raise exception using errcode = '42501', message = 'MASTER_DATA_MANAGE_PERMISSION_REQUIRED';
  end if;
  if scope = 'MINE' and org is null then
    raise exception using errcode = '22023', message = 'INVALID_CATALOG_QUERY';
  end if;

  with visible as (
    select e.* from public.vehicle_catalog_entries e
     where e.deleted_at is null
       and (term = '' or (e.brand_name || ' ' || e.model_name) ilike '%' || term || '%')
       and case scope
             when 'VERIFIED' then e.status = 'APPROVED'
               and (platform or e.visibility = 'PUBLIC' or e.organization_id is null
                    or e.organization_id = org)
             when 'MINE' then e.organization_id = org
               and (status_filter is null or e.status = status_filter)
             else status_filter is null or e.status = status_filter
           end
  ), page as (
    select * from visible
     order by case when scope = 'REVIEW' and status = 'SUBMITTED' then 0 else 1 end,
              case when scope = 'VERIFIED' then lower(brand_name) end,
              case when scope = 'VERIFIED' then lower(model_name) end,
              updated_at desc, id
     limit target_page_size offset (target_page - 1) * target_page_size
  )
  select coalesce(jsonb_agg(
           app_private.catalog_entry_json(p::public.vehicle_catalog_entries, platform or scope = 'MINE')
           || jsonb_build_object('added_to_my_models', org is not null and exists (
                select 1 from public.vehicle_models m
                 where m.organization_id = org and m.catalog_entry_id = p.id))
           order by case when scope = 'REVIEW' and p.status = 'SUBMITTED' then 0 else 1 end,
                    case when scope = 'VERIFIED' then lower(p.brand_name) end,
                    case when scope = 'VERIFIED' then lower(p.model_name) end,
                    p.updated_at desc, p.id), '[]'::jsonb),
         (select count(*) from visible)
    into records, total
    from page p;

  return jsonb_build_object(
    'records', records,
    'total', total,
    'counts', case when scope = 'REVIEW' then (
      select jsonb_object_agg(s, n) from (
        select status s, count(*) n from public.vehicle_catalog_entries
         where deleted_at is null group by status) c)
    end
  );
end;
$$;

create function public.get_vehicle_catalog_entry(target_id uuid)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
declare
  entry public.vehicle_catalog_entries%rowtype;
  platform boolean := app_private.is_platform_admin();
  org uuid := app_private.current_tenant_organization();
  own boolean;
  my_model uuid;
begin
  if not app_private.catalog_entry_access(target_id, 'VIEW') then
    raise exception using errcode = 'P0002', message = 'CATALOG_ENTRY_NOT_FOUND';
  end if;
  select * into entry from public.vehicle_catalog_entries where id = target_id;
  own := org is not null and entry.organization_id = org;
  select m.id into my_model from public.vehicle_models m
   where org is not null and m.organization_id = org and m.catalog_entry_id = target_id;
  return app_private.catalog_entry_json(entry, platform or own)
    || jsonb_build_object(
      'variants', coalesce((select jsonb_agg(jsonb_build_object(
          'id', v.id, 'name', v.name, 'specifications', v.specifications)
          order by v.sort_order, v.name)
        from public.vehicle_catalog_variants v where v.entry_id = target_id), '[]'::jsonb),
      'colours', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'hex', c.hex)
          order by c.sort_order, c.name)
        from public.vehicle_catalog_colours c where c.entry_id = target_id), '[]'::jsonb),
      'images', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'mime_type', i.mime_type)
          order by i.sort_order, i.created_at)
        from public.vehicle_catalog_images i where i.entry_id = target_id and i.deleted_at is null),
        '[]'::jsonb),
      'my_model_id', my_model,
      'can_edit', platform or (own and entry.status <> 'SUBMITTED'),
      'can_submit', own and not platform and entry.status in ('DRAFT', 'CHANGES_REQUESTED', 'REJECTED'),
      'can_review', platform and entry.status = 'SUBMITTED',
      'can_set_visibility', (platform or own) and entry.status = 'APPROVED'
                            and entry.organization_id is not null,
      'can_delete', platform or (own and entry.status <> 'APPROVED'),
      'can_add_to_my_models', org is not null and not platform and entry.status = 'APPROVED'
                              and my_model is null
    );
end;
$$;

-- Creates or saves an entry with its variants and colours in one call.
-- target_entry: {brand_name, model_name, body_type, description,
--                variants: [{id?, name, specifications}], colours: [{name, hex}],
--                image_order: [image id, ...]}
create function public.save_vehicle_catalog_entry(
  target_id uuid,
  expected_version integer,
  target_entry jsonb
)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  platform boolean := app_private.is_platform_admin();
  org uuid := app_private.current_tenant_organization();
  entry public.vehicle_catalog_entries%rowtype;
  before_row jsonb;
  v_entry uuid := coalesce(target_id, gen_random_uuid());
  variant jsonb;
  colour jsonb;
  kept uuid[] := '{}';
  v_variant uuid;
  pos integer := 0;
  next_status text;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if target_entry is null or jsonb_typeof(target_entry) <> 'object'
     or jsonb_typeof(coalesce(target_entry -> 'variants', '[]')) <> 'array'
     or jsonb_typeof(coalesce(target_entry -> 'colours', '[]')) <> 'array'
     or jsonb_array_length(coalesce(target_entry -> 'variants', '[]')) > 60
     or jsonb_array_length(coalesce(target_entry -> 'colours', '[]')) > 40
     or char_length(btrim(coalesce(target_entry ->> 'brand_name', ''))) not between 1 and 80
     or char_length(btrim(coalesce(target_entry ->> 'model_name', ''))) not between 1 and 80
     or char_length(coalesce(target_entry ->> 'body_type', '')) > 40
     or char_length(coalesce(target_entry ->> 'description', '')) > 2000 then
    raise exception using errcode = '22023', message = 'INVALID_CATALOG_ENTRY';
  end if;

  -- Only one verified public listing per brand + model (Super Admin saves stay public).
  if platform and exists (
       select 1 from public.vehicle_catalog_entries o
        where o.id is distinct from target_id and o.deleted_at is null and o.status = 'APPROVED'
          and o.visibility = 'PUBLIC'
          and lower(btrim(o.brand_name)) = lower(btrim(target_entry ->> 'brand_name'))
          and lower(btrim(o.model_name)) = lower(btrim(target_entry ->> 'model_name')))
     and (target_id is null or exists (
       select 1 from public.vehicle_catalog_entries e
        where e.id = target_id and e.status = 'APPROVED' and e.visibility = 'PUBLIC')) then
    raise exception using errcode = '23505', message = 'CATALOG_ENTRY_DUPLICATE_PUBLIC';
  end if;

  if target_id is null then
    if not platform and (org is null or not app_private.has_permission(org, 'integration.manage')) then
      raise exception using errcode = '42501', message = 'MASTER_DATA_MANAGE_PERMISSION_REQUIRED';
    end if;
    insert into public.vehicle_catalog_entries (
      id, organization_id, brand_name, model_name, body_type, description, status, visibility,
      created_by, reviewed_by, reviewed_at, approved_at)
    values (
      v_entry, case when platform then null else org end,
      btrim(target_entry ->> 'brand_name'), btrim(target_entry ->> 'model_name'),
      nullif(btrim(target_entry ->> 'body_type'), ''), nullif(btrim(target_entry ->> 'description'), ''),
      case when platform then 'APPROVED' else 'DRAFT' end,
      case when platform then 'PUBLIC' else 'PRIVATE' end,
      auth.uid(),
      case when platform then auth.uid() end,
      case when platform then now() end,
      case when platform then now() end);
  else
    if not app_private.catalog_entry_access(target_id, 'EDIT') then
      raise exception using errcode = 'P0002', message = 'CATALOG_ENTRY_NOT_FOUND';
    end if;
    select * into entry from public.vehicle_catalog_entries where id = target_id for update;
    if entry.version <> expected_version then
      raise exception using errcode = 'PT409', message = 'CATALOG_ENTRY_VERSION_CONFLICT';
    end if;
    if not platform and entry.status = 'SUBMITTED' then
      raise exception using errcode = '22023', message = 'CATALOG_ENTRY_UNDER_REVIEW';
    end if;
    before_row := to_jsonb(entry);
    -- A dealership edit of an approved entry goes back for review; Super Admin edits stay live.
    next_status := case when not platform and entry.status = 'APPROVED' then 'SUBMITTED'
                        else entry.status end;
    update public.vehicle_catalog_entries set
      brand_name = btrim(target_entry ->> 'brand_name'),
      model_name = btrim(target_entry ->> 'model_name'),
      body_type = nullif(btrim(target_entry ->> 'body_type'), ''),
      description = nullif(btrim(target_entry ->> 'description'), ''),
      status = next_status,
      submitted_at = case when next_status <> entry.status then now() else submitted_at end,
      version = version + 1,
      updated_at = now()
    where id = target_id;
  end if;

  -- Variants: keep ids that are sent back (copies stay linked), add new ones, drop the rest.
  for variant in select * from jsonb_array_elements(coalesce(target_entry -> 'variants', '[]')) loop
    pos := pos + 1;
    if char_length(btrim(coalesce(variant ->> 'name', ''))) not between 1 and 80
       or jsonb_typeof(coalesce(variant -> 'specifications', '{}')) <> 'object'
       or octet_length(coalesce(variant -> 'specifications', '{}')::text) > 16384 then
      raise exception using errcode = '22023', message = 'INVALID_CATALOG_VARIANT';
    end if;
    v_variant := nullif(variant ->> 'id', '')::uuid;
    if v_variant is not null then
      update public.vehicle_catalog_variants set
        name = btrim(variant ->> 'name'),
        specifications = coalesce(variant -> 'specifications', '{}'),
        sort_order = pos, updated_at = now()
      where id = v_variant and entry_id = v_entry;
      if not found then v_variant := null; end if;
    end if;
    if v_variant is null then
      insert into public.vehicle_catalog_variants (entry_id, name, specifications, sort_order)
      values (v_entry, btrim(variant ->> 'name'),
              coalesce(variant -> 'specifications', '{}'), pos)
      returning id into v_variant;
    end if;
    kept := kept || v_variant;
  end loop;
  delete from public.vehicle_catalog_variants
   where vehicle_catalog_variants.entry_id = v_entry
     and not (id = any(kept));

  delete from public.vehicle_catalog_colours
   where vehicle_catalog_colours.entry_id = v_entry;
  pos := 0;
  for colour in select * from jsonb_array_elements(coalesce(target_entry -> 'colours', '[]')) loop
    pos := pos + 1;
    if char_length(btrim(coalesce(colour ->> 'name', ''))) not between 1 and 80
       or (nullif(colour ->> 'hex', '') is not null and colour ->> 'hex' !~ '^#[0-9A-Fa-f]{6}$') then
      raise exception using errcode = '22023', message = 'INVALID_CATALOG_COLOUR';
    end if;
    insert into public.vehicle_catalog_colours (entry_id, name, hex, sort_order)
    values (v_entry, btrim(colour ->> 'name'),
            nullif(colour ->> 'hex', ''), pos);
  end loop;

  if jsonb_typeof(target_entry -> 'image_order') = 'array' then
    update public.vehicle_catalog_images i set sort_order = o.ordinality
      from jsonb_array_elements_text(target_entry -> 'image_order') with ordinality o(id, ordinality)
     where i.entry_id = v_entry and i.id::text = o.id;
  end if;

  select * into entry from public.vehicle_catalog_entries where id = v_entry;
  if entry.status = 'APPROVED' then
    perform app_private.sync_catalog_entry_copies(v_entry);
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (case when platform then null else org end, auth.uid(),
          case when target_id is null then 'vehicle_catalog.created' else 'vehicle_catalog.saved' end,
          'vehicle_catalog_entries', v_entry::text,
          jsonb_build_object('old', before_row, 'new', to_jsonb(entry)));
  return public.get_vehicle_catalog_entry(v_entry);
end;
$$;

create function public.submit_vehicle_catalog_entry(target_id uuid, expected_version integer)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  entry public.vehicle_catalog_entries%rowtype;
begin
  if app_private.is_platform_admin() or not app_private.catalog_entry_access(target_id, 'EDIT') then
    raise exception using errcode = 'P0002', message = 'CATALOG_ENTRY_NOT_FOUND';
  end if;
  select * into entry from public.vehicle_catalog_entries where id = target_id for update;
  if entry.organization_id is distinct from org then
    raise exception using errcode = 'P0002', message = 'CATALOG_ENTRY_NOT_FOUND';
  end if;
  if entry.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'CATALOG_ENTRY_VERSION_CONFLICT';
  end if;
  if entry.status not in ('DRAFT', 'CHANGES_REQUESTED', 'REJECTED') then
    raise exception using errcode = '22023', message = 'CATALOG_ENTRY_NOT_SUBMITTABLE';
  end if;
  if not exists (select 1 from public.vehicle_catalog_variants where entry_id = target_id) then
    raise exception using errcode = '22023', message = 'CATALOG_ENTRY_NEEDS_A_VARIANT';
  end if;
  update public.vehicle_catalog_entries
     set status = 'SUBMITTED', submitted_at = now(), version = version + 1, updated_at = now()
   where id = target_id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (org, auth.uid(), 'vehicle_catalog.submitted', 'vehicle_catalog_entries', target_id::text,
          jsonb_build_object('brand', entry.brand_name, 'model', entry.model_name));
  return public.get_vehicle_catalog_entry(target_id);
end;
$$;

create function public.review_vehicle_catalog_entry(
  target_id uuid, expected_version integer, target_decision text, target_note text default null
)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  entry public.vehicle_catalog_entries%rowtype;
  decision text := upper(btrim(coalesce(target_decision, '')));
  note text := nullif(btrim(coalesce(target_note, '')), '');
begin
  if not app_private.is_platform_admin() then
    raise exception using errcode = '42501', message = 'PLATFORM_ADMIN_REQUIRED';
  end if;
  if decision not in ('APPROVE', 'REQUEST_CHANGES', 'REJECT')
     or (decision <> 'APPROVE' and (note is null or char_length(note) < 5))
     or char_length(coalesce(note, '')) > 1000 then
    raise exception using errcode = '22023', message = 'INVALID_CATALOG_REVIEW';
  end if;
  select * into entry from public.vehicle_catalog_entries
   where id = target_id and deleted_at is null for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'CATALOG_ENTRY_NOT_FOUND';
  end if;
  if entry.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'CATALOG_ENTRY_VERSION_CONFLICT';
  end if;
  if entry.status <> 'SUBMITTED' then
    raise exception using errcode = '22023', message = 'CATALOG_ENTRY_NOT_UNDER_REVIEW';
  end if;
  begin
    update public.vehicle_catalog_entries set
      status = case decision when 'APPROVE' then 'APPROVED'
                             when 'REQUEST_CHANGES' then 'CHANGES_REQUESTED' else 'REJECTED' end,
      reviewed_by = auth.uid(), reviewed_at = now(), review_note = note,
      approved_at = case when decision = 'APPROVE' then now() else approved_at end,
      version = version + 1, updated_at = now()
    where id = target_id;
  exception when unique_violation then
    raise exception using errcode = '23505', message = 'CATALOG_ENTRY_DUPLICATE_PUBLIC';
  end;
  if decision = 'APPROVE' then
    perform app_private.sync_catalog_entry_copies(target_id);
    -- The submitting dealership gets its vehicle in its own masters straight away.
    if entry.organization_id is not null then
      perform app_private.adopt_catalog_entry(target_id, entry.organization_id, auth.uid());
    end if;
  end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (entry.organization_id, auth.uid(), 'vehicle_catalog.reviewed', 'vehicle_catalog_entries',
          target_id::text, jsonb_build_object('decision', decision, 'note', note));
  if entry.organization_id is not null then
    insert into public.notifications (organization_id, user_id, event_type, title, body,
                                      resource_type, resource_id, dedupe_key)
    values (entry.organization_id, entry.created_by, 'vehicle_catalog.reviewed',
            'Vehicle catalog: ' || entry.brand_name || ' ' || entry.model_name,
            case decision when 'APPROVE' then 'Approved and verified. It is now in your models.'
                          when 'REQUEST_CHANGES' then 'Changes requested: ' || note
                          else 'Rejected: ' || note end,
            'vehicle_catalog_entries', target_id,
            'vehicle_catalog:' || target_id || ':' || (entry.version + 1))
    on conflict do nothing;
  end if;
  return public.get_vehicle_catalog_entry(target_id);
end;
$$;

create function public.set_vehicle_catalog_visibility(
  target_id uuid, expected_version integer, target_visibility text
)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  entry public.vehicle_catalog_entries%rowtype;
  new_visibility text := upper(btrim(coalesce(target_visibility, '')));
begin
  if new_visibility not in ('PUBLIC', 'PRIVATE') then
    raise exception using errcode = '22023', message = 'INVALID_CATALOG_VISIBILITY';
  end if;
  if not app_private.catalog_entry_access(target_id, 'EDIT') then
    raise exception using errcode = 'P0002', message = 'CATALOG_ENTRY_NOT_FOUND';
  end if;
  select * into entry from public.vehicle_catalog_entries where id = target_id for update;
  if not app_private.is_platform_admin()
     and entry.organization_id is distinct from app_private.current_tenant_organization() then
    raise exception using errcode = 'P0002', message = 'CATALOG_ENTRY_NOT_FOUND';
  end if;
  if entry.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'CATALOG_ENTRY_VERSION_CONFLICT';
  end if;
  if entry.status <> 'APPROVED' or entry.organization_id is null then
    raise exception using errcode = '22023', message = 'CATALOG_VISIBILITY_NOT_CHANGEABLE';
  end if;
  begin
    update public.vehicle_catalog_entries
       set visibility = new_visibility, version = version + 1, updated_at = now()
     where id = target_id;
  exception when unique_violation then
    raise exception using errcode = '23505', message = 'CATALOG_ENTRY_DUPLICATE_PUBLIC';
  end;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (entry.organization_id, auth.uid(), 'vehicle_catalog.visibility_changed',
          'vehicle_catalog_entries', target_id::text,
          jsonb_build_object('old', entry.visibility, 'new', new_visibility));
  return public.get_vehicle_catalog_entry(target_id);
end;
$$;

create function public.delete_vehicle_catalog_entry(target_id uuid, expected_version integer)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  platform boolean := app_private.is_platform_admin();
  entry public.vehicle_catalog_entries%rowtype;
begin
  if not app_private.catalog_entry_access(target_id, 'EDIT') then
    raise exception using errcode = 'P0002', message = 'CATALOG_ENTRY_NOT_FOUND';
  end if;
  select * into entry from public.vehicle_catalog_entries where id = target_id for update;
  if not platform and entry.organization_id is distinct from app_private.current_tenant_organization() then
    raise exception using errcode = 'P0002', message = 'CATALOG_ENTRY_NOT_FOUND';
  end if;
  if entry.version <> expected_version then
    raise exception using errcode = 'PT409', message = 'CATALOG_ENTRY_VERSION_CONFLICT';
  end if;
  if not platform and entry.status = 'APPROVED' then
    raise exception using errcode = '22023', message = 'CATALOG_ENTRY_APPROVED';
  end if;
  -- Soft delete. Dealership copies keep their values; their link is left in place but the
  -- entry no longer appears anywhere.
  update public.vehicle_catalog_entries
     set deleted_at = now(), deleted_by = auth.uid(), version = version + 1, updated_at = now()
   where id = target_id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (entry.organization_id, auth.uid(), 'vehicle_catalog.deleted', 'vehicle_catalog_entries',
          target_id::text, jsonb_build_object('brand', entry.brand_name, 'model', entry.model_name));
  return jsonb_build_object('id', target_id, 'deleted', true);
end;
$$;

create function public.add_vehicle_catalog_entry_to_my_models(target_id uuid)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  org uuid := app_private.current_tenant_organization();
  my_model uuid;
begin
  if org is null or app_private.is_platform_admin()
     or not app_private.catalog_entry_access(target_id, 'ADOPT') then
    raise exception using errcode = 'P0002', message = 'CATALOG_ENTRY_NOT_FOUND';
  end if;
  my_model := app_private.adopt_catalog_entry(target_id, org, auth.uid());
  return jsonb_build_object('model_id', my_model, 'entry_id', target_id);
end;
$$;

create function public.remove_vehicle_catalog_image(target_image_id uuid)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  image public.vehicle_catalog_images%rowtype;
begin
  select * into image from public.vehicle_catalog_images
   where id = target_image_id and deleted_at is null for update;
  if not found or not app_private.catalog_entry_access(image.entry_id, 'EDIT')
     or (not app_private.is_platform_admin() and exists (
           select 1 from public.vehicle_catalog_entries e
            where e.id = image.entry_id
              and (e.status = 'SUBMITTED'
                   or e.organization_id is distinct from app_private.current_tenant_organization()))) then
    raise exception using errcode = 'P0002', message = 'CATALOG_IMAGE_NOT_FOUND';
  end if;
  update public.vehicle_catalog_images set deleted_at = now() where id = target_image_id;
  update public.vehicle_catalog_entries set version = version + 1, updated_at = now()
   where id = image.entry_id;
  return jsonb_build_object('id', target_image_id, 'removed', true);
end;
$$;

-- For the catalog-image-* functions (they run as the signed-in user, then as service role).
create function public.authorize_catalog_image_upload(target_entry_id uuid)
returns boolean
language plpgsql stable security definer set search_path to ''
as $$
begin
  return app_private.catalog_entry_access(target_entry_id, 'EDIT')
    and (app_private.is_platform_admin() or exists (
          select 1 from public.vehicle_catalog_entries e
           where e.id = target_entry_id and e.status <> 'SUBMITTED'
             and e.organization_id = app_private.current_tenant_organization()))
    and (select count(*) from public.vehicle_catalog_images
          where entry_id = target_entry_id and deleted_at is null) < 12;
end;
$$;

create function public.get_vehicle_catalog_image_keys(target_image_ids uuid[])
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
begin
  if coalesce(array_length(target_image_ids, 1), 0) > 50 then
    raise exception using errcode = '22023', message = 'TOO_MANY_IMAGES';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', i.id, 'bucket', i.bucket, 'object_key', i.object_key))
      from public.vehicle_catalog_images i
     where i.id = any(target_image_ids) and i.deleted_at is null
       and app_private.catalog_entry_access(i.entry_id, 'VIEW')), '[]'::jsonb);
end;
$$;

grant execute on function
  public.get_vehicle_catalog_page(text, text, text, integer, integer),
  public.get_vehicle_catalog_entry(uuid),
  public.save_vehicle_catalog_entry(uuid, integer, jsonb),
  public.submit_vehicle_catalog_entry(uuid, integer),
  public.review_vehicle_catalog_entry(uuid, integer, text, text),
  public.set_vehicle_catalog_visibility(uuid, integer, text),
  public.delete_vehicle_catalog_entry(uuid, integer),
  public.add_vehicle_catalog_entry_to_my_models(uuid),
  public.remove_vehicle_catalog_image(uuid),
  public.authorize_catalog_image_upload(uuid),
  public.get_vehicle_catalog_image_keys(uuid[])
to authenticated;
revoke execute on function app_private.catalog_entry_access(uuid, text),
  app_private.catalog_entry_json(public.vehicle_catalog_entries, boolean),
  app_private.sync_catalog_entry_copies(uuid),
  app_private.adopt_catalog_entry(uuid, uuid, uuid) from public;
