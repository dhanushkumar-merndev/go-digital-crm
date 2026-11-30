-- One read for an uploaded call recording: audio, AI status, transcript, summary and the
-- extracted lead fields (owner request 2026-11-22, for the phone app and other clients).
--
-- The pieces already existed: attach_manual_call_recording stores the upload; the AI starts
-- either on the user's request (request_call_ai_processing) or by itself when the
-- dealership's auto-process setting is on (enqueue_ai_call_processing, unchanged here); and
-- get_ai_call_field_review returns the transcript, summary and suggested fields. This adds the recording and the processing job's state to
-- that same answer, so a client can poll one call until it reads READY. The
-- call-recording-result function adds a short-lived audio link on top.
--
-- Access is exactly get_ai_call_field_review's (call.view in the caller's record scope);
-- this function does no access check of its own beyond calling it first.

create function public.get_call_recording_result(target_call_id uuid)
returns jsonb
language plpgsql stable security definer set search_path to ''
as $$
declare
  review jsonb := public.get_ai_call_field_review(target_call_id);
  org uuid := (select c.organization_id from public.calls c where c.id = target_call_id);
  recording public.call_recordings;
  job public.ai_call_processing_jobs;
  state text;
begin
  select * into recording from public.call_recordings r
  where r.organization_id = org and r.call_id = target_call_id
  order by r.created_at desc, r.id desc limit 1;
  select * into job from public.ai_call_processing_jobs j
  where j.organization_id = org and j.call_id = target_call_id
  order by j.created_at desc, j.id desc limit 1;

  state := case
    when recording.id is null then 'NO_RECORDING'
    when recording.status <> 'READY' then 'RECORDING_' || recording.status
    when job.id is null then 'NOT_REQUESTED'
    when job.status = 'COMPLETED' then 'READY'
    when job.status = 'FAILED' then 'FAILED'
    else 'PROCESSING'
  end;

  return review || jsonb_build_object(
    'state', state,
    'recording', case when recording.id is null then null else jsonb_build_object(
      'id', recording.id,
      'object_file_id', recording.object_file_id,
      'status', recording.status,
      'source', recording.source,
      'duration_seconds', recording.duration_seconds,
      'failure_code', recording.failure_code,
      'created_at', recording.created_at
    ) end,
    'processing', case when job.id is null then null else jsonb_build_object(
      'id', job.id,
      'status', job.status,
      'safe_error_code', job.safe_error_code,
      'attempts', job.attempt_count,
      'credits_consumed', job.credits_consumed,
      'requested_at', job.created_at,
      'completed_at', job.completed_at
    ) end
  );
end;
$$;

revoke all on function public.get_call_recording_result(uuid) from public, anon;
grant execute on function public.get_call_recording_result(uuid) to authenticated;
