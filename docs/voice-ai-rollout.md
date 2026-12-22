# AI agent calls: voice server rollout

AI agent auto calls run on the built-in voice server (`backend/voice`, service `voice-server`),
which uses Plivo for the phone line and Sarvam for speech and language. It runs on the main server
next to the CRM; staff click-to-call and incoming IVR calls use the same server.

## How the pieces fit

```text
crm-worker per-minute pass -> auto-call-dispatch (crm-api) -> claim_auto_call_jobs
  -> get_auto_ai_call_dispatch_context -> integrations/src/voice.rs builds the brief
  -> POST {VOICE_BACKEND_URL}/v1/calls (Idempotency-Key = job id)
  -> Plivo rings the customer

Customer picks up   -> provider-voice-ai-event (answered)
No conversation     -> provider-voice-ai-event (ended)
Call finishes       -> provider-ai-agent-result (outcome, answers, transcript)
Recording stored    -> provider-voice-ai-event (recording) -> crm-worker copies it to Tigris
```

The CRM owns the dialer, scripts, AI credits and the telecaller's review. The voice server stays
generic and knows nothing about cars or CRM fields; all of that is in
`backend/crates/integrations/src/voice.rs`.

Every report is signed with the shared secret and carries the call's context token, so a leaked
signature still reaches only an open call.

## Order of deployment

Do these in order. Nothing rings a customer until step 4.

### 1. Fill the voice settings in `prod.env`

| Variable                  | Value                                                    |
| ------------------------- | -------------------------------------------------------- |
| `VOICE_API_KEY`           | New random value, at least 16 characters                 |
| `AI_AGENT_SERVICE_SECRET` | New random value, at least 32 characters                 |
| `PLIVO_AUTH_ID`           | Plivo account                                            |
| `PLIVO_AUTH_TOKEN`        | Plivo account                                            |
| `PLIVO_FROM_NUMBER`       | Shared caller ID, E.164                                  |
| `SARVAM_API_KEY`          | Sarvam account                                           |
| `VOICE_BUCKET`            | Tigris bucket for recordings                             |
| `VOICE_LLM_BASE_URL`      | Optional: the language model endpoint, when not Sarvam's |

`compose.prod.yml` passes them on: the voice server gets its public address
(`https://<domain>/voice`) and the CRM's address, and crm-api gets `VOICE_BACKEND_URL` and
`VOICE_BACKEND_API_KEY` for the dialer. On app servers they point at the main server's private
address. Add `<VOICE_BUCKET>.t3.storage.dev` to `IVR_RECORDING_ALLOWED_HOSTS` so recording copies are accepted.
`AI_AGENT_SERVICE_SECRET` goes to both crm-api and the voice server: the voice server signs its
call reports with it and crm-api checks them, so a mismatch drops every AI call's result.

AI auto calls are placed by the platform organisation (the CRM uses the platform API key), so
they ring from `PLIVO_FROM_NUMBER`. Keep that number for the platform: once the Super Admin gives
it to a dealership under Calling → Numbers, the platform has no caller ID left and every AI call
fails with `VOICE_AI_REJECTED` (crm-api logs "this organisation has no phone number yet"). Buy a
separate number for each dealership's incoming calls and staff calling. The Super Admin reads what these
calls cost under Calling → Call costs → **AI agent calls (all dealerships)**.

Everyone who may open the call also sees how the customer behaved, the AI's review of its own call,
objections, what to send on WhatsApp, and the time and language of each line. **Lead PDF** opens the
browser's print window; **Call again** rings through the person's calling desk. The Super Admin's cost
sheet also has the cost per minute and the response time of each answer.

### 2. Deploy

`infra/scripts/deploy.sh` (see infra/README.md). The voice server waits up to two minutes for live
calls to end before it restarts.

### 3. Check it

`curl -H 'X-API-Key: …' https://<domain>/voice/v1/ping`, then in a test dealership open **Auto
call settings**, switch on **AI calling** and use **Test connection**.

### 4. First real call

1. Confirm crm-worker is running jobs (Grafana, or alert `ServiceDown` silent). The dialer pass
   and recording copies depend on it.
2. Set the mode to **AI agent** and write a script.
3. Assign a telecaller one lead whose phone is yours, and switch **Auto call** on.
4. Check the lead shows the outcome, summary and suggestions, the call shows a duration, and the
   recording plays.

## Limits

- **Hours:** the server refuses calls outside 9 AM to 9 PM IST. The CRM narrows the calling window
  to match in AI mode. If `CALL_HOURS_START` or `CALL_HOURS_END` change on the server, the CRM needs
  a migration too: the hours are in `claim_auto_call_jobs` and `get_my_auto_call_status`.
- **Rate limit:** `CALLS_RATE_LIMIT_PER_MIN` is shared by all dealerships, because the CRM is the
  server's only client. Each rejected dial costs that lead an attempt, so set this above the number
  of telecallers who run Auto call at once.
- **Inbound:** the Plivo number is outbound only. A customer who calls it back reaches nothing.
- **Data:** the voice server keeps phone numbers, transcripts and recordings for every dealership in
  one database, so back it up and secure it like the CRM.

## When a dialer pauses

| Reason shown                      | Cause                                    | Fix                                                               |
| --------------------------------- | ---------------------------------------- | ----------------------------------------------------------------- |
| AI calling is not set up          | No `voice_ai` connection for that branch | Client Admin switches on AI calling                               |
| The AI voice server is not set up | Voice settings missing in `prod.env`     | Fill them and deploy; check the Plivo and Sarvam keys             |
| The server rejected the CRM       | `VOICE_BACKEND_API_KEY` differs          | Set it again                                                      |
| Provider failing                  | Three failed dials in a row              | Check the server is up, then have the telecaller toggle Auto call |

A fixed problem does not clear a pause by itself. Saving the AI calling connection clears it for
the dealership, and a telecaller can clear their own by switching Auto call off and on.
