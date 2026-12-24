'use client';

import { useState } from 'react';
import { Search } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

type Permission = { permission_key: string; module: string; description: string };

export const permissionMatrixColumns = [
  'View',
  'Add',
  'Edit',
  'Delete',
  'Approve',
  'Export',
] as const;
type MatrixColumn = (typeof permissionMatrixColumns)[number];

/**
 * Which existing permission keys each matrix column stands for. Permissions are checked in
 * the database by these keys, so the matrix is a view over them rather than new keys: a
 * module whose only write key is `manage` ticks Add, Edit and Delete together.
 */
const columnActions: Record<MatrixColumn, string[]> = {
  View: ['view', 'stock_check', 'directory'],
  Add: ['create', 'request', 'upload', 'manage'],
  Edit: ['update', 'manage', 'assign', 'move', 'allocate', 'link', 'automation', 'social'],
  Delete: ['manage', 'cancel'],
  Approve: ['decide', 'approve', 'override_complete', 'resolve', 'escalate'],
  Export: ['export', 'download'],
};

function keysFor(permissions: Permission[], column: MatrixColumn) {
  const actions = columnActions[column];
  return permissions
    .filter((permission) => actions.includes(permission.permission_key.split('.')[1] ?? ''))
    .map((permission) => permission.permission_key);
}

/** View / Add / Edit / Delete / Approve / Export per module, over the delegable keys. */
export function PermissionMatrix({
  permissions,
  selected,
  limitReached,
  onChange,
}: {
  permissions: Permission[];
  selected: string[];
  limitReached: boolean;
  onChange: (next: string[]) => void;
}) {
  const [search, setSearch] = useState('');
  const allModules = [...new Set(permissions.map((permission) => permission.module))].sort();
  const term = search.trim().toLowerCase();
  const modules = term
    ? allModules.filter((module) => module.replaceAll('-', ' ').toLowerCase().includes(term))
    : allModules;
  const chosen = new Set(selected);

  return (
    <div className="space-y-2">
      <div className="relative max-w-xs">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Filter modules…"
          className="h-8 bg-white pl-8 text-xs"
          aria-label="Filter permission modules"
        />
      </div>
      <div className="overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Module</TableHead>
              {permissionMatrixColumns.map((column) => (
                <TableHead key={column} className="text-center">
                  {column}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {modules.map((module) => {
              const inModule = permissions.filter((permission) => permission.module === module);
              return (
                <TableRow key={module}>
                  <TableCell className="font-medium capitalize">
                    {module.replaceAll('-', ' ')}
                  </TableCell>
                  {permissionMatrixColumns.map((column) => {
                    const keys = keysFor(inModule, column);
                    if (keys.length === 0) {
                      return (
                        <TableCell key={column} className="text-center text-muted-foreground">
                          —
                        </TableCell>
                      );
                    }
                    const all = keys.every((key) => chosen.has(key));
                    const some = !all && keys.some((key) => chosen.has(key));
                    return (
                      <TableCell key={column} className="text-center">
                        <Checkbox
                          aria-label={`${column} ${module}: ${keys.join(', ')}`}
                          title={keys.join(', ')}
                          checked={all}
                          indeterminate={some}
                          disabled={!all && limitReached}
                          onCheckedChange={() =>
                            onChange(
                              all
                                ? selected.filter((key) => !keys.includes(key))
                                : [...new Set([...selected, ...keys])],
                            )
                          }
                        />
                      </TableCell>
                    );
                  })}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
        <p className="border-t px-3 py-2 text-xs text-muted-foreground">
          Hover a box to see the permission it grants. Where one permission covers several columns
          (for example “manage” covers Add, Edit and Delete), those boxes tick together.
        </p>
      </div>
    </div>
  );
}
