import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// 2026-12-10: public privacy, terms and data deletion pages for Meta App Review,
// linked from the login page and reachable signed in or out.

const read = (path: string) => readFileSync(path, 'utf8');

describe('public legal pages', () => {
  it('skip the sign-in and workspace checks for everyone', () => {
    const proxy = read('src/proxy.ts');
    expect(proxy).toContain(
      "const legalPaths = new Set(['/privacy', '/terms', '/data-deletion']);",
    );
    expect(proxy).toContain('if (legalPaths.has(pathname)) return passThrough();');
  });

  it('exist and read the contact email per request', () => {
    for (const page of ['privacy', 'terms', 'data-deletion']) {
      const source = read(`src/app/${page}/page.tsx`);
      expect(source).toContain('await connection();');
      expect(source).toContain('legalContactEmail()');
    }
    expect(read('infra/compose/compose.prod.yml')).toContain(
      'LEGAL_CONTACT_EMAIL: ${LEGAL_CONTACT_EMAIL:-}',
    );
  });

  it('are linked from the login page', () => {
    const login = read('src/app/login/page.tsx');
    expect(login).toContain('href="/terms"');
    expect(login).toContain('href="/privacy"');
  });
});
