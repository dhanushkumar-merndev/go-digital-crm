import { z } from 'npm:zod@4';
import { aiAgentJson, aiAgentRpcFailure, readSignedAiAgentBody } from '../_shared/ai-agent.ts';
import { dialNextAutoCalls } from '../_shared/auto-call.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { enqueueTriggerTask } from '../_shared/trigger-task.ts';

// Call progress from our voice server: the customer picked up, the call ended
// without a conversation, or the recording is ready. Signed like the agent
// endpoints, and each report carries the call's context token. The outcome and
// answers arrive separately through provider-ai-agent-result.

const base = {
  call_id: z.uuid(),
  context_token: z.string().regex(/^[a-f0-9]{64}$/),
  voice_call_id: z.uuid(),
};

const schema = z.discriminatedUnion('event', [
  z.object({ ...base, event: z.literal('answered') }),
  z.object({
    ...base,
    event: z.literal('ended'),
    status: z.enum(['COMPLETED', 'BUSY', 'NO_ANSWER', 'FAILED']),
    duration_seconds: z.number().int().min(0).max(86_400).nullable().optional(),
  }),
  z.object({ ...base, event: z.literal('recording'), recording_url: z.url().max(4096) }),
]);

type Finalized = {
  organization_id?: string;
  branch_id?: string;
  call_id?: string;
  recording_id?: string | null;
  pending_result?: boolean;
};

Deno.serve(async (request) => {
  if (request.method !== 'POST') return aiAgentJson(405, { code: 'METHOD_NOT_ALLOWED' });
  try {
    const rawBody = await readSignedAiAgentBody(request);
    if (rawBody === null) return aiAgentJson(401, { code: 'INVALID_SIGNATURE' });
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return aiAgentJson(400, { code: 'INVALID_JSON' });
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) return aiAgentJson(422, { code: 'INVALID_PAYLOAD' });
    const input = parsed.data;
    const admin = serviceClient();
    const { data, error } = await admin.rpc('apply_voice_ai_call_event', {
      target_call_id: input.call_id,
      target_context_token: input.context_token,
      target_event: input.event,
      target_status: input.event === 'ended' ? input.status : null,
      target_duration_seconds: input.event === 'ended' ? (input.duration_seconds ?? null) : null,
      // The recording is known by the voice call it belongs to.
      target_recording_ref: input.event === 'recording' ? input.voice_call_id : null,
    });
    if (error) return aiAgentRpcFailure(error);
    const result = data as Finalized;

    if (input.event === 'recording' && result.recording_id) {
      // The signed URL is temporary input; the task copies the file to Tigris.
      // A failed enqueue answers 500, and the voice server's retry is safe here:
      // the recording row and this idempotency key both dedupe.
      await enqueueTriggerTask(
        'provider-recording-ingest',
        {
          organizationId: result.organization_id,
          branchId: result.branch_id,
          callId: result.call_id,
          recordingId: result.recording_id,
          providerRecordingUrl: input.recording_url,
          mimeType: 'audio/mpeg',
        },
        `voice-ai-recording:${result.recording_id}`,
      );
    }
    // The telecaller's next lead is dialled now rather than at the next minute.
    if (input.event === 'ended' && !result.pending_result)
      await dialNextAutoCalls(admin, `voice-ai-event:${input.call_id}`, 5).catch(() => null);
    return aiAgentJson(200, { code: 'APPLIED' });
  } catch {
    return aiAgentJson(500, { code: 'AI_AGENT_REQUEST_FAILED' });
  }
});
