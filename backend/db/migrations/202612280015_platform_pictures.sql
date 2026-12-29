-- The pictures at the top of four Super Admin pages, one small call each. Counts only.
create function public.get_platform_page_pictures(target_page text)
returns jsonb language plpgsql stable security definer set search_path to '' set timezone to 'Asia/Kolkata' as $$
declare today date := app_private.india_today(); first_month date := date_trunc('month', app_private.india_today())::date - interval '5 months';
begin
  if not app_private.is_platform_admin() or not app_private.mfa_policy_satisfied(null) then
    raise exception using errcode = '42501', message = 'PLATFORM_ADMIN_REQUIRED';
  end if;
  if target_page = 'owners' then
    return (with owner as (
        select p.id, max(u.last_sign_in_at) as seen from public.user_role_assignments a
        join public.roles r on r.id = a.role_id and r.role_key = 'business_owner'
        join public.profiles p on p.id = a.user_id and p.deleted_at is null
        left join auth.users u on u.id = p.id
        where a.active group by p.id),
      bucket as (select case when seen is null then 5 when seen >= today then 1 when seen >= today - 6 then 2 when seen >= today - 29 then 3 else 4 end as b from owner)
      select jsonb_build_object('left', jsonb_agg(jsonb_build_object('name', l.name, 'value', (select count(*) from bucket where b = l.b)) order by l.b))
      from (values (1, 'Today'), (2, 'This week'), (3, 'This month'), (4, 'Longer ago'), (5, 'Never')) l(b, name));
  elsif target_page = 'reviews' then
    return jsonb_build_object(
      'left', (select jsonb_agg(jsonb_build_object('name', to_char(m, 'Mon'),
          'value', (select count(*) from public.organization_onboarding_submissions s where s.submitted_at >= m and s.submitted_at < m + interval '1 month'),
          'secondary', (select count(*) from public.organization_onboarding_submissions s where s.reviewed_at >= m and s.reviewed_at < m + interval '1 month')) order by m)
        from generate_series(first_month::timestamptz, today::timestamptz, interval '1 month') m),
      'right', (select jsonb_agg(jsonb_build_object('name', l.name, 'value', (select count(*) from public.organization_onboarding_submissions s
            where s.reviewed_at >= first_month and s.submitted_at is not null and s.reviewed_at - s.submitted_at >= l.lo and s.reviewed_at - s.submitted_at < l.hi)) order by l.n)
        from (values (1, 'Same day', interval '-1 day', interval '1 day'), (2, '1 to 2 days', interval '1 day', interval '2 days'), (3, '2 to 7 days', interval '2 days', interval '7 days'),
          (4, 'Over a week', interval '7 days', interval '100 years')) l(n, name, lo, hi)));
  elsif target_page = 'support' then
    return jsonb_build_object(
      'left', (select jsonb_agg(jsonb_build_object('name', to_char(m, 'Mon'),
          'value', (select count(*) from public.support_access_requests s where s.created_at >= m and s.created_at < m + interval '1 month'),
          'secondary', (select count(*) from public.support_sessions s where s.starts_at >= m and s.starts_at < m + interval '1 month')) order by m)
        from generate_series(first_month::timestamptz, today::timestamptz, interval '1 month') m),
      'right', (select coalesce(jsonb_agg(jsonb_build_object('name', a.label, 'value', (select count(*) from public.support_access_requests s
            where s.created_at >= first_month and s.capability_scope -> 'permissions' ? ('area:' || a.area))) order by a.position), '[]') from app_private.support_areas a));
  elsif target_page = 'audit' then
    return (with recent as materialized (select created_at, action from public.audit_logs where created_at >= today - 13)
      select jsonb_build_object(
        'left', (select jsonb_agg(jsonb_build_object('name', to_char(d, 'DD Mon'), 'value', (select count(*) from recent r where r.created_at >= d and r.created_at < d + interval '1 day')) order by d)
          from generate_series((today - 13)::timestamptz, today::timestamptz, interval '1 day') d),
        'right', (select coalesce(jsonb_agg(jsonb_build_object('name', t.action, 'value', t.n) order by t.n desc, t.action), '[]') from (select action, count(*) as n from recent group by action order by n desc, action limit 7) t)));
  end if;
  raise exception using errcode = '22023', message = 'UNKNOWN_PAGE';
end $$;
revoke all on function public.get_platform_page_pictures(text) from public, anon;
grant execute on function public.get_platform_page_pictures(text) to authenticated;
notify pgrst, 'reload schema';
