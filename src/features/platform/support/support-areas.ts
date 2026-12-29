/** One accepted area is one page of the dealership's own settings. */
export const supportAreaPages: Record<string, { slug: string; page: string }> = {
  branches: { slug: 'branches', page: 'branches' },
  teams: { slug: 'teams', page: 'lead-assignment-settings' },
  lists: { slug: 'lists', page: 'crm-configuration' },
  custom_fields: { slug: 'custom-fields', page: 'custom-fields' },
  automation: { slug: 'automation-rules', page: 'automation-rules' },
  health: { slug: 'health', page: 'system-health' },
};

export function supportAreaForSlug(slug: string) {
  return Object.keys(supportAreaPages).find((area) => supportAreaPages[area].slug === slug) ?? null;
}

const labels: Record<string, string> = {
  'area:branches': 'Branches',
  'area:teams': 'Teams and lead sharing',
  'area:lists': 'Car models and lists',
  'area:custom_fields': 'Custom fields',
  'area:automation': 'Automation rules',
  'area:health': 'Connection health',
};

/** Older requests named a permission; they are shown readably but open nothing. */
export function supportAreaLabel(key: string) {
  return labels[key] ?? key.replace(/[._]/g, ' ').replace(/^./, (first) => first.toUpperCase());
}
