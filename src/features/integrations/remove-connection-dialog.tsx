'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Skeleton } from '@/components/ui/skeleton';
import { platformErrorText, ReasonDialog } from '@/features/platform/reason-dialog';
import {
  fetchConnectionRemovalImpact,
  removeIntegrationConnection,
  type IntegrationRecord,
} from './integration-workspace-api';

const errors = {
  REASON_REQUIRED: 'Write a short reason (at least 5 characters).',
  CONNECTION_NOT_FOUND:
    'This connection was already removed, or it serves branches you do not manage.',
  PERSONAL_CONNECTION_OWNER_ONLY: 'Only the person who linked this WhatsApp number can remove it.',
  PERMISSION_DENIED: 'You do not have permission to remove connections.',
};
const count = (value: number, one: string, many = `${one}s`) =>
  `${value.toLocaleString('en-IN')} ${value === 1 ? one : many}`;

/** Says what will stop, asks why, then removes the connection. */
export function RemoveConnectionDialog({
  connection,
  onClose,
  onRemoved,
}: {
  connection: IntegrationRecord;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const [requestId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState<string | null>(null);
  const impact = useQuery({
    queryKey: ['integration-removal-impact', connection.id],
    queryFn: ({ signal }) => fetchConnectionRemovalImpact(connection.id, signal),
    staleTime: 0,
    gcTime: 0,
  });
  const data = impact.data;
  return (
    <ReasonDialog
      open
      destructive
      title={`Remove ${connection.display_name}?`}
      description="It stops working at once and its saved key is deleted. Leads and chats that already came in stay. You can connect the account again at any time."
      confirmLabel="Remove connection"
      pendingLabel="Removing…"
      error={error}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      onConfirm={async (reason) => {
        setError(null);
        try {
          await removeIntegrationConnection({ connectionId: connection.id, reason, requestId });
          onRemoved();
        } catch (caught) {
          setError(platformErrorText(caught, errors, 'The connection was not removed. Try again.'));
        }
      }}
    >
      <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        <p className="font-medium">What stops</p>
        {impact.isPending ? (
          <Skeleton className="mt-2 h-10 w-full" />
        ) : data ? (
          <ul className="mt-1.5 list-disc space-y-1 pl-5">
            <li>
              {data.leads_30_days
                ? `New leads from it. It brought ${count(data.leads_30_days, 'lead')} in the last 30 days.`
                : 'Everything it sends or receives. It brought no leads in the last 30 days.'}
            </li>
            {data.conversations ? (
              <li>
                Replies in {count(data.conversations, 'chat')}. The messages can still be read.
              </li>
            ) : null}
            {data.scheduled_posts ? (
              <li>{count(data.scheduled_posts, 'scheduled post')} will not be published.</li>
            ) : null}
            {data.api_keys ? (
              <li>{count(data.api_keys, 'lead API key')} will stop working.</li>
            ) : null}
          </ul>
        ) : (
          <p className="mt-1.5">The numbers could not be loaded.</p>
        )}
      </div>
    </ReasonDialog>
  );
}
