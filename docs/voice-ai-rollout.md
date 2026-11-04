# AI agent calls: voice server rollout

AI agent auto calls run on our own voice server (repo `voice-agent`, folder `voice-backend`), which
uses Plivo for the phone line and Sarvam for speech and language. Human calling and keypad IVR calls
stay on TeleCMI.

## How the pieces fit

```text
Trigger.dev dialer pass -> dialNextAutoCalls -> claim_auto_call_jobs
  -> get_auto_ai_call_dispatch_context -> voice-ai-script.ts builds the brief
  -> POST {VOICE_BACKEND_URL}/v1/calls (Idempotency-Key = job id)
  -> Plivo rings the customer

Customer picks up   -> provider-voice-ai-event (answered)
No conversation     -> provider-voice-ai-event (ended)
Call finishes       -> provider-ai-agent-result (outcome, answers, transcript)
Recording stored    -> provider-voice-ai-event (recording) -> Trigger.dev copies it to Tigris
```

The CRM owns the dialer, scripts, AI credits and the telecaller's review. The server stays generic
and knows nothing about cars or CRM fields; all of that is in
`supabase/functions/_shared/voice-ai-script.ts`.

Every report is signed with the shared secret and carries the call's context token, so a leaked
signature still reaches only an open call.

## Order of deployment

Do these in order. Nothing rings a customer until step 6.

### 1. Deploy the voice server

Use a VPS in India, because round-trip latency is what the caller hears. `voice-backend/deploy` has
the deployment files. In the server's environment:

| Variable                   | Value                                                         |
| -------------------------- | ------------------------------------------------------------- |
| `APP_ENV`                  | `production`                                                  |
| `PUBLIC_BASE_URL`          | Its permanent `https://` address. Not a trycloudflare tunnel. |
| `API_KEY`                  | New random value, at least 16 characters                      |
| `PLIVO_AUTH_ID`            | Plivo account                                                 |
| `PLIVO_AUTH_TOKEN`         | Plivo account                                                 |
| `PLIVO_FROM_NUMBER`        | Shared caller ID, E.164                                       |
| `SARVAM_API_KEY`           | Sarvam account                                                |
| `S3_*`                     | Bucket for recordings, reachable over `https://`              |
| `CRM_EDGE_BASE_URL`        | `https://<project-ref>.supabase.co/functions/v1`              |
| `CRM_SERVICE_SECRET`       | New random value, at least 32 characters                      |
| `CALLS_RATE_LIMIT_PER_MIN` | See [Limits](#limits)                                         |

Check it with `curl -H 'X-API-Key: …' https://<server>/v1/ping`.

### 2. Set the Edge secrets

```sh
npx supabase secrets set \
  VOICE_BACKEND_URL=https://<server> \
  VOICE_BACKEND_API_KEY=<the server's API_KEY> \
  AI_AGENT_SERVICE_SECRET=<the server's CRM_SERVICE_SECRET>
```

### 3. Allow the recording host

Add the `S3_ENDPOINT` host to `IVR_RECORDING_ALLOWED_HOSTS` in the Trigger.dev production
environment. It must be `https://`, or the copy to Tigris is refused.

### 4. Apply the migration

Apply `supabase/migrations/202611040101_voice_ai_agent.sql`. It changes no tables, so it takes no
long locks. The app tolerates running before it, so the order of 4 and 5 is not critical.

### 5. Deploy the functions and the app

```sh
npx supabase functions deploy provider-voice-ai-event provider-ai-agent-result \
  auto-call-dispatch provider-webhook-piopiy provider-ivr-piopiy \
  integration-test integration-connect-piopiy
```

Do not pass `--no-verify-jwt`. `config.toml` sets each function correctly, and this list mixes both
kinds: `auto-call-dispatch`, `integration-test` and `integration-connect-piopiy` require a JWT, and
the flag would remove that from all of them.

### 6. First real call

1. Confirm production Trigger.dev is running tasks. The dialer pass and recording copies depend on
   it.
2. In a test dealership, open **Auto call settings**, switch on **AI calling**, and use **Test
   connection**.
3. Set the mode to **AI agent** and write a script.
4. Assign a telecaller one lead whose phone is yours, and switch **Auto call** on.
5. Check the lead shows the outcome, summary and suggestions, the call shows a duration, and the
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

| Reason shown                      | Cause                                      | Fix                                                               |
| --------------------------------- | ------------------------------------------ | ----------------------------------------------------------------- |
| AI calling is not set up          | No `voice_ai` connection for that branch   | Client Admin switches on AI calling                               |
| The AI voice server is not set up | Edge secrets missing, or server lacks keys | Set the secrets; check the server's Plivo and Sarvam keys         |
| The server rejected the CRM       | `VOICE_BACKEND_API_KEY` differs            | Set it again                                                      |
| Provider failing                  | Three failed dials in a row                | Check the server is up, then have the telecaller toggle Auto call |

A fixed problem does not clear a pause by itself. Saving the AI calling connection clears it for
the dealership, and a telecaller can clear their own by switching Auto call off and on.

## Removing the old worker

`services/voice-agent`, its Render worker and `ai-agent-call-context` served the PIOPIY agent. They
can go once a real call passes step 6.
