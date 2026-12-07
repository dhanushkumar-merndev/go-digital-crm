-- Client Admin Users page, visual summary: how many accounts are still on their first
-- invitation and how many signed in during the last 7 days, plus an INVITED status filter.
-- Patched from the live definition so later edits are kept.

create or replace function app_private.tenant_user_invited(target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select user_row.last_sign_in_at is null and user_row.email_confirmed_at is null
    from auth.users user_row where user_row.id = target_user_id
  ), false);
$$;
revoke all on function app_private.tenant_user_invited(uuid) from public, anon;
grant execute on function app_private.tenant_user_invited(uuid) to authenticated;

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_tenant_user_workspace(integer,integer,text,text,uuid,uuid,text,text,uuid,text)'::regprocedure);
  edits text[][] := array[
    array[
      $a$'LOCKED', 'MFA_ENROLLED', 'MFA_NOT_ENROLLED')$a$,
      $r$'LOCKED', 'MFA_ENROLLED', 'MFA_NOT_ENROLLED', 'INVITED')$r$
    ],
    array[
      $a$      or (target_status = 'MFA_NOT_ENROLLED' and not app_private.tenant_user_mfa_enrolled(eligible_row.id))$a$,
      $r$      or (target_status = 'MFA_NOT_ENROLLED' and not app_private.tenant_user_mfa_enrolled(eligible_row.id))
      or (target_status = 'INVITED' and eligible_row.active and app_private.tenant_user_invited(eligible_row.id))$r$
    ],
    array[
      $a$      count(*) filter (where app_private.tenant_user_locked(eligible_row.id)) as locked_users
    from eligible_rows eligible_row$a$,
      $r$      count(*) filter (where app_private.tenant_user_locked(eligible_row.id)) as locked_users,
      count(*) filter (where eligible_row.active and app_private.tenant_user_invited(eligible_row.id)) as invited_users,
      count(*) filter (where exists (
        select 1 from auth.users user_row
        where user_row.id = eligible_row.id and user_row.last_sign_in_at >= now() - interval '7 days'
      )) as signed_in_7d
    from eligible_rows eligible_row$r$
    ],
    array[
      $a$      'locked_users', eligible_summary.locked_users
    )$a$,
      $r$      'locked_users', eligible_summary.locked_users,
      'invited_users', eligible_summary.invited_users,
      'signed_in_7d', eligible_summary.signed_in_7d
    )$r$
    ]
  ];
  edit text[];
begin
  if position('invited_users' in definition) > 0 then
    return;
  end if;
  foreach edit slice 1 in array edits loop
    if position(edit[1] in definition) = 0 then
      raise exception 'get_tenant_user_workspace anchor not found: %', left(edit[1], 60);
    end if;
    definition := replace(definition, edit[1], edit[2]);
  end loop;
  execute definition;
end;
$patch$;
