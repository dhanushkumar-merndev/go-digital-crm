export const REVIEW_DRAFT_COUNT = 3;
const MAX_DRAFT_LENGTH = 1500;

function cleanDraft(value: unknown) {
  if (typeof value !== 'string') return null;
  // Stray wrapping quotes are the most common formatting slip.
  const text = value
    .trim()
    .replace(/^["“]|["”]$/g, '')
    .trim();
  return text && text.length <= MAX_DRAFT_LENGTH ? text : null;
}

/**
 * The review drafts in a model reply. Models are asked for
 * {"reviews": ["…", "…", "…"]}; some wrap it in a code fence or return a bare
 * array, and some ignore the format and return one plain review. A reply that
 * looks like JSON but does not parse returns nothing, so raw JSON is never
 * shown to a customer as their review.
 */
export function parseReviewDrafts(content: unknown): string[] {
  if (typeof content !== 'string') return [];
  const text = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  let candidates: unknown[];
  if (/^[{[]/.test(text)) {
    try {
      const parsed: unknown = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : (parsed as { reviews?: unknown })?.reviews;
      if (!Array.isArray(list)) return [];
      candidates = list;
    } catch {
      return [];
    }
  } else candidates = [text];

  const drafts = new Map<string, string>();
  for (const candidate of candidates) {
    const draft = cleanDraft(candidate);
    if (draft && !drafts.has(draft.toLowerCase())) drafts.set(draft.toLowerCase(), draft);
  }
  return [...drafts.values()].slice(0, REVIEW_DRAFT_COUNT);
}
