-- "Sync now" answers: Meta follows the request too (only its 3-hour timer ran), a failing Meta
-- account waits 30 minutes between tries instead of every minute, and each finished read says when
-- it ended and how many campaigns it found, so the page can tell the person who asked. Ads also
-- keep their text, for the picture cards in the campaign panel.
alter table public.marketing_ad_syncs
  add column if not exists last_finished_at timestamptz,
  add column if not exists last_campaign_count integer;
alter table public.marketing_ads add column if not exists ad_text text;

create or replace function public.finish_marketing_ad_sync(
  target_organization_id uuid, target_connection_id uuid, target_campaigns integer default null)
returns void
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  insert into public.marketing_ad_syncs (connected_account_id, organization_id, provider, last_finished_at,
    last_campaign_count)
  select account_row.id, account_row.organization_id,
    case account_row.provider_key when 'google_ads' then 'GOOGLE_ADS' else 'META' end, now(), target_campaigns
  from public.connected_accounts account_row
  where account_row.id = target_connection_id and account_row.organization_id = target_organization_id
    and account_row.provider_key in ('google_ads', 'meta_ads')
  on conflict (connected_account_id) do update set last_finished_at = now(),
    last_campaign_count = excluded.last_campaign_count, updated_at = now();
end;
$function$;
revoke all on function public.finish_marketing_ad_sync(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.finish_marketing_ad_sync(uuid, uuid, integer) to service_role;

create or replace function public.claim_due_meta_ad_accounts(target_limit integer default 10)
returns table(connection_id uuid, organization_id uuid, claimed_at timestamptz)
language plpgsql
security definer
set search_path to ''
as $function$
#variable_conflict use_column
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED';
  end if;
  return query
  with due as (
    select connection_row.id, connection_row.organization_id
    from public.connected_accounts connection_row
    join public.organizations organization_row on organization_row.id = connection_row.organization_id
    left join public.marketing_ad_syncs sync_row on sync_row.connected_account_id = connection_row.id
    where connection_row.provider_key = 'meta_ads'
      and connection_row.status = 'CONNECTED'
      and connection_row.deleted_at is null
      and organization_row.status in ('ACTIVE', 'SUPPORT_MAINTENANCE')
      and (
        -- Someone pressed Sync now; a minute between two of those.
        (sync_row.sync_requested_at > coalesce(sync_row.last_attempt_at, 'epoch')
          and coalesce(sync_row.last_attempt_at, 'epoch') < now() - interval '1 minute')
        or ((connection_row.last_sync_at is null or connection_row.last_sync_at < now() - interval '3 hours')
          -- A failed read waits half an hour, unless the connection was changed since.
          and (connection_row.last_error_code is null or sync_row.last_attempt_at is null
            or sync_row.last_attempt_at < now() - interval '30 minutes'
            or connection_row.updated_at > sync_row.last_attempt_at)))
      -- A claimed run has 20 minutes before another may start.
      and coalesce((connection_row.connection_config->>'sync_claimed_at')::timestamptz, 'epoch')
        < now() - interval '20 minutes'
    order by connection_row.last_sync_at nulls first, connection_row.id
    limit least(greatest(coalesce(target_limit, 10), 1), 50)
    for update of connection_row skip locked
  ), attempted as (
    insert into public.marketing_ad_syncs as sync_row (connected_account_id, organization_id, provider, last_attempt_at)
    select due.id, due.organization_id, 'META', now() from due
    on conflict (connected_account_id) do update set last_attempt_at = now(), updated_at = now()
  )
  update public.connected_accounts connection_row set
    connection_config = connection_row.connection_config
      || jsonb_build_object('sync_claimed_at', now())
  from due
  where connection_row.id = due.id
  returning connection_row.id, connection_row.organization_id, now();
end;
$function$;

-- Text patches on the deployed bodies.
do $patch$
declare
  item record;
  definition text;
begin
  for item in select * from (values
    ('public.claim_due_google_ad_accounts(integer)',
     $a$sync_row.last_attempt_at < now() - interval '5 minutes')$a$,
     $b$sync_row.last_attempt_at < now()
        - case when sync_row.sync_requested_at > sync_row.last_attempt_at then interval '1 minute' else interval '5 minutes' end)$b$),
    ('public.get_ad_campaigns_page(text,date,date,uuid)',
     $a$'sync_requested_at', sync_row.sync_requested_at,$a$,
     $b$'sync_requested_at', sync_row.sync_requested_at, 'last_finished_at', sync_row.last_finished_at,
        'last_campaign_count', sync_row.last_campaign_count,$b$),
    ('public.apply_marketing_ads(uuid,uuid,jsonb,jsonb)',
     $a$thumbnail_url, preview_url, provider_created_at, provider_updated_at)$a$,
     $b$thumbnail_url, preview_url, provider_created_at, provider_updated_at, ad_text)$b$),
    ('public.apply_marketing_ads(uuid,uuid,jsonb,jsonb)',
     $a$nullif(item ->> 'updated_time', '')::timestamptz$a$,
     $b$nullif(item ->> 'updated_time', '')::timestamptz,
    nullif(left(btrim(item ->> 'text'), 1000), '')$b$),
    ('public.apply_marketing_ads(uuid,uuid,jsonb,jsonb)',
     $a$ad_type = coalesce(excluded.ad_type, public.marketing_ads.ad_type),$a$,
     $b$ad_type = coalesce(excluded.ad_type, public.marketing_ads.ad_type),
    ad_text = coalesce(excluded.ad_text, public.marketing_ads.ad_text),$b$)
  ) as patch(signature, anchor, replacement) loop
    definition := pg_get_functiondef(item.signature::regprocedure);
    if position(item.replacement in definition) > 0 then continue; end if;
    if (length(definition) - length(replace(definition, item.anchor, ''))) <> length(item.anchor) then
      raise exception '% changed; patch it by hand', item.signature;
    end if;
    execute replace(definition, item.anchor, item.replacement);
  end loop;
  select pg_get_functiondef(oid) into strict definition from pg_proc
  where proname = 'get_ad_campaign_detail' and pronamespace = 'public'::regnamespace;
  if position('ad_row.ad_text' in definition) = 0 then
    if position($a$'thumbnail_url', ad_row.thumbnail_url,$a$ in definition) = 0 then
      raise exception 'get_ad_campaign_detail changed; patch it by hand';
    end if;
    execute replace(definition, $a$'thumbnail_url', ad_row.thumbnail_url,$a$,
      $b$'thumbnail_url', ad_row.thumbnail_url, 'text', ad_row.ad_text,$b$);
  end if;
end;
$patch$;
