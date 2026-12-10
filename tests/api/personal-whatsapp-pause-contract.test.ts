import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 2026-12-10: a personal WhatsApp send the gateway refuses before dispatch no longer
// counts toward the 30-minute pause, and the Inbox explains the refusal next to the
// composer with a way to fix it. The database behaviour runs in
// tests/sql/personal-whatsapp-pause.sql; these keep the wiring.

const root = process.cwd();
function migration(prefix: string) {
  const dir = join(root, 'backend/db/migrations');
  const file = readdirSync(dir).find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`migration ${prefix} missing`);
  return readFileSync(join(dir, file), 'utf8');
}
function source(path: string) {
  return readFileSync(join(root, path), 'utf8');
}

describe('personal WhatsApp refusals and the pause', () => {
  it('stores a refusal as failed without counting it toward the pause', () => {
    const sql = migration('202612100052');
    expect(sql).toContain("'SENT','DELIVERED','READ','FAILED','UNKNOWN','REJECTED'");
    expect(sql).toContain(
      "case when target_status='REJECTED' then 'FAILED' else target_status end",
    );
    expect(sql).toContain("safe_error_code is distinct from 'PERSONAL_WHATSAPP_SEND_REJECTED'");
    expect(sql).toContain('not every anchor matched');
  });

  it('send-message reports a pre-dispatch refusal as REJECTED', () => {
    const send = source('backend/crates/functions/src/send_message.rs');
    expect(send).toContain('"target_status": if rejected { "REJECTED" } else { "UNKNOWN" }');
  });

  it('the Inbox explains the refusal beside the composer and offers the customer link', () => {
    const inbox = source('src/features/inbox/inbox-workspace.tsx');
    expect(inbox).toContain('setSendNotice({ conversationId: next.conversationId, code })');
    expect(inbox).not.toContain("title: 'Message was not sent'");
    expect(inbox).toContain("threadNotice === 'PERSONAL_WHATSAPP_SEND_DENIED'");
    expect(inbox).toContain('Convert to customer');
    expect(inbox).toContain('<CustomerMatchDialog');
    expect(inbox).toContain("personalReason === 'PERSONAL_WHATSAPP_PAUSED'");
    expect(source('src/features/inbox/inbox-api.ts')).toContain(
      'export async function fetchInboxMatchableLead(',
    );
  });
});

describe('linking older leads on the same number from the chat', () => {
  it('reads only the chat owner’s records and links through resolve_lead_customer', () => {
    const sql = migration('202612100053');
    expect(sql).toContain(
      'create or replace function public.get_personal_whatsapp_contact_records(',
    );
    expect(sql).toContain('owner_user_id = actor');
    expect(sql).toContain('app_private.personal_whatsapp_actor_record(actor');
    expect(sql).toContain(
      'grant execute on function public.get_personal_whatsapp_contact_records(uuid) to authenticated',
    );
    const inbox = source('src/features/inbox/inbox-workspace.tsx');
    expect(inbox).toContain('fetchPersonalContactRecords(activeConversation!.id)');
    expect(inbox).toContain("resolution: 'LINK_EXISTING'");
    expect(inbox).toContain("hasWorkspacePermission(session, 'customer.link')");
  });
});
