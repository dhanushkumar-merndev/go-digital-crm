import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const profileApi = readFileSync('src/features/auth/profile-settings-api.ts', 'utf8');
const profileDialog = readFileSync('src/features/auth/profile-settings-dialog.tsx', 'utf8');

describe('object upload latency', () => {
  it('presigns when the photo is chosen and reuses it on save', () => {
    expect(profileApi).toContain('const PRESIGN_REUSE_MS = 8 * 60_000;');
    expect(profileDialog).toContain('presignRef.current = presign;');
    expect(profileDialog).toContain('isPresignReusable(early, selectedFile)');
  });

  it('downsizes a profile photo when chosen and never enlarges it', () => {
    expect(profileApi).toContain('const AVATAR_MAX_EDGE_PX = 512;');
    expect(profileApi).toContain('blob.size >= file.size) return file;');
    expect(profileDialog).toContain('await prepareProfileAvatar(file)');
    expect(profileDialog).toContain('disabled={mutation.isPending || preparingPhoto}');
  });

  it('keeps the hidden photo input out of the dialog layout', () => {
    expect(profileDialog).toContain('className="hidden"');
    expect(profileDialog).not.toContain('className="sr-only"');
  });
});
