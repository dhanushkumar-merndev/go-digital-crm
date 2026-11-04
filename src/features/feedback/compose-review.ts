import { isImprovementChip } from './review-chips';

/**
 * A review written from the customer's own words and picked keywords, for when
 * the AI rewrite is not connected or this link has run out. Their words lead;
 * the keywords only fill in what they did not say. Nothing is invented.
 */
export function composeReview({
  rating,
  keywords,
  notes,
  branch,
  sender,
}: {
  rating: number;
  keywords: string[];
  notes: string;
  branch: string;
  sender: string | null;
}) {
  const sentence = (text: string) => {
    const trimmed = text.trim().replace(/\s+/g, ' ');
    if (!trimmed) return '';
    const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
    return /[.!?]$/.test(capital) ? capital : `${capital}.`;
  };
  const join = (items: string[]) => {
    const list = items.map((item) => item.toLowerCase());
    return list.length > 1
      ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`
      : (list[0] ?? '');
  };
  const praise = join(keywords.filter((keyword) => !isImprovementChip(keyword)));
  const issues = join(keywords.filter(isImprovementChip));
  const parts = [
    rating >= 5
      ? `Excellent experience at ${branch}!`
      : rating === 4
        ? `Good experience at ${branch}.`
        : `My experience at ${branch}.`,
    sentence(notes),
    praise ? sentence(`${praise} stood out`) : '',
    issues ? sentence(`${issues} could be better`) : '',
    rating >= 4 && sender ? `Thanks to ${sender} for the help.` : '',
  ];
  return parts.filter(Boolean).join(' ');
}
