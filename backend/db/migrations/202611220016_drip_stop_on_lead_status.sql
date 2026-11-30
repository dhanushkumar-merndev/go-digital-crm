-- Drip campaigns stop when the lead moves on (QA checklist: "stop/change when lead status
-- changes").
--
-- claim_due_drip_messages already re-checks every due message at send time (a closed
-- enrollment, a paused campaign, a DORMANT lead, an opt-out). The lead's stage was only
-- read once, at enrollment, so a lead marked Lost or one that had booked kept receiving
-- the rest of its nurture schedule. Three send-time reasons are added, for campaigns that
-- follow a lead (manual enrollments, audience and new-lead campaigns; birthday, delivery
-- and other customer campaigns are not affected):
--
--   LEAD_LOST           the lead's lifecycle is Lost
--   LEAD_BOOKED         the lead has a booking that is not cancelled
--   LEAD_STAGE_CHANGED  an audience campaign filtered by stage, and the lead has left it
--
-- When one of these fires, the whole enrollment is cancelled with a readable reason and
-- its remaining queued messages are cancelled with it, instead of skipping one message at
-- each due time. A lead that is later reopened is not re-enrolled automatically; a person
-- enrolls it again.

alter table public.customer_drip_messages
  drop constraint customer_drip_messages_skip_reason_check,
  add constraint customer_drip_messages_skip_reason_check check (
    skip_reason is null or skip_reason = any (array[
      'CAMPAIGN_PAUSED', 'DORMANT', 'OPTED_OUT', 'NO_RECIPIENT', 'EMAIL_CONDITION_CHANGED',
      'ENROLLMENT_CLOSED', 'LEAD_LOST', 'LEAD_BOOKED', 'LEAD_STAGE_CHANGED'
    ])
  );

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.claim_due_drip_messages(text, integer)'::regprocedure);
  old_reason constant text := $a$        ) then 'DORMANT'$a$;
  new_reason constant text := $a$        ) then 'DORMANT'
        when enrollment_row.lead_id is not null
          and (campaign_row.id is null or campaign_row.trigger_type in ('AUDIENCE', 'LEAD_CREATED'))
          and exists (
            select 1 from public.leads status_lead
            where status_lead.id = enrollment_row.lead_id
              and status_lead.organization_id = enrollment_row.organization_id
              and status_lead.lifecycle_status = 'Lost'
          ) then 'LEAD_LOST'
        when enrollment_row.lead_id is not null
          and (campaign_row.id is null or campaign_row.trigger_type in ('AUDIENCE', 'LEAD_CREATED'))
          and exists (
            select 1 from public.bookings status_booking
            where status_booking.organization_id = enrollment_row.organization_id
              and status_booking.lead_id = enrollment_row.lead_id
              and status_booking.deleted_at is null
              and status_booking.status <> 'CANCELLED'
          ) then 'LEAD_BOOKED'
        when enrollment_row.lead_id is not null
          and campaign_row.trigger_type = 'AUDIENCE'
          and jsonb_typeof(campaign_row.audience_filter -> 'lifecycle_status') = 'array'
          and jsonb_array_length(campaign_row.audience_filter -> 'lifecycle_status') > 0
          and not exists (
            select 1 from public.leads stage_lead
            where stage_lead.id = enrollment_row.lead_id
              and stage_lead.organization_id = enrollment_row.organization_id
              and stage_lead.lifecycle_status::text in (
                select jsonb_array_elements_text(campaign_row.audience_filter -> 'lifecycle_status')
              )
          ) then 'LEAD_STAGE_CHANGED'$a$;
  old_close constant text := $a$  if cardinality(skipped_enrollment_ids) > 0 then
$a$;
  new_close constant text := $a$  if cardinality(skipped_enrollment_ids) > 0 then
    -- The lead moved on: close the whole enrollment and its remaining queue at once.
    with moved_on as (
      select distinct on (moved_message.enrollment_id)
        moved_message.enrollment_id, moved_message.skip_reason
      from public.customer_drip_messages moved_message
      where moved_message.enrollment_id = any(skipped_enrollment_ids)
        and moved_message.skip_reason in ('LEAD_LOST', 'LEAD_BOOKED', 'LEAD_STAGE_CHANGED')
      order by moved_message.enrollment_id, moved_message.updated_at desc
    ), closed as (
      update public.customer_drip_enrollments enrollment_row
      set status = 'CANCELLED', cancelled_at = now(), updated_at = now(),
        version = enrollment_row.version + 1,
        cancellation_reason = case moved_on.skip_reason
          when 'LEAD_LOST' then 'Stopped: the lead was marked Lost'
          when 'LEAD_BOOKED' then 'Stopped: the lead has booked'
          else 'Stopped: the lead left the campaign stage'
        end
      from moved_on
      where enrollment_row.id = moved_on.enrollment_id and enrollment_row.status = 'ACTIVE'
      returning enrollment_row.id, moved_on.skip_reason
    )
    update public.customer_drip_messages pending_row
    set status = 'CANCELLED', skip_reason = closed.skip_reason,
      failure_reason = 'Skipped: ' || replace(lower(closed.skip_reason), '_', ' '),
      updated_at = now()
    from closed
    where pending_row.enrollment_id = closed.id and pending_row.status = 'QUEUED';

$a$;
begin
  if position(old_reason in definition) = 0 or position(old_close in definition) = 0 then
    raise exception 'claim_due_drip_messages anchors not found';
  end if;
  execute replace(replace(definition, old_reason, new_reason), old_close, new_close);
end;
$patch$;
