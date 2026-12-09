-- Personal AI calling reaches fresh enquiries, not the backlog (owner 2026-12-09).
-- Before: every New, never-contacted lead qualified, oldest first, so switching it on started
-- with leads from months ago (shown as Pending / SLA risk) and today's enquiry waited.
-- Now: only leads that came in during the last 48 hours (room for no-answer retries),
-- newest first. Older never-contacted leads stay with the telecaller, or an admin targets them
-- on purpose with an AI call campaign. Patched in place from the live definition.
do $patch$
declare
  body text := pg_get_functiondef('public.claim_auto_call_jobs'::regproc);
  patched text;
begin
  if position('candidate.created_at > now() - interval ''48 hours''' in body) > 0 then
    return;
  end if;
  if position('and candidate.first_contacted_at is null' in body) = 0
     or position('order by candidate.created_at, candidate.id' in body) = 0 then
    raise exception 'claim_auto_call_jobs anchor not found';
  end if;
  patched := replace(body, 'and candidate.first_contacted_at is null',
    'and candidate.first_contacted_at is null' || chr(10)
    || '      and candidate.created_at > now() - interval ''48 hours''');
  patched := replace(patched, 'order by candidate.created_at, candidate.id',
    'order by candidate.created_at desc, candidate.id');
  execute patched;
end
$patch$;
