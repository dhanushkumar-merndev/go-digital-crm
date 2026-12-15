import type { PageSpec } from '@/lib/domain';
import { InsuranceCasesWorkspace } from './insurance-cases-workspace';
import { InsuranceDashboard } from './insurance-dashboard';
import { InsuranceInsurersPage } from './insurance-insurers';
import { InsurancePerformance } from './insurance-performance';
import { InsuranceRenewals } from './insurance-renewals';

// The Insurance desk (docs/insurance/README.md) for the Insurance Manager (`insurance`) and the
// Insurance Executive (`insurance-executive`). Each sidebar page maps to one component here.

export const insuranceDeskSlugs = [
  'dashboard',
  'insurance-cases',
  'insurers',
  'renewals',
  'my-performance',
];

const descriptions: Record<string, string> = {
  dashboard:
    'Cars to insure across your branches: what needs action before delivery, where cases are, insurers.',
  'insurance-cases':
    'Every booking’s insurance: quotes, covers, KYC, proposal, policy, and the customer’s own policy.',
  insurers: 'Insurers the desk sells, their add-ons and payout, the KYC checklist and the covers.',
  renewals: 'Own-damage covers ending soon: call, quote, renew or record why it was lost.',
  'my-performance': 'Cases you took, quotes you shared, policies issued and renewals won.',
};

export function InsuranceDesk({
  spec,
  role,
  slug,
}: {
  spec: PageSpec;
  role: string;
  slug: string;
}) {
  const page = { ...spec, description: descriptions[slug] ?? spec.description };
  if (slug === 'dashboard') return <InsuranceDashboard spec={page} role={role} />;
  if (slug === 'insurance-cases') return <InsuranceCasesWorkspace spec={page} />;
  if (slug === 'insurers') return <InsuranceInsurersPage spec={page} />;
  if (slug === 'renewals') return <InsuranceRenewals spec={page} />;
  return <InsurancePerformance spec={page} />;
}
