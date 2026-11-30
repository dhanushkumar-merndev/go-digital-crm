import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();

function read(path: string) {
  return readFileSync(resolve(root, path), 'utf8');
}

describe('production deployment contracts', () => {
  it('pins supported runtimes and the package manager', () => {
    const packageJson = JSON.parse(read('package.json')) as {
      engines: { node: string; pnpm: string };
      packageManager: string;
    };
    expect(read('.nvmrc').trim()).toBe('24.18.0');
    expect(packageJson.engines).toEqual({ node: '24.x', pnpm: '11.21.0' });
    expect(packageJson.packageManager).toBe('pnpm@11.21.0');
  });

  it('keeps CI on API/backend checks and covers each build boundary', () => {
    const workflow = read('.github/workflows/ci.yml');
    for (const command of [
      'pnpm format:check',
      'pnpm lint',
      'pnpm typecheck',
      'pnpm typecheck:mobile',
      'pnpm mobile:doctor',
      'pnpm test:api',
      'pnpm build:webpack',
      'cargo clippy --workspace',
      'cargo test --workspace',
      'infra/scripts/check-port-ledger.sh',
      'infra/scripts/db-load.sh',
      'infra/scripts/db-migrate.sh --dry-run',
    ]) {
      expect(workflow).toContain(command);
    }
    expect(workflow).not.toMatch(/playwright|cypress|test:e2e|test:ui/i);
  });

  it('builds the web image reproducibly, without secrets, as a non-root user', () => {
    const dockerfile = read('infra/docker/web.Dockerfile');
    expect(dockerfile).toContain('pnpm install --frozen-lockfile');
    expect(dockerfile).toContain('NEXT_OUTPUT=standalone');
    expect(dockerfile).toMatch(/^USER node$/m);
    expect(dockerfile).toContain('HEALTHCHECK');
    // Only public values are build arguments; they end up in the browser bundle.
    for (const [, name] of dockerfile.matchAll(/^ARG (\w+)/gm)) {
      expect(name === 'NODE_VERSION' || name.startsWith('NEXT_PUBLIC_')).toBe(true);
    }
  });

  it('uses isolated EAS preview and production environments without embedded values', () => {
    const eas = JSON.parse(read('mobile/eas.json')) as {
      build: Record<string, Record<string, unknown>>;
    };
    expect(eas.build.preview.environment).toBe('preview');
    expect(eas.build.preview.distribution).toBe('internal');
    expect(eas.build.production.environment).toBe('production');
    expect(eas.build.production.autoIncrement).toBe(true);
    expect(JSON.stringify(eas)).not.toMatch(/SUPABASE_|EXPO_PUBLIC_|SERVICE_ROLE|SECRET/);
  });

  it('keeps the committed environment template structurally safe', () => {
    expect(() =>
      execFileSync(process.execPath, ['scripts/validate-env.mjs', '--target', 'example'], {
        cwd: root,
        stdio: 'pipe',
      }),
    ).not.toThrow();
  });
});
