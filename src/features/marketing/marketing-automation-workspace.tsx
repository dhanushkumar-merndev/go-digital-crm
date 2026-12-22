'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CalendarClock,
  CircleCheck,
  CirclePause,
  Mail,
  MessageCircle,
  Plus,
  Send,
  Star,
} from 'lucide-react';
import {
  hasWorkspacePermission,
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader } from '@/components/shared/page-header';
import { MarketingAutomationSkeleton } from '@/components/skeletons';
import { StatusBadge } from '@/components/shared/status-badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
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
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { useTenantRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import {
  createMarketingReviewRequest,
  fetchMarketingAutomationWorkspace,
  fetchMarketingAutomationPermissions,
  fetchMarketingReviewCustomerOptions,
  fetchMarketingReviewTemplateOptions,
  type MarketingReviewTemplate,
} from './marketing-automation-api';
import { SmsFallbackCampaignDialog } from './sms-fallback-campaign-dialog';
import { DripCampaignEditor } from './drip-campaign-editor';
import { ChannelName, useWaitingForManager } from './marketing-desk-shared';
import { UnderlineTabs } from '@/components/shared/underline-tabs';

const workspaceKey = ['marketing-automation-workspace'] as const;
const channels = ['WHATSAPP', 'SMS', 'EMAIL'] as const;
type Channel = (typeof channels)[number];

function newRequestId() {
  return globalThis.crypto.randomUUID();
}

function formatDate(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function ChannelIcon({ channel }: { channel: Channel | 'MANUAL' }) {
  if (channel === 'EMAIL') return <Mail className="size-4" />;
  return <MessageCircle className="size-4" />;
}

const reviewErrorMessages: Record<string, string> = {
  REVIEW_TEMPLATE_REQUIRED: 'Choose an approved template for this channel.',
  REVIEW_TEMPLATE_NOT_AVAILABLE:
    'That template is no longer approved or connected for this booking’s branch.',
  REVIEW_TEMPLATE_VARIABLE_REQUIRED:
    'Every template field needs a value. A field such as review link is empty for this booking.',
  REVIEW_RECIPIENT_MISSING: 'The customer has no phone or email for this channel.',
  REVIEW_CUSTOMER_OPTED_OUT: 'The customer opted out of messages on this channel.',
  REVIEW_CHANNEL_NOT_CONNECTED: 'This channel is not connected for the booking’s branch.',
};

/** Why a request failed or is waiting to retry, in words a marketer can act on. */
const reviewFailureLabels: Record<string, string> = {
  REVIEW_TEMPLATE_REQUIRED: 'Queued without a template; request it again',
  REVIEW_TEMPLATE_NOT_APPROVED: 'Template no longer approved',
  REVIEW_RECIPIENT_MISSING: 'No phone or email on file',
  REVIEW_RECIPIENT_INVALID: 'Phone or email is invalid',
  REVIEW_CUSTOMER_OPTED_OUT: 'Customer opted out',
  REVIEW_WHATSAPP_NOT_CONNECTED: 'WhatsApp not connected',
  REVIEW_WHATSAPP_REJECTED: 'WhatsApp rejected the template message',
  REVIEW_WHATSAPP_INVALID_PARAMETER:
    'WhatsApp refused a field value (too long or wrong type); shorten it and resend',
  REVIEW_WHATSAPP_TEMPLATE_MISMATCH: 'Template changed in WhatsApp Manager; sync templates',
  REVIEW_WHATSAPP_RATE_LIMITED: 'WhatsApp rate limit; retrying',
  REVIEW_WHATSAPP_DELIVERY_FAILED: 'WhatsApp could not deliver it',
  REVIEW_EMAIL_REJECTED: 'Email provider rejected it',
  REVIEW_SMS_REJECTED: 'SMS provider rejected it',
};

function reviewErrorMessage(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  return reviewErrorMessages[code] ?? 'Check the customer booking and try again.';
}

// Fields are `body:1` / `header:name` for WhatsApp and `FIRST_NAME` for SMS / email.
function fieldLabel(field: string) {
  const [part, name] = field.includes(':') ? field.split(':') : ['', field];
  return part ? `${part === 'header' ? 'Header' : 'Body'} {{${name}}}` : `{{${name}}}`;
}

function templatePreview(template: MarketingReviewTemplate, values: Record<string, string>) {
  const fill = (text: string | null, prefix: string) =>
    (text ?? '').replace(/\{\{\s*([A-Za-z0-9_]{1,40})\s*\}\}/g, (match, name: string) => {
      const value = values[`${prefix}${name}`]?.trim();
      return value || match;
    });
  if (template.channel !== 'WHATSAPP') return fill(template.body, '');
  return [fill(template.header, 'header:'), fill(template.body, 'body:'), template.footer]
    .filter(Boolean)
    .join('\n\n');
}

function CreateReviewRequestDialog({ onComplete }: { onComplete: () => void }) {
  const queryScope = workspaceQueryScope(useWorkspaceSession());
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [bookingId, setBookingId] = useState('');
  const [channel, setChannel] = useState<Channel | 'MANUAL'>('WHATSAPP');
  const [templateId, setTemplateId] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [message, setMessage] = useState(
    'Thank you for choosing us. We would value your Google review.',
  );
  const [requestId, setRequestId] = useState(newRequestId);
  const debouncedSearch = useDebouncedValue(search, 300);
  const options = useQuery({
    queryKey: ['marketing-review-customer-options', ...queryScope, debouncedSearch],
    queryFn: ({ signal }) => fetchMarketingReviewCustomerOptions(debouncedSearch, signal),
    enabled: open,
  });
  const selected = options.data?.find((option) => option.booking_id === bookingId);
  const templateOptions = useQuery({
    queryKey: ['marketing-review-template-options', ...queryScope, selected?.branch_id],
    queryFn: ({ signal }) => fetchMarketingReviewTemplateOptions(selected!.branch_id, signal),
    enabled: open && Boolean(selected),
  });
  const templates = (templateOptions.data?.templates ?? []).filter(
    (template) => template.channel === channel,
  );
  const template = templates.find((option) => option.id === templateId);
  const resetTemplate = () => {
    setTemplateId('');
    setValues({});
  };
  const mutation = useMutation({
    meta: { toast: false },
    mutationFn: () => {
      if (!selected) throw new Error('MARKETING_REVIEW_CUSTOMER_REQUIRED');
      return createMarketingReviewRequest({
        option: selected,
        channel,
        messageBody: channel === 'MANUAL' ? message.trim() : '',
        requestId,
        templateId: channel === 'MANUAL' ? undefined : templateId,
        templateVariables: channel === 'MANUAL' ? undefined : values,
      });
    },
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: channel === 'MANUAL' ? 'Recorded as sent manually' : 'Review request queued',
        description:
          channel === 'MANUAL'
            ? 'Logged against the customer. The CRM did not send this message.'
            : 'It is sent within a minute; the status updates when the provider confirms.',
      });
      setOpen(false);
      setSearch('');
      setBookingId('');
      resetTemplate();
      setRequestId(newRequestId());
      onComplete();
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Review request could not be queued',
        description: reviewErrorMessage(error),
      }),
  });
  const valid =
    Boolean(selected) &&
    (channel === 'MANUAL'
      ? message.trim().length > 0 && message.trim().length <= 4000
      : Boolean(template) && template!.fields.every((field) => values[field]?.trim()));
  const channelConnected =
    channel === 'MANUAL' || templateOptions.data?.channels[channel] !== false;
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <Send className="size-4" /> Request review
      </Button>
      <Dialog open={open} onOpenChange={(next) => !mutation.isPending && setOpen(next)}>
        <DialogContent size="lg">
          <DialogHeader>
            <DialogTitle>Request a Google review</DialogTitle>
            <DialogDescription>
              Sent with an approved template on the customer’s channel. Manual records a message you
              send yourself.
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (valid) mutation.mutate();
            }}
          >
            <label className="grid gap-1.5 text-sm font-medium">
              Find customer or booking
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Customer, phone or booking number"
                maxLength={160}
              />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Customer and booking
              <Select
                value={bookingId}
                onValueChange={(value) => {
                  setBookingId(value);
                  resetTemplate();
                }}
              >
                <SelectTrigger className="[&>span]:truncate">
                  <SelectValue placeholder="Select an accessible booking" />
                </SelectTrigger>
                <SelectContent>
                  {(options.data ?? []).map((option) => (
                    <SelectItem key={option.booking_id} value={option.booking_id}>
                      {option.customer_name} · {option.booking_number}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            {selected ? (
              <p className="rounded-md border bg-muted/30 p-3 text-xs text-muted-foreground">
                {selected.phone || 'No phone'} · Review request will be linked to{' '}
                {selected.booking_number}
              </p>
            ) : null}
            <label className="grid gap-1.5 text-sm font-medium">
              Channel
              <Select
                value={channel}
                onValueChange={(value) => {
                  setChannel(value as Channel | 'MANUAL');
                  resetTemplate();
                }}
              >
                <SelectTrigger className="[&>span]:truncate">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[...channels, 'MANUAL'].map((value) => (
                    <SelectItem key={value} value={value}>
                      {value === 'WHATSAPP'
                        ? 'WhatsApp'
                        : value === 'SMS'
                          ? 'SMS'
                          : value === 'EMAIL'
                            ? 'Email'
                            : 'Manual (I send it myself)'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            {channel === 'MANUAL' ? (
              <label className="grid gap-1.5 text-sm font-medium">
                Message you sent
                <Textarea
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  rows={4}
                  maxLength={4000}
                />
              </label>
            ) : !selected ? null : (
              <>
                {!channelConnected ? (
                  <Alert>
                    <AlertDescription>
                      {channel === 'WHATSAPP' ? 'WhatsApp' : channel} is not connected for this
                      booking’s branch.
                    </AlertDescription>
                  </Alert>
                ) : null}
                <label className="grid gap-1.5 text-sm font-medium">
                  Approved template
                  <Select
                    value={templateId}
                    onValueChange={(value) => {
                      setTemplateId(value);
                      setValues({});
                    }}
                    disabled={templateOptions.isPending || templates.length === 0}
                  >
                    <SelectTrigger className="[&>span]:truncate">
                      <SelectValue
                        placeholder={
                          templateOptions.isPending
                            ? 'Loading templates…'
                            : templates.length
                              ? 'Choose a template'
                              : 'No approved templates for this channel'
                        }
                      />
                    </SelectTrigger>
                    <SelectContent>
                      {templates.map((option) => (
                        <SelectItem key={option.id} value={option.id}>
                          {option.name}
                          {option.language ? ` (${option.language})` : ''}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                {!templateOptions.isPending && templates.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {channel === 'WHATSAPP'
                      ? 'Create a review template in WhatsApp Manager, then sync and enable it under Integrations.'
                      : 'Add an approved provider template for this channel under Templates.'}
                  </p>
                ) : null}
                {template?.fields.map((field) => (
                  <div className="grid gap-1.5" key={field}>
                    <span className="text-sm font-medium">{fieldLabel(field)}</span>
                    <div className="flex gap-2">
                      <Input
                        aria-label={fieldLabel(field)}
                        value={values[field] ?? ''}
                        maxLength={1000}
                        placeholder="Text, or insert a customer field"
                        onChange={(event) =>
                          setValues((current) => ({ ...current, [field]: event.target.value }))
                        }
                      />
                      <Select
                        value=""
                        onValueChange={(token) =>
                          setValues((current) => ({
                            ...current,
                            [field]: `${current[field] ?? ''}{{${token}}}`,
                          }))
                        }
                      >
                        <SelectTrigger
                          className="w-40 shrink-0 [&>span]:truncate"
                          aria-label="Insert field"
                        >
                          <SelectValue placeholder="Insert field" />
                        </SelectTrigger>
                        <SelectContent>
                          {(templateOptions.data?.tokens ?? []).map((token) => (
                            <SelectItem key={token} value={token}>
                              {token.replaceAll('_', ' ')}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                ))}
                {template ? (
                  <div className="grid gap-1.5">
                    <span className="text-sm font-medium">Preview</span>
                    <p className="whitespace-pre-wrap rounded-md border bg-muted/30 p-3 text-sm">
                      {templatePreview(template, values)}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Fields in braces are filled from the customer and booking when queued.
                    </p>
                  </div>
                ) : null}
              </>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={!valid || mutation.isPending}>
                {mutation.isPending
                  ? 'Saving…'
                  : channel === 'MANUAL'
                    ? 'Record as sent'
                    : 'Send request'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function MarketingAutomationWorkspace({
  spec,
  initialTab = 'DRIP',
}: {
  spec: PageSpec;
  initialTab?: 'DRIP' | 'REVIEWS';
}) {
  const waiting = useWaitingForManager();
  const session = useWorkspaceSession();
  const useWorkspaceBootstrap = Boolean(session?.organizationId);
  const queryScope = useMemo(() => workspaceQueryScope(session), [session]);
  const bootstrapPermissions = useWorkspaceBootstrap
    ? { canManage: hasWorkspacePermission(session, 'marketing.automation.manage') }
    : undefined;
  // Drip campaigns and Reviews are separate sidebar pages; the page is the tab.
  const tab = initialTab;
  const [campaignId, setCampaignId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [dripTab, setDripTab] = useState<'ACTIVE' | 'PAUSED' | 'DRAFT' | 'ALL'>('ALL');
  const queryClient = useQueryClient();
  const workspace = useQuery({
    queryKey: [...workspaceKey, ...queryScope],
    queryFn: ({ signal }) => fetchMarketingAutomationWorkspace(signal),
  });
  const legacyPermissions = useQuery({
    queryKey: ['marketing-automation-permissions', ...queryScope],
    queryFn: fetchMarketingAutomationPermissions,
    enabled: !useWorkspaceBootstrap,
    staleTime: 5 * 60_000,
  });
  const permissions = bootstrapPermissions ?? legacyPermissions.data;
  useTenantRealtimeInvalidation(workspace.data?.organization_id, [
    { resource: 'marketing', queryKeys: [[...workspaceKey, ...queryScope]] },
  ]);
  const invalidate = () =>
    void queryClient.invalidateQueries({ queryKey: [...workspaceKey, ...queryScope] });
  const dripMetrics = useMemo(
    () =>
      workspace.data
        ? [
            {
              label: 'Active',
              value: String(workspace.data.drip_kpis.active),
              helper: 'Sending to new leads now',
              icon: Send,
              tone: 'bg-emerald-50 text-emerald-600',
            },
            {
              label: 'Paused',
              value: String(workspace.data.drip_kpis.paused),
              helper: 'Stopped; fix and switch on again',
              icon: CirclePause,
              tone: 'bg-amber-50 text-amber-600',
            },
            {
              label: 'Drafts',
              value: String(
                workspace.data.campaigns.filter((campaign) => campaign.status === 'DRAFT').length,
              ),
              helper: 'Not switched on yet',
              icon: CalendarClock,
              tone: 'bg-blue-50 text-blue-600',
            },
            {
              label: 'Messages in the drips',
              value: String(workspace.data.drip_kpis.steps),
              helper: `Steps across ${workspace.data.drip_kpis.total} drip${workspace.data.drip_kpis.total === 1 ? '' : 's'}`,
              icon: MessageCircle,
              tone: 'bg-violet-50 text-violet-600',
            },
          ]
        : [],
    [workspace.data],
  );
  const reviewMetrics = useMemo(
    () =>
      workspace.data
        ? [
            {
              label: 'Queued',
              value: String(workspace.data.review_kpis.queued),
              helper: 'Sending within a minute',
              icon: CalendarClock,
              tone: 'bg-amber-50 text-amber-600',
            },
            {
              label: 'Sent today',
              value: String(workspace.data.review_kpis.sent_today),
              helper: 'Accepted by WhatsApp, email or SMS',
              icon: Send,
              tone: 'bg-blue-50 text-blue-600',
            },
            {
              label: 'Delivered',
              value: String(workspace.data.review_kpis.delivered),
              helper: 'Reached the customer',
              icon: CircleCheck,
              tone: 'bg-emerald-50 text-emerald-600',
            },
            {
              label: 'Completed',
              value: String(workspace.data.review_kpis.completed),
              helper: 'The customer answered',
              icon: Star,
              tone: 'bg-violet-50 text-violet-600',
            },
          ]
        : [],
    [workspace.data],
  );

  if (workspace.isPending) return <MarketingAutomationSkeleton />;
  if (workspace.isError || !workspace.data)
    return (
      <div className="space-y-6">
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <Alert variant="destructive">
          <AlertDescription>
            {workspace.error && 'code' in workspace.error && workspace.error.code === '42501'
              ? 'Your role cannot see drip campaigns. Ask your admin for marketing access.'
              : 'Unable to load marketing automation. Refresh the page to try again.'}
          </AlertDescription>
        </Alert>
      </div>
    );
  const data = workspace.data;
  const shownCampaigns =
    dripTab === 'ALL'
      ? data.campaigns
      : data.campaigns.filter((campaign) => campaign.status === dripTab);
  return (
    <div className="mx-auto w-full space-y-5">
      <PageHeader
        spec={{
          ...spec,
          title: spec.title || 'Marketing automation',
          description:
            spec.description || 'A few messages that go out to a lead one after another over days.',
          primaryAction: undefined,
        }}
        actions={
          tab === 'DRIP' && permissions?.canManage ? (
            <>
              <SmsFallbackCampaignDialog onComplete={invalidate} />
              <Button onClick={() => setCreating(true)}>
                <Plus className="size-4" /> Create drip campaign
              </Button>
            </>
          ) : undefined
        }
      />
      {tab === 'DRIP' ? (
        <>
          <UnderlineTabs
            ariaLabel="Drip campaigns by status"
            value={dripTab}
            onValueChange={setDripTab}
            tabs={[
              { value: 'ALL', label: 'All', count: data.campaigns.length },
              ...(['ACTIVE', 'PAUSED', 'DRAFT'] as const).map((status) => ({
                value: status,
                label: status === 'ACTIVE' ? 'Active' : status === 'PAUSED' ? 'Paused' : 'Drafts',
                count: data.campaigns.filter((campaign) => campaign.status === status).length,
              })),
            ]}
          />
          <KpiGrid metrics={dripMetrics} />
          <Card className="shadow-none">
            <CardHeader className="border-b">
              <CardTitle className="text-base">Drip campaigns</CardTitle>
              <CardDescription>
                Each drip belongs to one showroom or to the whole dealership. Hot leads get each
                step first; leads marked Do not contact never get one.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Campaign</TableHead>
                      <TableHead>Channel</TableHead>
                      <TableHead>Steps</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Updated</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {shownCampaigns.length ? (
                      shownCampaigns.map((campaign) => (
                        <TableRow key={campaign.id}>
                          <TableCell>
                            <p className="font-medium">{campaign.name}</p>
                            {campaign.description ? (
                              <p className="max-w-md truncate text-xs text-muted-foreground">
                                {campaign.description}
                              </p>
                            ) : null}
                          </TableCell>
                          <TableCell className="whitespace-nowrap">
                            <ChannelName channel={campaign.default_channel} />
                          </TableCell>
                          <TableCell>{campaign.step_count}</TableCell>
                          <TableCell>
                            <StatusBadge value={campaign.status} />
                            {waiting.has(campaign.id) ? (
                              <span className="mt-0.5 block text-xs font-medium text-amber-700">
                                Waiting for the Manager
                              </span>
                            ) : null}
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-muted-foreground">
                            {formatDate(campaign.updated_at)}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => setCampaignId(campaign.id)}
                              aria-label={`${permissions?.canManage ? 'Edit' : 'View'} ${campaign.name}`}
                            >
                              {permissions?.canManage ? 'Edit' : 'View'}
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))
                    ) : (
                      <TableRow>
                        <TableCell colSpan={6} className="h-44 text-center">
                          <p className="font-medium">
                            {data.campaigns.length ? 'No drips here' : 'No drip campaigns yet'}
                          </p>
                          <p className="mt-1 text-sm text-muted-foreground">
                            {data.campaigns.length
                              ? 'Pick another tab to see the rest.'
                              : 'A drip sends a few messages to a lead over days, one after another.'}
                          </p>
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
          <DripCampaignEditor
            campaignId={campaignId}
            creating={creating}
            canManage={Boolean(permissions?.canManage)}
            onClose={() => {
              setCampaignId(null);
              setCreating(false);
            }}
            onComplete={invalidate}
          />
        </>
      ) : (
        <>
          {permissions?.canManage ? (
            <div className="flex justify-end">
              <CreateReviewRequestDialog onComplete={invalidate} />
            </div>
          ) : null}
          <KpiGrid metrics={reviewMetrics} />
          <Card className="shadow-none">
            <CardHeader className="border-b">
              <CardTitle className="text-base">Google review requests</CardTitle>
              <CardDescription>
                Each request is linked to a real customer and booking. Status comes from the
                provider: sent, then delivered when WhatsApp confirms it.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Customer</TableHead>
                      <TableHead>Booking</TableHead>
                      <TableHead>Channel</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Created</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.reviews.length ? (
                      data.reviews.map((review) => (
                        <TableRow key={review.id}>
                          <TableCell>
                            <p className="font-medium">{review.customer_name}</p>
                            <p className="text-xs text-muted-foreground">
                              {review.customer_phone || 'No phone'}
                            </p>
                          </TableCell>
                          <TableCell>{review.booking_number || '—'}</TableCell>
                          <TableCell>
                            <span className="inline-flex items-center gap-1.5">
                              <ChannelIcon channel={review.channel} />
                              {review.channel}
                            </span>
                          </TableCell>
                          <TableCell>
                            <StatusBadge value={review.status} />
                            {review.safe_error_code &&
                            (review.status === 'FAILED' ||
                              review.status === 'QUEUED' ||
                              review.status === 'CANCELLED') ? (
                              <p className="mt-1 max-w-56 text-xs text-muted-foreground">
                                {reviewFailureLabels[review.safe_error_code] ??
                                  'It could not be sent. Try again, or ask your admin.'}
                              </p>
                            ) : null}
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-muted-foreground">
                            {formatDate(review.created_at)}
                          </TableCell>
                        </TableRow>
                      ))
                    ) : (
                      <TableRow>
                        <TableCell colSpan={5} className="h-44 text-center">
                          <p className="font-medium">No review requests yet</p>
                          <p className="mt-1 text-sm text-muted-foreground">
                            Queue a request after the customer experience is complete.
                          </p>
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
