-- Signed-in devices: list and sign out.
--
-- The QA checklist asks for session and device monitoring. crm-api already stores the
-- device (user agent) and IP on every auth.sessions row, so this only reads them:
--   get_user_sessions(target_user_id)   a user's signed-in devices; null = your own
--   revoke_user_session(target_session_id)  signs that device out at once
-- Deleting the session removes its refresh tokens (FK cascade) and every database call
-- checks the session, so the device loses access on its next request.
--
-- Anyone may see and end their own sessions. Seeing or ending another user's needs
-- user.manage in that user's organisation and a higher authority level than theirs
-- (the same ceiling rule as editing the user). Ending another user's session is audited.

create function app_private.can_manage_user_sessions(target_user_id uuid)
returns boolean
language plpgsql stable security definer set search_path to ''
as $$
declare
  target_org uuid;
  actor_authority integer;
  target_authority integer;
begin
  if target_user_id = auth.uid() then
    return true;
  end if;
  select organization_id into target_org from public.profiles where id = target_user_id;
  if target_org is null or not app_private.has_permission(target_org, 'user.manage') then
    return false;
  end if;
  select coalesce(max(r.authority_level), -1) into actor_authority
  from public.user_role_assignments a join public.roles r on r.id = a.role_id
  where a.user_id = auth.uid() and a.active;
  select coalesce(max(r.authority_level), -1) into target_authority
  from public.user_role_assignments a join public.roles r on r.id = a.role_id
  where a.user_id = target_user_id and a.active;
  return actor_authority > target_authority;
end;
$$;

create function public.get_user_sessions(target_user_id uuid default null)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
declare
  subject uuid := coalesce(target_user_id, auth.uid());
  current_session uuid := nullif(auth.jwt() ->> 'session_id', '')::uuid;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  if not app_private.can_manage_user_sessions(subject) then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', s.id,
      'created_at', s.created_at,
      'last_seen_at', coalesce(s.refreshed_at, s.updated_at, s.created_at),
      'user_agent', left(coalesce(s.user_agent, ''), 300),
      'ip', host(s.ip),
      'mfa', s.aal = 'aal2',
      'current', s.id = current_session
    ) order by coalesce(s.refreshed_at, s.updated_at, s.created_at) desc)
    from auth.sessions s
    where s.user_id = subject and (s.not_after is null or s.not_after > now())
  ), '[]'::jsonb);
end;
$$;

create function public.revoke_user_session(target_session_id uuid)
returns jsonb
language plpgsql security definer set search_path to ''
as $$
declare
  owner uuid;
  owner_org uuid;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'AUTHENTICATION_REQUIRED';
  end if;
  select user_id into owner from auth.sessions where id = target_session_id;
  if owner is null then
    raise exception using errcode = 'P0002', message = 'SESSION_NOT_FOUND';
  end if;
  if not app_private.can_manage_user_sessions(owner) then
    raise exception using errcode = '42501', message = 'PERMISSION_DENIED';
  end if;
  delete from auth.sessions where id = target_session_id;
  select organization_id into owner_org from public.profiles where id = owner;
  if owner_org is not null then
    insert into public.audit_logs (organization_id, actor_id, action, resource_type, resource_id,
      metadata)
    values (owner_org, auth.uid(), 'security.session_revoked', 'auth_user', owner::text,
      jsonb_build_object('session_id', target_session_id, 'self', owner = auth.uid()));
  end if;
  return jsonb_build_object('revoked', true);
end;
$$;

revoke all on function app_private.can_manage_user_sessions(uuid) from public, anon;
revoke all on function public.get_user_sessions(uuid) from public, anon;
revoke all on function public.revoke_user_session(uuid) from public, anon;
grant execute on function app_private.can_manage_user_sessions(uuid) to authenticated, service_role;
grant execute on function public.get_user_sessions(uuid) to authenticated, service_role;
grant execute on function public.revoke_user_session(uuid) to authenticated, service_role;
