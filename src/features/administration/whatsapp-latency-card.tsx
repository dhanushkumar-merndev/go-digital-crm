'use client';

import { useQuery } from '@tanstack/react-query';
import { RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { createClient } from '@/lib/supabase/client';

// WhatsApp delays measured from timestamps the CRM already stores (get_whatsapp_latency,
// migration 202611250004). Counts and timings only, no message content.

const summarySchema = z.object({
  count: z.coerce.number().int().nonnegative(),
  excluded: z.coerce.number().int().nonnegative(),
  p50_ms: z.coerce.number().nullable(),
  p95_ms: z.coerce.number().nullable(),
  max_ms: z.coerce.number().nullable(),
});

const latencySchema = z.object({
  days: z.coerce.number().int(),
  official_inbound_provider: summarySchema,
  official_inbound_saving: summarySchema,
  official_delivery: summarySchema,
  personal_inbound: summarySchema,
});

type Summary = z.infer<typeof summarySchema>;

async function fetchWhatsappLatency(days: number, signal?: AbortSignal) {
  const request = createClient().rpc('get_whatsapp_latency', { target_days: days });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return latencySchema.parse(data);
}

export function formatDelay(ms: number | null) {
  if (ms === null) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

const rows: {
  key: keyof Omit<z.infer<typeof latencySchema>, 'days'>;
  label: string;
  detail: string;
}[] = [
  {
    key: 'official_inbound_provider',
    label: 'Official API · customer → CRM',
    detail: 'Customer sends, Meta delivers it to the CRM (Meta’s side)',
  },
  {
    key: 'official_inbound_saving',
    label: 'Official API · saving',
    detail: 'CRM receives it, message appears in the conversation (our side)',
  },
  {
    key: 'official_delivery',
    label: 'Official API · CRM → customer',
    detail: 'CRM sends, Meta reports it delivered to the customer’s phone',
  },
  {
    key: 'personal_inbound',
    label: 'Personal WhatsApp · customer → CRM',
    detail: 'Customer sends to a linked staff number, message saved in the CRM',
  },
];

function SummaryCells({ summary }: { summary: Summary }) {
  return (
    <>
      <TableCell>{summary.count.toLocaleString('en-IN')}</TableCell>
      <TableCell className="font-medium">{formatDelay(summary.p50_ms)}</TableCell>
      <TableCell>{formatDelay(summary.p95_ms)}</TableCell>
      <TableCell className="text-muted-foreground">{formatDelay(summary.max_ms)}</TableCell>
    </>
  );
}

export function WhatsappLatencyCard() {
  const session = useWorkspaceSession();
  const [days, setDays] = useState(7);
  const query = useQuery({
    queryKey: ['whatsapp-latency', ...workspaceQueryScope(session), days],
    queryFn: ({ signal }) => fetchWhatsappLatency(days, signal),
    staleTime: 60_000,
  });

  return (
    <Card className="overflow-hidden shadow-none">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle className="text-base">WhatsApp delays</CardTitle>
          <CardDescription>
            How long messages take, from the times WhatsApp and the CRM record. Typical is the
            middle message, slow is 1 in 20. Meta and WhatsApp times are to the second.
          </CardDescription>
        </div>
        <Select value={String(days)} onValueChange={(value) => setDays(Number(value))}>
          <SelectTrigger className="w-32 [&>span]:truncate" aria-label="Period">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="1">Last 24 hours</SelectItem>
            <SelectItem value="7">Last 7 days</SelectItem>
            <SelectItem value="30">Last 30 days</SelectItem>
          </SelectContent>
        </Select>
      </CardHeader>
      <CardContent className="p-0">
        {query.isPending ? (
          <div className="space-y-2 p-5">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </div>
        ) : query.isError ? (
          <div className="flex flex-col items-center gap-3 p-8 text-center">
            <p className="text-sm text-muted-foreground">WhatsApp delays could not be loaded.</p>
            <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
              <RotateCcw className="size-4" /> Try again
            </Button>
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Path</TableHead>
                <TableHead>Messages</TableHead>
                <TableHead>Typical</TableHead>
                <TableHead>Slow</TableHead>
                <TableHead>Slowest</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.key}>
                  <TableCell>
                    <p className="font-medium">{row.label}</p>
                    <p className="text-xs text-muted-foreground">{row.detail}</p>
                  </TableCell>
                  <SummaryCells summary={query.data[row.key]} />
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
