'use client';

import { useQueryClient } from '@tanstack/react-query';
import { Upload, UsersRound } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { RecordImportDialog } from './record-import-dialog';

/** Header button that opens the customer CSV import dialog. */
export function CustomerImportButton() {
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Upload className="size-3.5" /> Import customers
      </Button>
      {open && (
        <RecordImportDialog
          kind="CUSTOMER"
          onClose={() => setOpen(false)}
          onImported={() => void queryClient.invalidateQueries({ queryKey: ['customer-search'] })}
        />
      )}
    </>
  );
}

/** Opens the customer CSV import. Matches by phone or email are reported, never merged. */
export function CustomerImportCard() {
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  return (
    <Card className="shadow-none">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2 text-base">
            <UsersRound className="size-4" /> Customer import
          </CardTitle>
          <CardDescription>
            Add existing customers from a CSV file. A customer whose phone or email is already in
            the CRM is not imported or changed; it is listed for review instead.
          </CardDescription>
        </div>
        <Button variant="outline" onClick={() => setOpen(true)}>
          <Upload className="size-4" /> Import customers
        </Button>
      </CardHeader>
      {open && (
        <RecordImportDialog
          kind="CUSTOMER"
          onClose={() => setOpen(false)}
          onImported={() => void queryClient.invalidateQueries({ queryKey: ['customer-search'] })}
        />
      )}
    </Card>
  );
}
