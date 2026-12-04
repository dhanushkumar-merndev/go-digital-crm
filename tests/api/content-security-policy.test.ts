import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildContentSecurityPolicy,
  createNonce,
} from '../../src/lib/security/content-security-policy';

const proxy = readFileSync('src/proxy.ts', 'utf8');
const layout = readFileSync('src/app/layout.tsx', 'utf8');
const nextConfig = readFileSync('next.config.ts', 'utf8');

function directive(policy: string, name: string) {
  return policy
    .split('; ')
    .find((part) => part.startsWith(`${name} `))
    ?.slice(name.length + 1);
}

describe('enforced Content-Security-Policy', () => {
  it('lets only scripts carrying the request nonce run, without eval in production', () => {
    const policy = buildContentSecurityPolicy({ nonce: 'abc123', frameAncestors: "'none'" });
    expect(directive(policy, 'script-src')).toBe(
      "'self' 'nonce-abc123' 'strict-dynamic' 'wasm-unsafe-eval'",
    );
    expect(policy).not.toContain("'unsafe-eval'");
    expect(directive(policy, 'object-src')).toBe("'none'");
    expect(directive(policy, 'base-uri')).toBe("'self'");
    expect(directive(policy, 'frame-ancestors')).toBe("'none'");
  });

  it('adds eval and plain http only in development', () => {
    const policy = buildContentSecurityPolicy({
      nonce: 'n',
      frameAncestors: "'none'",
      development: true,
    });
    expect(directive(policy, 'script-src')).toContain("'unsafe-eval'");
    expect(directive(policy, 'connect-src')).toContain('http:');
  });

  it('allows the crm-api origin and its socket when it is another host', () => {
    const policy = buildContentSecurityPolicy({
      nonce: 'n',
      frameAncestors: "'none'",
      apiUrl: 'https://api.example.com',
    });
    const connect = directive(policy, 'connect-src') ?? '';
    expect(connect).toContain('https://api.example.com');
    expect(connect).toContain('wss://api.example.com');
    expect(connect).not.toContain('*');
  });

  it('allows every loopback port on a local stack (API and voice desk socket differ)', () => {
    const policy = buildContentSecurityPolicy({
      nonce: 'n',
      frameAncestors: "'none'",
      apiUrl: 'http://127.0.0.1:56081',
    });
    const connect = directive(policy, 'connect-src') ?? '';
    expect(connect).toContain('http://127.0.0.1:*');
    expect(connect).toContain('ws://127.0.0.1:*');
    expect(connect.split(' ')).not.toContain('http:');
    expect(connect.split(' ')).not.toContain('ws:');
  });

  it('ignores a malformed api url instead of throwing', () => {
    const policy = buildContentSecurityPolicy({
      nonce: 'n',
      frameAncestors: "'none'",
      apiUrl: 'not a url',
    });
    expect(directive(policy, 'connect-src')).toBe("'self' https: wss:");
  });

  it('makes a fresh unpredictable nonce for every request', () => {
    const nonces = new Set(Array.from({ length: 200 }, createNonce));
    expect(nonces.size).toBe(200);
    for (const nonce of nonces) expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });

  it('is set on every page response and forwarded so Next.js stamps its scripts', () => {
    expect(proxy).toContain("forwarded.set('Content-Security-Policy', policy)");
    expect(proxy).toContain("response.headers.set('Content-Security-Policy', policy)");
    expect(proxy).toContain('forwarded.set(NONCE_HEADER, nonce)');
    expect(proxy).not.toContain('NextResponse.next({ request })');
    expect(proxy).toContain('const upstreamHeaders = new Headers(forwarded)');
    // The chat iframe keeps its per-connection frame-ancestors.
    expect(proxy).toContain('await embedChatFrameAncestors(pathname)');
  });

  it('stamps the pre-paint script and no longer ships a report-only copy', () => {
    expect(layout).toContain('<script nonce={nonce}');
    expect(layout).toContain('(await headers()).get(NONCE_HEADER)');
    expect(nextConfig).not.toContain('Content-Security-Policy-Report-Only');
    expect(nextConfig).toContain("key: 'X-Frame-Options', value: 'DENY'");
  });
});
