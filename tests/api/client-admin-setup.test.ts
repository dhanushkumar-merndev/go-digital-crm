import { describe, expect, it } from 'vitest';
import { parseUserImportCsv } from '../../src/features/administration/users/user-import';
import type { UserAdministrationOptions } from '../../src/features/administration/users/user-workspace-api';
import { roleNavigation } from '../../src/config/navigation';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const role = (n: number, name: string, role_key: string) => ({
  id: id(n),
  name,
  role_key,
  authority_level: 10,
  mfa_required: false,
});
const options = {
  organization_id: id(1),
  mode: 'USER_ADMIN',
  roles: [
    role(10, 'Telecaller / BDC', 'telecaller_bdc'),
    role(11, 'Team Manager', 'team_manager'),
    role(12, 'Finance Manager', 'finance_manager'),
  ],
  branches: [
    { id: id(20), name: 'MG Road', code: 'MGR' },
    { id: id(21), name: 'Whitefield', code: 'WTF' },
  ],
  teams: [
    { id: id(30), name: 'Alpha', branch_id: id(20) },
    { id: id(31), name: 'Alpha', branch_id: id(21) },
    { id: id(32), name: 'Beta', branch_id: id(20) },
  ],
  data_scopes: [],
  system_admin_coverage: [],
} as unknown as UserAdministrationOptions;
const parse = (body: string, scopes = ['ONE_BRANCH', 'SELECTED_BRANCHES', 'ALL_BRANCHES']) =>
  parseUserImportCsv(
    `full_name,email,phone,employee_id,role,branches,team\n${body}`,
    options,
    () => scopes as never,
  );

describe('adding many users from a file', () => {
  it('gives sales staff the scope of their team', () => {
    const { rows } = parse(
      'Asha R,Asha@x.in,9876543210,E1,Telecaller / BDC,,Beta\nRavi K,ravi@x.in,,,team manager,,Beta',
    );
    expect(rows[0]!.invite).toMatchObject({
      email: 'asha@x.in',
      dataScope: 'OWN_RECORDS',
      teamIds: [id(32)],
      scopeBranchId: null,
    });
    expect(rows[1]!.invite).toMatchObject({ dataScope: 'OWN_TEAM', teamIds: [id(32)] });
  });

  it('gives everyone else one, several or all branches', () => {
    const { rows } = parse(
      'A One,a@x.in,,,Finance Manager,MG Road,\nB Two,b@x.in,,,finance_manager,mgr; Whitefield,\nC All,c@x.in,,,Finance Manager,All,',
    );
    expect(rows.map((row) => row.invite?.dataScope)).toEqual([
      'ONE_BRANCH',
      'SELECTED_BRANCHES',
      'ALL_BRANCHES',
    ]);
    expect(rows[1]!.invite!.selectedBranchIds).toEqual([id(20), id(21)]);
  });

  it('never offers a scope this admin cannot give', () => {
    const { rows } = parse('C All,c@x.in,,,Finance Manager,All,', ['ONE_BRANCH']);
    expect(rows[0]!.invite).toBeNull();
  });

  it('names the problem of each bad row and leaves it out', () => {
    const { rows } = parse(
      [
        'Two Teams,t@x.in,,,Telecaller / BDC,,Alpha',
        'No Team,n@x.in,,,Telecaller / BDC,,',
        'Boss,o@x.in,,,Business Owner,All,',
        'Bad Mail,nope,,,Finance Manager,MG Road,',
        'Twice,t@x.in,,,Finance Manager,MG Road,',
        'Where,w@x.in,,,Finance Manager,Mars,',
      ].join('\n'),
    );
    expect(rows.every((row) => row.invite === null && row.errors.length > 0)).toBe(true);
    expect(rows[0]!.errors[0]).toContain('More than one team');
    expect(rows[2]!.errors[0]).toContain('Business Owner');
    expect(rows[4]!.errors[0]).toContain('Same email as row 2');
  });

  it('refuses a file with the wrong columns', () => {
    expect(parseUserImportCsv('name,mail\nA,b', options, () => []).errors).toHaveLength(2);
  });
});

describe('Client Admin pages', () => {
  it('has the technical pages and Customers', () => {
    const slugs = roleNavigation['client-admin'].items.map((item) => item.slug);
    for (const slug of [
      'security',
      'automation-rules',
      'templates',
      'system-health',
      'backup-data',
      'customers',
    ])
      expect(slugs).toContain(slug);
  });
});
