import { normalizeHeader, parseCsvRecords } from '../../leads/lead-bulk-import-csv';
import type { UserAdministrationOptions, UserDataScope } from './user-workspace-api';

export const USER_IMPORT_MAX_ROWS = 100;
export const userImportColumns = [
  'full_name',
  'email',
  'phone',
  'employee_id',
  'role',
  'branches',
  'team',
] as const;
const required = ['full_name', 'email', 'role'] as const;
export const userImportTemplate = `${userImportColumns.join(',')}\r\n`;

type Column = (typeof userImportColumns)[number];
export type UserImportInvite = {
  fullName: string;
  email: string;
  phone: string;
  employeeId: string;
  roleId: string;
  dataScope: UserDataScope;
  scopeBranchId: string | null;
  selectedBranchIds: string[];
  teamIds: string[];
  mfaRequired: boolean;
};
export type UserImportRow = {
  rowNumber: number;
  values: Record<Column, string>;
  errors: string[];
  /** Filled when the row has no errors. */
  invite: UserImportInvite | null;
};

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const teamScope: Record<string, UserDataScope> = {
  telecaller_bdc: 'OWN_RECORDS',
  sales_consultant: 'OWN_RECORDS',
  team_manager: 'OWN_TEAM',
};

/**
 * Checks each row against the roles, branches and teams this admin can give. Telecaller, Sales
 * Consultant and Team Manager get their access from the team; everyone else from the branches.
 * The server checks every invite again.
 */
export function parseUserImportCsv(
  text: string,
  options: UserAdministrationOptions,
  scopesFor: (roleKey: string) => UserDataScope[],
): { rows: UserImportRow[]; errors: string[] } {
  let records: string[][];
  try {
    records = parseCsvRecords(text);
  } catch (error) {
    return { rows: [], errors: [error instanceof Error ? error.message : 'Unreadable file.'] };
  }
  const [head = [], ...body] = records;
  const headers = head.map(normalizeHeader);
  const missing = required.filter((column) => !headers.includes(column));
  const unknown = headers.filter((header) => !userImportColumns.includes(header as Column));
  const errors: string[] = [];
  if (missing.length) errors.push(`Missing column: ${missing.join(', ')}.`);
  if (unknown.length) errors.push(`Unknown column: ${unknown.join(', ')}.`);
  const data = body
    .map((record, index) => ({ record, rowNumber: index + 2 }))
    .filter(({ record }) => record.some((value) => value.trim() !== ''));
  if (!errors.length && !data.length) errors.push('Add at least one person below the header row.');
  if (data.length > USER_IMPORT_MAX_ROWS)
    errors.push(`A file can have at most ${USER_IMPORT_MAX_ROWS} people.`);
  if (errors.length) return { rows: [], errors };

  const seen = new Map<string, number>();
  const rows = data.map(({ record, rowNumber }): UserImportRow => {
    const values = Object.fromEntries(
      userImportColumns.map((column) => {
        const index = headers.indexOf(column);
        return [column, index < 0 ? '' : (record[index] ?? '').trim()];
      }),
    ) as Record<Column, string>;
    const problems: string[] = [];
    const email = values.email.toLowerCase();
    if (values.full_name.length < 2 || values.full_name.length > 160)
      problems.push('Write the full name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) problems.push('The email is not valid.');
    else if (seen.has(email)) problems.push(`Same email as row ${seen.get(email)}.`);
    else seen.set(email, rowNumber);
    if (values.phone && !/^\d{7,15}$/.test(values.phone.replace(/[\s()+-]/g, '')))
      problems.push('The phone number is not valid.');

    const role = options.roles.find(
      (item) => same(item.name, values.role) || same(item.role_key, values.role),
    );
    if (!role) problems.push(`You cannot give the role “${values.role || 'empty'}”.`);

    const everyBranch = same(values.branches, 'all') || same(values.branches, 'all branches');
    const branchIds: string[] = [];
    if (!everyBranch)
      for (const name of values.branches.split(';').filter((part) => part.trim())) {
        const branch = options.branches.find(
          (item) => same(item.name, name) || same(item.code, name),
        );
        if (!branch) problems.push(`Branch “${name.trim()}” was not found.`);
        else if (!branchIds.includes(branch.id)) branchIds.push(branch.id);
      }

    let dataScope: UserDataScope | undefined = teamScope[role?.role_key ?? ''];
    let teamIds: string[] = [];
    if (role && dataScope) {
      const teams = options.teams.filter(
        (team) =>
          same(team.name, values.team) && (!branchIds.length || branchIds.includes(team.branch_id)),
      );
      if (!values.team) problems.push(`A ${role.name} needs a team.`);
      else if (!teams.length) problems.push(`Team “${values.team}” was not found.`);
      else if (teams.length > 1)
        problems.push(`More than one team is called “${values.team}”. Write its branch too.`);
      else teamIds = [teams[0]!.id];
    } else if (role) {
      if (values.team) problems.push(`A ${role.name} does not belong to a team.`);
      const offered = scopesFor(role.role_key);
      if (everyBranch)
        dataScope = offered.find((scope) => scope === 'ALL_BRANCHES' || scope === 'ORGANIZATION');
      else if (branchIds.length === 1) dataScope = 'ONE_BRANCH';
      else if (branchIds.length > 1) dataScope = 'SELECTED_BRANCHES';
      else if (!values.branches) problems.push('Write a branch, or All.');
      if ((everyBranch && !dataScope) || (dataScope && !offered.includes(dataScope)))
        problems.push(`You cannot give a ${role.name} these branches.`);
    }
    return {
      rowNumber,
      values,
      errors: problems,
      invite:
        problems.length || !role || !dataScope
          ? null
          : {
              fullName: values.full_name,
              email,
              phone: values.phone,
              employeeId: values.employee_id,
              roleId: role.id,
              dataScope,
              scopeBranchId: dataScope === 'ONE_BRANCH' ? branchIds[0]! : null,
              selectedBranchIds: dataScope === 'SELECTED_BRANCHES' ? branchIds : [],
              teamIds,
              mfaRequired: role.mfa_required,
            },
    };
  });
  return { rows, errors: [] };
}
