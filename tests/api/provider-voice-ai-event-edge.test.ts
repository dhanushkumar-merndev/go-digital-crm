import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { z } from 'zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { aiAgentJson, aiAgentRpcFailure } from '../../supabase/functions/_shared/ai-agent';

const callId = '87bfa54c-64cb-4ec7-b7d4-1c5f9be77744';
const voiceCallId = '01a1a62b-c67f-740a-a80b-87db3d70d92c';
const contextToken = 'a'.repeat(64);
const code = ts.transpileModule(
  readFileSync('supabase/functions/provider-voice-ai-event/index.ts', 'utf8').replace(
    /^import[\s\S]*?from ['"][^'"]+['"];\s*/gm,
    '',
  ),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
).outputText;

let handler: (request: Request) => Promise<Response>;
let signed: ReturnType<typeof vi.fn>;
let rpc: ReturnType<typeof vi.fn>;
let enqueue: ReturnType<typeof vi.fn>;
let dial: ReturnType<typeof vi.fn>;

// Field for field what crm.rs in the voice server posts.
const report = (event: string, extra: Record<string, unknown> = {}) => ({
  event,
  call_id: callId,
  context_token: contextToken,
  voice_call_id: voiceCallId,
  ...extra,
});
const post = (body: unknown) =>
  handler(new Request('http://test/event', { method: 'POST', body: JSON.stringify(body) }));

beforeEach(() => {
  signed = vi.fn(async (request: Request) => request.text());
  rpc = vi.fn().mockResolvedValue({
    data: { organization_id: 'org', branch_id: 'branch', call_id: callId, pending_result: false },
    error: null,
  });
  enqueue = vi.fn().mockResolvedValue('run-1');
  dial = vi.fn().mockResolvedValue({ claimed: 0, results: [] });
  new Function(
    'z',
    'aiAgentJson',
    'aiAgentRpcFailure',
    'readSignedAiAgentBody',
    'dialNextAutoCalls',
    'serviceClient',
    'enqueueTriggerTask',
    'Deno',
    code,
  )(z, aiAgentJson, aiAgentRpcFailure, signed, dial, () => ({ rpc }), enqueue, {
    serve: (fn: typeof handler) => {
      handler = fn;
    },
  });
});

describe('provider-voice-ai-event', () => {
  it('refuses an unsigned report without touching the database', async () => {
    signed.mockResolvedValue(null);
    const response = await post(report('answered'));
    expect(response.status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('refuses other methods, broken JSON and unknown shapes', async () => {
    expect((await handler(new Request('http://test/event'))).status).toBe(405);
    const broken = new Request('http://test/event', { method: 'POST', body: '{' });
    expect((await handler(broken)).status).toBe(400);
    for (const body of [
      report('transferred'),
      report('answered', { context_token: 'short' }),
      report('ended', { status: 'RINGING' }),
      report('recording'),
      report('recording', { recording_url: 'not a url' }),
    ])
      expect((await post(body)).status).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('records a pick-up and neither ingests nor dials', async () => {
    expect((await post(report('answered'))).status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('apply_voice_ai_call_event', {
      target_call_id: callId,
      target_context_token: contextToken,
      target_event: 'answered',
      target_status: null,
      target_duration_seconds: null,
      target_recording_ref: null,
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(dial).not.toHaveBeenCalled();
  });

  it('dials the next lead when a call ends with nothing more to come', async () => {
    await post(report('ended', { status: 'NO_ANSWER', duration_seconds: 0 }));
    expect(rpc.mock.calls[0][1]).toMatchObject({
      target_event: 'ended',
      target_status: 'NO_ANSWER',
      target_duration_seconds: 0,
    });
    expect(dial).toHaveBeenCalledTimes(1);
  });

  it('waits for the result when the call is still pending', async () => {
    rpc.mockResolvedValue({ data: { pending_result: true }, error: null });
    await post(report('ended', { status: 'COMPLETED', duration_seconds: 42 }));
    expect(dial).not.toHaveBeenCalled();
  });

  it('copies a recording into storage, keyed so a retry reuses the first run', async () => {
    rpc.mockResolvedValue({
      data: {
        organization_id: 'org',
        branch_id: 'branch',
        call_id: callId,
        recording_id: 'rec-1',
        pending_result: true,
      },
      error: null,
    });
    const url = 'https://storage.example.com/calls/1.mp3?signature=abc';
    expect((await post(report('recording', { recording_url: url }))).status).toBe(200);
    expect(rpc.mock.calls[0][1].target_recording_ref).toBe(voiceCallId);
    expect(enqueue).toHaveBeenCalledWith(
      'provider-recording-ingest',
      {
        organizationId: 'org',
        branchId: 'branch',
        callId,
        recordingId: 'rec-1',
        providerRecordingUrl: url,
        mimeType: 'audio/mpeg',
      },
      'voice-ai-recording:rec-1',
    );
  });

  it('answers with the codes the voice server decides retries on', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'AI_CALL_TOKEN_INVALID' } });
    expect((await post(report('answered'))).status).toBe(403);
    rpc.mockResolvedValue({ data: null, error: { message: 'AUTO_CALL_NOT_FOUND' } });
    expect((await post(report('answered'))).status).toBe(404);
    rpc.mockResolvedValue({ data: null, error: { code: '57014', message: 'canceling' } });
    expect((await post(report('answered'))).status).toBe(500);
    rpc.mockRejectedValue(new Error('network'));
    expect((await post(report('answered'))).status).toBe(500);
  });

  it('asks for a retry when the recording cannot be queued', async () => {
    rpc.mockResolvedValue({
      data: { recording_id: 'rec-1', pending_result: false },
      error: null,
    });
    enqueue.mockRejectedValue(new Error('TRIGGER_ENQUEUE_FAILED'));
    const url = 'https://storage.example.com/calls/1.mp3';
    expect((await post(report('recording', { recording_url: url }))).status).toBe(500);
  });
});
