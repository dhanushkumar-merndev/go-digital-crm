-- Abandoned sign-ins (owner review 2026-12-21): every OAuth start creates an AUTHORIZING
-- connection, and a sign-in that is cancelled or closed kept it for good, so the Integrations
-- list filled with "Account pending" rows. crm-api now removes a person's own abandoned rows
-- when they start again; this clears the ones already there. Only rows a day old, never given a
-- credential and with no live sign-in state; soft delete, audited.
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

with abandoned as (
  update public.connected_accounts account
  set deleted_at = now(), status = 'DISCONNECTED', updated_at = now()
  where account.status = 'AUTHORIZING'
    and account.deleted_at is null
    and account.created_at < now() - interval '1 day'
    and not exists (select 1 from public.integration_credentials credential
                    where credential.connected_account_id = account.id)
    and not exists (select 1 from public.integration_oauth_states oauth_state
                    where oauth_state.connected_account_id = account.id
                      and oauth_state.used_at is null
                      and oauth_state.expires_at > now())
  returning account.id, account.organization_id, account.provider_key
)
insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id, metadata)
select organization_id, null, 'integration.connection_removed', 'connected_account', id::text,
  jsonb_build_object('reason', 'Sign-in never finished', 'provider', provider_key)
from abandoned;
