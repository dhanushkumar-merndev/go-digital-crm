import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ACCESS_CHECK_TTL_MS,
  accessCheckCacheSize,
  accessCheckKey,
  forgetAccessCheck,
  readAccessCheck,
  rememberAccessCheck,
} from '../../src/lib/auth/access-check-cache';

const proxy = readFileSync('src/proxy.ts', 'utf8');
const crm = { destination: 'CRM', role_key: 'telecaller' };

describe('access check cache in the web proxy', () => {
  it('keys on one exact token: user, session and issue time', () => {
    const key = accessCheckKey({ sub: 'u1', session_id: 's1', iat: 100 });
    expect(key).toBe('u1|s1|100');
    expect(accessCheckKey({ sub: 'u1', session_id: 's1', iat: 101 })).not.toBe(key);
    expect(accessCheckKey({ sub: 'u2', session_id: 's1', iat: 100 })).not.toBe(key);
  });

  it('never caches when the token cannot be identified exactly', () => {
    expect(accessCheckKey(null)).toBeNull();
    expect(accessCheckKey({ sub: 'u1', iat: 100 })).toBeNull();
    expect(accessCheckKey({ sub: 'u1', session_id: 's1' })).toBeNull();
    expect(accessCheckKey({ sub: '', session_id: 's1', iat: 1 })).toBeNull();
    rememberAccessCheck(null, crm);
    expect(readAccessCheck(null)).toBeUndefined();
  });

  it('returns a user only their own answer, and only for a few seconds', () => {
    const now = 1_000_000;
    const mine = accessCheckKey({ sub: 'me', session_id: 'a', iat: 1 });
    const theirs = accessCheckKey({ sub: 'them', session_id: 'b', iat: 1 });
    rememberAccessCheck(mine, crm, now);
    expect(readAccessCheck(mine, now + 1)).toEqual(crm);
    expect(readAccessCheck(theirs, now + 1)).toBeUndefined();
    expect(readAccessCheck(mine, now + ACCESS_CHECK_TTL_MS)).toBeUndefined();
    expect(ACCESS_CHECK_TTL_MS).toBeLessThanOrEqual(5_000);
  });

  it('forgets a token at once on sign-out', () => {
    const key = accessCheckKey({ sub: 'out', session_id: 'c', iat: 2 });
    rememberAccessCheck(key, crm);
    forgetAccessCheck(key);
    expect(readAccessCheck(key)).toBeUndefined();
  });

  it('stays bounded in memory', () => {
    const now = 2_000_000;
    for (let index = 0; index < 6_000; index += 1) rememberAccessCheck(`bulk|${index}|1`, crm, now);
    expect(accessCheckCacheSize()).toBeLessThanOrEqual(5_000);
    expect(readAccessCheck('bulk|5999|1', now + 1)).toEqual(crm);
  });

  it('is used by the proxy before calling the database, and forgotten on expiry', () => {
    expect(proxy).toContain('const accessKey = accessCheckKey(claimsData.claims);');
    expect(proxy).toContain('const cached = readAccessCheck(accessKey);');
    expect(proxy).toContain('rememberAccessCheck(accessKey, data);');
    expect(proxy).toContain('forgetAccessCheck(accessKey);');
    expect(proxy.indexOf('readAccessCheck(accessKey)')).toBeLessThan(
      proxy.indexOf("supabase.rpc('get_workspace_bootstrap')"),
    );
  });
});
