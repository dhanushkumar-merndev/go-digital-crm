-- Both read policies compared a column with itself, so any Business Owner could read the onboarding
-- submissions (legal name, GST, dealer details) and document list of every dealership.
alter policy onboarding_submissions_read on public.organization_onboarding_submissions using (
  (app_private.is_platform_admin() and app_private.mfa_policy_satisfied(null::uuid))
  or exists (
    select 1
    from public.organizations o
    join public.profiles p on p.id = auth.uid() and p.organization_id = o.id
    where o.id = organization_onboarding_submissions.organization_id
      and o.primary_owner_id = auth.uid()
      and p.active and p.deleted_at is null
      and app_private.mfa_policy_satisfied(o.id)));
alter policy onboarding_documents_read on public.organization_onboarding_documents using (
  exists (
    select 1 from public.organization_onboarding_submissions s
    where s.id = organization_onboarding_documents.submission_id
      and s.organization_id = organization_onboarding_documents.organization_id));
