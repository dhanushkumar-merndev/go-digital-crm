'use client';

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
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
import { readRpc, retryRpcRead } from '@/lib/supabase/read-rpc';
import { CallChargeCard, CallRealCostCard } from './call-charge-cards';
import { CallSpeedCard } from './call-speed-card';
import { duration, inr, useVoice, when } from './use-voice';
import { callStatus, handledByLabel } from './voice-call-labels';
import type { CallDetail, CallList, OrgSummary } from './voice-types';

/** The voice server's own organisation: it places the AI agent calls for every dealership. */
const platformOrganizationId = '00000000-0000-0000-0000-000000000001';
const aiChargesSchema = z.array(
  z.object({ voice_call_id: z.string(), dealership: z.string(), credits: z.coerce.number() }),
);
type AiCharge = z.infer<typeof aiChargesSchema>[number];

/**
 * Call by call: what each one cost us and what the dealership was charged. The customer's name,
 * words and recording stay with the dealership (AGENTS §31): opening those takes a support session.
 */
export function PlatformCallCosts() {
  const orgs = useVoice<{ orgs: OrgSummary[] }>('admin/orgs');
  const [picked, setPicked] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [openCall, setOpenCall] = useState<string | null>(null);
  const list = orgs.data?.orgs ?? [];
  // The busiest dealership first, so the page does not open on an empty one.
  const org =
    picked ??
    [...list].sort((left, right) => right.calls_30d - left.calls_30d).map((item) => item.id)[0];
  const calls = useVoice<CallList>(
    org ? `calls?limit=${pageSize}&offset=${(page - 1) * pageSize}` : null,
    undefined,
    org,
  );
  const aiCalls = org === platformOrganizationId;
  const callIds = aiCalls ? (calls.data?.calls ?? []).map((call) => call.call_id) : [];
  const aiCharges = useQuery({
    queryKey: ['platform-ai-call-charges', callIds],
    queryFn: async ({ signal }) =>
      aiChargesSchema.parse(
        await readRpc(
          createClient().rpc('get_platform_ai_call_charges', { target_voice_call_ids: callIds }),
          signal,
        ),
      ),
    enabled: callIds.length > 0,
    retry: retryRpcRead,
  });
  const aiCharge = (callId: string) => aiCharges.data?.find((row) => row.voice_call_id === callId);
  if (orgs.isPending) return <Skeleton className="h-64" />;
  if (orgs.isError)
    return <ErrorState reference="GDM-VOICE-ORGS" onRetry={() => void orgs.refetch()} />;
  if (!org) return <EmptyState title="No dealership has calling yet" />;
  return (
    <SectionCard
      title="Cost of each call"
      description="Open a call for its cost part by part and the margin. Amounts include GST."
      flush
      action={
        <Select
          value={org}
          onValueChange={(value) => {
            setPicked(value);
            setPage(1);
          }}
        >
          <SelectTrigger className="w-64" aria-label="Dealership">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {list.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.id === platformOrganizationId
                  ? 'AI agent calls (all dealerships)'
                  : item.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    >
      {calls.isPending ? (
        <Skeleton className="m-4 h-48" />
      ) : calls.isError ? (
        <div className="p-4">
          <ErrorState reference="GDM-VOICE-CALL-COSTS" onRetry={() => void calls.refetch()} />
        </div>
      ) : calls.data.calls.length === 0 ? (
        <EmptyState bare title="No calls yet" />
      ) : (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>{aiCalls ? 'Dealership' : 'Handled by'}</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Length</TableHead>
                <TableHead className="text-right">Real cost</TableHead>
                <TableHead className="text-right">Charged (Credits)</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {calls.data.calls.map((call) => {
                const status = callStatus[call.status] ?? {
                  label: call.status,
                  variant: 'secondary' as const,
                };
                return (
                  <TableRow
                    key={call.call_id}
                    className="cursor-pointer"
                    tabIndex={0}
                    onClick={() => setOpenCall(call.call_id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setOpenCall(call.call_id);
                    }}
                  >
                    <TableCell>{when(call.created_at)}</TableCell>
                    <TableCell>
                      {aiCalls
                        ? (aiCharge(call.call_id)?.dealership ?? 'Our own test call')
                        : handledByLabel[call.handled_by]}
                      {call.direction === 'inbound' ? ' · incoming' : ' · outgoing'}
                    </TableCell>
                    <TableCell>
                      <Badge variant={status.variant}>{status.label}</Badge>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {duration(call.duration_secs)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {call.telephony_pending ? 'Pending' : inr(call.cost_incl_gst)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {aiCalls
                        ? (aiCharge(call.call_id)?.credits.toLocaleString('en-IN') ?? '—')
                        : call.charge_pending
                          ? 'Pending'
                          : (call.charge?.toLocaleString('en-IN') ?? '—')}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          <TablePagination
            page={page}
            pageSize={pageSize}
            total={calls.data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
          />
        </>
      )}
      {openCall ? (
        <CallCostSheet
          callId={openCall}
          organizationId={org}
          aiCall={aiCalls}
          aiCharge={aiCharge(openCall)}
          onClose={() => setOpenCall(null)}
        />
      ) : null}
    </SectionCard>
  );
}

function CallCostSheet({
  callId,
  organizationId,
  aiCall,
  aiCharge,
  onClose,
}: {
  callId: string;
  organizationId: string;
  aiCall: boolean;
  aiCharge: AiCharge | undefined;
  onClose: () => void;
}) {
  const call = useVoice<CallDetail>(`calls/${callId}`, undefined, organizationId);
  const data = call.data?.call_id === callId ? call.data : undefined;
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
        <SheetHeader className="border-b px-6 py-4 pr-12">
          <SheetTitle>Call cost</SheetTitle>
          <SheetDescription>
            {data
              ? `${aiCharge?.dealership ?? handledByLabel[data.handled_by] ?? 'Call'} · ${when(data.created_at)} · ${duration(data.duration_secs)}`
              : 'Loading…'}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-slate-50/40 px-6 py-5">
          {call.isError ? (
            <ErrorState reference="GDM-VOICE-CALL-COST" onRetry={() => void call.refetch()} />
          ) : !data ? (
            <Skeleton className="h-64 rounded-xl" />
          ) : (
            <>
              <CallRealCostCard
                cost={data.cost}
                usage={data.usage}
                seconds={data.duration_secs}
                charge={aiCall ? null : data.charge}
                aiCredits={aiCall ? aiCharge?.credits : undefined}
              />
              <CallChargeCard
                charge={aiCall ? null : data.charge}
                aiCredits={aiCall ? aiCharge?.credits : undefined}
              />
              <CallSpeedCard latency={data.latency} />
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
