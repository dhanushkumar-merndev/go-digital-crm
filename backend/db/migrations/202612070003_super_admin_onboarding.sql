-- Super Admin, part 3: dealership onboarding, end to end.
--
-- * platform_settings: key → jsonb for platform-wide settings (the support contact shown on
--   the under-review screen now; Platform Settings adds the rest). Read by platform admins;
--   the few public keys are served through get_public_platform_settings().
-- * platform_onboarding_document_types: which documents a dealership must upload. Replaces
--   the hard-coded CHECK on organization_onboarding_documents.document_type.
-- * Documents get a per-document review status, so a "changes required" review can say
--   which file to replace and keep the accepted ones.
-- * organization_onboarding_drafts: the owner's stepper saves as it goes (optimistic
--   version, PT409 on conflict). submit_tenant_onboarding_draft submits the saved draft.
-- * review_tenant_onboarding takes per-document decisions, requires a reason for every
--   decision, and returns what the decision email needs.
-- * get_platform_onboarding_review_page / _detail feed the Onboarding Reviews pages.

-- ------------------------------------------------------------------ platform settings

create table if not exists public.platform_settings (
  key text primary key check (key ~ '^[a-z][a-z0-9_.]{1,62}$'),
  value jsonb not null,
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now()
);
alter table public.platform_settings enable row level security;
alter table public.platform_settings force row level security;
drop policy if exists platform_settings_admin_read on public.platform_settings;
create policy platform_settings_admin_read on public.platform_settings
  for select to authenticated
  using (app_private.is_platform_admin() and app_private.mfa_policy_satisfied(null));
grant select on public.platform_settings to authenticated;

insert into public.platform_settings (key, value) values
  ('support_contact', jsonb_build_object(
    'email', null, 'phone', null, 'hours', 'Monday to Saturday, 10:00 to 18:00 IST')),
  ('onboarding_review_days', to_jsonb(2))
on conflict (key) do nothing;

-- Settings any signed-in user may read (the support contact on access screens).
create or replace function public.get_public_platform_settings()
 returns jsonb
 language sql
 stable security definer
 set search_path to ''
as $function$
  select coalesce(jsonb_object_agg(setting_row.key, setting_row.value), '{}'::jsonb)
  from public.platform_settings setting_row
  where setting_row.key in ('support_contact', 'onboarding_review_days');
$function$;
revoke all on function public.get_public_platform_settings() from public, anon;
grant execute on function public.get_public_platform_settings() to authenticated, service_role;

-- ------------------------------------------------------------------ document types

create table if not exists public.platform_onboarding_document_types (
  key text primary key check (key ~ '^[A-Z][A-Z0-9_]{2,47}$'),
  label text not null check (char_length(label) between 2 and 120),
  description text check (description is null or char_length(description) <= 300),
  required boolean not null default true,
  active boolean not null default true,
  sort_order integer not null default 100 check (sort_order between 0 and 10000),
  updated_by uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.platform_onboarding_document_types enable row level security;
alter table public.platform_onboarding_document_types force row level security;
drop policy if exists onboarding_document_types_read on public.platform_onboarding_document_types;
create policy onboarding_document_types_read on public.platform_onboarding_document_types
  for select to authenticated using (true);
grant select on public.platform_onboarding_document_types to authenticated;

insert into public.platform_onboarding_document_types (key, label, description, required, sort_order) values
  ('OWNER_IDENTITY', 'Business Owner identity proof',
    'Aadhaar, passport or other government photo ID of the owner or authorised signatory.', true, 10),
  ('GST_CERTIFICATE', 'GST registration certificate', 'The GST REG-06 certificate.', true, 20),
  ('DEALERSHIP_AUTHORIZATION', 'Dealer / OEM authorisation',
    'The manufacturer''s dealership appointment or letter of intent.', true, 30),
  ('BUSINESS_REGISTRATION', 'Business registration',
    'Certificate of incorporation, partnership deed or shop establishment licence.', false, 40),
  ('PAN_CARD', 'Company PAN card', null, false, 50),
  ('ADDRESS_PROOF', 'Registered address proof',
    'Utility bill, lease or property document for the registered address.', false, 60)
on conflict (key) do nothing;

alter table public.organization_onboarding_documents
  drop constraint if exists organization_onboarding_documents_document_type_check;
alter table public.organization_onboarding_documents
  drop constraint if exists organization_onboarding_documents_type_fk;
alter table public.organization_onboarding_documents
  add constraint organization_onboarding_documents_type_fk
  foreign key (document_type) references public.platform_onboarding_document_types (key);
alter table public.organization_onboarding_documents
  add column if not exists review_status text not null default 'UPLOADED'
    check (review_status in ('UPLOADED', 'ACCEPTED', 'CHANGES_REQUIRED')),
  add column if not exists review_note text check (review_note is null or char_length(review_note) <= 500);

update public.organization_onboarding_documents document_row
set review_status = 'ACCEPTED'
from public.organization_onboarding_submissions submission_row
where submission_row.id = document_row.submission_id
  and submission_row.status = 'APPROVED'
  and document_row.review_status = 'UPLOADED';

create or replace function public.save_platform_onboarding_document_type(
  target_key text,
  target_label text,
  target_description text,
  target_required boolean,
  target_active boolean,
  target_sort_order integer
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare normalized_key text := upper(btrim(coalesce(target_key, '')));
declare existed boolean;
begin
  perform app_private.require_platform_admin();
  if normalized_key !~ '^[A-Z][A-Z0-9_]{2,47}$'
    or char_length(btrim(coalesce(target_label, ''))) not between 2 and 120
    or char_length(coalesce(target_description, '')) > 300
    or coalesce(target_sort_order, 100) not between 0 and 10000
  then
    raise exception using errcode = '22023', message = 'INVALID_DOCUMENT_TYPE';
  end if;
  select true into existed from public.platform_onboarding_document_types where key = normalized_key;
  insert into public.platform_onboarding_document_types (
    key, label, description, required, active, sort_order, updated_by
  ) values (
    normalized_key, btrim(target_label), nullif(btrim(coalesce(target_description, '')), ''),
    coalesce(target_required, true), coalesce(target_active, true),
    coalesce(target_sort_order, 100), auth.uid()
  )
  on conflict (key) do update set
    label = excluded.label,
    description = excluded.description,
    required = excluded.required,
    active = excluded.active,
    sort_order = excluded.sort_order,
    updated_by = excluded.updated_by,
    updated_at = now();
  insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
  values (null, auth.uid(), 'platform.onboarding_document_type_saved', 'onboarding_document_type',
    normalized_key, jsonb_build_object(
      'created', not coalesce(existed, false), 'required', coalesce(target_required, true),
      'active', coalesce(target_active, true), 'platform', true));
  return jsonb_build_object('key', normalized_key);
end;
$function$;
revoke all on function public.save_platform_onboarding_document_type(text, text, text, boolean, boolean, integer) from public, anon;
grant execute on function public.save_platform_onboarding_document_type(text, text, text, boolean, boolean, integer) to authenticated;

-- ------------------------------------------------------------------ drafts

create table if not exists public.organization_onboarding_drafts (
  organization_id uuid primary key references public.organizations (id),
  data jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object'),
  documents jsonb not null default '{}'::jsonb check (jsonb_typeof(documents) = 'object'),
  version integer not null default 1 check (version > 0),
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now()
);
alter table public.organization_onboarding_drafts enable row level security;
alter table public.organization_onboarding_drafts force row level security;

-- The onboarding owner's organization, after the same checks the onboarding context used.
create or replace function app_private.require_onboarding_owner(target_editable boolean)
 returns uuid
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare organization_id uuid;
begin
  select organization_row.id into organization_id
  from public.profiles profile_row
  join public.organizations organization_row
    on organization_row.id = profile_row.organization_id
   and organization_row.primary_owner_id = profile_row.id
   and organization_row.deleted_at is null
   and organization_row.status = any (
     case when target_editable
       then array['ONBOARDING', 'CHANGES_REQUIRED']::public.tenant_status[]
       else array['ONBOARDING', 'UNDER_REVIEW', 'CHANGES_REQUIRED']::public.tenant_status[]
     end)
  where profile_row.id = auth.uid()
    and profile_row.active
    and profile_row.deleted_at is null
    and exists (
      select 1
      from public.user_role_assignments assignment_row
      join public.roles role_row
        on role_row.id = assignment_row.role_id
       and role_row.organization_id = assignment_row.organization_id
      where assignment_row.organization_id = organization_row.id
        and assignment_row.user_id = profile_row.id
        and assignment_row.active
        and assignment_row.data_scope = 'ORGANIZATION'
        and role_row.role_key = 'business_owner'
    );
  if organization_id is null or not app_private.mfa_policy_satisfied(organization_id) then
    raise exception using errcode = '42501', message = 'ONBOARDING_OWNER_REQUIRED';
  end if;
  return organization_id;
end;
$function$;
revoke all on function app_private.require_onboarding_owner(boolean) from public;
grant execute on function app_private.require_onboarding_owner(boolean) to authenticated;

-- Everything the owner's onboarding screens need, in one call.
create or replace function public.get_tenant_onboarding_state()
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare target_org uuid := app_private.require_onboarding_owner(false);
declare organization_row public.organizations%rowtype;
declare latest public.organization_onboarding_submissions%rowtype;
declare draft public.organization_onboarding_drafts%rowtype;
declare seeded_data jsonb;
declare seeded_documents jsonb;
begin
  select * into organization_row from public.organizations where id = target_org;
  select * into latest
  from public.organization_onboarding_submissions
  where organization_id = target_org
  order by version desc
  limit 1;
  select * into draft from public.organization_onboarding_drafts where organization_id = target_org;

  if draft.organization_id is null then
    -- First visit, or a draft from before drafts existed: start from what we know.
    seeded_data := jsonb_strip_nulls(jsonb_build_object(
      'organization_name', organization_row.name,
      'legal_name', organization_row.legal_name,
      'gst_number', organization_row.gst_number,
      'primary_email', organization_row.contact_email,
      'primary_phone', organization_row.primary_phone,
      'registered_address', jsonb_strip_nulls(jsonb_build_object(
        'city', organization_row.city, 'state', organization_row.state,
        'country', coalesce(organization_row.country, 'India'))),
      'dealer', jsonb_strip_nulls(jsonb_build_object(
        'oem', organization_row.dealer_oem, 'dealer_code', organization_row.dealer_code))
    )) || coalesce(latest.dealer_information, '{}'::jsonb);
    select coalesce(jsonb_object_agg(document_row.document_type, document_row.object_file_id), '{}'::jsonb)
      into seeded_documents
    from public.organization_onboarding_documents document_row
    where document_row.submission_id = latest.id;
  end if;

  return jsonb_build_object(
    'organization', jsonb_build_object(
      'id', organization_row.id,
      'name', organization_row.name,
      'status', organization_row.status
    ),
    'draft', jsonb_build_object(
      'data', coalesce(draft.data, seeded_data),
      'documents', coalesce(draft.documents, seeded_documents, '{}'::jsonb),
      'version', coalesce(draft.version, 0),
      'updated_at', draft.updated_at
    ),
    'files', coalesce((
      select jsonb_object_agg(file_row.id, jsonb_build_object(
        'file_name', file_row.original_file_name,
        'mime_type', file_row.mime_type,
        'size_bytes', file_row.size_bytes))
      from public.object_files file_row
      where file_row.organization_id = target_org
        and file_row.resource_type = 'organization'
        and file_row.deleted_at is null
        and file_row.id::text in (
          select jsonb_each_text.value
          from jsonb_each_text(coalesce(draft.documents, seeded_documents, '{}'::jsonb)))
    ), '{}'::jsonb),
    'document_types', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', type_row.key, 'label', type_row.label, 'description', type_row.description,
        'required', type_row.required) order by type_row.sort_order, type_row.label)
      from public.platform_onboarding_document_types type_row
      where type_row.active
    ), '[]'::jsonb),
    'latest_submission', case when latest.id is null then null else jsonb_build_object(
      'id', latest.id,
      'version', latest.version,
      'status', latest.status,
      'submitted_at', latest.submitted_at,
      'reviewed_at', latest.reviewed_at,
      'review_note', latest.review_note,
      'documents', coalesce((
        select jsonb_agg(jsonb_build_object(
          'document_type', document_row.document_type,
          'object_file_id', document_row.object_file_id,
          'review_status', document_row.review_status,
          'review_note', document_row.review_note))
        from public.organization_onboarding_documents document_row
        where document_row.submission_id = latest.id
      ), '[]'::jsonb)
    ) end,
    'support', (select value from public.platform_settings where key = 'support_contact'),
    'review_days', (select value from public.platform_settings where key = 'onboarding_review_days')
  );
end;
$function$;
revoke all on function public.get_tenant_onboarding_state() from public, anon;
grant execute on function public.get_tenant_onboarding_state() to authenticated;

create or replace function app_private.valid_onboarding_documents(target_org uuid, target_documents jsonb)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select jsonb_typeof(target_documents) = 'object'
    and not exists (
      select 1
      from jsonb_each_text(target_documents) document_entry
      left join public.platform_onboarding_document_types type_row
        on type_row.key = document_entry.key and type_row.active
      left join public.object_files file_row
        on document_entry.value ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       and file_row.id = document_entry.value::uuid
       and file_row.organization_id = target_org
       and file_row.resource_type = 'organization'
       and file_row.resource_id = target_org
       and file_row.deleted_at is null
       and file_row.mime_type in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')
       and file_row.size_bytes between 1 and 26214400
      where type_row.key is null or file_row.id is null
    );
$function$;
revoke all on function app_private.valid_onboarding_documents(uuid, jsonb) from public;
grant execute on function app_private.valid_onboarding_documents(uuid, jsonb) to authenticated;

create or replace function public.save_tenant_onboarding_draft(
  target_data jsonb,
  target_documents jsonb,
  target_version integer
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare target_org uuid := app_private.require_onboarding_owner(true);
declare current_version integer;
declare next_version integer;
begin
  if jsonb_typeof(target_data) <> 'object'
    or octet_length(target_data::text) > 20000
    or exists (
      select 1 from jsonb_object_keys(target_data) data_key
      where data_key not in (
        'organization_name', 'legal_name', 'gst_number', 'business_type', 'pan', 'website',
        'primary_email', 'primary_phone', 'registered_address', 'authorized_contact',
        'dealer', 'billing')
    )
    or not app_private.valid_onboarding_documents(target_org, coalesce(target_documents, '{}'::jsonb))
  then
    raise exception using errcode = '22023', message = 'INVALID_ONBOARDING_DRAFT';
  end if;
  select version into current_version
  from public.organization_onboarding_drafts
  where organization_id = target_org
  for update;
  if coalesce(current_version, 0) <> coalesce(target_version, 0) then
    raise exception using errcode = 'PT409', message = 'ONBOARDING_DRAFT_CONFLICT';
  end if;
  next_version := coalesce(current_version, 0) + 1;
  insert into public.organization_onboarding_drafts (
    organization_id, data, documents, version, updated_by, updated_at
  ) values (
    target_org, target_data, coalesce(target_documents, '{}'::jsonb), next_version, auth.uid(), now()
  )
  on conflict (organization_id) do update set
    data = excluded.data,
    documents = excluded.documents,
    version = excluded.version,
    updated_by = excluded.updated_by,
    updated_at = excluded.updated_at;
  return jsonb_build_object('version', next_version, 'saved_at', now());
end;
$function$;
revoke all on function public.save_tenant_onboarding_draft(jsonb, jsonb, integer) from public, anon;
grant execute on function public.save_tenant_onboarding_draft(jsonb, jsonb, integer) to authenticated;

-- What a complete onboarding must contain, as the list of missing items (empty = ready).
-- Submissions from before the stepper used flat keys (contact_email, a one-line
-- registered_address, manufacturer_names); they are read through the same names so an old
-- submission is not reported as missing what it does contain.
drop function if exists app_private.onboarding_missing_items(jsonb, jsonb);
create or replace function app_private.onboarding_missing_items(source_data jsonb, target_documents jsonb)
 returns text[]
 language sql
 stable security definer
 set search_path to ''
as $function$
  with normalized as (
    select source_data
      || jsonb_strip_nulls(jsonb_build_object(
        'primary_email', coalesce(source_data->>'primary_email', source_data->>'contact_email'),
        'primary_phone', coalesce(source_data->>'primary_phone', source_data->>'contact_phone')))
      || case when jsonb_typeof(source_data->'registered_address') = 'string'
           and char_length(btrim(source_data->>'registered_address')) >= 10
         then jsonb_build_object('registered_address', jsonb_build_object(
           'line1', source_data->>'registered_address', 'city', 'legacy', 'state', 'legacy',
           'pin', '100000'))
         else '{}'::jsonb end
      || case when source_data->'dealer' is null and source_data ? 'oem'
         then jsonb_build_object('dealer', jsonb_strip_nulls(jsonb_build_object(
           'oem', source_data->>'oem', 'dealer_code', source_data->>'dealer_code',
           'branch_count', source_data->'branch_count',
           'main_showroom', source_data->>'main_showroom')))
         else '{}'::jsonb end
      || case when source_data #>> '{dealer,oem}' is null and not source_data ? 'oem'
           and jsonb_typeof(source_data->'manufacturer_names') = 'array'
           and jsonb_array_length(source_data->'manufacturer_names') > 0
         then jsonb_build_object('dealer', coalesce(source_data->'dealer', '{}'::jsonb)
           || jsonb_build_object('oem', source_data->'manufacturer_names'->>0))
         else '{}'::jsonb end
      || case when source_data->'authorized_contact' is null and source_data ? 'contact_email'
         then jsonb_build_object('authorized_contact', jsonb_build_object(
           'name', 'legacy', 'email', source_data->>'contact_email'))
         else '{}'::jsonb end
      as target_data
  )
  select array_remove(array[
    case when char_length(btrim(coalesce(target_data->>'organization_name', ''))) not between 2 and 160
      then 'Dealership name' end,
    case when char_length(btrim(coalesce(target_data->>'legal_name', ''))) not between 2 and 200
      then 'Legal name' end,
    case when upper(btrim(coalesce(target_data->>'gst_number', '')))
        !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'
      then 'GSTIN' end,
    case when nullif(btrim(coalesce(target_data->>'pan', '')), '') is not null
        and upper(btrim(target_data->>'pan')) !~ '^[A-Z]{5}[0-9]{4}[A-Z]$'
      then 'PAN (format)' end,
    case when lower(btrim(coalesce(target_data->>'primary_email', '')))
        !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
      then 'Primary email' end,
    case when char_length(regexp_replace(coalesce(target_data->>'primary_phone', ''), '\D', '', 'g')) < 10
      then 'Primary phone' end,
    case when char_length(btrim(coalesce(target_data #>> '{registered_address,line1}', ''))) < 3
      then 'Registered address' end,
    case when char_length(btrim(coalesce(target_data #>> '{registered_address,city}', ''))) < 2
      then 'City' end,
    case when char_length(btrim(coalesce(target_data #>> '{registered_address,state}', ''))) < 2
      then 'State' end,
    case when coalesce(target_data #>> '{registered_address,pin}', '') !~ '^[1-9][0-9]{5}$'
      then 'PIN code' end,
    case when char_length(btrim(coalesce(target_data #>> '{authorized_contact,name}', ''))) < 2
      then 'Authorised contact name' end,
    case when lower(btrim(coalesce(target_data #>> '{authorized_contact,email}', '')))
        !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
      then 'Authorised contact email' end,
    case when char_length(btrim(coalesce(target_data #>> '{dealer,oem}', ''))) < 2
      then 'OEM / brand' end
  ], null) || coalesce((
    select array_agg(type_row.label order by type_row.sort_order)
    from public.platform_onboarding_document_types type_row
    where type_row.active and type_row.required
      and coalesce(target_documents ->> type_row.key, '') = ''
  ), '{}'::text[])
  from normalized;
$function$;
revoke all on function app_private.onboarding_missing_items(jsonb, jsonb) from public;
grant execute on function app_private.onboarding_missing_items(jsonb, jsonb) to authenticated;

create or replace function public.submit_tenant_onboarding_draft(target_request_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare target_org uuid := app_private.require_onboarding_owner(true);
declare organization_row public.organizations%rowtype;
declare draft public.organization_onboarding_drafts%rowtype;
declare previous_submission uuid;
declare missing text[];
declare created_submission_id uuid;
declare next_version integer;
declare data jsonb;
begin
  select * into organization_row from public.organizations where id = target_org for update;
  select * into draft from public.organization_onboarding_drafts where organization_id = target_org for update;
  if draft.organization_id is null then
    raise exception using errcode = '22023', message = 'ONBOARDING_DRAFT_MISSING';
  end if;
  data := draft.data;
  missing := app_private.onboarding_missing_items(data, draft.documents);
  if cardinality(missing) > 0 then
    raise exception using errcode = '22023', message = 'ONBOARDING_INCOMPLETE',
      detail = array_to_string(missing, ', ');
  end if;
  if not app_private.valid_onboarding_documents(target_org, draft.documents) then
    raise exception using errcode = '23514', message = 'ONBOARDING_DOCUMENTS_INVALID';
  end if;

  select id into previous_submission
  from public.organization_onboarding_submissions
  where organization_id = target_org
  order by version desc
  limit 1;
  select coalesce(max(version), 0) + 1 into next_version
  from public.organization_onboarding_submissions
  where organization_id = target_org;

  insert into public.organization_onboarding_submissions (
    organization_id, version, organization_name, legal_name, gst_number,
    dealer_information, status, submitted_by, submitted_at
  ) values (
    target_org, next_version, btrim(data->>'organization_name'), btrim(data->>'legal_name'),
    upper(btrim(data->>'gst_number')),
    data - 'organization_name' - 'legal_name' - 'gst_number',
    'SUBMITTED', auth.uid(), now()
  ) returning id into created_submission_id;

  -- A file the reviewer already accepted stays accepted; only replacements need a new look.
  insert into public.organization_onboarding_documents (
    organization_id, submission_id, document_type, object_file_id, review_status
  )
  select target_org, created_submission_id, document_entry.key, document_entry.value::uuid,
    coalesce((
      select 'ACCEPTED'
      from public.organization_onboarding_documents earlier
      where earlier.submission_id = previous_submission
        and earlier.object_file_id = document_entry.value::uuid
        and earlier.review_status = 'ACCEPTED'
    ), 'UPLOADED')
  from jsonb_each_text(draft.documents) document_entry
  where document_entry.value <> '';

  update public.organizations set
    name = btrim(data->>'organization_name'),
    legal_name = btrim(data->>'legal_name'),
    gst_number = upper(btrim(data->>'gst_number')),
    contact_email = lower(btrim(data->>'primary_email')),
    primary_phone = left(btrim(data->>'primary_phone'), 20),
    city = left(btrim(data #>> '{registered_address,city}'), 80),
    state = left(btrim(data #>> '{registered_address,state}'), 80),
    country = left(coalesce(nullif(btrim(data #>> '{registered_address,country}'), ''), 'India'), 80),
    dealer_oem = left(btrim(data #>> '{dealer,oem}'), 120),
    dealer_code = left(nullif(btrim(coalesce(data #>> '{dealer,dealer_code}', '')), ''), 60),
    status = 'UNDER_REVIEW',
    updated_at = now()
  where id = target_org;
  insert into public.tenant_status_history (
    organization_id, from_status, to_status, changed_by, reason
  ) values (
    target_org, organization_row.status, 'UNDER_REVIEW', auth.uid(),
    format('Business Owner submitted onboarding (version %s)', next_version)
  );
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    target_org, auth.uid(), 'tenant.onboarding_submitted',
    'organization_onboarding_submission', created_submission_id::text, target_request_id,
    jsonb_build_object('version', next_version,
      'document_count', (select count(*) from jsonb_object_keys(draft.documents)))
  );
  return jsonb_build_object(
    'submission_id', created_submission_id,
    'version', next_version,
    'status', 'UNDER_REVIEW',
    'organization_name', btrim(data->>'organization_name')
  );
end;
$function$;
revoke all on function public.submit_tenant_onboarding_draft(uuid) from public, anon;
grant execute on function public.submit_tenant_onboarding_draft(uuid) to authenticated;

-- Super Admin emails for "a dealership submitted onboarding".
create or replace function public.list_platform_admin_contacts()
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  return coalesce((
    select jsonb_agg(distinct jsonb_build_object('email', lower(profile_row.email), 'full_name', profile_row.full_name))
    from public.user_role_assignments assignment_row
    join public.roles role_row
      on role_row.id = assignment_row.role_id
     and role_row.organization_id is null
     and role_row.role_key = 'super_admin'
    join public.profiles profile_row on profile_row.id = assignment_row.user_id
    where assignment_row.active
      and assignment_row.data_scope = 'PLATFORM'
      and profile_row.organization_id is null
      and profile_row.active
      and profile_row.deleted_at is null
  ), '[]'::jsonb);
end;
$function$;
revoke all on function public.list_platform_admin_contacts() from public, anon, authenticated;
grant execute on function public.list_platform_admin_contacts() to service_role;

-- ------------------------------------------------------------------ review

drop function if exists public.review_tenant_onboarding(uuid, text, text, uuid);
create or replace function public.review_tenant_onboarding(
  target_submission_id uuid,
  target_decision text,
  target_review_note text,
  target_request_id uuid,
  target_document_reviews jsonb default '[]'::jsonb
)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare submission_row public.organization_onboarding_submissions%rowtype;
declare organization_row public.organizations%rowtype;
declare next_tenant_status public.tenant_status;
declare next_submission_status text;
declare normalized_note text := btrim(coalesce(target_review_note, ''));
declare owner_row public.profiles%rowtype;
begin
  perform app_private.require_platform_admin();
  if target_decision not in ('APPROVE', 'REQUEST_CHANGES', 'REJECT')
    or char_length(normalized_note) > 1000
    or char_length(normalized_note) < (case when target_decision = 'APPROVE' then 5 else 10 end)
    or jsonb_typeof(coalesce(target_document_reviews, '[]'::jsonb)) <> 'array'
    or exists (
      select 1
      from jsonb_to_recordset(coalesce(target_document_reviews, '[]'::jsonb))
        as review_row(document_type text, status text, note text)
      where review_row.status not in ('ACCEPTED', 'CHANGES_REQUIRED')
        or char_length(coalesce(review_row.note, '')) > 500
    )
  then
    raise exception using errcode = '22023', message = 'INVALID_ONBOARDING_DECISION';
  end if;
  select * into submission_row
  from public.organization_onboarding_submissions
  where id = target_submission_id
    and status = 'SUBMITTED'
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'SUBMITTED_ONBOARDING_NOT_FOUND';
  end if;
  select * into organization_row
  from public.organizations
  where id = submission_row.organization_id
    and status = 'UNDER_REVIEW'
    and deleted_at is null
  for update;
  if not found then
    raise exception using errcode = '23514', message = 'TENANT_NOT_UNDER_REVIEW';
  end if;
  next_tenant_status := case target_decision
    when 'APPROVE' then 'ACTIVE'::public.tenant_status
    when 'REQUEST_CHANGES' then 'CHANGES_REQUIRED'::public.tenant_status
    else 'REJECTED'::public.tenant_status
  end;
  next_submission_status := case target_decision
    when 'APPROVE' then 'APPROVED'
    when 'REQUEST_CHANGES' then 'CHANGES_REQUIRED'
    else 'REJECTED'
  end;

  -- Per-document decisions; approval accepts every document.
  update public.organization_onboarding_documents document_row set
    review_status = case
      when target_decision = 'APPROVE' then 'ACCEPTED'
      else coalesce(review_row.status, document_row.review_status)
    end,
    review_note = case
      when target_decision = 'APPROVE' then null
      else coalesce(nullif(btrim(review_row.note), ''), document_row.review_note)
    end
  from public.organization_onboarding_documents source_row
  left join jsonb_to_recordset(coalesce(target_document_reviews, '[]'::jsonb))
    as review_row(document_type text, status text, note text)
    on review_row.document_type = source_row.document_type
  where document_row.id = source_row.id
    and source_row.submission_id = submission_row.id;

  update public.organization_onboarding_submissions
  set status = next_submission_status,
      reviewed_by = auth.uid(),
      reviewed_at = now(),
      review_note = normalized_note
  where id = submission_row.id;
  update public.organizations
  set status = next_tenant_status, updated_at = now()
  where id = organization_row.id;
  insert into public.tenant_status_history (
    organization_id, from_status, to_status, changed_by, reason
  ) values (
    organization_row.id, 'UNDER_REVIEW', next_tenant_status, auth.uid(), normalized_note
  );
  insert into public.audit_logs (
    organization_id, actor_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    organization_row.id, auth.uid(),
    case target_decision
      when 'APPROVE' then 'tenant.onboarding_approved'
      when 'REQUEST_CHANGES' then 'tenant.onboarding_changes_requested'
      else 'tenant.onboarding_rejected'
    end,
    'organization_onboarding_submission', submission_row.id::text,
    target_request_id, jsonb_build_object(
      'decision', target_decision,
      'version', submission_row.version,
      'documents_flagged', (
        select count(*) from jsonb_to_recordset(coalesce(target_document_reviews, '[]'::jsonb))
          as review_row(document_type text, status text, note text)
        where review_row.status = 'CHANGES_REQUIRED'),
      'platform', true)
  );
  select * into owner_row from public.profiles where id = organization_row.primary_owner_id;
  return jsonb_build_object(
    'submission_id', submission_row.id,
    'organization_id', organization_row.id,
    'organization_name', organization_row.name,
    'status', next_tenant_status,
    'decision', target_decision,
    'review_note', normalized_note,
    'owner_email', lower(owner_row.email),
    'owner_name', owner_row.full_name,
    'flagged_documents', coalesce((
      select jsonb_agg(jsonb_build_object('label', type_row.label, 'note', document_row.review_note))
      from public.organization_onboarding_documents document_row
      join public.platform_onboarding_document_types type_row on type_row.key = document_row.document_type
      where document_row.submission_id = submission_row.id
        and document_row.review_status = 'CHANGES_REQUIRED'
    ), '[]'::jsonb)
  );
end;
$function$;
revoke all on function public.review_tenant_onboarding(uuid, text, text, uuid, jsonb) from public, anon;
grant execute on function public.review_tenant_onboarding(uuid, text, text, uuid, jsonb) to authenticated, service_role;

create or replace function public.get_platform_onboarding_review_page(
  target_search text default null,
  target_status text default 'SUBMITTED',
  target_sort text default 'submitted_desc',
  target_page integer default 1,
  target_page_size integer default 25
)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare page_size integer := case when target_page_size in (25, 50, 100) then target_page_size else 25 end;
declare page_number integer := greatest(coalesce(target_page, 1), 1);
declare search_text text := nullif(btrim(coalesce(target_search, '')), '');
declare status_filter text := nullif(upper(btrim(coalesce(target_status, ''))), '');
declare sort_key text := coalesce(target_sort, 'submitted_desc');
declare result jsonb;
begin
  perform app_private.require_platform_admin();
  if status_filter = 'ALL' then status_filter := null; end if;
  if sort_key not in ('submitted_desc', 'submitted_asc', 'dealership_asc', 'dealership_desc') then
    raise exception using errcode = '22023', message = 'INVALID_SORT';
  end if;
  with filtered as materialized (
    select submission_row.*
    from public.organization_onboarding_submissions submission_row
    where (status_filter is null or submission_row.status = status_filter)
      and (search_text is null
        or submission_row.organization_name ilike '%' || search_text || '%'
        or submission_row.legal_name ilike '%' || search_text || '%'
        or submission_row.gst_number ilike '%' || search_text || '%')
  ), page_rows as (
    select * from filtered
    order by
      case when sort_key = 'submitted_desc' then submitted_at end desc,
      case when sort_key = 'submitted_asc' then submitted_at end asc,
      case when sort_key = 'dealership_asc' then organization_name end asc,
      case when sort_key = 'dealership_desc' then organization_name end desc,
      id
    limit page_size offset (page_number - 1) * page_size
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'kpis', (
      select jsonb_build_object(
        'submitted', count(*) filter (where status = 'SUBMITTED'),
        'changes_required', count(*) filter (where status = 'CHANGES_REQUIRED'),
        'approved', count(*) filter (where status = 'APPROVED'),
        'rejected', count(*) filter (where status = 'REJECTED'),
        'oldest_waiting_at', min(submitted_at) filter (where status = 'SUBMITTED'))
      from public.organization_onboarding_submissions
    ),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', page_rows.id,
        'organization_id', page_rows.organization_id,
        'version', page_rows.version,
        'organization_name', page_rows.organization_name,
        'legal_name', page_rows.legal_name,
        'gst_number', page_rows.gst_number,
        'status', page_rows.status,
        'submitted_at', page_rows.submitted_at,
        'reviewed_at', page_rows.reviewed_at,
        'review_note', page_rows.review_note,
        'owner', (
          select jsonb_build_object('id', owner_row.id, 'full_name', owner_row.full_name, 'email', owner_row.email)
          from public.organizations organization_row
          join public.profiles owner_row on owner_row.id = organization_row.primary_owner_id
          where organization_row.id = page_rows.organization_id
        ),
        'reviewer', (select full_name from public.profiles where id = page_rows.reviewed_by),
        'document_count', (
          select count(*) from public.organization_onboarding_documents document_row
          where document_row.submission_id = page_rows.id),
        'missing_items', to_jsonb(app_private.onboarding_missing_items(
          page_rows.dealer_information || jsonb_build_object(
            'organization_name', page_rows.organization_name,
            'legal_name', page_rows.legal_name,
            'gst_number', page_rows.gst_number),
          coalesce((
            select jsonb_object_agg(document_row.document_type, document_row.object_file_id)
            from public.organization_onboarding_documents document_row
            where document_row.submission_id = page_rows.id), '{}'::jsonb)))
      ) order by
        case when sort_key = 'submitted_desc' then page_rows.submitted_at end desc,
        case when sort_key = 'submitted_asc' then page_rows.submitted_at end asc,
        case when sort_key = 'dealership_asc' then page_rows.organization_name end asc,
        case when sort_key = 'dealership_desc' then page_rows.organization_name end desc,
        page_rows.id)
      from page_rows
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$function$;
revoke all on function public.get_platform_onboarding_review_page(text, text, text, integer, integer) from public, anon;
grant execute on function public.get_platform_onboarding_review_page(text, text, text, integer, integer) to authenticated;

create or replace function public.get_platform_onboarding_review_detail(target_submission_id uuid)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare submission_row public.organization_onboarding_submissions%rowtype;
declare previous_submission uuid;
begin
  perform app_private.require_platform_admin();
  select * into submission_row from public.organization_onboarding_submissions where id = target_submission_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'ONBOARDING_SUBMISSION_NOT_FOUND';
  end if;
  select id into previous_submission
  from public.organization_onboarding_submissions
  where organization_id = submission_row.organization_id and version < submission_row.version
  order by version desc limit 1;
  return jsonb_build_object(
    'submission', jsonb_build_object(
      'id', submission_row.id,
      'organization_id', submission_row.organization_id,
      'version', submission_row.version,
      'organization_name', submission_row.organization_name,
      'legal_name', submission_row.legal_name,
      'gst_number', submission_row.gst_number,
      'data', submission_row.dealer_information,
      'status', submission_row.status,
      'submitted_at', submission_row.submitted_at,
      'submitted_by', (select full_name from public.profiles where id = submission_row.submitted_by),
      'reviewed_at', submission_row.reviewed_at,
      'reviewed_by', (select full_name from public.profiles where id = submission_row.reviewed_by),
      'review_note', submission_row.review_note
    ),
    'organization', (
      select jsonb_build_object(
        'id', organization_row.id, 'name', organization_row.name, 'slug', organization_row.slug,
        'status', organization_row.status, 'created_at', organization_row.created_at,
        'plan', (select name from public.subscription_plans where id = organization_row.plan_id),
        'owner', (
          select jsonb_build_object('id', owner_row.id, 'full_name', owner_row.full_name,
            'email', owner_row.email, 'phone', owner_row.phone,
            'mfa_enrolled', (app_private.account_state(owner_row.id)->>'mfa_enrolled')::boolean)
          from public.profiles owner_row where owner_row.id = organization_row.primary_owner_id))
      from public.organizations organization_row
      where organization_row.id = submission_row.organization_id
    ),
    'documents', coalesce((
      select jsonb_agg(jsonb_build_object(
        'document_type', type_row.key,
        'label', type_row.label,
        'required', type_row.required and type_row.active,
        'object_file_id', document_row.object_file_id,
        'file_name', file_row.original_file_name,
        'mime_type', file_row.mime_type,
        'size_bytes', file_row.size_bytes,
        'uploaded_at', file_row.created_at,
        'review_status', document_row.review_status,
        'review_note', document_row.review_note,
        'unchanged_from_previous', exists (
          select 1 from public.organization_onboarding_documents earlier
          where earlier.submission_id = previous_submission
            and earlier.object_file_id = document_row.object_file_id)
      ) order by type_row.sort_order, type_row.label)
      from public.platform_onboarding_document_types type_row
      left join public.organization_onboarding_documents document_row
        on document_row.document_type = type_row.key
       and document_row.submission_id = submission_row.id
      left join public.object_files file_row on file_row.id = document_row.object_file_id
      where document_row.id is not null or (type_row.active and type_row.required)
    ), '[]'::jsonb),
    'missing_items', to_jsonb(app_private.onboarding_missing_items(
      submission_row.dealer_information || jsonb_build_object(
        'organization_name', submission_row.organization_name,
        'legal_name', submission_row.legal_name,
        'gst_number', submission_row.gst_number),
      coalesce((
        select jsonb_object_agg(document_row.document_type, document_row.object_file_id)
        from public.organization_onboarding_documents document_row
        where document_row.submission_id = submission_row.id), '{}'::jsonb))),
    'versions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', version_row.id,
        'version', version_row.version,
        'status', version_row.status,
        'submitted_at', version_row.submitted_at,
        'reviewed_at', version_row.reviewed_at,
        'review_note', version_row.review_note,
        'reviewer', (select full_name from public.profiles where id = version_row.reviewed_by)
      ) order by version_row.version desc)
      from public.organization_onboarding_submissions version_row
      where version_row.organization_id = submission_row.organization_id
    ), '[]'::jsonb)
  );
end;
$function$;
revoke all on function public.get_platform_onboarding_review_detail(uuid) from public, anon;
grant execute on function public.get_platform_onboarding_review_detail(uuid) to authenticated;
