import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const setup = read('src/features/integrations/whatsapp-webhook-setup.tsx');
const integrations = read('src/features/integrations/integration-workspace.tsx');

describe('Official WhatsApp webhook on a dealership Meta app', () => {
  it('shows the callback URL to integration managers without revealing stored secrets', () => {
    expect(integrations).toContain(
      "connection.provider_key === 'whatsapp_cloud' && canManage && (",
    );
    expect(integrations).toContain('webhookUrl={connection.connection_config.webhook_url}');
    expect(setup).toContain('not shown');
    expect(setup).not.toContain('webhook_verify_token');
    expect(setup).not.toContain('app_secret');
  });
});
