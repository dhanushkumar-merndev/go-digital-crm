-- What the AI agent's call page also shows (owner request 2026-12-22, same as the voice agents
-- dashboard): how the caller behaved, the AI's own review of the call, objections, what to send on
-- WhatsApp, and the time and language of each line. No figure of money is in here, so every role
-- that may open the call gets it.

create or replace function app_private.ai_call_detail(target_call_id uuid)
returns jsonb
language sql
stable security definer
set search_path to ''
as $$
  select jsonb_build_object(
    'caller_rating', voice_call.caller_rating,
    'caller_rating_reason', voice_call.extracted_fields ->> 'caller_rating_reason',
    'review_score', voice_call.review_score,
    'went_well', case when jsonb_typeof(voice_call.review -> 'went_well') = 'array'
      then voice_call.review -> 'went_well' else '[]'::jsonb end,
    'mistakes', case when jsonb_typeof(voice_call.review -> 'mistakes') = 'array' then coalesce((
      select jsonb_agg(jsonb_build_object('kind', mistake.value ->> 'kind', 'what', mistake.value ->> 'what')
        order by mistake.ordinality)
      from jsonb_array_elements(voice_call.review -> 'mistakes') with ordinality mistake
      where mistake.value ->> 'what' is not null), '[]'::jsonb) else '[]'::jsonb end,
    'objections', case when jsonb_typeof(voice_call.extracted_fields -> 'objections') = 'array'
      then voice_call.extracted_fields -> 'objections' else '[]'::jsonb end,
    'follow_up_date', voice_call.extracted_fields ->> 'follow_up_date',
    'send_on_whatsapp', coalesce((
      select jsonb_agg(followup.topic order by followup.created_at)
      from voice.call_followups followup where followup.call_id = voice_call.id), '[]'::jsonb),
    'turns', coalesce((
      select jsonb_agg(jsonb_build_object(
        'speaker', case when turn.role = 'user' then 'CUSTOMER' else 'AGENT' end,
        'text', turn.text,
        'at', turn.started_at,
        'language', turn.language,
        'interrupted', turn.interrupted
      ) order by turn.seq)
      from voice.call_turns turn
      where turn.call_id = voice_call.id and turn.role in ('user', 'assistant')), '[]'::jsonb)
  )
  from voice.calls voice_call
  where voice_call.crm_call_id = target_call_id
  order by voice_call.created_at desc
  limit 1;
$$;
revoke all on function app_private.ai_call_detail(uuid) from public, anon, authenticated;

do $patch$
declare
  definition text := pg_get_functiondef('public.get_auto_call_result(uuid)'::regprocedure);
  anchor text := $a$    'answers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'node_id', answer.node_id,$a$;
  addition text := $a$    'detail', case when call_row.call_mode = 'AUTO_AI'
      then app_private.ai_call_detail(call_row.id) end,
$a$;
begin
  if position('ai_call_detail' in definition) = 0 then
    if position(anchor in definition) = 0 then
      raise exception 'get_auto_call_result changed; patch it by hand';
    end if;
    execute replace(definition, anchor, addition || anchor);
  end if;
end
$patch$;
