'use client';

import { useMutation } from '@tanstack/react-query';
import { Download, FileUp } from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
import { Badge } from '@/components/ui/badge';
import { FormDialog } from '@/components/shared/form-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { normalizeHeader, parseCsvRecords } from '@/features/leads/lead-bulk-import-csv';
import { createClient } from '@/lib/supabase/client';

export type RecordImportKind = 'STOCK' | 'CUSTOMER';

const MAX_ROWS = 500;
const MAX_BYTES = 1024 * 1024;

const kinds: Record<
  RecordImportKind,
  { title: string; columns: string[]; required: string[]; file: string; noun: string }
> = {
  STOCK: {
    title: 'Import vehicle stock',
    columns: [
      'model',
      'variant',
      'vin',
      'chassis_number',
      'engine_number',
      'color',
      'status',
      'received_at',
    ],
    required: ['model', 'variant', 'vin', 'chassis_number'],
    file: 'stock-import-template.csv',
    noun: 'vehicle',
  },
  CUSTOMER: {
    title: 'Import customers',
    columns: ['full_name', 'phone', 'email', 'whatsapp_phone', 'address', 'city', 'pin'],
    required: ['full_name', 'phone'],
    file: 'customer-import-template.csv',
    noun: 'customer',
  },
};

const resultSchema = z.object({
  dry_run: z.boolean(),
  total: z.number(),
  valid: z.number(),
  rejected: z.number(),
  rows: z.array(
    z.object({
      row: z.number(),
      ok: z.boolean(),
      code: z.string().optional(),
      existing_customer_id: z.string().nullable().optional(),
    }),
  ),
});
type ImportResult = z.infer<typeof resultSchema>;

const codeLabels: Record<string, string> = {
  UNKNOWN_MODEL_OR_VARIANT:
    'Model or variant not in the list. Check the spelling, or use Request a variant in Intake stock unit.',
  INVALID_VIN: 'VIN must be 17 letters and digits (no I, O or Q).',
  INVALID_CHASSIS_NUMBER: 'Chassis number must be 6–32 letters and digits.',
  INVALID_ENGINE_NUMBER: 'Engine number must be 4–32 letters and digits.',
  INVALID_STOCK_COLOR: 'Colour is too long.',
  INVALID_RECEIVED_DATE: 'Received date is not a valid date.',
  INVALID_RECEIVED_TIME: 'Received date cannot be in the future.',
  DUPLICATE_VIN_OR_CHASSIS: 'A vehicle with this VIN or chassis number already exists.',
  INVALID_STOCK_STATUS: 'Status is not a valid stock status.',
  INVALID_CUSTOMER_NAME: 'Name must be 2–160 characters.',
  INVALID_PHONE: 'Phone number is not valid.',
  INVALID_EMAIL: 'Email is not valid.',
  INVALID_WHATSAPP_PHONE: 'WhatsApp number is not valid.',
  INVALID_ADDRESS: 'Address is too long.',
  DUPLICATE_ROW_IN_FILE: 'The same phone appears earlier in this file.',
  POSSIBLE_EXISTING_CUSTOMER:
    'A customer with this phone or email already exists. Not imported; review and link it from the lead.',
  PERMISSION_DENIED: 'You do not have permission for this row.',
};

const callErrors: Record<string, string> = {
  PERMISSION_DENIED: 'You do not have permission to import these records here.',
  IMPORT_TOO_MANY_ROWS: `A file can have at most ${MAX_ROWS} rows.`,
  IMPORT_ROWS_REQUIRED: 'The file has no rows.',
};

function errorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  return callErrors[message] ?? 'The import could not be completed. Try again.';
}

function downloadTemplate(kind: RecordImportKind) {
  const config = kinds[kind];
  const url = URL.createObjectURL(
    new Blob([`${config.columns.join(',')}\r\n`], { type: 'text/csv;charset=utf-8' }),
  );
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = config.file;
  anchor.click();
  URL.revokeObjectURL(url);
}

function parseFile(kind: RecordImportKind, text: string) {
  const records = parseCsvRecords(text).filter((record) => record.some((cell) => cell.trim()));
  if (records.length < 2) throw new Error('The file has a header row but no data rows.');
  const header = (records[0] ?? []).map(normalizeHeader);
  const missing = kinds[kind].required.filter((column) => !header.includes(column));
  if (missing.length) throw new Error(`Missing columns: ${missing.join(', ')}.`);
  const rows = records
    .slice(1)
    .map((record) =>
      Object.fromEntries(
        header
          .map((column, index) => [column, (record[index] ?? '').trim()] as const)
          .filter(([column]) => kinds[kind].columns.includes(column)),
      ),
    );
  if (rows.length > MAX_ROWS) throw new Error(`A file can have at most ${MAX_ROWS} rows.`);
  return rows;
}

async function runImport(
  kind: RecordImportKind,
  rows: Record<string, string>[],
  branchId: string | null,
  dryRun: boolean,
) {
  const client = createClient();
  const { data, error } =
    kind === 'STOCK'
      ? await client.rpc('import_stock_units', {
          target_branch_id: branchId,
          target_rows: rows,
          target_dry_run: dryRun,
        })
      : await client.rpc('import_customers', { target_rows: rows, target_dry_run: dryRun });
  if (error) throw new Error(error.message);
  return resultSchema.parse(data);
}

/**
 * CSV import for stock (into one branch) or customers. "Check file" previews every row
 * without writing; "Import" writes the good rows and reports the rest.
 */
export function RecordImportDialog({
  kind,
  branchId: initialBranchId = null,
  branches = [],
  onClose,
  onImported,
}: {
  kind: RecordImportKind;
  /** Branch to preselect (the list filter's branch, or the user's only branch). */
  branchId?: string | null;
  /** Branches the user may import stock into; stock asks for one inside the dialog. */
  branches?: { id: string; name: string }[];
  onClose: () => void;
  onImported: () => void;
}) {
  const config = kinds[kind];
  const [branchId, setBranchId] = useState<string | null>(
    initialBranchId ?? (branches.length === 1 ? (branches[0]?.id ?? null) : null),
  );
  const branchName = branches.find((branch) => branch.id === branchId)?.name;
  const [fileName, setFileName] = useState('');
  const [rows, setRows] = useState<Record<string, string>[]>([]);
  const [parseError, setParseError] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const mutation = useMutation({
    mutationFn: (dryRun: boolean) => runImport(kind, rows, branchId, dryRun),
    onSuccess: (data) => {
      setResult(data);
      if (!data.dry_run && data.valid > 0) onImported();
    },
  });
  const needsBranch = kind === 'STOCK' && !branchId;
  const imported = result && !result.dry_run;

  const checked = Boolean(result?.dry_run && result.valid > 0);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={config.title}
      description={`Upload a CSV file (up to ${MAX_ROWS} rows). Check the file first to see any problems; nothing is saved until you press Import.${kind === 'STOCK' && branchName ? ` Vehicles are added to ${branchName}.` : ''}`}
      submitLabel={
        imported ? 'Done' : checked ? `Import ${result?.valid ?? 0} row(s)` : 'Check file'
      }
      pendingLabel="Working…"
      cancelLabel={imported ? 'Close' : 'Cancel'}
      pending={mutation.isPending}
      submitDisabled={
        !imported &&
        (rows.length === 0 || needsBranch || (result?.dry_run === true && result.valid === 0))
      }
      error={mutation.isError ? errorMessage(mutation.error) : undefined}
      errorTitle="Import failed"
      footerExtra={checked ? 'Only the rows without problems are imported.' : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        if (imported) onClose();
        else mutation.mutate(!checked);
      }}
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => downloadTemplate(kind)}>
            <Download className="size-3.5" /> Download template
          </Button>
          <span className="text-xs text-muted-foreground">
            Required columns: {config.required.join(', ')}
          </span>
        </div>
        {kind === 'STOCK' && (
          <label className="grid gap-1.5 text-sm font-medium">
            Branch
            <Select
              value={branchId ?? ''}
              onValueChange={(value) => {
                setBranchId(value || null);
                setResult(null);
              }}
              disabled={mutation.isPending || branches.length === 0}
            >
              <SelectTrigger className="w-full" aria-label="Branch to import into">
                <SelectValue placeholder="Choose the branch the cars are at" />
              </SelectTrigger>
              <SelectContent>
                {branches.map((branch) => (
                  <SelectItem key={branch.id} value={branch.id}>
                    {branch.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {needsBranch && (
              <span className="text-xs font-normal text-muted-foreground">
                Choose a branch to upload the file.
              </span>
            )}
          </label>
        )}
        <label className="grid gap-1.5 text-sm font-medium">
          CSV file
          <Input
            type="file"
            accept=".csv,text/csv"
            disabled={needsBranch || mutation.isPending}
            onChange={async (event) => {
              const file = event.target.files?.[0];
              setResult(null);
              setParseError('');
              setRows([]);
              setFileName(file?.name ?? '');
              if (!file) return;
              if (file.size > MAX_BYTES) {
                setParseError('The file is larger than 1 MB.');
                return;
              }
              try {
                setRows(parseFile(kind, await file.text()));
              } catch (error) {
                setParseError(
                  error instanceof Error ? error.message : 'The file could not be read.',
                );
              }
            }}
          />
        </label>
        {parseError && <p className="text-sm text-destructive">{parseError}</p>}
        {rows.length > 0 && !result && (
          <p className="text-sm text-muted-foreground">
            <FileUp className="mr-1 inline size-4" />
            {fileName}: {rows.length} {config.noun} row(s) ready to check.
          </p>
        )}
        {result && (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2 text-sm">
              <Badge variant={result.dry_run ? 'info' : 'success'}>
                {result.dry_run ? 'Checked' : 'Imported'}: {result.valid} of {result.total}
              </Badge>
              {result.rejected > 0 && (
                <Badge variant="destructive">With problems: {result.rejected}</Badge>
              )}
            </div>
            {result.rejected > 0 && (
              <div className="max-h-64 overflow-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-16">Row</TableHead>
                      <TableHead>Problem</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {result.rows
                      .filter((row) => !row.ok)
                      .map((row) => (
                        <TableRow key={row.row}>
                          <TableCell>{row.row + 1}</TableCell>
                          <TableCell className="text-sm">
                            {codeLabels[row.code ?? ''] ?? row.code ?? 'Not valid'}
                          </TableCell>
                        </TableRow>
                      ))}
                  </TableBody>
                </Table>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              Row numbers count the header as row 1, as in a spreadsheet.
            </p>
          </div>
        )}
      </div>
    </FormDialog>
  );
}
