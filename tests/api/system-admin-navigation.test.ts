import { describe, expect, it } from 'vitest';
import {
  filterNavigationItems,
  NAVIGATION_CAPABILITIES,
  roleNavigation,
} from '../../src/config/navigation';
import { legacyTabbedPageHref } from '../../src/config/navigation/legacy-redirects';

const slugs = (role: 'client-admin' | 'system-administrator', all: boolean) =>
  filterNavigationItems(roleNavigation[role].items, {
    capabilities: all ? [NAVIGATION_CAPABILITIES.ALL_BRANCHES] : [],
  }).map((item) => item.slug);

describe('System Administrator pages', () => {
  it('has every Client Admin page except accepting support requests', () => {
    const mine = slugs('system-administrator', true);
    expect(slugs('client-admin', true).filter((slug) => !mine.includes(slug))).toEqual([
      'support-maintenance',
    ]);
  });
  it('hides the pages every branch shares from a branch System Administrator', () => {
    const branch = slugs('system-administrator', false);
    for (const slug of ['modules-access', 'custom-fields', 'targets-approval-rules', 'ai-usage'])
      expect(branch).not.toContain(slug);
    for (const slug of ['users', 'roles-permissions', 'branches', 'security'])
      expect(branch).toContain(slug);
  });
  it('sends saved links to the pages that replaced them', () => {
    expect(legacyTabbedPageHref('system-administrator', 'branches-access')).toBe(
      '/system-administrator/branches',
    );
    expect(legacyTabbedPageHref('system-administrator', 'master-data')).toBe(
      '/system-administrator/crm-configuration',
    );
    expect(legacyTabbedPageHref('system-administrator', 'users')).toBeNull();
  });
});
