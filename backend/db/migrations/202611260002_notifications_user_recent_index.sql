-- The notification list with read and unread together ("All", newest first) had no index
-- that sorts one user's rows by time: notifications_user_idx starts with organization_id and
-- puts read_at before created_at. Postgres read every row of the user, ran the row-level check
-- on each and sorted them, about 600 ms for a Team Manager with 8,000 alerts on every page that
-- shows the list (UI audit 2026-11-26). Unread-only reads use notifications_user_unread_idx
-- (202611260001); this one serves "All" and "Read".

create index if not exists notifications_user_recent_idx
  on public.notifications (user_id, created_at desc);
