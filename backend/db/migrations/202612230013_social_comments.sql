-- Comments & Reviews for the Digital Marketing desk (owner plan 2026-12-22): Facebook, Instagram and
-- YouTube comments and Google reviews in one list. AI reads each as positive, neutral or negative
-- (free); a positive one is answered automatically by the Manager's rule, a negative one only ever
-- gets a draft a person sends. A keyword comment on Facebook or Instagram can get a private message.
-- Desk pages read and write through the functions here; the worker and webhook use the service ones.

create table if not exists public.social_keyword_dm_rules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  name text not null check (char_length(btrim(name)) between 2 and 80),
  keywords text[] not null check (cardinality(keywords) between 1 and 20),
  post_scope text not null default 'ALL' check (post_scope in ('ALL', 'CHOSEN')),
  post_ids uuid[] not null default '{}' check (cardinality(post_ids) <= 50),
  dm_text text not null check (char_length(btrim(dm_text)) between 2 and 900),
  public_reply text check (public_reply is null or char_length(btrim(public_reply)) between 2 and 500),
  active boolean not null default true,
  version bigint not null default 1,
  created_by uuid references public.profiles (id),
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (post_scope = 'ALL' or cardinality(post_ids) > 0)
);
create index if not exists social_keyword_dm_rules_org_idx
  on public.social_keyword_dm_rules (organization_id) where deleted_at is null;

create table if not exists public.social_reply_rules (
  organization_id uuid not null references public.organizations (id),
  platform text not null check (platform in ('FACEBOOK', 'INSTAGRAM', 'YOUTUBE', 'GOOGLE_BUSINESS_PROFILE')),
  sentiment text not null check (sentiment in ('POSITIVE', 'NEUTRAL', 'NEGATIVE')),
  mode text not null check (mode in ('AUTO', 'DRAFT', 'OFF')),
  instructions text not null check (char_length(instructions) <= 1000),
  sign_off text check (sign_off is null or char_length(sign_off) <= 80),
  version bigint not null default 1,
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now(),
  primary key (organization_id, platform, sentiment),
  -- An unhappy customer is always answered by a person (owner decision 2026-12-22).
  constraint social_reply_rules_negative_needs_a_person check (sentiment <> 'NEGATIVE' or mode <> 'AUTO')
);

create table if not exists public.social_comment_syncs (
  connected_account_id uuid primary key references public.connected_accounts (id),
  organization_id uuid not null references public.organizations (id),
  first_synced_at timestamptz not null default now(),
  last_synced_at timestamptz,
  last_error_code text check (last_error_code is null or last_error_code ~ '^[A-Z0-9_]{3,80}$'),
  updated_at timestamptz not null default now()
);

create table if not exists public.social_comments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id),
  branch_id uuid references public.branches (id),
  connected_account_id uuid not null references public.connected_accounts (id),
  platform text not null check (platform in ('FACEBOOK', 'INSTAGRAM', 'YOUTUBE', 'GOOGLE_BUSINESS_PROFILE')),
  external_id text not null check (char_length(external_id) between 1 and 400),
  parent_external_id text,
  social_post_id uuid references public.social_posts (id),
  external_post_id text,
  post_text text check (post_text is null or char_length(post_text) <= 500),
  permalink text check (permalink is null or permalink ~ '^https://'),
  author_name text,
  author_external_id text,
  body text not null default '' check (char_length(body) <= 5000),
  rating smallint check (rating between 1 and 5),
  commented_at timestamptz not null,
  sentiment text check (sentiment in ('POSITIVE', 'NEUTRAL', 'NEGATIVE')),
  sentiment_source text check (sentiment_source in ('STARS', 'AI', 'NONE')),
  status text not null default 'NEW'
    check (status in ('NEW', 'NEEDS_REPLY', 'SENDING', 'AUTO_REPLIED', 'REPLIED', 'IGNORED', 'FAILED')),
  draft_reply text check (draft_reply is null or char_length(draft_reply) <= 2000),
  ai_written_at timestamptz,
  ai_error_code text check (ai_error_code is null or ai_error_code ~ '^[A-Z0-9_]{3,80}$'),
  reply_body text check (reply_body is null or char_length(reply_body) <= 4000),
  reply_automatic boolean not null default false,
  replied_by uuid references public.profiles (id),
  replied_at timestamptz,
  reply_external_id text,
  reply_error_code text check (reply_error_code is null or reply_error_code ~ '^[A-Z0-9_]{3,80}$'),
  dm_rule_id uuid references public.social_keyword_dm_rules (id),
  dm_started_at timestamptz,
  dm_sent_at timestamptz,
  dm_error_code text check (dm_error_code is null or dm_error_code ~ '^[A-Z0-9_]{3,80}$'),
  attempts integer not null default 0,
  next_attempt_at timestamptz,
  lease_token text,
  lease_until timestamptz,
  alerted_at timestamptz,
  version bigint not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (connected_account_id, external_id)
);
create index if not exists social_comments_org_time_idx
  on public.social_comments (organization_id, commented_at desc, id);
create index if not exists social_comments_org_status_idx
  on public.social_comments (organization_id, status, commented_at desc);
create index if not exists social_comments_org_platform_idx
  on public.social_comments (organization_id, platform, commented_at desc);
create index if not exists social_comments_work_idx
  on public.social_comments (coalesce(next_attempt_at, created_at)) where status in ('NEW', 'SENDING');
create index if not exists social_comments_dm_person_idx
  on public.social_comments (connected_account_id, external_post_id, author_external_id)
  where dm_started_at is not null;
create index if not exists social_comments_replied_by_idx
  on public.social_comments (organization_id, replied_by, replied_at) where replied_by is not null;
create index if not exists social_comments_body_trgm on public.social_comments using gin (body public.gin_trgm_ops);
create index if not exists social_comments_author_trgm
  on public.social_comments using gin (author_name public.gin_trgm_ops);

alter table public.social_comments enable row level security;
alter table public.social_reply_rules enable row level security;
alter table public.social_keyword_dm_rules enable row level security;
alter table public.social_comment_syncs enable row level security;
revoke all on public.social_comments, public.social_reply_rules, public.social_keyword_dm_rules,
  public.social_comment_syncs from public, anon, authenticated;
grant all on public.social_comments, public.social_reply_rules, public.social_keyword_dm_rules,
  public.social_comment_syncs to service_role;

-- ------------------------------------------------------------------ helpers
-- The dealership's rule, or what the CRM starts with.
create or replace function app_private.social_reply_rule(target_organization_id uuid, target_platform text, target_sentiment text)
returns jsonb language sql stable security definer set search_path to '' as $$
  select coalesce(
    (select jsonb_build_object('platform', rule_row.platform, 'sentiment', rule_row.sentiment, 'mode', rule_row.mode,
        'instructions', rule_row.instructions, 'sign_off', rule_row.sign_off, 'version', rule_row.version)
      from public.social_reply_rules rule_row
      where rule_row.organization_id = target_organization_id and rule_row.platform = target_platform
        and rule_row.sentiment = target_sentiment),
    jsonb_build_object('platform', target_platform, 'sentiment', target_sentiment,
      'mode', case when target_sentiment = 'POSITIVE' then 'AUTO' else 'DRAFT' end,
      'instructions', case target_sentiment
        when 'POSITIVE' then 'Thank them warmly for what they said and invite them to visit the showroom.'
        when 'NEGATIVE' then 'Say sorry for the trouble. Ask them to message us or call the showroom so we can put it right. Never argue.'
        else 'Answer politely. If they ask about a car, ask them to message us so our team can help.' end,
      'sign_off', null, 'version', 0));
$$;

-- Letters and digits only, single spaces, with a space at each end: whole-word matching.
create or replace function app_private.keyword_form(target_text text)
returns text language sql immutable set search_path to '' as $$
  select ' ' || btrim(regexp_replace(lower(coalesce(target_text, '')), '[^[:alnum:]]+', ' ', 'g')) || ' ';
$$;

create or replace function app_private.comment_keyword_rule(
  target_organization_id uuid, target_post_id uuid, target_body text)
returns uuid language sql stable security definer set search_path to '' as $$
  select rule_row.id from public.social_keyword_dm_rules rule_row
  where rule_row.organization_id = target_organization_id and rule_row.active and rule_row.deleted_at is null
    and (rule_row.post_scope = 'ALL' or target_post_id = any(rule_row.post_ids))
    and exists (select 1 from unnest(rule_row.keywords) keyword
      where position(app_private.keyword_form(keyword) in app_private.keyword_form(target_body)) > 0)
  order by (rule_row.post_scope = 'CHOSEN') desc, rule_row.created_at, rule_row.id limit 1;
$$;

create or replace function app_private.assert_social_service()
returns void language plpgsql stable set search_path to '' as $$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
end;
$$;

-- ------------------------------------------------------------------ coming in (service only)
-- Safe to call twice with the same comments. An older comment (more than 7 days before the
-- connection was first read) is kept for the record but never answered.
create or replace function public.ingest_social_comments(
  target_organization_id uuid, target_connection_id uuid, target_comments jsonb)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  item jsonb;
  platform_value text;
  post_row public.social_posts%rowtype;
  branch_value uuid;
  first_read timestamptz;
  written_at timestamptz;
  existing public.social_comments%rowtype;
  answered boolean;
  added integer := 0;
begin
  perform app_private.assert_social_service();
  if jsonb_typeof(target_comments) is distinct from 'array' or jsonb_array_length(target_comments) > 500 then
    raise exception using errcode = '22023', message = 'INVALID_SOCIAL_COMMENTS';
  end if;
  if not exists (select 1 from public.connected_accounts account_row where account_row.id = target_connection_id
      and account_row.organization_id = target_organization_id and account_row.deleted_at is null) then
    raise exception using errcode = 'P0002', message = 'SOCIAL_CONNECTION_NOT_FOUND';
  end if;
  select first_synced_at into first_read from public.social_comment_syncs
  where connected_account_id = target_connection_id;
  for item in select value from jsonb_array_elements(target_comments) loop
    platform_value := item ->> 'platform';
    written_at := least(coalesce((item ->> 'commented_at')::timestamptz, now()), now());
    answered := nullif(btrim(coalesce(item ->> 'existing_reply', '')), '') is not null;
    select * into existing from public.social_comments
    where connected_account_id = target_connection_id and external_id = item ->> 'external_id' for update;
    if found then
      -- Someone edited the review, or answered it on the platform itself.
      if answered and existing.status in ('NEW', 'NEEDS_REPLY', 'FAILED') then
        update public.social_comments set status = 'REPLIED', reply_body = left(item ->> 'existing_reply', 4000),
          replied_at = coalesce((item ->> 'existing_reply_at')::timestamptz, now()), reply_error_code = null,
          version = version + 1, updated_at = now()
        where id = existing.id;
      elsif existing.body is distinct from left(coalesce(item ->> 'body', ''), 5000)
         or existing.rating is distinct from (item ->> 'rating')::smallint then
        update public.social_comments set body = left(coalesce(item ->> 'body', ''), 5000),
          rating = (item ->> 'rating')::smallint,
          status = case when existing.status = 'NEEDS_REPLY' then 'NEW' else existing.status end,
          attempts = case when existing.status = 'NEEDS_REPLY' then 0 else attempts end,
          version = version + 1, updated_at = now()
        where id = existing.id;
      end if;
      continue;
    end if;

    post_row := null;
    if platform_value <> 'GOOGLE_BUSINESS_PROFILE' and nullif(item ->> 'external_post_id', '') is not null then
      select * into post_row from public.social_posts candidate
      where candidate.organization_id = target_organization_id and candidate.platform = platform_value
        and candidate.deleted_at is null and candidate.provider_post_id is not null
        and regexp_replace(candidate.provider_post_id, '^.*_', '')
          = regexp_replace(item ->> 'external_post_id', '^.*_', '')
      order by candidate.published_at desc nulls last limit 1;
    end if;
    branch_value := post_row.branch_id;
    if branch_value is null then
      select (array_agg(distinct mapping_row.branch_id))[1] into branch_value
      from public.integration_branch_mappings mapping_row
      where mapping_row.organization_id = target_organization_id
        and mapping_row.connected_account_id = target_connection_id and mapping_row.deleted_at is null
        and mapping_row.branch_id is not null
        and (nullif(item ->> 'account_id', '') is null or mapping_row.external_resource_id = item ->> 'account_id')
      having count(distinct mapping_row.branch_id) = 1;
    end if;
    insert into public.social_comments (organization_id, branch_id, connected_account_id, platform, external_id,
      parent_external_id, social_post_id, external_post_id, post_text, permalink, author_name, author_external_id,
      body, rating, commented_at, status, reply_body, replied_at)
    values (target_organization_id, branch_value, target_connection_id, platform_value, item ->> 'external_id',
      nullif(item ->> 'parent_external_id', ''), post_row.id, nullif(item ->> 'external_post_id', ''),
      left(coalesce(post_row.content, nullif(item ->> 'post_text', '')), 500), nullif(item ->> 'permalink', ''),
      left(nullif(btrim(coalesce(item ->> 'author_name', '')), ''), 200), nullif(item ->> 'author_external_id', ''),
      left(coalesce(item ->> 'body', ''), 5000), (item ->> 'rating')::smallint, written_at,
      case when answered then 'REPLIED'
           when written_at < coalesce(first_read, now()) - interval '7 days' then 'IGNORED'
           -- A sticker or a picture with no words: nothing to read or answer.
           when btrim(coalesce(item ->> 'body', '')) = '' and item ->> 'rating' is null then 'IGNORED'
           else 'NEW' end,
      case when answered then left(item ->> 'existing_reply', 4000) end,
      case when answered then coalesce((item ->> 'existing_reply_at')::timestamptz, written_at) end)
    on conflict (connected_account_id, external_id) do nothing;
    if found then added := added + 1; end if;
  end loop;
  return jsonb_build_object('received', jsonb_array_length(target_comments), 'added', added);
end;
$$;

-- YouTube channels and Google listings, read every 15 minutes (Meta sends its comments itself).
create or replace function public.claim_social_comment_syncs()
returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  result jsonb;
begin
  perform app_private.assert_social_service();
  insert into public.social_comment_syncs (connected_account_id, organization_id)
  select account_row.id, account_row.organization_id from public.connected_accounts account_row
  where account_row.provider_key in ('youtube', 'google_business_profile') and account_row.status = 'CONNECTED'
    and account_row.deleted_at is null
  on conflict (connected_account_id) do nothing;
  with due as (
    select sync_row.connected_account_id from public.social_comment_syncs sync_row
    join public.connected_accounts account_row on account_row.id = sync_row.connected_account_id
      and account_row.provider_key in ('youtube', 'google_business_profile')
      and account_row.status = 'CONNECTED' and account_row.deleted_at is null
    where sync_row.last_synced_at is null or sync_row.updated_at < now() - interval '14 minutes'
    order by sync_row.updated_at limit 50 for update of sync_row skip locked
  ), stamped as (
    update public.social_comment_syncs sync_row set updated_at = now()
    from due where sync_row.connected_account_id = due.connected_account_id returning sync_row.*
  )
  select coalesce(jsonb_agg(jsonb_build_object('connection_id', stamped.connected_account_id,
      'organization_id', stamped.organization_id, 'provider_key', account_row.provider_key,
      -- A day of overlap, so an edited review or a late answer is still seen.
      'since', coalesce(stamped.last_synced_at - interval '1 day', stamped.first_synced_at - interval '7 days'),
      'locations', (select coalesce(jsonb_agg(distinct jsonb_build_object(
          'account_name', mapping_row.mapping_metadata ->> 'parent_id',
          'location_name', mapping_row.external_resource_id)), '[]'::jsonb)
        from public.integration_branch_mappings mapping_row
        where mapping_row.connected_account_id = stamped.connected_account_id and mapping_row.deleted_at is null
          and mapping_row.external_resource_type = 'GBP_LOCATION'))), '[]'::jsonb) into result
  from stamped join public.connected_accounts account_row on account_row.id = stamped.connected_account_id;
  return result;
end;
$$;

create or replace function public.finish_social_comment_sync(target_connection_id uuid, target_error_code text default null)
returns void language plpgsql security definer set search_path to '' as $$
begin
  perform app_private.assert_social_service();
  update public.social_comment_syncs set last_error_code = target_error_code, updated_at = now(),
    last_synced_at = case when target_error_code is null then now() else last_synced_at end
  where connected_account_id = target_connection_id;
end;
$$;

-- ------------------------------------------------------------------ working through them (service only)
-- NEW: read it, message the person or write a reply. SENDING: post the reply. A post that was cut
-- off half way is never repeated: nobody can tell whether it went out, so a person checks first.
create or replace function public.claim_social_comment_work(target_worker_id text, target_batch_size integer default 10)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  comment_row public.social_comments%rowtype;
  rule_id uuid;
  written_today integer;
  result jsonb := '[]'::jsonb;
begin
  perform app_private.assert_social_service();
  if char_length(btrim(coalesce(target_worker_id, ''))) not between 3 and 160 or target_batch_size not between 1 and 50 then
    raise exception using errcode = '22023', message = 'INVALID_SOCIAL_COMMENT_CLAIM';
  end if;
  update public.social_comments set status = 'FAILED', reply_error_code = 'SOCIAL_REPLY_UNKNOWN',
    lease_token = null, lease_until = null, version = version + 1, updated_at = now()
  where status = 'SENDING' and lease_until < now();
  update public.social_comments set status = 'NEEDS_REPLY', ai_error_code = coalesce(ai_error_code, 'AI_FAILED'),
    lease_token = null, lease_until = null, version = version + 1, updated_at = now()
  where status = 'NEW' and attempts >= 3 and (lease_until is null or lease_until < now());

  for comment_row in
    select candidate.* from public.social_comments candidate
    join public.organizations organization_row on organization_row.id = candidate.organization_id
      and organization_row.status::text = 'ACTIVE' and organization_row.deleted_at is null
    where candidate.status in ('NEW', 'SENDING') and coalesce(candidate.next_attempt_at, candidate.created_at) <= now()
      and (candidate.lease_until is null or candidate.lease_until < now())
    -- A reply a person is waiting for goes before new comments.
    order by (candidate.status = 'SENDING') desc, coalesce(candidate.next_attempt_at, candidate.created_at), candidate.id
    limit target_batch_size for update of candidate skip locked
  loop
    rule_id := null;
    if comment_row.status = 'NEW' and comment_row.platform in ('FACEBOOK', 'INSTAGRAM')
      and comment_row.parent_external_id is null and comment_row.dm_started_at is null
      -- Meta takes a private reply for 7 days after the comment.
      and comment_row.commented_at > now() - interval '6 days 20 hours' then
      rule_id := app_private.comment_keyword_rule(comment_row.organization_id, comment_row.social_post_id, comment_row.body);
      -- One message to a person for each post, however often they comment.
      if rule_id is not null and comment_row.author_external_id is not null and exists (
        select 1 from public.social_comments earlier
        where earlier.connected_account_id = comment_row.connected_account_id
          and earlier.external_post_id is not distinct from comment_row.external_post_id
          and earlier.author_external_id = comment_row.author_external_id and earlier.dm_started_at is not null) then
        rule_id := null;
      end if;
    end if;
    update public.social_comments set attempts = attempts + 1, lease_until = now() + interval '10 minutes',
      lease_token = target_worker_id || ':' || gen_random_uuid()::text,
      dm_rule_id = coalesce(rule_id, dm_rule_id), dm_started_at = case when rule_id is null then dm_started_at else now() end,
      updated_at = now()
    where id = comment_row.id returning * into comment_row;
    select count(*) into written_today from public.social_comments
    where connected_account_id = comment_row.connected_account_id and ai_written_at >= now() - interval '24 hours';
    result := result || jsonb_build_object('id', comment_row.id, 'organization_id', comment_row.organization_id,
      'connection_id', comment_row.connected_account_id, 'platform', comment_row.platform,
      'external_id', comment_row.external_id, 'is_reply', comment_row.parent_external_id is not null,
      'external_post_id', comment_row.external_post_id, 'post_text', comment_row.post_text,
      'permalink', comment_row.permalink, 'author_name', comment_row.author_name, 'body', comment_row.body,
      'rating', comment_row.rating, 'stage', case comment_row.status when 'NEW' then 'READ' else 'SEND' end,
      'reply_body', comment_row.reply_body, 'attempts', comment_row.attempts, 'lease_token', comment_row.lease_token,
      'dealership', (select name from public.organizations where id = comment_row.organization_id),
      'daily_limit_reached', written_today >= 200,
      'dm', (select jsonb_build_object('text', rule_row.dm_text, 'public_reply', rule_row.public_reply)
             from public.social_keyword_dm_rules rule_row where rule_row.id = rule_id),
      'rules', jsonb_build_object(
        'POSITIVE', app_private.social_reply_rule(comment_row.organization_id, comment_row.platform, 'POSITIVE'),
        'NEUTRAL', app_private.social_reply_rule(comment_row.organization_id, comment_row.platform, 'NEUTRAL'),
        'NEGATIVE', app_private.social_reply_rule(comment_row.organization_id, comment_row.platform, 'NEGATIVE')));
  end loop;
  return result;
end;
$$;

-- The keyword message went out (or did not). With a public reply the comment is answered next.
create or replace function public.record_social_comment_dm(
  target_comment_id uuid, target_lease_token text, target_error_code text default null, target_public_reply text default null)
returns boolean language plpgsql security definer set search_path to '' as $$
begin
  perform app_private.assert_social_service();
  update public.social_comments set
    dm_sent_at = case when target_error_code is null then now() end, dm_error_code = target_error_code,
    sentiment = case when target_error_code is null then coalesce(sentiment, 'NEUTRAL') else sentiment end,
    sentiment_source = case when target_error_code is null then coalesce(sentiment_source, 'NONE') else sentiment_source end,
    status = case when target_error_code is not null then status
                  when target_public_reply is null then 'AUTO_REPLIED' else 'SENDING' end,
    reply_body = case when target_error_code is null then target_public_reply else reply_body end,
    reply_automatic = target_error_code is null or reply_automatic,
    replied_at = case when target_error_code is null and target_public_reply is null then now() else replied_at end,
    lease_token = case when target_error_code is null and target_public_reply is null then null else lease_token end,
    lease_until = case when target_error_code is null and target_public_reply is null then null else lease_until end,
    version = version + 1, updated_at = now()
  where id = target_comment_id and lease_token = target_lease_token and status = 'NEW';
  return found;
end;
$$;

-- What the AI read and wrote. Returns whether the worker may post the reply now: the database, not
-- the worker, decides that a negative comment is never answered without a person.
create or replace function public.record_social_comment_ai(
  target_comment_id uuid, target_lease_token text, target_sentiment text, target_source text,
  target_reply text default null, target_error_code text default null)
returns boolean language plpgsql security definer set search_path to '' as $$
declare
  comment_row public.social_comments%rowtype;
  rule jsonb;
  send_now boolean;
begin
  perform app_private.assert_social_service();
  select * into comment_row from public.social_comments
  where id = target_comment_id and lease_token = target_lease_token and status = 'NEW' for update;
  if not found then return false; end if;
  if target_sentiment is null then
    -- The AI could not be reached: again in a few minutes, then it waits for a person.
    update public.social_comments set ai_error_code = coalesce(target_error_code, 'AI_FAILED'),
      status = case when attempts >= 3 then 'NEEDS_REPLY' else 'NEW' end,
      next_attempt_at = now() + interval '5 minutes', lease_token = null, lease_until = null,
      version = version + 1, updated_at = now()
    where id = comment_row.id;
    return false;
  end if;
  rule := app_private.social_reply_rule(comment_row.organization_id, comment_row.platform, target_sentiment);
  send_now := target_reply is not null and rule ->> 'mode' = 'AUTO' and target_sentiment <> 'NEGATIVE'
    and comment_row.parent_external_id is null;
  update public.social_comments set sentiment = target_sentiment, sentiment_source = target_source,
    ai_error_code = target_error_code,
    ai_written_at = case when target_reply is null then ai_written_at else now() end,
    draft_reply = case when send_now then null else target_reply end,
    reply_body = case when send_now then target_reply end, reply_automatic = send_now,
    status = case when send_now then 'SENDING'
      -- "Thanks!" under our own answer needs nothing more, nor does a rule switched off for happy ones.
      when target_sentiment = 'POSITIVE' and (comment_row.parent_external_id is not null or rule ->> 'mode' = 'OFF')
        then 'IGNORED'
      else 'NEEDS_REPLY' end,
    lease_token = case when send_now then lease_token end,
    lease_until = case when send_now then now() + interval '10 minutes' end,
    version = version + 1, updated_at = now()
  where id = comment_row.id;
  return send_now;
end;
$$;

create or replace function public.record_social_comment_reply(
  target_comment_id uuid, target_lease_token text, target_external_id text default null,
  target_error_code text default null, target_retry boolean default false)
returns boolean language plpgsql security definer set search_path to '' as $$
begin
  perform app_private.assert_social_service();
  update public.social_comments set
    status = case when target_error_code is null then case when reply_automatic then 'AUTO_REPLIED' else 'REPLIED' end
                  when target_retry and attempts < 6 then 'SENDING' else 'FAILED' end,
    replied_at = case when target_error_code is null then now() end,
    reply_external_id = left(target_external_id, 400), reply_error_code = target_error_code,
    draft_reply = case when target_error_code is null then null else coalesce(draft_reply, left(reply_body, 2000)) end,
    next_attempt_at = case when target_retry then now() + make_interval(mins => 5 * attempts) end,
    lease_token = null, lease_until = null, version = version + 1, updated_at = now()
  where id = target_comment_id and lease_token = target_lease_token and status = 'SENDING';
  return found;
end;
$$;

-- Where an Instagram comment was made, looked up once so the sheet can show and open the post.
create or replace function public.record_social_comment_post(
  target_comment_id uuid, target_permalink text, target_post_text text)
returns void language plpgsql security definer set search_path to '' as $$
begin
  perform app_private.assert_social_service();
  update public.social_comments set
    permalink = coalesce(permalink, case when target_permalink ~ '^https://' then target_permalink end),
    post_text = coalesce(post_text, left(nullif(btrim(coalesce(target_post_text, '')), ''), 500))
  where id = target_comment_id;
end;
$$;

-- Once an hour: one alert for each showroom's desk about comments nobody was told of yet.
create or replace function public.notify_social_comments_waiting()
returns integer language plpgsql security definer set search_path to '' as $$
declare
  waiting record;
  sent integer := 0;
begin
  perform app_private.assert_social_service();
  for waiting in
    with told as (
      update public.social_comments set alerted_at = now()
      where status in ('NEEDS_REPLY', 'FAILED') and alerted_at is null
      returning id, organization_id, branch_id, sentiment
    )
    select organization_id, branch_id, count(*) as total, count(*) filter (where sentiment = 'NEGATIVE') as negative,
      (array_agg(id order by (sentiment = 'NEGATIVE') desc nulls last))[1] as first_id
    from told group by organization_id, branch_id
  loop
    perform app_private.notify_marketing(waiting.organization_id,
      array(select app_private.marketing_desk_users(waiting.organization_id, waiting.branch_id, false)),
      'comments_waiting',
      case when waiting.total = 1 then '1 comment needs a reply' else waiting.total || ' comments need a reply' end,
      case when waiting.negative > 0 then waiting.negative || ' negative. ' else '' end || 'Open Comments & Reviews to answer.',
      'social_comment', waiting.first_id, 'waiting');
    sent := sent + 1;
  end loop;
  return sent;
end;
$$;

-- ------------------------------------------------------------------ the desk
create or replace function app_private.social_comment_for_desk(target_comment_id uuid, target_permission text)
returns public.social_comments language plpgsql stable security definer set search_path to '' as $$
declare
  organization uuid := app_private.marketing_actor_org(target_permission);
  comment_row public.social_comments%rowtype;
begin
  select * into comment_row from public.social_comments
  where id = target_comment_id and organization_id = organization;
  if not found or not (comment_row.branch_id = any(app_private.marketing_branch_scope(organization, null))
      or (comment_row.branch_id is null and app_private.has_organization_wide_scope(organization))) then
    raise exception using errcode = 'P0002', message = 'SOCIAL_COMMENT_NOT_FOUND';
  end if;
  return comment_row;
end;
$$;

-- Which accounts the page is reading, and which need reconnecting before replies work.
create or replace function app_private.social_comment_connections(target_organization_id uuid)
returns jsonb language sql stable security definer set search_path to '' as $$
  select coalesce(jsonb_agg(item order by item ->> 'platform', item ->> 'name'), '[]'::jsonb) from (
    select jsonb_build_object('platform', side.platform, 'name', account_row.display_name,
      'state', case when coalesce(account_row.connection_config -> 'capabilities', '[]'::jsonb) ? side.capability
        then 'OK' else 'RECONNECT' end, 'last_read_at', null) as item
    from public.connected_accounts account_row
    cross join (values ('FACEBOOK', 'FACEBOOK_COMMENTS'), ('INSTAGRAM', 'INSTAGRAM_COMMENTS')) side(platform, capability)
    where account_row.organization_id = target_organization_id and account_row.provider_key = 'meta'
      and account_row.status = 'CONNECTED' and account_row.deleted_at is null
      and (side.platform = 'FACEBOOK' or account_row.connection_config ->> 'instagram_account_id' is not null)
    union all
    select jsonb_build_object(
      'platform', case account_row.provider_key when 'youtube' then 'YOUTUBE' else 'GOOGLE_BUSINESS_PROFILE' end,
      'name', account_row.display_name,
      'state', case when sync_row.last_error_code in ('SOCIAL_REPLY_PERMISSION_MISSING', 'SOCIAL_RECONNECT_REQUIRED') then 'RECONNECT'
                    when sync_row.last_error_code is not null then 'RETRYING'
                    when sync_row.last_synced_at is null then 'NOT_READ' else 'OK' end,
      'last_read_at', sync_row.last_synced_at)
    from public.connected_accounts account_row
    left join public.social_comment_syncs sync_row on sync_row.connected_account_id = account_row.id
    where account_row.organization_id = target_organization_id
      and account_row.provider_key in ('youtube', 'google_business_profile')
      and account_row.status = 'CONNECTED' and account_row.deleted_at is null) rows(item);
$$;

create or replace function public.get_social_comments_page(
  target_tab text default 'NEEDS_REPLY', target_platform text default null, target_branch_id uuid default null,
  target_sentiment text default null, target_search text default null, target_page integer default 1,
  target_page_size integer default 25)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  scope uuid[] := app_private.marketing_branch_scope(organization, target_branch_id);
  wide boolean := array_position(scope, null::uuid) is not null;
  term text := nullif(btrim(coalesce(target_search, '')), '');
  today timestamptz := date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
begin
  if target_tab not in ('NEEDS_REPLY', 'NEGATIVE', 'AUTO', 'ALL') or target_page < 1
    or target_page_size not in (25, 50, 100)
    or (target_platform is not null and target_platform not in ('FACEBOOK', 'INSTAGRAM', 'YOUTUBE', 'GOOGLE_BUSINESS_PROFILE'))
    or (target_sentiment is not null and target_sentiment not in ('POSITIVE', 'NEUTRAL', 'NEGATIVE')) then
    raise exception using errcode = '22023', message = 'INVALID_SOCIAL_COMMENT_FILTER';
  end if;
  if term is not null then
    term := '%' || replace(replace(replace(left(term, 80), '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;
  return (
    with filtered as (
      select comment_row.id, comment_row.commented_at, comment_row.status, comment_row.sentiment
      from public.social_comments comment_row
      where comment_row.organization_id = organization
        and (comment_row.branch_id = any(scope) or (wide and comment_row.branch_id is null))
        and (target_platform is null or comment_row.platform = target_platform)
        and (target_sentiment is null or comment_row.sentiment = target_sentiment)
        and (term is null or comment_row.body ilike term or comment_row.author_name ilike term)
    ), tabbed as (
      select * from filtered where case target_tab
        when 'NEEDS_REPLY' then status in ('NEEDS_REPLY', 'FAILED')
        when 'NEGATIVE' then sentiment = 'NEGATIVE'
        when 'AUTO' then status = 'AUTO_REPLIED' else true end
    ), page_rows as (
      select id from tabbed order by commented_at desc, id limit target_page_size offset (target_page - 1) * target_page_size
    )
    select jsonb_build_object(
      'total', (select count(*) from tabbed),
      'tabs', (select jsonb_build_object('NEEDS_REPLY', count(*) filter (where status in ('NEEDS_REPLY', 'FAILED')),
          'NEGATIVE', count(*) filter (where sentiment = 'NEGATIVE'),
          'AUTO', count(*) filter (where status = 'AUTO_REPLIED'), 'ALL', count(*)) from filtered),
      -- The four figures follow the showroom, not the tab or the search.
      'kpis', (select jsonb_build_object(
          'new_today', count(*) filter (where comment_row.commented_at >= today),
          'waiting', count(*) filter (where comment_row.status in ('NEEDS_REPLY', 'FAILED')),
          'negative_waiting', count(*) filter (where comment_row.sentiment = 'NEGATIVE'
            and comment_row.status in ('NEEDS_REPLY', 'FAILED')),
          'replied_week', count(*) filter (where comment_row.replied_at >= now() - interval '7 days'),
          'auto_week', count(*) filter (where comment_row.replied_at >= now() - interval '7 days'
            and comment_row.status = 'AUTO_REPLIED'),
          'median_reply_minutes', round((percentile_cont(0.5) within group (
              order by extract(epoch from comment_row.replied_at - comment_row.commented_at) / 60)
            filter (where comment_row.replied_at >= now() - interval '30 days'
              and comment_row.replied_at >= comment_row.commented_at))::numeric))
        from public.social_comments comment_row
        where comment_row.organization_id = organization
          and (comment_row.branch_id = any(scope) or (wide and comment_row.branch_id is null))
          and (comment_row.commented_at >= now() - interval '90 days'
               or comment_row.status in ('NEEDS_REPLY', 'FAILED'))),
      'can_reply', app_private.has_permission(organization, 'marketing.social.manage'),
      'is_lead', app_private.is_marketing_lead(organization),
      'credits_left', coalesce((select balance from public.credit_balances
        where organization_id = organization and ledger_kind = 'AI'), 0),
      'connections', app_private.social_comment_connections(organization),
      'branches', coalesce((select jsonb_agg(jsonb_build_object('id', branch_row.id, 'name', branch_row.name)
          order by branch_row.name) from public.branches branch_row
        where branch_row.organization_id = organization and branch_row.deleted_at is null
          and app_private.can_access_branch(organization, branch_row.id)), '[]'::jsonb),
      'rows', coalesce((select jsonb_agg(jsonb_build_object('id', comment_row.id, 'version', comment_row.version,
          'platform', comment_row.platform, 'author_name', comment_row.author_name, 'body', comment_row.body,
          'rating', comment_row.rating, 'sentiment', comment_row.sentiment, 'status', comment_row.status,
          'commented_at', comment_row.commented_at, 'branch', branch_row.name, 'post_text', comment_row.post_text,
          'has_draft', comment_row.draft_reply is not null, 'dm_sent', comment_row.dm_sent_at is not null,
          'picture_file_id', (select asset_row.object_file_id from public.social_posts post_row
             join public.marketing_assets asset_row on asset_row.id = post_row.asset_id
             where post_row.id = comment_row.social_post_id))
          order by comment_row.commented_at desc, comment_row.id)
        from page_rows join public.social_comments comment_row on comment_row.id = page_rows.id
        left join public.branches branch_row on branch_row.id = comment_row.branch_id), '[]'::jsonb)));
end;
$$;

create or replace function public.get_social_comment(target_comment_id uuid)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare
  comment_row public.social_comments := app_private.social_comment_for_desk(target_comment_id, 'marketing.view');
begin
  return jsonb_build_object('id', comment_row.id, 'version', comment_row.version, 'platform', comment_row.platform,
    'author_name', comment_row.author_name, 'body', comment_row.body, 'rating', comment_row.rating,
    'commented_at', comment_row.commented_at, 'sentiment', comment_row.sentiment,
    'sentiment_source', comment_row.sentiment_source, 'status', comment_row.status,
    'draft_reply', comment_row.draft_reply, 'reply_body', comment_row.reply_body,
    'reply_automatic', comment_row.reply_automatic, 'replied_at', comment_row.replied_at,
    'replied_by', (select full_name from public.profiles where id = comment_row.replied_by),
    'reply_error_code', comment_row.reply_error_code, 'ai_error_code', comment_row.ai_error_code,
    'dm_rule', (select name from public.social_keyword_dm_rules where id = comment_row.dm_rule_id),
    'dm_sent_at', comment_row.dm_sent_at, 'dm_error_code', comment_row.dm_error_code,
    'post_text', comment_row.post_text, 'permalink', comment_row.permalink,
    'post_group_id', (select group_id from public.social_posts where id = comment_row.social_post_id),
    'picture_file_id', (select asset_row.object_file_id from public.social_posts post_row
       join public.marketing_assets asset_row on asset_row.id = post_row.asset_id
       where post_row.id = comment_row.social_post_id),
    'branch', (select name from public.branches where id = comment_row.branch_id),
    'can_reply', app_private.has_permission(comment_row.organization_id, 'marketing.social.manage'),
    -- The other comments of the same thread, oldest first.
    'thread', coalesce((select jsonb_agg(jsonb_build_object('id', other.id, 'author_name', other.author_name,
        'body', other.body, 'reply_body', case when other.status in ('REPLIED', 'AUTO_REPLIED') then other.reply_body end,
        'commented_at', other.commented_at) order by other.commented_at)
      from (select * from public.social_comments sibling
        where sibling.connected_account_id = comment_row.connected_account_id and sibling.id <> comment_row.id
          and (sibling.external_id = comment_row.parent_external_id
            or sibling.parent_external_id = coalesce(comment_row.parent_external_id, comment_row.external_id))
        order by sibling.commented_at desc limit 20) other), '[]'::jsonb));
end;
$$;

-- Also sends a failed reply again: the person sees the text and presses Send.
create or replace function public.reply_social_comment(target_comment_id uuid, target_body text, expected_version bigint)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  comment_row public.social_comments := app_private.social_comment_for_desk(target_comment_id, 'marketing.social.manage');
  text_value text := btrim(coalesce(target_body, ''));
begin
  if char_length(text_value) not between 1 and 2000
    or (comment_row.platform = 'INSTAGRAM' and char_length(text_value) > 1000) then
    raise exception using errcode = '22023', message = 'INVALID_SOCIAL_REPLY';
  end if;
  update public.social_comments set status = 'SENDING', reply_body = text_value, reply_automatic = false,
    replied_by = auth.uid(), reply_error_code = null, attempts = 0, next_attempt_at = now(),
    lease_token = null, lease_until = null, version = version + 1, updated_at = now()
  where id = comment_row.id and version = expected_version and status in ('NEW', 'NEEDS_REPLY', 'FAILED', 'IGNORED');
  if not found then
    raise exception using errcode = 'PT409', message = 'SOCIAL_COMMENT_VERSION_CONFLICT';
  end if;
  perform app_private.log_marketing_event(comment_row.organization_id, null, null, null, 'comment.reply_sent', null,
    jsonb_build_object('comment_id', comment_row.id, 'platform', comment_row.platform));
  return public.get_social_comment(comment_row.id);
end;
$$;

create or replace function public.ignore_social_comment(target_comment_id uuid, expected_version bigint)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  comment_row public.social_comments := app_private.social_comment_for_desk(target_comment_id, 'marketing.social.manage');
begin
  update public.social_comments set status = 'IGNORED', lease_token = null, lease_until = null,
    version = version + 1, updated_at = now()
  where id = comment_row.id and version = expected_version and status in ('NEW', 'NEEDS_REPLY', 'FAILED');
  if not found then
    raise exception using errcode = 'PT409', message = 'SOCIAL_COMMENT_VERSION_CONFLICT';
  end if;
  perform app_private.log_marketing_event(comment_row.organization_id, null, null, null, 'comment.ignored', null,
    jsonb_build_object('comment_id', comment_row.id, 'platform', comment_row.platform));
  return public.get_social_comment(comment_row.id);
end;
$$;

-- "Write it again" on the sheet: what the AI needs, checked as the person who asked.
create or replace function public.begin_social_comment_draft(target_comment_id uuid)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare
  comment_row public.social_comments := app_private.social_comment_for_desk(target_comment_id, 'marketing.social.manage');
begin
  if comment_row.status not in ('NEW', 'NEEDS_REPLY', 'FAILED', 'IGNORED') then
    raise exception using errcode = 'PT409', message = 'SOCIAL_COMMENT_VERSION_CONFLICT';
  end if;
  return jsonb_build_object('organization_id', comment_row.organization_id, 'platform', comment_row.platform,
    'dealership', (select name from public.organizations where id = comment_row.organization_id),
    'author_name', comment_row.author_name, 'body', comment_row.body, 'rating', comment_row.rating,
    'post_text', comment_row.post_text, 'sentiment', coalesce(comment_row.sentiment, 'NEUTRAL'),
    'rule', app_private.social_reply_rule(comment_row.organization_id, comment_row.platform,
      coalesce(comment_row.sentiment, 'NEUTRAL')));
end;
$$;

create or replace function public.save_social_comment_draft(target_comment_id uuid, target_draft text)
returns bigint language plpgsql security definer set search_path to '' as $$
declare
  saved bigint;
begin
  perform app_private.assert_social_service();
  update public.social_comments set draft_reply = left(target_draft, 2000), ai_written_at = now(), ai_error_code = null,
    version = version + 1, updated_at = now()
  where id = target_comment_id and status in ('NEW', 'NEEDS_REPLY', 'FAILED', 'IGNORED') returning version into saved;
  return saved;
end;
$$;

-- ------------------------------------------------------------------ rules (Manager)
create or replace function public.get_social_comment_rules()
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
begin
  return jsonb_build_object('is_lead', app_private.is_marketing_lead(organization),
    'reply_rules', (select jsonb_agg(app_private.social_reply_rule(organization, platform, sentiment) order by p, s)
      from unnest(array['FACEBOOK', 'INSTAGRAM', 'YOUTUBE', 'GOOGLE_BUSINESS_PROFILE']) with ordinality platforms(platform, p),
           unnest(array['POSITIVE', 'NEUTRAL', 'NEGATIVE']) with ordinality sentiments(sentiment, s)),
    'keyword_rules', coalesce((select jsonb_agg(jsonb_build_object('id', rule_row.id, 'version', rule_row.version,
        'name', rule_row.name, 'keywords', to_jsonb(rule_row.keywords), 'post_scope', rule_row.post_scope,
        'post_ids', to_jsonb(rule_row.post_ids), 'dm_text', rule_row.dm_text, 'public_reply', rule_row.public_reply,
        'active', rule_row.active,
        'sent', (select count(*) from public.social_comments comment_row where comment_row.dm_rule_id = rule_row.id
                 and comment_row.dm_sent_at is not null)) order by rule_row.created_at desc)
      from public.social_keyword_dm_rules rule_row
      where rule_row.organization_id = organization and rule_row.deleted_at is null), '[]'::jsonb),
    'posts', coalesce((select jsonb_agg(jsonb_build_object('id', recent.id, 'platform', recent.platform,
        'title', recent.title, 'published_at', recent.published_at) order by recent.published_at desc)
      from (select post_row.id, post_row.platform, post_row.published_at,
              coalesce(group_row.title, left(post_row.content, 80)) as title
            from public.social_posts post_row
            left join public.social_post_groups group_row on group_row.id = post_row.group_id
            where post_row.organization_id = organization and post_row.deleted_at is null
              and post_row.status = 'PUBLISHED' and post_row.platform in ('FACEBOOK', 'INSTAGRAM')
            order by post_row.published_at desc nulls last limit 60) recent), '[]'::jsonb));
end;
$$;

create or replace function public.save_social_reply_rule(
  target_platform text, target_sentiment text, target_mode text, target_instructions text,
  target_sign_off text, expected_version bigint)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  instructions_value text := btrim(coalesce(target_instructions, ''));
  sign_off_value text := nullif(btrim(coalesce(target_sign_off, '')), '');
begin
  if not app_private.is_marketing_lead(organization) then
    raise exception using errcode = '42501', message = 'MARKETING_LEAD_REQUIRED';
  end if;
  if target_sentiment = 'NEGATIVE' and target_mode = 'AUTO' then
    raise exception using errcode = '22023', message = 'NEGATIVE_REPLY_NEEDS_A_PERSON';
  end if;
  if coalesce(target_platform, '') not in ('FACEBOOK', 'INSTAGRAM', 'YOUTUBE', 'GOOGLE_BUSINESS_PROFILE')
    or coalesce(target_sentiment, '') not in ('POSITIVE', 'NEUTRAL', 'NEGATIVE')
    or coalesce(target_mode, '') not in ('AUTO', 'DRAFT', 'OFF')
    or char_length(instructions_value) not between 5 and 1000 or char_length(coalesce(sign_off_value, '')) > 80 then
    raise exception using errcode = '22023', message = 'INVALID_SOCIAL_REPLY_RULE';
  end if;
  if expected_version = 0 then
    insert into public.social_reply_rules (organization_id, platform, sentiment, mode, instructions, sign_off, updated_by)
    values (organization, target_platform, target_sentiment, target_mode, instructions_value, sign_off_value, auth.uid())
    on conflict do nothing;
  else
    update public.social_reply_rules set mode = target_mode, instructions = instructions_value,
      sign_off = sign_off_value, version = version + 1, updated_by = auth.uid(), updated_at = now()
    where organization_id = organization and platform = target_platform and sentiment = target_sentiment
      and version = expected_version;
  end if;
  if not found then
    raise exception using errcode = 'PT409', message = 'SOCIAL_RULE_VERSION_CONFLICT';
  end if;
  perform app_private.marketing_audit(organization, null, 'marketing.reply_rule_saved', 'social_reply_rule', organization,
    jsonb_build_object('platform', target_platform, 'sentiment', target_sentiment, 'mode', target_mode));
  return public.get_social_comment_rules();
end;
$$;

create or replace function public.save_social_keyword_dm_rule(target_rule_id uuid, expected_version bigint, target_rule jsonb)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
  words text[];
  posts uuid[] := '{}';
  scope_value text := coalesce(target_rule ->> 'post_scope', 'ALL');
  saved_id uuid;
begin
  if not app_private.is_marketing_lead(organization) then
    raise exception using errcode = '42501', message = 'MARKETING_LEAD_REQUIRED';
  end if;
  select array_agg(distinct btrim(app_private.keyword_form(value))) into words
  from jsonb_array_elements_text(case when jsonb_typeof(target_rule -> 'keywords') = 'array'
    then target_rule -> 'keywords' else '[]'::jsonb end)
  where char_length(btrim(app_private.keyword_form(value))) between 2 and 40;
  if words is null then
    raise exception using errcode = '22023', message = 'INVALID_KEYWORD_RULE';
  end if;
  if scope_value = 'CHOSEN' then
    select coalesce(array_agg(post_row.id), '{}') into posts from public.social_posts post_row
    where post_row.organization_id = organization and post_row.deleted_at is null
      and post_row.id::text in (select jsonb_array_elements_text(coalesce(target_rule -> 'post_ids', '[]'::jsonb)));
  end if;
  begin
    if target_rule_id is null then
      insert into public.social_keyword_dm_rules (organization_id, name, keywords, post_scope, post_ids, dm_text,
        public_reply, active, created_by)
      values (organization, btrim(target_rule ->> 'name'), words, scope_value, posts, btrim(target_rule ->> 'dm_text'),
        nullif(btrim(coalesce(target_rule ->> 'public_reply', '')), ''),
        coalesce((target_rule ->> 'active')::boolean, true), auth.uid())
      returning id into saved_id;
    else
      update public.social_keyword_dm_rules set name = btrim(target_rule ->> 'name'), keywords = words,
        post_scope = scope_value, post_ids = posts, dm_text = btrim(target_rule ->> 'dm_text'),
        public_reply = nullif(btrim(coalesce(target_rule ->> 'public_reply', '')), ''),
        active = coalesce((target_rule ->> 'active')::boolean, active), version = version + 1, updated_at = now()
      where id = target_rule_id and organization_id = organization and deleted_at is null and version = expected_version
      returning id into saved_id;
    end if;
  exception when check_violation or not_null_violation or invalid_text_representation then
    raise exception using errcode = '22023', message = 'INVALID_KEYWORD_RULE';
  end;
  if saved_id is null then
    raise exception using errcode = 'PT409', message = 'SOCIAL_RULE_VERSION_CONFLICT';
  end if;
  perform app_private.marketing_audit(organization, null, 'marketing.keyword_dm_saved', 'social_keyword_dm_rule', saved_id,
    jsonb_build_object('name', target_rule ->> 'name', 'keywords', to_jsonb(words)));
  return public.get_social_comment_rules();
end;
$$;

create or replace function public.archive_social_keyword_dm_rule(target_rule_id uuid, expected_version bigint)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  organization uuid := app_private.marketing_actor_org('marketing.view');
begin
  if not app_private.is_marketing_lead(organization) then
    raise exception using errcode = '42501', message = 'MARKETING_LEAD_REQUIRED';
  end if;
  update public.social_keyword_dm_rules set deleted_at = now(), active = false, version = version + 1, updated_at = now()
  where id = target_rule_id and organization_id = organization and deleted_at is null and version = expected_version;
  if not found then
    raise exception using errcode = 'PT409', message = 'SOCIAL_RULE_VERSION_CONFLICT';
  end if;
  perform app_private.marketing_audit(organization, null, 'marketing.keyword_dm_removed', 'social_keyword_dm_rule',
    target_rule_id, '{}'::jsonb);
  return public.get_social_comment_rules();
end;
$$;

-- ------------------------------------------------------------------ dashboard and My Performance
do $patch$
declare
  body text;
  before text;
begin
  body := pg_get_functiondef('public.get_marketing_dashboard(uuid)'::regprocedure);
  if position('social_comments' in body) = 0 then
    before := body;
    body := replace(body, $a$        from quiet
        union all$a$, $a$        from quiet
        union all
        select jsonb_build_object('rank', '1', 'kind', 'COMMENT', 'id', comment_row.id, 'resource_id', comment_row.id,
          'title', coalesce(comment_row.author_name, 'Someone') || ': ' || left(comment_row.body, 80),
          'when', comment_row.commented_at,
          'label', case comment_row.platform when 'GOOGLE_BUSINESS_PROFILE' then 'Negative Google review'
            when 'YOUTUBE' then 'Negative YouTube comment'
            else 'Negative ' || initcap(lower(comment_row.platform)) || ' comment' end || ' waiting for a reply')
        from (select * from public.social_comments waiting_row
          where waiting_row.organization_id = organization and waiting_row.sentiment = 'NEGATIVE'
            and waiting_row.status in ('NEEDS_REPLY', 'FAILED')
            and (waiting_row.branch_id = any(scope)
              or (waiting_row.branch_id is null and array_position(scope, null::uuid) is not null))
          order by waiting_row.commented_at desc limit 5) comment_row
        union all$a$);
    if body = before then raise exception 'dashboard patch did not apply'; end if;
    execute body;
  end if;

  body := pg_get_functiondef('public.get_marketing_performance(date, date, uuid)'::regprocedure);
  if position('social_comments' in body) = 0 then
    before := body;
    body := replace(body, $a$      || (select jsonb_build_object('waiting_now', count(*))$a$,
      $a$      || (select jsonb_build_object('comments_replied', count(*))
      from public.social_comments comment_row
      where comment_row.organization_id = organization and comment_row.replied_by = person
        and comment_row.status = 'REPLIED'
        and comment_row.replied_at >= range_start and comment_row.replied_at < range_end)
      || (select jsonb_build_object('waiting_now', count(*))$a$);
    if body = before then raise exception 'performance patch did not apply'; end if;
    execute body;
  end if;
end;
$patch$;

-- ------------------------------------------------------------------ who may call what
do $grants$
declare
  signature regprocedure;
begin
  for signature in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('ingest_social_comments', 'claim_social_comment_syncs',
      'finish_social_comment_sync', 'claim_social_comment_work', 'record_social_comment_dm', 'record_social_comment_ai',
      'record_social_comment_reply', 'record_social_comment_post', 'notify_social_comments_waiting',
      'save_social_comment_draft') loop
    execute format('revoke all on function %s from public, anon, authenticated', signature);
    execute format('grant execute on function %s to service_role', signature);
  end loop;
  for signature in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('get_social_comments_page', 'get_social_comment', 'reply_social_comment',
      'ignore_social_comment', 'begin_social_comment_draft', 'get_social_comment_rules', 'save_social_reply_rule',
      'save_social_keyword_dm_rule', 'archive_social_keyword_dm_rule') loop
    execute format('revoke all on function %s from public, anon', signature);
    execute format('grant execute on function %s to authenticated, service_role', signature);
  end loop;
  for signature in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'app_private' and p.proname in ('social_reply_rule', 'keyword_form', 'comment_keyword_rule',
      'assert_social_service', 'social_comment_for_desk', 'social_comment_connections') loop
    execute format('revoke all on function %s from public, anon, authenticated', signature);
  end loop;
end;
$grants$;
