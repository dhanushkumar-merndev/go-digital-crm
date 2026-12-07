import { describe, expect, it } from 'vitest';
import { decideAccess, type AccessContext } from '../../src/lib/auth/access-decision';

const active: AccessContext = {
  authenticated: true,
  userActive: true,
  tenantStatus: 'ACTIVE',
  hasRoleAssignment: true,
  mfaRequired: false,
  mfaSatisfied: false,
  supportController: false,
};

describe('account access decision', () => {
  it('allows a valid active user', () =>
    expect(decideAccess(active)).toEqual({ allowed: true, destination: 'CRM' }));
  it('requires MFA before privileged access', () =>
    expect(decideAccess({ ...active, mfaRequired: true })).toEqual({
      allowed: false,
      destination: 'MFA',
    }));
  it('blocks normal users during support maintenance', () =>
    expect(decideAccess({ ...active, tenantStatus: 'SUPPORT_MAINTENANCE' })).toEqual({
      allowed: false,
      destination: 'MAINTENANCE',
    }));
  it('allows the authorized support controller during maintenance', () =>
    expect(
      decideAccess({ ...active, tenantStatus: 'SUPPORT_MAINTENANCE', supportController: true }),
    ).toEqual({ allowed: true, destination: 'CRM' }));
  it('makes an onboarding owner enrol MFA before the onboarding form', () =>
    expect(
      decideAccess({
        ...active,
        tenantStatus: 'ONBOARDING',
        mfaRequired: true,
        mfaSatisfied: false,
      }),
    ).toEqual({ allowed: false, destination: 'MFA' }));
  it('sends an onboarding owner with MFA to onboarding', () =>
    expect(
      decideAccess({
        ...active,
        tenantStatus: 'UNDER_REVIEW',
        mfaRequired: true,
        mfaSatisfied: true,
      }),
    ).toEqual({ allowed: false, destination: 'ONBOARDING' }));
  it('locks suspended tenants before anything else', () =>
    expect(decideAccess({ ...active, tenantStatus: 'SUSPENDED', mfaRequired: true })).toEqual({
      allowed: false,
      destination: 'ACCOUNT_LOCKED',
    }));
});
