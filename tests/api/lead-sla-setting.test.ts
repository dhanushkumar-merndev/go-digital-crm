import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Manual QA 2026-11-26: one SLA per dealership, on every new lead, escalated when it passes.

const migration = readFileSync('backend/db/migrations/202611260006_lead_sla_setting.sql', 'utf8');
const card = readFileSync('src/features/administration/first-call-alert-card.tsx', 'utf8');

describe('Lead SLA setting', () => {
  it('stores a bounded org setting and applies it to every new lead', () => {
    expect(migration).toContain('add column lead_sla_minutes integer not null default 1440');
    expect(migration).toContain('check (lead_sla_minutes between 5 and 10080)');
    expect(migration).toMatch(/before insert on public\.leads[\s\S]*set_lead_sla_due_at/);
  });

  it('alerts owner and Team Manager once per lead, only for recent breaches', () => {
    expect(migration).toContain("''lead-sla:''||l.id::text");
    expect(migration).toContain("''LEAD_SLA_BREACHED''");
    expect(migration).toContain("l.sla_due_at>target_now-interval ''1 day''");
    expect(migration).toContain("member_type=''TEAM_MANAGER''");
  });

  it('patches deployed functions by anchor and audits changes under team.manage', () => {
    expect(migration).not.toMatch(/create or replace function/i);
    expect(migration).toContain("has_permission(org, 'team.manage')");
    expect(migration).toContain("'lead_settings.sla_changed'");
  });

  it('is edited from the Lead response time card', () => {
    expect(card).toContain("rpc('update_lead_sla_minutes'");
    expect(card).toContain('id="lead-sla-minutes"');
  });
});
