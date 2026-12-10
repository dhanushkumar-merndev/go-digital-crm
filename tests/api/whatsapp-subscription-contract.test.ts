import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 2026-12-10: Meta sends a WhatsApp account's customer messages and delivery/read statuses only
// to apps subscribed to that account. Saving the WhatsApp connection now subscribes it, as the
// Page connection already did, and the save screen says whether Meta accepted it.

const root = process.cwd();
const source = (path: string) => readFileSync(join(root, path), 'utf8');

describe('WhatsApp account subscription on save', () => {
  const connect = source('backend/crates/functions/src/meta_connect.rs');

  it('subscribes the WhatsApp account to the token app after the save', () => {
    expect(connect).toContain('async fn whatsapp_subscribe(');
    expect(connect).toContain('"{}/{version}/{}/subscribed_apps"');
    expect(connect).toContain('appsecret_proof={}');
    expect(connect).toContain("jsonb_build_object('webhook_subscription', $3::text)");
    expect(connect).toContain('"WHATSAPP_WEBHOOK_SUBSCRIPTION_PENDING"');
  });

  it('reports the outcome to the save screen', () => {
    expect(connect).toContain(
      '"webhook_subscription": if subscribed { "SUBSCRIBED" } else { "PENDING" }',
    );
    expect(source('src/features/integrations/whatsapp-webhook-setup.tsx')).toContain(
      "subscription === 'SUBSCRIBED'",
    );
    expect(source('src/features/integrations/integration-workspace.tsx')).toContain(
      'subscription={whatsappSetup.webhook_subscription}',
    );
  });
});
