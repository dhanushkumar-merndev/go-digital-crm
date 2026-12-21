'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { BellOff, Clock, PlugZap, TriangleAlert } from 'lucide-react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import type { Metric, PageSpec } from '@/lib/domain';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { MarketingAdFieldMapping } from './marketing-ad-field-mapping';
import { fetchLeadAnalytics, type LeadAnalyticsAlerts } from './marketing-desk-api';
import { dateTime, istDate, whole } from './marketing-desk-shared';

// Lead Sources (owner review 2026-12-17): where leads come from. Each connection and portal inbox
// with its health and last lead, and the form field mapping (Manager). How good each source is
// lives on Lead Analytics, not here.

const tableHead = 'h-9 bg-slate-50 text-xs font-semibold uppercase tracking-wide text-heading-soft';
const providerNames: Record<string, string> = {
  meta: 'Meta (Facebook / Instagram)',
  google_ads: 'Google Ads',
  website: 'Website form',
  website_chat: 'Website chat',
  portal_inbox: 'Portal inbox (email)',
  justdial: 'Justdial',
  indiamart: 'IndiaMART',
  carwale: 'CarWale',
  cardekho: 'CarDekho',
  whatsapp_business: 'WhatsApp Business',
  whatsapp_cloud: 'WhatsApp Business',
};

type Connection = LeadAnalyticsAlerts['connections'][number];

/** A sign-in that was started and never finished is not a lead source yet; the admin still
 * sees it under Integrations. */
const isUnfinished = (row: { status: string }) =>
  row.status === 'AUTHORIZING' || row.status === 'PENDING';

/** The connection's health in words; problems name who can fix them. */
function health(row: Connection) {
  if (row.status === 'DISCONNECTED')
    return { ok: false, text: 'Disconnected. Ask your admin to reconnect it under Integrations.' };
  const code = row.last_error_code ?? '';
  if (row.status !== 'CONNECTED' && !code)
    return {
      ok: false,
      text: 'It stopped working. Ask your admin to reconnect it under Integrations.',
    };
  if (!code) return { ok: true, text: 'Working' };
  if (code.includes('CREDENTIAL') || code.includes('TOKEN') || code.includes('AUTH'))
    return { ok: false, text: 'Its login expired. Ask your admin to reconnect it.' };
  if (code.includes('MAPPING') || code.includes('FIELD'))
    return { ok: false, text: 'A form field did not match. Check the field mapping below.' };
  return { ok: false, text: 'The last read failed; it tries again on the next pass.' };
}

export function LeadSourcesPage({ spec, role }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const to = istDate();
  const from = istDate(-29);
  const alerts = useQuery({
    queryKey: ['marketing-desk', 'lead-sources', ...workspaceQueryScope(session), from, to],
    queryFn: ({ signal }) => fetchLeadAnalytics({ tab: 'ALERTS', from, to }, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const data = alerts.data?.tab === 'ALERTS' ? alerts.data : null;
  // Problems first, then by name, so what needs fixing is at the top.
  const rows = (data?.connections ?? [])
    .filter((row) => !isUnfinished(row))
    .sort(
      (left, right) =>
        Number(health(left).ok) - Number(health(right).ok) ||
        (left.name ?? '').localeCompare(right.name ?? ''),
    );
  const problems = rows.filter((row) => !health(row).ok).length;
  const lastLead = rows
    .map((row) => row.last_lead_at)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  const metrics: Metric[] = data
    ? [
        {
          label: 'Connections working',
          value: whole(rows.length - problems),
          helper: `${whole(rows.length)} connections in all`,
          icon: PlugZap,
          tone: 'bg-emerald-50 text-emerald-700',
        },
        {
          label: 'Need attention',
          value: whole(problems),
          helper: problems ? 'See the reason in the list' : 'Nothing to fix',
          icon: TriangleAlert,
          tone: problems ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
        },
        {
          label: 'Quiet sources now',
          value: whole(data.open.length),
          helper: data.open.length ? 'A usual source sent nothing' : 'Every source is sending',
          icon: BellOff,
          tone: data.open.length ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
          href: `/${role}/lead-analytics?tab=ALERTS`,
        },
        {
          label: 'Last lead from a connection',
          value: lastLead ? dateTime(lastLead) : '—',
          helper: lastLead ? 'Newest across all connections' : 'No lead through a connection yet',
          icon: Clock,
          tone: 'bg-blue-50 text-blue-700',
        },
      ]
    : [];
  return (
    <PageShell>
      <PageHeader spec={{ ...spec, primaryAction: undefined }} />
      {alerts.isError ? (
        <ErrorState
          title="Lead sources could not be loaded"
          reference="GDM-MARKETING-LEAD-SOURCES"
          onRetry={() => void alerts.refetch()}
          retrying={alerts.isFetching}
        />
      ) : !data ? (
        <Skeleton className="h-96 rounded-xl" />
      ) : (
        <>
          <KpiGrid metrics={metrics} />
          <SectionCard
            title="Connections"
            description="Each place leads arrive from. Your admin connects and reconnects them."
            actionHref={`/${role}/lead-analytics?tab=QUALITY`}
            actionLabel="See quality by source"
            flush
          >
            {rows.length === 0 ? (
              <EmptyState
                bare
                title="No lead connection yet"
                description="Your admin connects Meta, Google Ads, the website and portal inboxes under Integrations."
              />
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className={cn(tableHead, 'pl-4')}>Connection</TableHead>
                    <TableHead className={tableHead}>Health</TableHead>
                    <TableHead className={tableHead}>Last read</TableHead>
                    <TableHead className={cn(tableHead, 'pr-4')}>Last lead</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => {
                    const state = health(row);
                    return (
                      <TableRow key={row.id}>
                        <TableCell className="pl-4">
                          <span className="block font-medium text-heading">
                            {row.name ?? providerNames[row.provider] ?? row.provider}
                          </span>
                          <span className="block text-xs text-muted-foreground">
                            {providerNames[row.provider] ?? row.provider}
                          </span>
                        </TableCell>
                        <TableCell
                          className={cn(
                            'text-xs',
                            state.ok ? 'text-emerald-700' : 'text-amber-700',
                          )}
                        >
                          {state.text}
                        </TableCell>
                        <TableCell className="text-xs">
                          {row.last_sync_at ? dateTime(row.last_sync_at) : '—'}
                        </TableCell>
                        <TableCell className="pr-4 text-xs">
                          {row.last_lead_at ? dateTime(row.last_lead_at) : 'None yet'}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </SectionCard>
          <MarketingAdFieldMapping />
        </>
      )}
    </PageShell>
  );
}
