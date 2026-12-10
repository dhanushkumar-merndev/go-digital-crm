import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 2026-12-10: Messenger and Instagram delivery/read receipts move the Page's replies to
// Delivered and Seen. Database behaviour: tests/sql/meta-message-status.sql; webhook
// parsing: the provider_webhooks unit tests.

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), 'utf8');
function migration(prefix: string) {
  const dir = join(root, 'backend/db/migrations');
  const file = readdirSync(dir).find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`migration ${prefix} missing`);
  return read(join('backend/db/migrations', file));
}

describe('Messenger and Instagram receipts', () => {
  it('applies receipts forward only, backend role only', () => {
    const sql = migration('202612100054');
    expect(sql).toContain('create or replace function public.apply_meta_message_status(');
    expect(sql).toContain(
      "(target_status = 'READ' and message_row.delivery_status in ('SENT', 'DELIVERED'))",
    );
    expect(sql).toContain('to service_role;');
  });

  it('subscribes the Page to deliveries and reads and dispatches the receipts', () => {
    expect(read('backend/crates/functions/src/meta_connect.rs')).toContain(
      '"leadgen,messages,message_deliveries,message_reads"',
    );
    const webhooks = read('backend/crates/functions/src/provider_webhooks.rs');
    expect(webhooks).toContain('"META_MESSENGER_STATUS"');
    expect(webhooks).toContain('"META_INSTAGRAM_STATUS"');
    expect(read('backend/crates/crm-worker/src/tasks/provider_events.rs')).toContain(
      '"META_MESSENGER_STATUS" | "META_INSTAGRAM_STATUS" => self.meta_status(event).await,',
    );
  });
});
