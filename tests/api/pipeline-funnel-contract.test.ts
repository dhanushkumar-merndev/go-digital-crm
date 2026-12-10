import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 2026-12-10: every funnel uses the Sales Consultant look — gradient bands with
// the count inside and a stage table beside them — through one shared component.

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? tsxFiles(path) : path.endsWith('.tsx') ? [path] : [];
  });
}

describe('one funnel design', () => {
  it('draws funnels only through PipelineFunnel', () => {
    const offenders = tsxFiles('src').filter(
      (file) =>
        !file.endsWith('pipeline-funnel.tsx') &&
        readFileSync(file, 'utf8').includes('kind="funnel"'),
    );
    expect(offenders).toEqual([]);
  });

  it('uses gradient bands ending in green and a share of the first stage', () => {
    const funnel = readFileSync('src/components/charts/pipeline-funnel.tsx', 'utf8');
    expect(funnel).toContain("const FINAL: [string, string] = ['#34d399', '#059669'];");
    expect(funnel).toContain('gradients={gradients}');
    expect(funnel).toContain('Math.round((stage.value / first) * 100)');
  });
});
