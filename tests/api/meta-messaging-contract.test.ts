import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 2026-12-10: Facebook Messenger and Instagram Direct in the Inbox. The live database
// behaviour runs in tests/sql/meta-messaging.sql and the webhook parsing in the
// provider_webhooks unit tests; these keep the wiring.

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

describe('Messenger and Instagram messaging', () => {
  const sql = migration('202612100050');
  it('stores one thread per sender and channel, service role only', () => {
    expect(sql).toContain('create or replace function public.ingest_meta_inbound_message(');
    expect(sql).toContain("then 'fb:' else 'ig:' end || target_sender_id");
    expect(sql).toContain(
      "raise exception using errcode = '42501', message = 'SERVICE_ROLE_REQUIRED'",
    );
    expect(sql).toContain('to service_role;');
    expect(sql).toContain("message = 'META_ACCOUNT_NOT_MAPPED'");
  });

  it('opens a 24-hour reply window from the customer message', () => {
    expect(sql).toContain("target_sent_at + interval '24 hours'");
    expect(sql).toContain("'reply_window_expires_at'");
  });

  it('links a thread to a lead of the same branch and takes its customer', () => {
    expect(sql).toContain('l.branch_id=c.branch_id))');
    expect(sql).toContain('customer_id=case when channel in');
  });

  it('an unlinked chat reaches the Telecallers of its branch', () => {
    const access = migration('202612100051');
    expect(access).toContain("member_row.member_type = ''TELECALLER_BDC''");
    expect(access).toContain('conversation_row.lead_id is null');
  });

  it('webhook routes Page and Instagram messages and skips echoes', () => {
    const webhook = source('backend/crates/functions/src/provider_webhooks.rs');
    expect(webhook).toContain('Some("instagram") => (INSTAGRAM, "ig-message")');
    expect(webhook).toContain('if flag("is_echo") || flag("is_deleted")');
    expect(webhook).toContain('"META_MESSENGER_INBOUND"');
    expect(webhook).toContain('asset_routes(state, "meta", "INSTAGRAM_ACCOUNT", &instagram_ids)');
  });

  it('replies only as a standard response inside the window', () => {
    const send = source('backend/crates/functions/src/send_message.rs');
    expect(send).toContain('"messaging_type": "RESPONSE"');
    expect(send).toContain('"META_REPLY_WINDOW_CLOSED"');
    expect(send).not.toContain('HUMAN_AGENT');
  });

  it('the Page connection turns Messenger and Instagram on from the granted permissions', () => {
    const connect = source('backend/crates/functions/src/meta_connect.rs');
    expect(connect).toContain('scopes.contains(&"pages_messaging")');
    expect(connect).toContain('scopes.contains(&"instagram_manage_messages")');
    expect(connect).toContain('"instagram_business_account{id,username}"');
    expect(connect).toContain('"leadgen,messages,message_deliveries,message_reads"');
  });
});
