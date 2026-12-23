'use client';

import { Building2 } from 'lucide-react';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { EmptyState } from '@/components/shared/page-states';
import {
  NAVIGATION_CAPABILITIES,
  roleNavigation,
  type NavigationAccess,
} from '@/config/navigation';
import type { RoleKey } from '@/config/navigation/types';

/**
 * A page about settings every branch shares, opened by link by an admin of one or selected
 * branches: it says why instead of loading. The database refuses the data either way.
 */
export function AllBranchesGate({
  role,
  access,
  children,
}: {
  role: RoleKey;
  access: NavigationAccess;
  children: ReactNode;
}) {
  const slug = usePathname().split('/')[2];
  const item = roleNavigation[role].items.find((candidate) => candidate.slug === slug);
  if (
    item?.requiredCapability === NAVIGATION_CAPABILITIES.ALL_BRANCHES &&
    !access.capabilities.includes(NAVIGATION_CAPABILITIES.ALL_BRANCHES)
  )
    return (
      <EmptyState
        icon={Building2}
        title="This page needs access to all branches"
        description={`${item.title} is shared by every branch. Ask your Client Admin or the all-branches System Administrator to change it.`}
      />
    );
  return children;
}
