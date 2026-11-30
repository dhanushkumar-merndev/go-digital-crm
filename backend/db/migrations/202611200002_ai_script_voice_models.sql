-- The AI call script gains the voice server's choices: a TTS model with its speaker
-- (`tts_model` + `voice`), the live AI model (`llm_model`) and a knowledge base to search
-- (`knowledge_base_id`). The voice server checks the names against its catalog when a call
-- starts; here only their shape is checked, so a typo cannot reach a dial.
--
-- Patched into the deployed `auto_ai_script_error` after its voice check, so later changes
-- to the function are kept. Stops if that check is not found exactly once.
do $migration$
declare
  definition text := pg_get_functiondef('app_private.auto_ai_script_error(jsonb)'::regprocedure);
  anchor constant text := 'return ''AI_SCRIPT_VOICE_INVALID'';
  end if;';
  additions constant text := '
  if script ? ''tts_model'' and coalesce(script->>''tts_model'', '''') !~ ''^[a-z0-9][a-z0-9:._-]{0,39}$'' then
    return ''AI_SCRIPT_TTS_MODEL_INVALID'';
  end if;
  -- A speaker name only means something within its model.
  if script ? ''tts_model'' and not (script ? ''voice'') then
    return ''AI_SCRIPT_VOICE_INVALID'';
  end if;
  if script ? ''llm_model'' and coalesce(script->>''llm_model'', '''') !~ ''^[a-z0-9][a-z0-9:._-]{0,63}$'' then
    return ''AI_SCRIPT_LLM_MODEL_INVALID'';
  end if;
  if script ? ''knowledge_base_id''
    and coalesce(script->>''knowledge_base_id'', '''')
      !~ ''^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'' then
    return ''AI_SCRIPT_KNOWLEDGE_BASE_INVALID'';
  end if;';
  at integer;
begin
  at := position(anchor in definition);
  if at = 0 or position(anchor in substr(definition, at + 1)) > 0 then
    raise exception 'ai script patch: voice check not found exactly once';
  end if;
  if position('AI_SCRIPT_TTS_MODEL_INVALID' in definition) > 0 then
    raise exception 'ai script patch: already applied';
  end if;
  definition := substr(definition, 1, at + length(anchor) - 1)
    || additions
    || substr(definition, at + length(anchor));
  execute definition;
end
$migration$;
