import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Owner requests 2026-11-25: a WhatsApp delay panel built from timestamps already stored,
// and a tenant purge that can actually run. Behaviour is tested against Postgres in
// backend/crates/functions/tests/tenant_purge.rs and qa_checklist.rs; this keeps the wiring.

const latency = readFileSync('backend/db/migrations/202611250004_whatsapp_latency.sql', 'utf8');
const card = readFileSync('src/features/administration/whatsapp-latency-card.tsx', 'utf8');
const health = readFileSync('src/features/administration/system-health-workspace.tsx', 'utf8');
const purge = readFileSync('backend/db/migrations/202611250003_tenant_purge_order.sql', 'utf8');

describe('WhatsApp delays', () => {
  it('needs integration.view and returns no message content', () => {
    expect(latency).toContain("app_private.has_permission(org, 'integration.view')");
    expect(latency).toContain("message = 'WHATSAPP_LATENCY_ACCESS_REQUIRED'");
    expect(latency).not.toMatch(/'body'|message_row\.body/);
    expect(latency).toContain(
      'revoke all on function public.get_whatsapp_latency(integer) from public, anon;',
    );
  });

  it('is shown on System Health', () => {
    expect(card).toContain("rpc('get_whatsapp_latency'");
    expect(health).toContain('<WhatsappLatencyCard />');
  });
});

describe('tenant purge order', () => {
  it('lists every table and clears empty-able links, never organization_id', () => {
    expect(purge.match(/'DELETE', \d+\)/g)?.length).toBe(155);
    expect(purge).toContain("and att.attname <> 'organization_id'");
    expect(purge).toContain('patch anchors not found exactly once');
  });
});
