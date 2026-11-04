import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { composeReview } from '../../src/features/feedback/compose-review';
import { availableChips, REVIEW_CHIPS } from '../../src/features/feedback/review-chips';
import { parseReviewDrafts } from '../../supabase/functions/_shared/review-drafts';

describe('review drafts from a model reply', () => {
  it('reads the requested JSON', () => {
    expect(parseReviewDrafts('{"reviews":["First.","Second.","Third."]}')).toEqual([
      'First.',
      'Second.',
      'Third.',
    ]);
  });

  it('accepts a code fence, a bare array and a plain review', () => {
    expect(parseReviewDrafts('```json\n{"reviews":["One."]}\n```')).toEqual(['One.']);
    expect(parseReviewDrafts('["One.","Two."]')).toEqual(['One.', 'Two.']);
    expect(parseReviewDrafts('"Great visit to the showroom."')).toEqual([
      'Great visit to the showroom.',
    ]);
  });

  it('drops duplicates, blanks and anything past three', () => {
    expect(parseReviewDrafts('{"reviews":["Same.","same.","  ","B.","C.","D."]}')).toEqual([
      'Same.',
      'B.',
      'C.',
    ]);
  });

  it('never shows broken JSON or an empty reply as a review', () => {
    expect(parseReviewDrafts('{"reviews":["cut off')).toEqual([]);
    expect(parseReviewDrafts('{"text":"wrong shape"}')).toEqual([]);
    expect(parseReviewDrafts('')).toEqual([]);
    expect(parseReviewDrafts(undefined)).toEqual([]);
  });
});

describe('review chips', () => {
  const migration = readFileSync(
    'supabase/migrations/202610182000_lead_review_requests.sql',
    'utf8',
  );
  const vocabulary = [
    ...(
      migration.match(/review_keyword_options\(\)[\s\S]*?array\[([\s\S]*?)\]::text\[\]/)?.[1] ?? ''
    ).matchAll(/'([^']+)'/g),
  ].map((match) => match[1]);

  it('uses every server keyword exactly once', () => {
    const chips = Object.values(REVIEW_CHIPS).flat() as string[];
    expect(vocabulary).toHaveLength(14);
    expect([...chips].sort()).toEqual([...vocabulary].sort());
  });

  it('hides a chip the server no longer accepts', () => {
    expect(availableChips(REVIEW_CHIPS.improvements, ['Slow response'])).toEqual(['Slow response']);
  });
});

describe('composed fallback review', () => {
  const base = { branch: 'MG Road', sender: 'Rahul', notes: '' };

  it('keeps praise and problems apart on a low rating', () => {
    const text = composeReview({
      ...base,
      rating: 2,
      keywords: ['Friendly staff', 'Slow response'],
    });
    expect(text).toContain('Friendly staff stood out.');
    expect(text).toContain('Slow response could be better.');
    expect(text).not.toContain('Thanks to Rahul');
  });

  it('leads with the customer words on a high rating', () => {
    const text = composeReview({
      ...base,
      rating: 5,
      keywords: ['Clean showroom'],
      notes: 'rahul was great',
    });
    expect(text).toBe(
      'Excellent experience at MG Road! Rahul was great. Clean showroom stood out. Thanks to Rahul for the help.',
    );
  });
});
