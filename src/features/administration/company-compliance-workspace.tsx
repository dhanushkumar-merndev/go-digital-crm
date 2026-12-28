'use client';

import { ErrorState } from '@/components/shared/page-states';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Building2,
  CalendarClock,
  FileCheck2,
  Landmark,
  MapPinned,
  ShieldCheck,
} from 'lucide-react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Meter } from '@/components/shared/meter';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { CompanyComplianceSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { Metric, PageSpec } from '@/lib/domain';
import { fetchCompanyComplianceWorkspace } from './company-compliance-workspace-api';
import { CatalogSharingCard } from '@/features/sales/catalog-sharing-card';

const documentLabels = {
  OWNER_IDENTITY: 'Owner’s identity proof',
  GST_CERTIFICATE: 'GST certificate',
  DEALERSHIP_AUTHORIZATION: 'Letter from the car maker',
} as const;

function formatDate(value: string | null, includeTime = false) {
  if (!value) return 'Not recorded';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unavailable';
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    ...(includeTime ? { timeStyle: 'short' as const } : {}),
  }).format(date);
}

function formatBytes(value: number) {
  if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function statusVariant(status: string) {
  if (status === 'ACTIVE' || status === 'APPROVED') return 'success' as const;
  if (status === 'REJECTED') return 'destructive' as const;
  if (status === 'CHANGES_REQUIRED' || status === 'SUPPORT_MAINTENANCE')
    return 'secondary' as const;
  return 'outline' as const;
}

export function CompanyComplianceWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [tab, setTab] = useState<'organization' | 'compliance'>('organization');
  const query = useQuery({
    queryKey: ['company-compliance', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchCompanyComplianceWorkspace(signal),
    staleTime: 60_000,
  });

  if (query.isPending) return <CompanyComplianceSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Company compliance is unavailable"
          description="This read-only record requires an MFA-assured, organization-wide Business Owner or Client Admin session."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );

  const { organization, branch_summary: branchSummary, latest_submission: submission } = query.data;
  const missing = Object.entries(documentLabels)
    .filter(([type]) => !submission?.evidence.some((item) => item.document_type === type))
    .map(([, label]) => label);
  const metrics: Metric[] = [
    {
      label: 'CRM status',
      value: organization.status.replaceAll('_', ' '),
      icon: ShieldCheck,
      tone: organization.status === 'ACTIVE' ? 'emerald' : 'amber',
      helper: 'Your CRM account',
    },
    {
      label: 'Active branches',
      value: `${branchSummary.active} / ${branchSummary.total}`,
      icon: Building2,
      tone: 'blue',
      helper: 'Open showrooms',
    },
    {
      label: 'Checked by Go Digital',
      value: submission?.reviewed_at ? formatDate(submission.reviewed_at) : 'Not yet',
      icon: CalendarClock,
      tone: submission?.reviewed_at ? 'emerald' : 'amber',
      helper: submission ? `Submission ${submission.version}` : 'Nothing sent yet',
    },
  ];

  return (
    <PageShell>
      <PageHeader spec={{ ...spec, primaryAction: undefined, readOnly: true }} />
      <KpiGrid metrics={metrics} />
      <Card className="p-4 shadow-none">
        <Meter
          icon={FileCheck2}
          label="Company papers on file"
          part={new Set(submission?.evidence.map((item) => item.document_type)).size}
          whole={Object.keys(documentLabels).length}
          detail={
            missing.length
              ? `Missing: ${missing.join(', ')}. Send them to Go Digital.`
              : 'Every paper is on file.'
          }
        />
      </Card>
      <UnderlineTabs
        ariaLabel="Company and compliance sections"
        value={tab}
        onValueChange={(value) => setTab(value as typeof tab)}
        tabs={[
          { value: 'organization', label: 'Company details' },
          {
            value: 'compliance',
            label: `Papers (${submission?.evidence.length ?? 0})`,
          },
        ]}
      />

      {tab === 'organization' ? (
        <div className="space-y-5">
          <div className="grid gap-5 xl:grid-cols-[minmax(0,1.25fr)_minmax(340px,0.75fr)]">
            <Card className="shadow-none">
              <CardHeader className="border-b">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <CardTitle className="flex items-center gap-2 text-base">
                      <Landmark className="size-4 text-primary" /> Registered organization
                    </CardTitle>
                    <CardDescription className="mt-1">What the CRM has on record.</CardDescription>
                  </div>
                  <Badge variant={statusVariant(organization.status)}>
                    {organization.status.replaceAll('_', ' ')}
                  </Badge>
                </div>
              </CardHeader>
              <CardContent className="grid gap-5 p-5 sm:grid-cols-2">
                <Detail label="Organization name" value={organization.name} />
                <Detail label="Legal name" value={organization.legal_name ?? 'Not recorded'} />
                <Detail label="GST number" value={organization.gst_number ?? 'Not recorded'} />
                <Detail label="CRM record created" value={formatDate(organization.created_at)} />
                <Detail
                  label="Last organization update"
                  value={formatDate(organization.updated_at, true)}
                />
              </CardContent>
            </Card>

            <Card className="shadow-none">
              <CardHeader className="border-b">
                <CardTitle className="flex items-center gap-2 text-base">
                  <MapPinned className="size-4 text-primary" /> Authorized dealer information
                </CardTitle>
                <CardDescription>From your last submission.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4 p-5">
                {submission ? (
                  <>
                    <Detail
                      label="Registered address"
                      value={submission.dealer_information.registered_address ?? 'Not recorded'}
                    />
                    <Detail
                      label="Dealer licence number"
                      value={
                        submission.dealer_information.dealership_license_number ?? 'Not recorded'
                      }
                    />
                    <Detail
                      label="Manufacturer names"
                      value={
                        submission.dealer_information.manufacturer_names?.join(', ') ||
                        'Not recorded'
                      }
                    />
                    <Detail
                      label="Contact email"
                      value={submission.dealer_information.contact_email ?? 'Not recorded'}
                    />
                    <Detail
                      label="Contact phone"
                      value={submission.dealer_information.contact_phone ?? 'Not recorded'}
                    />
                  </>
                ) : (
                  <p className="py-8 text-center text-sm text-muted-foreground">
                    No dealer details have been sent yet.
                  </p>
                )}
              </CardContent>
            </Card>
          </div>
          <CatalogSharingCard />
        </div>
      ) : (
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1.25fr)_minmax(340px,0.75fr)]">
          <Card className="shadow-none">
            <CardHeader className="border-b">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <CardTitle className="text-base">Papers you sent</CardTitle>
                  <CardDescription>
                    The files are private, so only their names are shown here.
                  </CardDescription>
                </div>
                {submission ? (
                  <Badge variant={statusVariant(submission.status)}>
                    {submission.status.replaceAll('_', ' ')}
                  </Badge>
                ) : null}
              </div>
            </CardHeader>
            <CardContent className="p-5">
              {submission ? (
                <div className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-3">
                    <Detail label="Submission" value={`Version ${submission.version}`} />
                    <Detail label="Submitted" value={formatDate(submission.submitted_at, true)} />
                    <Detail label="Reviewed" value={formatDate(submission.reviewed_at, true)} />
                  </div>
                  {submission.review_note ? (
                    <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-3 text-sm text-amber-950">
                      <p className="font-medium">Note from Go Digital</p>
                      <p className="mt-1 whitespace-pre-wrap text-amber-900/80">
                        {submission.review_note}
                      </p>
                    </div>
                  ) : null}
                  <Separator />
                  {submission.evidence.length ? (
                    <div className="overflow-x-auto rounded-lg border border-slate-200/90">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Document</TableHead>
                            <TableHead>Format &amp; size</TableHead>
                            <TableHead className="text-right">Recorded</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {submission.evidence.map((document) => (
                            <TableRow key={document.document_type}>
                              <TableCell className="font-medium text-heading">
                                {documentLabels[document.document_type]}
                              </TableCell>
                              <TableCell className="text-xs text-muted-foreground">
                                {document.mime_type} · {formatBytes(document.size_bytes)}
                              </TableCell>
                              <TableCell className="text-right text-xs tabular-nums text-muted-foreground">
                                {formatDate(document.uploaded_at)}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  ) : (
                    <p className="py-4 text-sm text-muted-foreground">
                      No papers were sent with this submission.
                    </p>
                  )}
                </div>
              ) : (
                <p className="py-10 text-center text-sm text-muted-foreground">
                  Nothing has been sent yet.
                </p>
              )}
            </CardContent>
          </Card>

          <Card className="shadow-none">
            <CardHeader className="border-b">
              <CardTitle className="text-base">CRM account history</CardTitle>
              <CardDescription>When your account was opened, paused or changed.</CardDescription>
            </CardHeader>
            <CardContent className="divide-y p-5">
              {query.data.status_history.map((event) => (
                <div
                  key={`${event.to_status}:${event.created_at}`}
                  className="py-3 first:pt-0 last:pb-0"
                >
                  <div className="flex items-center justify-between gap-3">
                    <Badge variant={statusVariant(event.to_status)}>
                      {event.to_status.replaceAll('_', ' ')}
                    </Badge>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {formatDate(event.created_at, true)}
                    </span>
                  </div>
                  {event.reason ? (
                    <p className="mt-2 text-sm text-muted-foreground">{event.reason}</p>
                  ) : null}
                </div>
              ))}
              {!query.data.status_history.length ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  No status history is recorded.
                </p>
              ) : null}
            </CardContent>
          </Card>
        </div>
      )}
    </PageShell>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-1 break-words text-sm font-medium text-foreground">{value}</p>
    </div>
  );
}
