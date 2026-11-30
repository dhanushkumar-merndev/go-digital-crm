-- The header bell reads a user's latest eight unread notifications
-- (src/features/notifications/notification-api.ts). The only index started with
-- organization_id, which the query does not filter on, so Postgres fetched every row of the
-- user, ran the row-level check app_private.can_access_organization on each, and sorted them
-- all before taking eight. A telecaller with 8,000 unread five-minute first-call alerts waited
-- about 850 ms on every page (UI audit 2026-11-26).
--
-- This index matches the query: one user, unread only, newest first. The scan stops after the
-- eight rows that pass the check, whatever the backlog.

create index if not exists notifications_user_unread_idx
  on public.notifications (user_id, created_at desc)
  where read_at is null;
