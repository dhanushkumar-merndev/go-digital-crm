-- AI image brand kit (owner decision 2026-12-22): one kit per dealership. The Digital Marketing
-- Manager uploads the brand guideline PDF; AI reads it and proposes the image guidance; nothing
-- changes until the Manager presses "Use this". The real logo file and a footer strip are placed on
-- the finished picture by the worker, never drawn by AI. A reading costs 2 Credits, refunded on failure.

create table if not exists public.ai_brand_kits (
  organization_id uuid primary key references public.organizations (id),
  logo_object_file_id uuid references public.object_files (id),
  logo_on_dark_object_file_id uuid references public.object_files (id),
  logo_position text not null default 'TOP_RIGHT'
    check (logo_position in ('TOP_LEFT', 'TOP_RIGHT', 'BOTTOM_LEFT', 'BOTTOM_RIGHT')),
  logo_size text not null default 'MEDIUM' check (logo_size in ('SMALL', 'MEDIUM', 'LARGE')),
  footer_enabled boolean not null default false,
  footer_name text not null default '' check (char_length(footer_name) <= 80),
  footer_phone text not null default '' check (char_length(footer_phone) <= 40),
  footer_address text not null default '' check (char_length(footer_address) <= 120),
  footer_color text not null default '#0f172a' check (footer_color ~ '^#[0-9a-f]{6}$'),
  version bigint not null default 1,
  updated_by uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.ai_brand_guides (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  connected_account_id uuid not null references public.connected_accounts (id),
  source_object_file_id uuid not null references public.object_files (id),
  sample_object_file_ids uuid[] not null default '{}' check (cardinality(sample_object_file_ids) <= 4),
  request_id uuid not null,
  status text not null default 'QUEUED'
    check (status in ('QUEUED', 'RUNNING', 'READY', 'USED', 'DISMISSED', 'ERROR')),
  attempts smallint not null default 0,
  lease_token text,
  next_attempt_at timestamptz not null default now(),
  safe_error_code text,
  system_prompt text not null default '' check (char_length(system_prompt) <= 4000),
  poster_guide text not null default '' check (char_length(poster_guide) <= 4000),
  image_policy text not null default '' check (char_length(image_policy) <= 4000),
  summary jsonb not null default '{}'::jsonb,
  requested_by uuid not null references public.profiles (id),
  started_at timestamptz,
  completed_at timestamptz,
  decided_by uuid references public.profiles (id),
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  unique (organization_id, request_id)
);
create index if not exists ai_brand_guides_page_idx on public.ai_brand_guides (organization_id, created_at desc, id);
create index if not exists ai_brand_guides_worker_idx on public.ai_brand_guides (next_attempt_at)
  where status in ('QUEUED', 'RUNNING');
-- One reading at a time per dealership.
create unique index if not exists ai_brand_guides_one_open_idx on public.ai_brand_guides (organization_id)
  where status in ('QUEUED', 'RUNNING');

create table if not exists public.ai_image_prompt_versions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  system_prompt text not null,
  poster_guide text not null,
  image_policy text not null,
  source text not null default 'MANUAL' check (source in ('MANUAL', 'BRAND_GUIDE', 'RESTORED')),
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default clock_timestamp()
);
create index if not exists ai_image_prompt_versions_page_idx
  on public.ai_image_prompt_versions (organization_id, created_at desc, id);

alter table public.ai_brand_kits enable row level security;
alter table public.ai_brand_guides enable row level security;
alter table public.ai_image_prompt_versions enable row level security;
revoke all on public.ai_brand_kits, public.ai_brand_guides, public.ai_image_prompt_versions
  from public, anon, authenticated;
grant select on public.ai_brand_kits, public.ai_brand_guides, public.ai_image_prompt_versions to service_role;

alter table public.ai_image_generations
  add column if not exists add_logo boolean not null default true,
  add column if not exists add_footer boolean not null default true;
-- What made this picture different from its siblings, and whether the logo or footer was placed.
alter table public.ai_image_generation_outputs
  add column if not exists idea text,
  add column if not exists brand_note text check (brand_note in ('ADDED', 'NOT_ADDED'));

-- ------------------------------------------------------------------ every guidance change is kept
insert into public.ai_image_prompt_versions (organization_id, system_prompt, poster_guide, image_policy,
  created_by, created_at)
select s.organization_id, s.system_prompt, s.poster_guide, s.image_policy, s.updated_by, s.updated_at
from public.ai_image_prompt_settings s
where (s.system_prompt <> '' or s.poster_guide <> '' or s.image_policy <> '')
  and not exists (select 1 from public.ai_image_prompt_versions v where v.organization_id = s.organization_id);

create or replace function app_private.keep_ai_image_prompt_version() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  if tg_op = 'UPDATE' and (new.system_prompt, new.poster_guide, new.image_policy)
    is not distinct from (old.system_prompt, old.poster_guide, old.image_policy) then return new; end if;
  insert into public.ai_image_prompt_versions (organization_id, system_prompt, poster_guide, image_policy,
    source, created_by)
  values (new.organization_id, new.system_prompt, new.poster_guide, new.image_policy,
    coalesce(nullif(current_setting('app.ai_prompt_source', true), ''), 'MANUAL'), new.updated_by);
  return new;
end;
$$;
drop trigger if exists ai_image_prompt_settings_keep_version on public.ai_image_prompt_settings;
create trigger ai_image_prompt_settings_keep_version after insert or update on public.ai_image_prompt_settings
  for each row execute function app_private.keep_ai_image_prompt_version();

-- ------------------------------------------------------------------ helpers
create or replace function app_private.brand_kit_lead() returns uuid
language plpgsql stable security definer set search_path to '' as $$
declare organization uuid := app_private.marketing_actor_org('marketing.social.manage');
begin
  if not app_private.is_marketing_lead(organization) then
    raise exception using errcode = '42501', message = 'MARKETING_LEAD_REQUIRED';
  end if;
  return organization;
end;
$$;

create or replace function app_private.brand_file_ok(target_organization_id uuid, target_file_id uuid, wanted text)
returns boolean language sql stable security definer set search_path to '' as $$
  select exists (select 1 from public.object_files f
    where f.id = target_file_id and f.organization_id = target_organization_id and f.deleted_at is null
      and f.resource_type = 'marketing_brand'
      and case wanted when 'PDF' then f.mime_type = 'application/pdf' else f.mime_type like 'image/%' end);
$$;

-- The AI connection that can read a document: it needs a text model. A dealership-wide one first.
create or replace function app_private.brand_guide_connection(target_organization_id uuid) returns uuid
language sql stable security definer set search_path to '' as $$
  select c.id from public.connected_accounts c
  where c.organization_id = target_organization_id and c.deleted_at is null and c.status = 'CONNECTED'
    and c.provider_key in ('openrouter', 'google_ai')
    and nullif(btrim(c.connection_config -> 'models' ->> 'text_model'), '') is not null
  order by (c.scope_mode::text = 'ALL_BRANCHES') desc, c.created_at, c.id limit 1;
$$;

create or replace function app_private.brand_kit_json(target_organization_id uuid) returns jsonb
language sql stable security definer set search_path to '' as $$
  select jsonb_build_object(
    'logo_object_file_id', k.logo_object_file_id,
    'logo_on_dark_object_file_id', k.logo_on_dark_object_file_id,
    'logo_position', coalesce(k.logo_position, 'TOP_RIGHT'),
    'logo_size', coalesce(k.logo_size, 'MEDIUM'),
    'footer_enabled', coalesce(k.footer_enabled, false),
    'footer_name', coalesce(k.footer_name, left(o.name, 80)),
    'footer_phone', coalesce(k.footer_phone, left(coalesce(o.primary_phone, ''), 40)),
    'footer_address', coalesce(k.footer_address, left(concat_ws(', ', nullif(o.city, ''), nullif(o.state, '')), 120)),
    'footer_color', coalesce(k.footer_color, '#0f172a'),
    'version', coalesce(k.version, 0))
  from public.organizations o left join public.ai_brand_kits k on k.organization_id = o.id
  where o.id = target_organization_id;
$$;

-- ------------------------------------------------------------------ the Manager's page
create or replace function public.get_ai_brand_kit() returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare organization uuid := app_private.brand_kit_lead();
begin
  return jsonb_build_object(
    'organization_id', organization,
    'kit', app_private.brand_kit_json(organization),
    'reading_credits', 2,
    'can_read', app_private.brand_guide_connection(organization) is not null,
    'guidance', (select jsonb_build_object('system_prompt', coalesce(max(s.system_prompt), ''),
        'poster_guide', coalesce(max(s.poster_guide), ''), 'image_policy', coalesce(max(s.image_policy), ''))
      from public.ai_image_prompt_settings s where s.organization_id = organization),
    'guide', (select jsonb_build_object('id', g.id, 'status', g.status, 'file_name', f.original_file_name,
        'samples', cardinality(g.sample_object_file_ids), 'safe_error_code', g.safe_error_code,
        'system_prompt', g.system_prompt, 'poster_guide', g.poster_guide, 'image_policy', g.image_policy,
        'summary', g.summary, 'created_at', g.created_at, 'completed_at', g.completed_at)
      from public.ai_brand_guides g join public.object_files f on f.id = g.source_object_file_id
      where g.organization_id = organization order by g.created_at desc, g.id desc limit 1),
    'versions', coalesce((select jsonb_agg(jsonb_build_object('id', v.id, 'source', v.source,
        'system_prompt', v.system_prompt, 'poster_guide', v.poster_guide, 'image_policy', v.image_policy,
        'created_at', v.created_at, 'created_by', p.full_name) order by v.created_at desc, v.id desc)
      from (select * from public.ai_image_prompt_versions where organization_id = organization
        order by created_at desc, id desc limit 10) v
      left join public.profiles p on p.id = v.created_by), '[]'::jsonb));
end;
$$;

create or replace function public.save_ai_brand_kit(target_kit jsonb, target_version bigint) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  organization uuid := app_private.brand_kit_lead();
  logo uuid := nullif(target_kit ->> 'logo_object_file_id', '')::uuid;
  logo_dark uuid := nullif(target_kit ->> 'logo_on_dark_object_file_id', '')::uuid;
  footer_on boolean := coalesce((target_kit ->> 'footer_enabled')::boolean, false);
  name_text text := btrim(coalesce(target_kit ->> 'footer_name', ''));
  phone_text text := btrim(coalesce(target_kit ->> 'footer_phone', ''));
  address_text text := btrim(coalesce(target_kit ->> 'footer_address', ''));
  color_text text := lower(btrim(coalesce(target_kit ->> 'footer_color', '#0f172a')));
  current_version bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended(organization::text || ':ai-brand-kit', 0));
  select version into current_version from public.ai_brand_kits where organization_id = organization for update;
  if coalesce(current_version, 0) <> coalesce(target_version, -1) then
    raise exception using errcode = 'PT409', message = 'BRAND_KIT_CHANGED';
  end if;
  if (logo is not null and not app_private.brand_file_ok(organization, logo, 'IMAGE'))
    or (logo_dark is not null and not app_private.brand_file_ok(organization, logo_dark, 'IMAGE')) then
    raise exception using errcode = '22023', message = 'BRAND_LOGO_NOT_FOUND';
  end if;
  if color_text !~ '^#[0-9a-f]{6}$' or char_length(name_text) > 80 or char_length(phone_text) > 40
    or char_length(address_text) > 120
    or coalesce(target_kit ->> 'logo_position', '') not in ('TOP_LEFT', 'TOP_RIGHT', 'BOTTOM_LEFT', 'BOTTOM_RIGHT')
    or coalesce(target_kit ->> 'logo_size', '') not in ('SMALL', 'MEDIUM', 'LARGE') then
    raise exception using errcode = '22023', message = 'BRAND_KIT_INVALID';
  end if;
  if footer_on and name_text = '' and phone_text = '' and address_text = '' then
    raise exception using errcode = '22023', message = 'BRAND_FOOTER_EMPTY';
  end if;
  insert into public.ai_brand_kits as k (organization_id, logo_object_file_id, logo_on_dark_object_file_id,
    logo_position, logo_size, footer_enabled, footer_name, footer_phone, footer_address, footer_color, updated_by)
  values (organization, logo, logo_dark, target_kit ->> 'logo_position', target_kit ->> 'logo_size', footer_on,
    name_text, phone_text, address_text, color_text, auth.uid())
  on conflict (organization_id) do update set logo_object_file_id = excluded.logo_object_file_id,
    logo_on_dark_object_file_id = excluded.logo_on_dark_object_file_id, logo_position = excluded.logo_position,
    logo_size = excluded.logo_size, footer_enabled = excluded.footer_enabled, footer_name = excluded.footer_name,
    footer_phone = excluded.footer_phone, footer_address = excluded.footer_address,
    footer_color = excluded.footer_color, updated_by = excluded.updated_by, updated_at = now(),
    version = k.version + 1;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (organization, auth.uid(), 'ai_brand_kit.saved', 'ai_brand_kit', organization::text,
    jsonb_build_object('logo', logo is not null, 'logo_on_dark', logo_dark is not null, 'footer', footer_on));
  return app_private.brand_kit_json(organization);
end;
$$;

create or replace function public.request_ai_brand_guide_reading(target_pdf_file_id uuid,
  target_sample_file_ids uuid[], target_request_id uuid) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  organization uuid := app_private.brand_kit_lead();
  samples uuid[] := coalesce(target_sample_file_ids, '{}');
  connection uuid;
  guide_id uuid;
  sample uuid;
begin
  if target_request_id is null or target_pdf_file_id is null or cardinality(samples) > 4 then
    raise exception using errcode = '22023', message = 'BRAND_GUIDE_INVALID';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(organization::text || ':ai-brand-kit', 0));
  select id into guide_id from public.ai_brand_guides
  where organization_id = organization and request_id = target_request_id;
  if found then return jsonb_build_object('id', guide_id, 'replayed', true); end if;
  if not app_private.brand_file_ok(organization, target_pdf_file_id, 'PDF') then
    raise exception using errcode = '22023', message = 'BRAND_GUIDE_FILE_NOT_FOUND';
  end if;
  foreach sample in array samples loop
    if not app_private.brand_file_ok(organization, sample, 'IMAGE') then
      raise exception using errcode = '22023', message = 'BRAND_SAMPLE_NOT_FOUND';
    end if;
  end loop;
  connection := app_private.brand_guide_connection(organization);
  if connection is null then
    raise exception using errcode = '22023', message = 'BRAND_GUIDE_AI_NOT_CONNECTED';
  end if;
  perform app_private.assert_ai_feature_enabled(organization, 'brand_guide_read');
  if coalesce((select balance from public.credit_balances
    where organization_id = organization and ledger_kind = 'AI'), 0) < 2 then
    raise exception using errcode = 'P0001', message = 'INSUFFICIENT_CREDITS';
  end if;
  if exists (select 1 from public.ai_brand_guides where organization_id = organization
    and status in ('QUEUED', 'RUNNING')) then
    raise exception using errcode = 'PT409', message = 'BRAND_GUIDE_ALREADY_READING';
  end if;
  insert into public.ai_brand_guides (organization_id, connected_account_id, source_object_file_id,
    sample_object_file_ids, request_id, requested_by)
  values (organization, connection, target_pdf_file_id, samples, target_request_id, auth.uid())
  returning id into guide_id;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, request_id, metadata)
  values (organization, auth.uid(), 'ai_brand_guide.requested', 'ai_brand_guide', guide_id::text, target_request_id,
    jsonb_build_object('samples', cardinality(samples)));
  return jsonb_build_object('id', guide_id, 'replayed', false);
end;
$$;

-- The words the Manager approved (AI's, or edited) become the guidance for every image.
create or replace function public.use_ai_brand_guide(target_guide_id uuid, target_system_prompt text,
  target_poster_guide text, target_image_policy text) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare organization uuid := app_private.brand_kit_lead(); result jsonb;
begin
  if btrim(coalesce(target_system_prompt, '')) = '' then
    raise exception using errcode = '22023', message = 'BRAND_GUIDANCE_EMPTY';
  end if;
  update public.ai_brand_guides set status = 'USED', decided_by = auth.uid(), decided_at = now()
  where id = target_guide_id and organization_id = organization and status = 'READY';
  if not found then raise exception using errcode = 'PT409', message = 'BRAND_GUIDE_NOT_READY'; end if;
  perform set_config('app.ai_prompt_source', 'BRAND_GUIDE', true);
  result := public.save_ai_image_prompt_settings(target_system_prompt, target_poster_guide, target_image_policy,
    gen_random_uuid());
  perform set_config('app.ai_prompt_source', '', true);
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id)
  values (organization, auth.uid(), 'ai_brand_guide.used', 'ai_brand_guide', target_guide_id::text);
  return result;
end;
$$;

create or replace function public.dismiss_ai_brand_guide(target_guide_id uuid) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare organization uuid := app_private.brand_kit_lead();
begin
  update public.ai_brand_guides set status = 'DISMISSED', decided_by = auth.uid(), decided_at = now()
  where id = target_guide_id and organization_id = organization and status in ('READY', 'ERROR');
  if not found then raise exception using errcode = 'PT409', message = 'BRAND_GUIDE_NOT_READY'; end if;
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id)
  values (organization, auth.uid(), 'ai_brand_guide.dismissed', 'ai_brand_guide', target_guide_id::text);
  return jsonb_build_object('id', target_guide_id);
end;
$$;

create or replace function public.restore_ai_image_prompt_version(target_version_id uuid) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare organization uuid := app_private.brand_kit_lead(); kept public.ai_image_prompt_versions%rowtype; result jsonb;
begin
  select * into kept from public.ai_image_prompt_versions
  where id = target_version_id and organization_id = organization;
  if not found then raise exception using errcode = 'P0002', message = 'BRAND_GUIDANCE_VERSION_NOT_FOUND'; end if;
  perform set_config('app.ai_prompt_source', 'RESTORED', true);
  result := public.save_ai_image_prompt_settings(kept.system_prompt, kept.poster_guide, kept.image_policy,
    gen_random_uuid());
  perform set_config('app.ai_prompt_source', '', true);
  return result;
end;
$$;

-- ------------------------------------------------------------------ worker only
create or replace function app_private.assert_brand_service() returns void
language plpgsql stable set search_path to '' as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
end;
$$;

-- A worker that stopped mid-way (a release, a crash) leaves its work RUNNING for ever and its Credits
-- held. Give the Credits back and queue it again, or fail it after the third try.
create or replace function app_private.release_stuck_ai_work() returns void
language plpgsql security definer set search_path to '' as $$
begin
  perform app_private.reverse_ai_credit_reservation(r.id, 'The AI worker stopped before finishing')
  from public.ai_credit_reservations r
  join (
    select organization_id, 'ai-image:' || id || ':' || lease_token as reference
    from public.ai_image_generations where status = 'RUNNING' and started_at < now() - interval '30 minutes'
    union all
    select organization_id, 'brand-guide:' || id || ':' || lease_token
    from public.ai_brand_guides where status = 'RUNNING' and started_at < now() - interval '30 minutes'
  ) stuck on stuck.organization_id = r.organization_id and stuck.reference = r.reference_id
  where r.status = 'RESERVED';
  update public.ai_image_generations set status = case when attempts >= 3 then 'ERROR' else 'QUEUED' end,
    next_attempt_at = now(), lease_token = null, safe_error_code = 'AI_WORKER_STOPPED',
    completed_at = case when attempts >= 3 then now() end
  where status = 'RUNNING' and started_at < now() - interval '30 minutes';
  update public.ai_brand_guides set status = case when attempts >= 3 then 'ERROR' else 'QUEUED' end,
    next_attempt_at = now(), lease_token = null, safe_error_code = 'AI_WORKER_STOPPED',
    completed_at = case when attempts >= 3 then now() end
  where status = 'RUNNING' and started_at < now() - interval '30 minutes';
end;
$$;

create or replace function public.claim_ai_brand_guides(target_worker_id text) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare result jsonb;
begin
  perform app_private.assert_brand_service();
  perform app_private.release_stuck_ai_work();
  with due as (
    select id from public.ai_brand_guides where status = 'QUEUED' and next_attempt_at <= now()
    order by created_at for update skip locked limit 1
  ), claimed as (
    update public.ai_brand_guides g set status = 'RUNNING', attempts = attempts + 1, started_at = now(),
      lease_token = target_worker_id || ':' || gen_random_uuid()::text
    from due where g.id = due.id returning g.*
  )
  select jsonb_agg(jsonb_build_object('id', c.id, 'organization_id', c.organization_id,
    'connected_account_id', c.connected_account_id, 'lease_token', c.lease_token,
    'dealership', (select name from public.organizations where id = c.organization_id),
    'pdf', (select jsonb_build_object('bucket', f.bucket, 'key', f.object_key, 'mime', f.mime_type)
      from public.object_files f where f.id = c.source_object_file_id),
    'samples', coalesce((select jsonb_agg(jsonb_build_object('bucket', f.bucket, 'key', f.object_key,
        'mime', f.mime_type)) from public.object_files f where f.id = any (c.sample_object_file_ids)), '[]'::jsonb)))
  into result from claimed c;
  return coalesce(result, '[]'::jsonb);
end;
$$;

create or replace function public.complete_ai_brand_guide(target_guide_id uuid, target_lease_token text,
  target_result jsonb) returns boolean
language plpgsql security definer set search_path to '' as $$
begin
  perform app_private.assert_brand_service();
  update public.ai_brand_guides set status = 'READY', completed_at = now(), safe_error_code = null, lease_token = null,
    system_prompt = left(btrim(target_result ->> 'system_prompt'), 4000),
    poster_guide = left(btrim(coalesce(target_result ->> 'poster_guide', '')), 4000),
    image_policy = left(btrim(coalesce(target_result ->> 'image_policy', '')), 4000),
    summary = coalesce(target_result -> 'summary', '{}'::jsonb)
  where id = target_guide_id and status = 'RUNNING' and lease_token = target_lease_token
    and btrim(coalesce(target_result ->> 'system_prompt', '')) <> '';
  return found;
end;
$$;

create or replace function public.retry_ai_brand_guide(target_guide_id uuid, target_lease_token text,
  target_safe_error_code text, target_final boolean) returns boolean
language plpgsql security definer set search_path to '' as $$
begin
  perform app_private.assert_brand_service();
  update public.ai_brand_guides set
    status = case when target_final or attempts >= 3 then 'ERROR' else 'QUEUED' end,
    next_attempt_at = now() + make_interval(mins => attempts::int), lease_token = null,
    safe_error_code = left(btrim(coalesce(target_safe_error_code, 'BRAND_GUIDE_FAILED')), 100),
    completed_at = case when target_final or attempts >= 3 then now() end
  where id = target_guide_id and status = 'RUNNING' and lease_token = target_lease_token;
  return found;
end;
$$;

-- What to place on one generation's pictures: the logo files and the footer, or nothing.
create or replace function public.get_ai_image_brand(target_generation_id uuid) returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare result jsonb;
begin
  perform app_private.assert_brand_service();
  select jsonb_build_object(
    'logo', case when g.add_logo and (light.id is not null or dark.id is not null) then jsonb_build_object(
      'on_light', case when light.id is not null then jsonb_build_object('bucket', light.bucket, 'key', light.object_key) end,
      'on_dark', case when dark.id is not null then jsonb_build_object('bucket', dark.bucket, 'key', dark.object_key) end,
      'position', k.logo_position, 'size', k.logo_size) end,
    'footer', case when g.add_footer and k.footer_enabled then jsonb_build_object('name', k.footer_name,
      'phone', k.footer_phone, 'address', k.footer_address, 'color', k.footer_color) end)
  into result
  from public.ai_image_generations g
  join public.ai_brand_kits k on k.organization_id = g.organization_id
  left join public.object_files light on light.id = k.logo_object_file_id and light.deleted_at is null
  left join public.object_files dark on dark.id = k.logo_on_dark_object_file_id and dark.deleted_at is null
  where g.id = target_generation_id;
  return coalesce(result, '{}'::jsonb);
end;
$$;

-- ------------------------------------------------------------------ patches on deployed functions
do $patch$
declare item record; definition text;
begin
  for item in select * from (values
    ('app_private.ai_feature_group(text)', $a$when 'ai_image' then 'AI_IMAGE'$a$,
      $b$when 'ai_image' then 'AI_IMAGE'
    when 'brand_guide_read' then 'AI_IMAGE'$b$),
    ('public.authorize_object_action(uuid,uuid,text,uuid,text)',
      $a$    when 'organization' then target_resource_id = target_organization_id$a$,
      $b$    -- Logos, sample posters and the guideline PDF of the AI image brand kit: the Manager's only.
    when 'marketing_brand' then target_resource_id = target_organization_id
      and target_branch_id is null
      and app_private.has_permission(target_organization_id, 'marketing.social.manage')
      and app_private.is_marketing_lead(target_organization_id)
    when 'organization' then target_resource_id = target_organization_id$b$),
    ('public.claim_ai_image_generations(text,integer)', $a$  return query
  with candidates as ($a$, $b$  perform app_private.release_stuck_ai_work();
  return query
  with candidates as ($b$),
    ('public.get_ai_image_generation_workspace()', $a$          'ordinal', output_row.ordinal
$a$, $b$          'ordinal', output_row.ordinal,
          'idea', output_row.idea,
          'brand_note', output_row.brand_note
$b$),
    ('public.get_ai_image_generation_workspace()', $a$  return jsonb_build_object(
    'connections'$a$, $b$  return jsonb_build_object(
    'brand', jsonb_build_object(
      'logo', exists (select 1 from public.ai_brand_kits k where k.organization_id = current_organization_id
        and coalesce(k.logo_object_file_id, k.logo_on_dark_object_file_id) is not null),
      'footer', exists (select 1 from public.ai_brand_kits k where k.organization_id = current_organization_id
        and k.footer_enabled),
      'guidance', exists (select 1 from public.ai_image_prompt_settings s
        where s.organization_id = current_organization_id and s.system_prompt <> '')),
    'connections'$b$)
  ) as patch(signature, anchor, replacement) loop
    definition := pg_get_functiondef(item.signature::regprocedure);
    if position(item.replacement in definition) > 0 then continue; end if;
    if (length(definition) - length(replace(definition, item.anchor, ''))) <> length(item.anchor) then
      raise exception '% changed; patch it by hand', item.signature;
    end if;
    execute replace(definition, item.anchor, item.replacement);
  end loop;
end;
$patch$;

-- ------------------------------------------------------------------ who may call what
do $grants$
declare signature regprocedure;
begin
  for signature in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace
    and p.proname in ('claim_ai_brand_guides', 'complete_ai_brand_guide', 'retry_ai_brand_guide', 'get_ai_image_brand') loop
    execute format('revoke all on function %s from public, anon, authenticated', signature);
    execute format('grant execute on function %s to service_role', signature);
  end loop;
  for signature in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace
    and p.proname in ('get_ai_brand_kit', 'save_ai_brand_kit', 'request_ai_brand_guide_reading', 'use_ai_brand_guide',
      'dismiss_ai_brand_guide', 'restore_ai_image_prompt_version') loop
    execute format('revoke all on function %s from public, anon', signature);
    execute format('grant execute on function %s to authenticated, service_role', signature);
  end loop;
  for signature in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'app_private'::regnamespace
    and p.proname in ('keep_ai_image_prompt_version', 'brand_kit_lead', 'brand_file_ok', 'brand_guide_connection',
      'brand_kit_json', 'assert_brand_service', 'release_stuck_ai_work') loop
    execute format('revoke all on function %s from public, anon, authenticated', signature);
  end loop;
end;
$grants$;
