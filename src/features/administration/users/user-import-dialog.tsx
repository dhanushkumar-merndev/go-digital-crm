'use client';

import { useRef, useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Progress } from '@/components/ui/progress';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  parseUserImportCsv,
  USER_IMPORT_MAX_ROWS,
  userImportTemplate,
  type UserImportRow,
} from './user-import';
import {
  inviteTenantUser,
  type UserAdministrationOptions,
  type UserDataScope,
} from './user-workspace-api';

type Result = { status: 'sending' | 'invited' | 'failed'; message?: string };

/** Invites many people from a CSV file: check every row first, then send the invitations. */
export function UserImportDialog({
  options,
  scopesFor,
  onClose,
  onChanged,
}: {
  options: UserAdministrationOptions;
  scopesFor: (roleKey: string) => UserDataScope[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState('');
  const [rows, setRows] = useState<UserImportRow[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [results, setResults] = useState<Record<number, Result>>({});
  // A row keeps its request id, so pressing Try again cannot invite the same person twice.
  const [requestIds, setRequestIds] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const good = rows.filter((row) => row.invite);
  const bad = rows.length - good.length;
  const invited = good.filter((row) => results[row.rowNumber]?.status === 'invited').length;
  const waiting = good.filter((row) => results[row.rowNumber]?.status !== 'invited');
  const started = Object.keys(results).length > 0;

  async function read(file: File) {
    setFileName(file.name);
    setResults({});
    if (file.size > 1024 * 1024) {
      setRows([]);
      setErrors(['The file must be 1 MB or smaller.']);
      return;
    }
    const parsed = parseUserImportCsv(await file.text(), options, scopesFor);
    setRows(parsed.rows);
    setErrors(parsed.errors);
    setRequestIds(
      Object.fromEntries(parsed.rows.map((row) => [row.rowNumber, crypto.randomUUID()])),
    );
  }

  async function send() {
    setBusy(true);
    for (const row of waiting) {
      const set = (result: Result) =>
        setResults((current) => ({ ...current, [row.rowNumber]: result }));
      set({ status: 'sending' });
      try {
        await inviteTenantUser({
          ...row.invite!,
          mode: 'USER_ADMIN',
          active: true,
          requestId: requestIds[row.rowNumber]!,
        });
        set({ status: 'invited' });
      } catch (error) {
        set({
          status: 'failed',
          message: error instanceof Error ? error.message : 'The invitation was not sent.',
        });
      }
    }
    setBusy(false);
    onChanged();
  }

  function downloadTemplate() {
    const url = URL.createObjectURL(new Blob([userImportTemplate], { type: 'text/csv' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'users-template.csv';
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent size="xl">
        <DialogHeader>
          <DialogTitle>Add many users</DialogTitle>
          <DialogDescription>
            Upload a CSV file with up to {USER_IMPORT_MAX_ROWS} people. Nobody is invited until you
            have seen the check below and pressed Invite.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" onClick={downloadTemplate}>
            <Download className="size-4" /> Download template
          </Button>
          <Button
            type="button"
            variant={rows.length ? 'outline' : 'default'}
            disabled={busy}
            onClick={() => picker.current?.click()}
          >
            <Upload className="size-4" /> {fileName ? 'Choose another file' : 'Choose file'}
          </Button>
          <input
            ref={picker}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            aria-label="CSV file with users"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void read(file);
            }}
          />
          {fileName ? <span className="text-sm text-muted-foreground">{fileName}</span> : null}
        </div>
        {errors.length ? (
          <Alert variant="destructive">
            <AlertDescription>{errors.join(' ')}</AlertDescription>
          </Alert>
        ) : null}
        {rows.length ? (
          <>
            <p className="text-sm">
              {started
                ? `${invited} of ${good.length} invited.`
                : `${good.length} ready${bad ? `, ${bad} with a problem. Rows with a problem are left out.` : '.'}`}
            </p>
            {busy ? <Progress value={(invited / Math.max(1, good.length)) * 100} /> : null}
            <div className="max-h-80 overflow-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Row</TableHead>
                    <TableHead>Person</TableHead>
                    <TableHead>Role</TableHead>
                    <TableHead>Branches / team</TableHead>
                    <TableHead>Result</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => {
                    const result = results[row.rowNumber];
                    return (
                      <TableRow key={row.rowNumber}>
                        <TableCell className="tabular-nums">{row.rowNumber}</TableCell>
                        <TableCell>
                          <span className="font-medium">{row.values.full_name || '—'}</span>
                          <span className="block text-xs text-muted-foreground">
                            {row.values.email}
                          </span>
                        </TableCell>
                        <TableCell>{row.values.role}</TableCell>
                        <TableCell>{row.values.team || row.values.branches || '—'}</TableCell>
                        <TableCell className="max-w-72 text-sm">
                          {row.errors.length ? (
                            <span className="text-destructive">{row.errors.join(' ')}</span>
                          ) : result?.status === 'invited' ? (
                            <Badge variant="success">Invited</Badge>
                          ) : result?.status === 'failed' ? (
                            <span className="text-destructive">{result.message}</span>
                          ) : result?.status === 'sending' ? (
                            'Sending…'
                          ) : (
                            <Badge variant="info">Ready</Badge>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </>
        ) : (
          <dl className="grid gap-3 rounded-lg border p-4 text-sm">
            <div>
              <dt className="font-medium">Roles you can give</dt>
              <dd className="text-muted-foreground">
                {options.roles.map((role) => role.name).join(', ')}
              </dd>
            </div>
            <div>
              <dt className="font-medium">Branches</dt>
              <dd className="text-muted-foreground">
                {options.branches.map((branch) => branch.name).join(', ')}. Write several with a
                semicolon between them, or All.
              </dd>
            </div>
            <div>
              <dt className="font-medium">Team</dt>
              <dd className="text-muted-foreground">
                Needed for Telecaller, Sales Consultant and Team Manager. Leave it empty for others.
              </dd>
            </div>
          </dl>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            {started ? 'Close' : 'Cancel'}
          </Button>
          <Button type="button" disabled={busy || !waiting.length} onClick={() => void send()}>
            {busy
              ? 'Inviting…'
              : started
                ? `Try again (${waiting.length})`
                : `Invite ${waiting.length} ${waiting.length === 1 ? 'person' : 'people'}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
