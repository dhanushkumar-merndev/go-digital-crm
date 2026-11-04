// Chips on the public review form. Every value must also be in
// app_private.review_keyword_options(), which drops anything else on submit.
export const REVIEW_CHIPS = {
  experience: [
    'Friendly staff',
    'Knowledgeable consultant',
    'Patient explanation',
    'Quick response',
    'Clean showroom',
  ],
  highlights: [
    'Smooth test drive',
    'Transparent pricing',
    'Good offers',
    'Easy paperwork',
    'On-time delivery',
  ],
  improvements: ['Slow response', 'Long waiting time', 'Pricing not clear', 'Follow-up needed'],
} as const;

/** The chips in a group that the server still accepts. */
export function availableChips(group: readonly string[], allowed: readonly string[]) {
  return group.filter((chip) => allowed.includes(chip));
}

export function isImprovementChip(chip: string) {
  return (REVIEW_CHIPS.improvements as readonly string[]).includes(chip);
}
