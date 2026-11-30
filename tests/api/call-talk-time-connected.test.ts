import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Manual QA 2026-11-26: "Talk time today" and "Average duration" are labelled as connected
// time, but summed unanswered calls too. The Connection rate card was removed on request.

const patch = readFileSync(
  'backend/db/migrations/202611260004_call_talk_time_connected_only.sql',
  'utf8',
);
const page = readFileSync('src/features/calls/call-workspace.tsx', 'utf8');

describe('call KPIs', () => {
  it('count talk time and average duration over connected calls only, in every workspace', () => {
    expect(patch).toContain('get_scoped_call_workspace_page');
    expect(patch).toContain('get_sales_consultant_call_workspace_page');
    expect(patch).toContain('public.get_call_today_summary()');
    expect(patch.match(/filter \(\n\s+where upper\(coalesce\(call_row\.outcome/g)).toHaveLength(2);
    expect(patch).not.toMatch(/create or replace function/i);
  });

  it('no longer shows a Connection rate card', () => {
    expect(page).not.toContain("label: 'Connection rate'");
    expect(page).toContain("helper: 'Per connected call'");
  });
});
