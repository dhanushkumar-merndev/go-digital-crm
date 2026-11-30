import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Product decisions 2026-11-28: Business Owner, GM Sales and Sales Manager see what calling
// costs the dealership; a dealership pays the real cost plus GST by default, and the Super
// Admin may set a per-dealership price when creating it.

const spend = readFileSync('backend/db/migrations/202611280001_calling_spend.sql', 'utf8');
const price = readFileSync('backend/db/migrations/202611280002_calling_price.sql', 'utf8');
const bridge = readFileSync('backend/crates/functions/src/voice_bridge.rs', 'utf8');
const billing = readFileSync('backend/voice/crates/server/src/services/billing.rs', 'utf8');
const navigation = readFileSync('src/config/navigation/index.ts', 'utf8');
const route = readFileSync('src/app/[role]/[[...slug]]/page.tsx', 'utf8');

describe('calling spend for dealership executives', () => {
  it('is read only for the executive and admin roles, nobody else', () => {
    expect(spend).toMatch(/create or replace function public\.get_calling_spend/);
    expect(spend).toMatch(/stable\s+security definer\s+set search_path to ''/);
    for (const role of [
      'business-owner',
      'gm-sales',
      'showroom-manager',
      'client-admin',
      'system-administrator',
    ])
      expect(spend).toContain(`'${role}'`);
    expect(spend).not.toContain("'telecaller'");
    expect(spend).not.toContain("'sales-consultant'");
    expect(spend).toContain("errcode = '42501', message = 'CALLING_SPEND_PERMISSION_REQUIRED'");
    expect(spend).toContain("access ->> 'destination' is distinct from 'CRM'");
  });

  it('reads only the caller’s own dealership and never lead names, phones or real cost', () => {
    expect(spend).toContain('org := app_private.current_tenant_organization();');
    expect(spend.match(/tenant_id = org/g)?.length).toBeGreaterThanOrEqual(3);
    expect(spend).not.toMatch(/lead_name|to_number|cost_inr|telephony_cost/);
    expect(spend).toContain(
      'revoke all on function public.get_calling_spend(integer) from public;',
    );
  });

  it('has a page for GM and Sales Manager and sits on the owner’s Credits & Usage', () => {
    expect(navigation.match(/\['Calling Cost', 'calling-cost', 'Coins'\]/g)).toHaveLength(2);
    expect(route).toMatch(
      /slug\[0\] === 'calling-cost' &&\s*\(role === 'gm-sales' \|\| role === 'showroom-manager'\)/,
    );
    expect(route).toMatch(/slug\[0\] === 'credits-usage'[\s\S]{0,600}<CallingSpendPanel \/>/);
  });
});

describe('calling price per dealership', () => {
  it('defaults to the real cost: no platform fee', () => {
    expect(price).toContain(
      `value || '{"ai_per_min": 0, "staff_per_min": 0, "ivr_per_min": 0}'::jsonb`,
    );
    expect(billing).toMatch(/ai_per_min: 0\.0,\s*staff_per_min: 0\.0,\s*ivr_per_min: 0\.0,/);
  });

  it('is set by a Super Admin only, range-checked and audited', () => {
    expect(price).toMatch(
      /not app_private\.is_platform_admin\(\)\s*or not app_private\.mfa_policy_satisfied\(null\)/,
    );
    expect(price).toContain("message = 'INVALID_CALLING_PRICE'");
    expect(price).toContain("'calling.price_set'");
    expect(price).toContain(
      'alter table public.organization_calling_prices enable row level security;',
    );
    expect(price).toContain(
      'revoke all on table public.organization_calling_prices from public, anon, authenticated;',
    );
  });

  it('reaches the voice server once, without overwriting a later change', () => {
    expect(bridge).toContain('left join public.organization_calling_prices p');
    expect(price).toMatch(/insert into tenants \(id, name, slug, rates\)/);
    // Only the name is updated on later syncs.
    expect(price).toMatch(
      /on conflict \(id\) do update set name = excluded\.name, updated_at = now\(\)\s*where tenants\.name is distinct from excluded\.name;/,
    );
  });
});
