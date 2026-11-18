import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function source(relativePath: string) {
  return readFileSync(join(process.cwd(), relativePath), 'utf8');
}
const api = source('src/features/integrations/integration-workspace-api.ts');
const workspace = source('src/features/integrations/integration-workspace.tsx');
const contracts = source('src/lib/providers/contracts.ts');

describe('tenant AI provider connection contract', () => {
  it('routes text, image and analysis through OpenRouter and keeps Groq for audio', () => {
    expect(workspace).toContain(
      "{ value: 'openrouter', label: 'OpenRouter text, image & analysis models' }",
    );
    expect(workspace).toContain("{ value: 'groq', label: 'Groq transcription & AI analysis' }");
  });

  it('offers separate text and image models and exposes provider-neutral execution contracts', () => {
    expect(workspace).toContain(
      'Text, image, transcription, and call analysis use separate models',
    );
    expect(workspace).toContain('name="textModel"');
    expect(workspace).toContain('name="imageModel"');
    expect(api).toContain("'ai-provider-connect'");
    expect(api).toContain("'ai-provider-test'");
    expect(contracts).toContain('generateText(');
    expect(contracts).toContain('generateImage(');
  });
});
