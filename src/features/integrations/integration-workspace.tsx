'use client';

import { TablePagination } from '@/components/shared/table-pagination';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import {
  Activity,
  AlertTriangle,
  Cable,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Eye,
  Link2,
  MoreHorizontal,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  X,
} from 'lucide-react';
import { RemoveConnectionDialog } from './remove-connection-dialog';
import { usePathname, useSearchParams } from 'next/navigation';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { useCallback, useMemo, useState } from 'react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import {
  IntegrationAppCards,
  IntegrationAppSheet,
  type ConnectStart,
} from './integration-app-cards';
import {
  maskIdentifier,
  metaForProvider,
  providerCategoryLabels,
} from './integration-provider-meta';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { IntegrationWorkspaceSkeleton } from '@/components/skeletons';
import { StatusBadge } from '@/components/shared/status-badge';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { ConnectionLimitNotice } from '@/features/platform/plan-usage-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/components/ui/toast';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { Switch } from '@/components/ui/switch';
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
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric, PageSpec } from '@/lib/domain';
import { useTenantRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import { AutoCallSettingsCard } from '@/features/auto-call/auto-call-settings';
import {
  newTelecmiAgentRow,
  TelecmiAgentEditor,
  type TelecmiAgentRow,
} from './telecmi-agent-editor';
import { MetaLeadSyncCard } from './meta-lead-sync-card';
import { connectPortalInbox, type PortalInboxMailboxInput } from './portal-inbox-api';
import {
  initialPortalInboxDraft,
  isEmailInboxConnection,
  portalDraftProblem,
  portalHasStoredPassword,
  PortalInboxFields,
  portalMailboxFromDraft,
  portalRulesFromDraft,
  type PortalInboxDraft,
} from './portal-inbox-form';
import { PortalInboxStatusCard } from './portal-inbox-status-card';
import { TelecmiPlanCard } from './telecmi-plan-card';
import { PORTAL_WEBHOOK_CONNECT_ENABLED } from '@/config/feature-flags/portal-integrations';
import {
  portalInboxProviderKeys,
  type PortalInboxProviderKey,
} from '@/lib/providers/portal-email-parser';
import { WhatsAppTemplatesCard } from './whatsapp-templates-card';
import { connectWebsite } from './website/website-integration-api';
import { WebsiteConnectionPanel } from './website/website-connection-panel';
import { WebsiteWidgetFields } from './website/website-widget-fields';
import {
  defaultWebsiteWidgetConfig,
  parseWebsiteWidgetConfig,
  type WebsiteWidgetConfig,
} from '@/lib/providers/website-lead-adapter';
import { WhatsAppWebhookSetup, type WhatsAppWebhookMode } from './whatsapp-webhook-setup';
import {
  hasWorkspacePermission,
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import {
  connectAiProvider,
  connectCarDekho,
  connectCarWale,
  connectMsg91,
  connectDigitalAdd,
  connectBrevo,
  connectMetaAds,
  connectIndiaMart,
  connectJustdial,
  connectMetaDirect,
  connectTelecmi,
  connectWhatsApp,
  IntegrationRequestError,
  fetchIntegrationOptions,
  fetchIntegrationWorkspace,
  fetchIntegrationWorkspacePermissions,
  fetchProviderAssets,
  isAiIntegrationProvider,
  replaceBranchReviewUrlFromListing,
  saveProviderAssetMappings,
  startOAuthConnection,
  testAiProviderConnection,
  testIntegrationConnection,
  type AiIntegrationProviderKey,
  type IntegrationOptions,
  type IntegrationProviderKey,
  type IntegrationRecord,
  type IntegrationScopeMode,
} from './integration-workspace-api';
import {
  integrationStatusValues,
  isTrustedProviderAuthorizationUrl,
  parseIntegrationQuery,
  toIntegrationQueryString,
  type IntegrationQuery,
  type IntegrationStatusFilter,
} from './integration-workspace-query';
import { voiceCallingEnabled } from '@/features/calling/voice-flag';

/** Connected by signing in at the provider (integration-oauth-start). */
const oauthProviderKeys: readonly string[] = [
  'meta',
  'google_ads',
  'google_business_profile',
  'linkedin',
  'youtube',
  'x',
];

type AdminIntegrationProviderKey = Exclude<IntegrationProviderKey, 'whatsapp_personal_baileys'>;
const providerOptions: Array<{ value: AdminIntegrationProviderKey; label: string }> = [
  { value: 'meta', label: 'Meta / Facebook / Instagram' },
  { value: 'google_ads', label: 'Google Ads' },
  { value: 'google_business_profile', label: 'Google Business Profile' },
  { value: 'linkedin', label: 'LinkedIn Page (publishing)' },
  { value: 'youtube', label: 'YouTube channel (video publishing)' },
  { value: 'x', label: 'X account (publishing)' },
  { value: 'whatsapp_cloud', label: 'WhatsApp Business Platform' },
  { value: 'indiamart', label: 'IndiaMART Seller Leads' },
  { value: 'carwale', label: 'CarWale Dealer Leads' },
  { value: 'cardekho', label: 'CarDekho Dealer Leads' },
  { value: 'justdial', label: 'Justdial Seller Leads' },
  { value: 'website', label: 'Website chat widget & Lead API' },
  { value: 'openrouter', label: 'OpenRouter text, image & analysis models' },
  { value: 'google_ai', label: 'Google AI (Gemini) text & image models' },
  { value: 'groq', label: 'Groq transcription & AI analysis' },
  { value: 'telecmi', label: 'TeleCMI IVR calling & recordings' },
  { value: 'msg91', label: 'MSG91 SMS (DLT templates)' },
  { value: 'digitaladd', label: 'DigitalAdd SMS (DLT templates)' },
  { value: 'brevo', label: 'Brevo Email' },
  { value: 'meta_ads', label: 'Meta Ads (ad account KPIs & funds)' },
];

const statusLabels: Record<IntegrationStatusFilter, string> = {
  all: 'All connections',
  connected: 'Connected',
  attention: 'Needs attention',
  authorizing: 'Authorizing',
};

const scopeLabels: Record<IntegrationScopeMode, string> = {
  ONE_BRANCH: 'One branch',
  SELECTED_BRANCHES: 'Selected branches',
  ALL_BRANCHES: 'All branches',
};

function providerLabel(value: string) {
  if (value === 'voice_ai') return 'AI calling';
  if (value === 'whatsapp_personal_baileys') return 'Personal WhatsApp (pilot)';
  if (value === 'indiamart') return 'IndiaMART Seller Leads';
  if (value === 'carwale') return 'CarWale Dealer Leads';
  if (value === 'cardekho') return 'CarDekho Dealer Leads';
  if (value === 'justdial') return 'Justdial Seller Leads';
  return providerOptions.find((provider) => provider.value === value)?.label ?? value;
}

function formatDate(value: string | null) {
  if (!value) return 'Never';
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));
}

function toMetrics(kpis: Awaited<ReturnType<typeof fetchIntegrationWorkspace>>['kpis']): Metric[] {
  return [
    {
      label: 'Connected',
      value: kpis.connected.toLocaleString('en-IN'),
      icon: Cable,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Healthy',
      value: kpis.healthy.toLocaleString('en-IN'),
      helper: 'No active error',
      icon: CheckCircle2,
      tone: 'bg-emerald-50 text-emerald-700',
    },
    {
      label: 'Needs attention',
      value: kpis.attention.toLocaleString('en-IN'),
      helper: kpis.attention ? 'Reconnect or review' : 'Everything working',
      icon: AlertTriangle,
      tone: kpis.attention ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
      trend: kpis.attention ? 'down' : 'neutral',
    },
    {
      label: 'Events today',
      value: kpis.events_today.toLocaleString('en-IN'),
      icon: Activity,
      tone: 'bg-violet-50 text-violet-700',
    },
  ];
}

function BranchScopeFields({
  options,
  scopeMode,
  selectedBranchIds,
  canUseAllBranches,
  onScopeModeChange,
  onSelectedBranchIdsChange,
}: {
  options: IntegrationOptions;
  scopeMode: IntegrationScopeMode;
  selectedBranchIds: string[];
  canUseAllBranches: boolean;
  onScopeModeChange: (value: IntegrationScopeMode) => void;
  onSelectedBranchIdsChange: (value: string[]) => void;
}) {
  return (
    <div className="space-y-3 rounded-lg border p-4">
      <label className="grid gap-1.5 text-sm font-medium">
        Connection scope
        <Select
          value={scopeMode}
          onValueChange={(value) => {
            const next = value as IntegrationScopeMode;
            onScopeModeChange(next);
            onSelectedBranchIdsChange(
              next === 'ALL_BRANCHES'
                ? []
                : next === 'ONE_BRANCH'
                  ? selectedBranchIds.slice(0, 1)
                  : selectedBranchIds,
            );
          }}
        >
          <SelectTrigger className="[&>span]:truncate">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(scopeLabels)
              .filter(([value]) => value !== 'ALL_BRANCHES' || canUseAllBranches)
              .map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
      </label>
      {scopeMode !== 'ALL_BRANCHES' && (
        <div>
          <p className="text-sm font-medium">
            {scopeMode === 'ONE_BRANCH' ? 'Select one branch' : 'Select branches'}
          </p>
          <div className="mt-2 flex max-h-36 flex-wrap gap-2 overflow-y-auto">
            {options.branches.map((branch) => {
              const selected = selectedBranchIds.includes(branch.id);
              return (
                <Button
                  key={branch.id}
                  type="button"
                  size="sm"
                  variant={selected ? 'secondary' : 'outline'}
                  aria-pressed={selected}
                  onClick={() => {
                    if (scopeMode === 'ONE_BRANCH') {
                      onSelectedBranchIdsChange([branch.id]);
                      return;
                    }
                    onSelectedBranchIdsChange(
                      selected
                        ? selectedBranchIds.filter((id) => id !== branch.id)
                        : [...selectedBranchIds, branch.id],
                    );
                  }}
                >
                  {branch.name}
                </Button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

type ConnectRequest =
  | {
      kind: 'oauth';
      providerKey: Exclude<
        IntegrationProviderKey,
        | 'whatsapp_cloud'
        | 'telecmi'
        | 'whatsapp_personal_baileys'
        | 'indiamart'
        | 'carwale'
        | 'cardekho'
        | 'justdial'
        | 'msg91'
        | 'digitaladd'
        | 'brevo'
        | 'meta_ads'
        | 'website'
      >;
      displayName: string;
    }
  | {
      kind: 'meta-direct';
      displayName: string;
      appId: string;
      appSecret: string;
      graphApiVersion: string;
      pageId: string;
      pageAccessToken: string;
      webhookVerifyToken: string;
      defaultBranchId: string;
      defaultTeamId: string;
    }
  | {
      kind: 'whatsapp';
      displayName: string;
      phoneNumberId: string;
      whatsappBusinessAccountId: string;
      accessToken: string;
      appSecret: string;
      webhookVerifyToken: string;
    }
  | {
      kind: 'indiamart';
      displayName: string;
      mobile: string;
      crmKey: string;
      defaultTeamId?: string;
    }
  | {
      kind: 'carwale';
      displayName: string;
      dealerId: string;
      apiKey: string;
      defaultTeamId?: string;
    }
  | {
      kind: 'cardekho';
      displayName: string;
      dealerId: string;
      apiKey: string;
      defaultTeamId?: string;
    }
  | {
      kind: 'justdial';
      displayName: string;
      vendorMobile: string;
      apiKey: string;
      defaultTeamId?: string;
    }
  | {
      kind: 'msg91';
      displayName: string;
      authkey: string;
      senderId?: string;
      testMobile?: string;
      testTemplateId?: string;
    }
  | {
      kind: 'digitaladd';
      displayName: string;
      apiKey: string;
      clientId: string;
      senderId: string;
      entityId: string;
    }
  | { kind: 'brevo'; displayName: string; apiKey: string }
  | {
      kind: 'meta-ads';
      displayName: string;
      adAccountId: string;
      accessToken: string;
      appSecret: string;
      reuseWhatsappToken: boolean;
    }
  | { kind: 'website'; displayName: string; widget: WebsiteWidgetConfig }
  | {
      kind: 'portal-inbox';
      providerKey: PortalInboxProviderKey;
      displayName: string;
      mailbox: PortalInboxMailboxInput;
      draft: PortalInboxDraft;
    }
  | {
      kind: 'ai';
      providerKey: AiIntegrationProviderKey;
      displayName: string;
      textModel?: string;
      imageModel?: string;
      transcriptionModel?: string;
      analysisModel?: string;
      apiKey: string;
    }
  | {
      kind: 'telecmi';
      displayName: string;
      appId: number;
      appSecret?: string;
      defaultUserId: string;
      callerId?: string;
      inboundRoute: 'PARALLEL_USERS' | 'IVR' | 'TEAM';
      outboundCallMode: 'WEBRTC' | 'FOLLOW_ME';
      parallelAgents: Array<{ user_id: string; phone: string }>;
      ivrName?: string;
      teamName?: string;
      knownCallerRouting: boolean;
      inboundGreetingFile?: string;
      aiStreamEnabled: boolean;
      aiStreamWsUrl?: string;
    };

function ProviderConnectionDialog({
  organizationId,
  role,
  canUseAllBranches,
  existing,
  start,
  onClose,
  onConnected,
}: {
  organizationId: string;
  role: string;
  canUseAllBranches: boolean;
  existing: IntegrationRecord | null;
  /** A new connection: the card and branches it was started from. */
  start?: ConnectStart;
  onClose: () => void;
  onConnected: () => void;
}) {
  const queryClient = useQueryClient();
  const options = useQuery({
    queryKey: ['integration-options', organizationId],
    queryFn: fetchIntegrationOptions,
  });
  const providerKey = (existing?.provider_key ??
    start?.providerKey ??
    'meta') as AdminIntegrationProviderKey;
  // Meta Ads: reuse the WhatsApp Business connection's system user token (new connections only).
  const [reuseWhatsappToken, setReuseWhatsappToken] = useState(!existing);
  const [displayName, setDisplayName] = useState(
    existing?.display_name ??
      [providerLabel(providerKey), start?.branchName].filter(Boolean).join(' - ').slice(0, 120),
  );
  const [scopeMode, setScopeMode] = useState<IntegrationScopeMode>(
    existing?.scope_mode ?? start?.scopeMode ?? (canUseAllBranches ? 'ALL_BRANCHES' : 'ONE_BRANCH'),
  );
  const [selectedBranchIds, setSelectedBranchIds] = useState(
    existing?.mapped_branch_ids ?? start?.branchIds ?? [],
  );
  const [defaultInboundBranchId, setDefaultInboundBranchId] = useState(
    existing?.default_inbound_branch_id ?? '',
  );
  const [defaultTeamId, setDefaultTeamId] = useState(existing?.default_team_id ?? 'none');
  const [metaConnectionMode, setMetaConnectionMode] = useState<'MANUAL_API' | 'OAUTH'>(
    existing?.provider_key === 'meta' &&
      existing.connection_config.connection_type !== 'META_DIRECT'
      ? 'OAUTH'
      : 'MANUAL_API',
  );
  const [inboundRoute, setInboundRoute] = useState<'PARALLEL_USERS' | 'IVR' | 'TEAM'>(
    existing?.connection_config.inbound_route ?? 'PARALLEL_USERS',
  );
  const [outboundCallMode, setOutboundCallMode] = useState<'WEBRTC' | 'FOLLOW_ME'>(
    existing?.connection_config.outbound_call_mode ?? 'WEBRTC',
  );
  const [telecmiSetup, setTelecmiSetup] = useState<{
    webhook_url: string;
    call_flow_url: string;
  } | null>(null);
  const [portalSetup, setPortalSetup] = useState<{
    provider_name: string;
    webhook_url: string;
    account_label: string;
    instructions: string;
    ready?: boolean;
  } | null>(null);
  const [websiteWidget, setWebsiteWidget] = useState<WebsiteWidgetConfig>(
    () => existing?.connection_config.widget ?? defaultWebsiteWidgetConfig(),
  );
  const [websiteFormError, setWebsiteFormError] = useState<string | null>(null);
  const [websiteSetup, setWebsiteSetup] = useState<{
    connection_id: string;
    public_key: string;
    widget: WebsiteWidgetConfig;
  } | null>(null);
  const [whatsappSetup, setWhatsappSetup] = useState<{
    webhook_url: string;
    webhook_mode: WhatsAppWebhookMode;
    webhook_subscription?: 'SUBSCRIBED' | 'PENDING';
  } | null>(null);
  // App ID and secret are controlled because provisioning a TeleCMI agent needs
  // their current values before the connection form is submitted.
  const [telecmiAppId, setTelecmiAppId] = useState(
    existing?.provider_key === 'telecmi' ? (existing.external_account_id ?? '') : '',
  );
  const [telecmiAppSecret, setTelecmiAppSecret] = useState('');
  const [telecmiDefaultUserId, setTelecmiDefaultUserId] = useState(
    existing?.connection_config.default_user_id ?? '',
  );
  // The secret itself never leaves the server; this only records that one is
  // already held, so the field can be optional on a re-save.
  const existingSecretStored = Boolean(existing);
  const storedSecretPlaceholder = existingSecretStored
    ? `${'•'.repeat(12)} (stored securely)`
    : undefined;
  const [telecmiAgents, setTelecmiAgents] = useState<TelecmiAgentRow[]>(() =>
    (existing?.connection_config.parallel_agents ?? []).map((agent) => newTelecmiAgentRow(agent)),
  );
  const [aiStreamEnabled, setAiStreamEnabled] = useState(
    existing?.connection_config.ai_stream_enabled ?? false,
  );
  const [knownCallerRouting, setKnownCallerRouting] = useState(
    existing?.connection_config.known_caller_routing ?? true,
  );
  const [aiStreamWsUrl, setAiStreamWsUrl] = useState(
    existing?.connection_config.ai_stream_ws_url ?? '',
  );
  const isPortalProvider = (portalInboxProviderKeys as readonly string[]).includes(providerKey);
  // Legacy portal webhook connect — hidden, kept for re-enable. With the flag
  // off every portal connection (new, or an existing webhook one being
  // edited) uses the email inbox form.
  const [portalMethod, setPortalMethod] = useState<'EMAIL_INBOX' | 'WEBHOOK'>(
    PORTAL_WEBHOOK_CONNECT_ENABLED && existing && !isEmailInboxConnection(existing)
      ? 'WEBHOOK'
      : 'EMAIL_INBOX',
  );
  const usePortalInbox = isPortalProvider && portalMethod === 'EMAIL_INBOX';
  const [portalDraft, setPortalDraft] = useState<PortalInboxDraft>(() =>
    initialPortalInboxDraft(
      isPortalProvider ? (providerKey as PortalInboxProviderKey) : 'justdial',
      existing,
    ),
  );
  const [portalFormError, setPortalFormError] = useState<string | null>(null);
  const existingModels = existing?.connection_config?.models;
  const effectiveBranchIds =
    scopeMode === 'ALL_BRANCHES'
      ? []
      : selectedBranchIds.length > 0
        ? selectedBranchIds
        : options.data?.branches[0]
          ? [options.data.branches[0].id]
          : [];
  const inboundBranches =
    options.data?.branches.filter(
      (branch) => scopeMode === 'ALL_BRANCHES' || effectiveBranchIds.includes(branch.id),
    ) ?? [];
  const selectedInboundBranch =
    inboundBranches.find((branch) => branch.id === defaultInboundBranchId)?.id ??
    inboundBranches[0]?.id ??
    '';
  const mutation = useMutation({
    meta: { errorToastDescription: true },
    mutationFn: async (request: ConnectRequest) => {
      if (request.kind === 'oauth') {
        const result = await startOAuthConnection({
          organizationId,
          connectionId: existing?.id,
          providerKey: request.providerKey,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          redirectPath: `/${role}/integrations`,
        });
        if (!isTrustedProviderAuthorizationUrl(result.authorization_url))
          throw new Error('UNTRUSTED_PROVIDER_AUTHORIZATION_URL');
        return { authorizationUrl: result.authorization_url };
      }
      if (request.kind === 'meta-direct') {
        const result = await connectMetaDirect({
          organizationId,
          connectionId: existing?.id,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          defaultBranchId: request.defaultBranchId,
          defaultTeamId: request.defaultTeamId,
          appId: request.appId,
          appSecret: request.appSecret,
          graphApiVersion: request.graphApiVersion,
          pageId: request.pageId,
          pageAccessToken: request.pageAccessToken,
          webhookVerifyToken: request.webhookVerifyToken,
        });
        return {
          authorizationUrl: null,
          telecmiSetup: null,
          portalSetup: {
            provider_name: 'Meta Lead Ads',
            account_label: result.account_label,
            webhook_url: result.webhook_url,
            instructions: [
              result.subscription_status === 'SUBSCRIBED'
                ? `Use this callback URL and the verify token you entered in Meta Webhooks. The Page is subscribed to ${result.messenger ? 'leadgen, messages, deliveries and reads' : 'leadgen'}.`
                : 'First add this callback URL and the verify token you entered under Meta Webhooks. Then replace this credential once more so the CRM can finish subscribing the Page.',
              result.messenger
                ? 'Messenger is on: customer messages to the Page reach the Inbox.'
                : 'Messenger is off: add pages_messaging to the token to receive and answer Page messages in the Inbox.',
              result.instagram_account_id
                ? 'Instagram Direct is on. In your Meta app, under Webhooks → Instagram, add this same callback URL and verify token and subscribe to "messages".'
                : 'Instagram Direct is off: link an Instagram professional account to the Page and add instagram_basic and instagram_manage_messages to the token.',
            ].join(' '),
            ready: result.subscription_status === 'SUBSCRIBED',
          },
        };
      }
      if (request.kind === 'ai') {
        await connectAiProvider({
          organizationId,
          connectionId: existing?.id,
          providerKey: request.providerKey,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          textModel: request.textModel,
          imageModel: request.imageModel,
          transcriptionModel: request.transcriptionModel,
          analysisModel: request.analysisModel,
          apiKey: request.apiKey,
        });
        return { authorizationUrl: null };
      }
      if (request.kind === 'msg91') {
        await connectMsg91({
          organizationId,
          connectionId: existing?.id,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          authkey: request.authkey,
          senderId: request.senderId,
          testMobile: request.testMobile,
          testTemplateId: request.testTemplateId,
        });
        return { authorizationUrl: null };
      }
      if (request.kind === 'digitaladd') {
        await connectDigitalAdd({
          organizationId,
          connectionId: existing?.id,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          apiKey: request.apiKey,
          clientId: request.clientId,
          senderId: request.senderId,
          entityId: request.entityId,
        });
        return { authorizationUrl: null };
      }
      if (request.kind === 'website') {
        const result = await connectWebsite({
          organizationId,
          // After a first save the dialog stays open on the setup panel; any
          // later submit must update that connection, never create another.
          connectionId: existing?.id ?? websiteSetup?.connection_id,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          defaultTeamId: defaultTeamId === 'none' ? undefined : defaultTeamId,
          widget: request.widget,
        });
        return {
          authorizationUrl: null,
          websiteSetup: {
            connection_id: result.connection_id,
            public_key: result.public_key,
            widget: request.widget,
          },
        };
      }
      if (request.kind === 'meta-ads') {
        await connectMetaAds({
          organizationId,
          connectionId: existing?.id,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          adAccountId: request.adAccountId,
          accessToken: request.accessToken,
          appSecret: request.appSecret,
          reuseWhatsappToken: request.reuseWhatsappToken,
        });
        return { authorizationUrl: null };
      }
      if (request.kind === 'brevo') {
        await connectBrevo({
          organizationId,
          connectionId: existing?.id,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          apiKey: request.apiKey,
        });
        return { authorizationUrl: null };
      }
      if (request.kind === 'telecmi') {
        if (role !== 'client-admin') throw new Error('TELECMI_CLIENT_ADMIN_REQUIRED');
        const result = await connectTelecmi({
          organizationId,
          connectionId: existing?.id,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          appId: request.appId,
          appSecret: request.appSecret,
          defaultUserId: request.defaultUserId,
          callerId: request.callerId,
          inboundRoute: request.inboundRoute,
          outboundCallMode: request.outboundCallMode,
          parallelAgents: request.parallelAgents,
          ivrName: request.ivrName,
          teamName: request.teamName,
          knownCallerRouting: request.knownCallerRouting,
          inboundGreetingFile: request.inboundGreetingFile,
          aiStreamEnabled: request.aiStreamEnabled,
          aiStreamWsUrl: request.aiStreamWsUrl,
        });
        return { authorizationUrl: null, telecmiSetup: result };
      }
      if (request.kind === 'portal-inbox') {
        await connectPortalInbox({
          organizationId,
          connectionId: existing?.id,
          providerKey: request.providerKey,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          defaultTeamId: defaultTeamId === 'none' ? undefined : defaultTeamId,
          mailbox: request.mailbox,
          senderDomains: request.draft.senderDomains,
          pollIntervalMinutes: request.draft.pollInterval,
          parseRules: portalRulesFromDraft(request.draft),
        });
        void queryClient.invalidateQueries({ queryKey: ['portal-inbox-mailboxes'] });
        return { authorizationUrl: null };
      }
      // Legacy portal webhook connect — hidden, kept for re-enable
      // (PORTAL_WEBHOOK_CONNECT_ENABLED). Reached only through the WEBHOOK method.
      if (request.kind === 'indiamart') {
        const result = await connectIndiaMart({
          organizationId,
          connectionId: existing?.id,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          defaultTeamId: request.defaultTeamId,
          mobile: request.mobile,
          crmKey: request.crmKey,
        });
        return {
          authorizationUrl: null,
          telecmiSetup: null,
          portalSetup: {
            provider_name: 'IndiaMART',
            account_label: result.account_label,
            webhook_url: result.webhook_url,
            instructions:
              'Paste this URL in your IndiaMART Lead Manager Push API settings to receive instant push alerts.',
          },
        };
      }
      if (request.kind === 'carwale') {
        const result = await connectCarWale({
          organizationId,
          connectionId: existing?.id,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          defaultTeamId: request.defaultTeamId,
          dealerId: request.dealerId,
          apiKey: request.apiKey,
        });
        return {
          authorizationUrl: null,
          telecmiSetup: null,
          portalSetup: {
            provider_name: 'CarWale',
            account_label: result.account_label,
            webhook_url: result.webhook_url,
            instructions:
              'Paste this URL in your CarWale DealerPlus Lead Push Webhook settings to receive instant push alerts.',
          },
        };
      }
      if (request.kind === 'cardekho') {
        const result = await connectCarDekho({
          organizationId,
          connectionId: existing?.id,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          defaultTeamId: request.defaultTeamId,
          dealerId: request.dealerId,
          apiKey: request.apiKey,
        });
        return {
          authorizationUrl: null,
          telecmiSetup: null,
          portalSetup: {
            provider_name: 'CarDekho',
            account_label: result.account_label,
            webhook_url: result.webhook_url,
            instructions:
              'Paste this URL in your CarDekho Dealer Central Lead Push settings to receive instant push alerts.',
          },
        };
      }
      if (request.kind === 'justdial') {
        const result = await connectJustdial({
          organizationId,
          connectionId: existing?.id,
          displayName: request.displayName,
          scopeMode,
          branchIds: effectiveBranchIds,
          defaultTeamId: request.defaultTeamId,
          vendorMobile: request.vendorMobile,
          apiKey: request.apiKey,
        });
        return {
          authorizationUrl: null,
          telecmiSetup: null,
          portalSetup: {
            provider_name: 'Justdial',
            account_label: result.account_label,
            webhook_url: result.webhook_url,
            instructions:
              'Paste this URL in your Justdial Vendor Lead Capture Webhook settings to receive instant push alerts.',
          },
        };
      }
      const whatsapp = await connectWhatsApp({
        organizationId,
        connectionId: existing?.id,
        displayName: request.displayName,
        scopeMode,
        branchIds: effectiveBranchIds,
        defaultInboundBranchId: selectedInboundBranch,
        defaultTeamId: defaultTeamId === 'none' ? undefined : defaultTeamId,
        phoneNumberId: request.phoneNumberId,
        whatsappBusinessAccountId: request.whatsappBusinessAccountId,
        accessToken: request.accessToken,
        appSecret: request.appSecret,
        webhookVerifyToken: request.webhookVerifyToken,
      });
      return {
        authorizationUrl: null,
        telecmiSetup: null,
        portalSetup: null,
        whatsappSetup: whatsapp,
      };
    },
    onSuccess: ({
      authorizationUrl,
      telecmiSetup: setup,
      portalSetup: pSetup,
      whatsappSetup: wSetup,
      websiteSetup: siteSetup,
    }: {
      authorizationUrl: string | null;
      websiteSetup?: { connection_id: string; public_key: string; widget: WebsiteWidgetConfig };
      whatsappSetup?: {
        webhook_url: string;
        webhook_mode: WhatsAppWebhookMode;
        webhook_subscription?: 'SUBSCRIBED' | 'PENDING';
      } | null;
      telecmiSetup?: { webhook_url: string; call_flow_url: string } | null;
      portalSetup?: {
        provider_name: string;
        account_label: string;
        webhook_url: string;
        instructions: string;
        ready?: boolean;
      } | null;
    }) => {
      if (authorizationUrl) {
        window.location.assign(authorizationUrl);
        return;
      }
      onConnected();
      if (setup) {
        setTelecmiSetup(setup);
        return;
      }
      if (pSetup) {
        setPortalSetup(pSetup);
        return;
      }
      if (wSetup) {
        setWhatsappSetup(wSetup);
        return;
      }
      if (siteSetup) {
        setWebsiteSetup(siteSetup);
        return;
      }
      onClose();
    },
  });
  const teams =
    options.data?.teams.filter((team) => team.branch_id === selectedInboundBranch) ?? [];
  const validScope =
    scopeMode === 'ALL_BRANCHES' ||
    (scopeMode === 'ONE_BRANCH' && effectiveBranchIds.length === 1) ||
    (scopeMode === 'SELECTED_BRANCHES' && effectiveBranchIds.length > 0);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>
            {existing
              ? usePortalInbox
                ? `Edit ${providerLabel(existing.provider_key)} inbox settings`
                : existing.provider_key === 'website'
                  ? 'Edit website chat & Lead API'
                  : `Replace ${providerLabel(existing.provider_key)} credential`
              : `Connect ${providerLabel(providerKey)}`}
          </DialogTitle>
          <DialogDescription>
            Keys go straight to the CRM server, are stored encrypted, and are never shown again, not
            even to you.
          </DialogDescription>
        </DialogHeader>
        {options.isError ? (
          <Alert>
            <AlertTitle>Connection options unavailable</AlertTitle>
            <AlertDescription>Check your integration permission and branch scope.</AlertDescription>
          </Alert>
        ) : (
          <form
            className="mt-4 grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              const displayName = String(form.get('displayName') ?? '').trim();
              if (providerKey === 'meta' && metaConnectionMode === 'MANUAL_API') {
                mutation.mutate({
                  kind: 'meta-direct',
                  displayName,
                  appId: String(form.get('metaAppId') ?? '').trim(),
                  appSecret: String(form.get('metaAppSecret') ?? '').trim(),
                  graphApiVersion: String(form.get('metaGraphApiVersion') ?? '').trim(),
                  pageId: String(form.get('metaPageId') ?? '').trim(),
                  pageAccessToken: String(form.get('metaPageAccessToken') ?? '').trim(),
                  webhookVerifyToken: String(form.get('metaWebhookVerifyToken') ?? '').trim(),
                  defaultBranchId: selectedInboundBranch,
                  defaultTeamId,
                });
                return;
              }
              if (providerKey === 'whatsapp_cloud') {
                mutation.mutate({
                  kind: 'whatsapp',
                  displayName,
                  phoneNumberId: String(form.get('phoneNumberId') ?? '').trim(),
                  whatsappBusinessAccountId: String(
                    form.get('whatsappBusinessAccountId') ?? '',
                  ).trim(),
                  accessToken: String(form.get('accessToken') ?? '').trim(),
                  appSecret: String(form.get('whatsappAppSecret') ?? '').trim(),
                  webhookVerifyToken: String(form.get('whatsappWebhookVerifyToken') ?? '').trim(),
                });
                return;
              }
              if (providerKey === 'telecmi') {
                const parallelAgents = telecmiAgents
                  .map((agent) => ({
                    user_id: agent.user_id.trim(),
                    phone: agent.phone.trim(),
                  }))
                  .filter((agent) => agent.user_id && agent.phone);
                mutation.mutate({
                  kind: 'telecmi',
                  displayName,
                  appId: Number(telecmiAppId),
                  appSecret: telecmiAppSecret.trim() || undefined,
                  defaultUserId: String(form.get('defaultUserId') ?? '').trim(),
                  callerId: String(form.get('callerId') ?? '').trim() || undefined,
                  inboundRoute,
                  outboundCallMode,
                  parallelAgents,
                  ivrName: String(form.get('ivrName') ?? '').trim() || undefined,
                  teamName: String(form.get('teamName') ?? '').trim() || undefined,
                  knownCallerRouting,
                  inboundGreetingFile:
                    String(form.get('inboundGreetingFile') ?? '').trim() || undefined,
                  aiStreamEnabled,
                  aiStreamWsUrl: aiStreamEnabled ? aiStreamWsUrl.trim() : undefined,
                });
                return;
              }
              if (providerKey === 'msg91') {
                mutation.mutate({
                  kind: 'msg91',
                  displayName,
                  authkey: String(form.get('msg91Authkey') ?? '').trim(),
                  senderId: String(form.get('msg91SenderId') ?? '').trim() || undefined,
                  testMobile: String(form.get('msg91TestMobile') ?? '').trim() || undefined,
                  testTemplateId: String(form.get('msg91TestTemplateId') ?? '').trim() || undefined,
                });
                return;
              }
              if (providerKey === 'digitaladd') {
                mutation.mutate({
                  kind: 'digitaladd',
                  displayName,
                  apiKey: String(form.get('digitaladdApiKey') ?? '').trim(),
                  clientId: String(form.get('digitaladdClientId') ?? '').trim(),
                  senderId: String(form.get('digitaladdSenderId') ?? '')
                    .trim()
                    .toUpperCase(),
                  entityId: String(form.get('digitaladdEntityId') ?? '').trim(),
                });
                return;
              }
              if (providerKey === 'website') {
                const parsed = parseWebsiteWidgetConfig(websiteWidget);
                setWebsiteFormError(parsed.ok ? null : parsed.error);
                if (!parsed.ok) return;
                mutation.mutate({ kind: 'website', displayName, widget: parsed.value });
                return;
              }
              if (providerKey === 'meta_ads') {
                mutation.mutate({
                  kind: 'meta-ads',
                  displayName,
                  adAccountId: String(form.get('metaAdAccountId') ?? '').trim(),
                  accessToken: reuseWhatsappToken
                    ? ''
                    : String(form.get('metaAdsAccessToken') ?? '').trim(),
                  appSecret: reuseWhatsappToken
                    ? ''
                    : String(form.get('metaAdsAppSecret') ?? '').trim(),
                  reuseWhatsappToken,
                });
                return;
              }
              if (providerKey === 'brevo') {
                mutation.mutate({
                  kind: 'brevo',
                  displayName,
                  apiKey: String(form.get('brevoApiKey') ?? '').trim(),
                });
                return;
              }
              if (usePortalInbox) {
                const mailbox = portalMailboxFromDraft(
                  portalDraft,
                  portalHasStoredPassword(existing, portalDraft),
                );
                const problem =
                  typeof mailbox === 'string' ? mailbox : portalDraftProblem(portalDraft);
                setPortalFormError(problem);
                if (problem || typeof mailbox === 'string') return;
                mutation.mutate({
                  kind: 'portal-inbox',
                  providerKey: providerKey as PortalInboxProviderKey,
                  displayName,
                  mailbox,
                  draft: portalDraft,
                });
                return;
              }
              if (providerKey === 'indiamart') {
                mutation.mutate({
                  kind: 'indiamart',
                  displayName,
                  mobile: String(form.get('indiamartMobile') ?? '').trim(),
                  crmKey: String(form.get('indiamartCrmKey') ?? '').trim(),
                  defaultTeamId: defaultTeamId === 'none' ? undefined : defaultTeamId,
                });
                return;
              }
              if (providerKey === 'carwale') {
                mutation.mutate({
                  kind: 'carwale',
                  displayName,
                  dealerId: String(form.get('carwaleDealerId') ?? '').trim(),
                  apiKey: String(form.get('carwaleApiKey') ?? '').trim(),
                  defaultTeamId: defaultTeamId === 'none' ? undefined : defaultTeamId,
                });
                return;
              }
              if (providerKey === 'cardekho') {
                mutation.mutate({
                  kind: 'cardekho',
                  displayName,
                  dealerId: String(form.get('cardekhoDealerId') ?? '').trim(),
                  apiKey: String(form.get('cardekhoApiKey') ?? '').trim(),
                  defaultTeamId: defaultTeamId === 'none' ? undefined : defaultTeamId,
                });
                return;
              }
              if (providerKey === 'justdial') {
                mutation.mutate({
                  kind: 'justdial',
                  displayName,
                  vendorMobile: String(form.get('justdialMobile') ?? '').trim(),
                  apiKey: String(form.get('justdialApiKey') ?? '').trim(),
                  defaultTeamId: defaultTeamId === 'none' ? undefined : defaultTeamId,
                });
                return;
              }
              if (isAiIntegrationProvider(providerKey)) {
                mutation.mutate({
                  kind: 'ai',
                  providerKey,
                  displayName,
                  textModel: String(form.get('textModel') ?? '').trim() || undefined,
                  imageModel: String(form.get('imageModel') ?? '').trim() || undefined,
                  transcriptionModel:
                    String(form.get('transcriptionModel') ?? '').trim() || undefined,
                  analysisModel: String(form.get('analysisModel') ?? '').trim() || undefined,
                  apiKey: String(form.get('apiKey') ?? '').trim(),
                });
                return;
              }
              mutation.mutate({ kind: 'oauth', providerKey, displayName });
            }}
          >
            <label className="grid gap-1.5 text-sm font-medium">
              Connection name
              <Input
                name="displayName"
                required
                minLength={2}
                maxLength={120}
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                placeholder="Marketing account"
              />
            </label>
            {options.data && (
              <BranchScopeFields
                options={options.data}
                scopeMode={scopeMode}
                selectedBranchIds={effectiveBranchIds}
                canUseAllBranches={canUseAllBranches}
                onScopeModeChange={setScopeMode}
                onSelectedBranchIdsChange={setSelectedBranchIds}
              />
            )}
            {isPortalProvider && PORTAL_WEBHOOK_CONNECT_ENABLED && (
              <label className="grid gap-1.5 text-sm font-medium">
                Connection method
                <Select
                  value={portalMethod}
                  onValueChange={(value) => setPortalMethod(value as typeof portalMethod)}
                >
                  <SelectTrigger className="[&>span]:truncate">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="EMAIL_INBOX">Read lead emails from an inbox</SelectItem>
                    <SelectItem value="WEBHOOK">Portal webhook with API key</SelectItem>
                  </SelectContent>
                </Select>
              </label>
            )}
            {usePortalInbox && options.data && (
              <PortalInboxFields
                providerKey={providerKey as PortalInboxProviderKey}
                existing={existing}
                draft={portalDraft}
                onChange={(draft) => {
                  setPortalDraft(draft);
                  setPortalFormError(null);
                }}
                teams={options.data.teams.filter(
                  (team) =>
                    scopeMode === 'ALL_BRANCHES' || effectiveBranchIds.includes(team.branch_id),
                )}
                defaultTeamId={defaultTeamId}
                onDefaultTeamIdChange={setDefaultTeamId}
                routingBranchName={
                  options.data.branches.find(
                    (branch) =>
                      branch.id ===
                      (options.data?.teams.find((team) => team.id === defaultTeamId)?.branch_id ??
                        (scopeMode === 'ONE_BRANCH' ? effectiveBranchIds[0] : undefined)),
                  )?.name ?? null
                }
              />
            )}
            {usePortalInbox && portalFormError && (
              <Alert variant="destructive">
                <AlertDescription>{portalFormError}</AlertDescription>
              </Alert>
            )}
            {providerKey === 'website' && options.data && !websiteSetup && (
              <WebsiteWidgetFields
                value={websiteWidget}
                onChange={(next) => {
                  setWebsiteWidget(next);
                  setWebsiteFormError(null);
                }}
                teams={options.data.teams.filter(
                  (team) =>
                    scopeMode === 'ALL_BRANCHES' || effectiveBranchIds.includes(team.branch_id),
                )}
                defaultTeamId={defaultTeamId}
                onDefaultTeamIdChange={setDefaultTeamId}
              />
            )}
            {providerKey === 'website' && websiteFormError && (
              <Alert variant="destructive">
                <AlertDescription>{websiteFormError}</AlertDescription>
              </Alert>
            )}
            {websiteSetup && (
              <div className="grid gap-3">
                <Alert>
                  <CheckCircle2 className="size-5 text-emerald-600" />
                  <AlertTitle>Website connection saved</AlertTitle>
                  <AlertDescription>
                    Add the embed code to the website and create an API key if your backend will
                    send leads. Both stay available from this connection&apos;s details.
                  </AlertDescription>
                </Alert>
                <WebsiteConnectionPanel
                  organizationId={organizationId}
                  connectionId={websiteSetup.connection_id}
                  publicKey={websiteSetup.public_key}
                  widget={websiteSetup.widget}
                  canManage
                />
              </div>
            )}
            {providerKey === 'meta' && options.data && (
              <div className="grid gap-4 rounded-lg border border-primary/20 bg-primary/5 p-4 sm:grid-cols-2">
                <div className="space-y-2 sm:col-span-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-primary">
                    <Cable className="size-4" />
                    <span>Meta Lead Ads connection</span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Manual API mode is intended for a Meta app in Development mode. The Edge
                    Function verifies the Page credential, encrypts all secrets, subscribes the Page
                    to leadgen, and routes incoming leads to the selected Telecaller team.
                  </p>
                </div>

                <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                  Connection method
                  <Select
                    value={metaConnectionMode}
                    disabled={Boolean(existing && existing.provider_key !== 'meta')}
                    onValueChange={(value) =>
                      setMetaConnectionMode(value as 'MANUAL_API' | 'OAUTH')
                    }
                  >
                    <SelectTrigger className="[&>span]:truncate">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="MANUAL_API">Manual API — development/testing</SelectItem>
                      <SelectItem value="OAUTH">Meta OAuth — standard approval</SelectItem>
                    </SelectContent>
                  </Select>
                </label>

                {metaConnectionMode === 'MANUAL_API' ? (
                  <>
                    <label className="grid gap-1.5 text-sm font-medium">
                      Meta App ID
                      <Input
                        name="metaAppId"
                        required
                        pattern="[0-9]+"
                        minLength={5}
                        maxLength={32}
                        defaultValue={existing?.connection_config.app_id ?? ''}
                        autoComplete="off"
                      />
                    </label>
                    <label className="grid gap-1.5 text-sm font-medium">
                      Graph API version
                      <Input
                        name="metaGraphApiVersion"
                        required
                        pattern="v[0-9]+\.[0-9]+"
                        placeholder="vXX.X"
                        defaultValue={existing?.connection_config.graph_api_version ?? ''}
                        autoComplete="off"
                      />
                    </label>
                    <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                      Meta App Secret
                      <PasswordInput
                        name="metaAppSecret"
                        required={!existingSecretStored}
                        minLength={16}
                        maxLength={512}
                        autoComplete="new-password"
                        placeholder={storedSecretPlaceholder}
                      />
                      <span className="text-xs font-normal text-muted-foreground">
                        {existingSecretStored
                          ? 'Leave blank to keep the encrypted App Secret, or enter a new one to rotate it.'
                          : 'Sent only to the authenticated Edge Function, encrypted, and never returned.'}
                      </span>
                    </label>
                    <label className="grid gap-1.5 text-sm font-medium">
                      Facebook Page ID
                      <Input
                        name="metaPageId"
                        required
                        pattern="[0-9]+"
                        minLength={5}
                        maxLength={32}
                        defaultValue={existing?.external_account_id ?? ''}
                        autoComplete="off"
                      />
                    </label>
                    <label className="grid gap-1.5 text-sm font-medium">
                      Webhook verify token
                      <PasswordInput
                        name="metaWebhookVerifyToken"
                        required={!existingSecretStored}
                        minLength={16}
                        maxLength={256}
                        autoComplete="new-password"
                        placeholder={storedSecretPlaceholder}
                      />
                    </label>
                    <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                      Page or authorized User access token
                      <PasswordInput
                        name="metaPageAccessToken"
                        required={!existingSecretStored}
                        minLength={20}
                        maxLength={4096}
                        autoComplete="new-password"
                        placeholder={storedSecretPlaceholder}
                      />
                      <span className="text-xs font-normal text-muted-foreground">
                        {existingSecretStored
                          ? 'Leave blank to keep the encrypted token. Enter a new token only to rotate it.'
                          : 'For development/testing, an authorized User or System User token is accepted and the Page token is derived server-side. Required permissions: leads_retrieval, pages_manage_ads, pages_manage_metadata, pages_read_engagement and pages_show_list. For Messenger add pages_messaging; for Instagram Direct add instagram_basic and instagram_manage_messages.'}
                      </span>
                    </label>
                    <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                      Lead destination branch
                      <Select
                        value={selectedInboundBranch}
                        onValueChange={(value) => {
                          setDefaultInboundBranchId(value);
                          setDefaultTeamId('none');
                        }}
                      >
                        <SelectTrigger className="[&>span]:truncate">
                          <SelectValue placeholder="Select branch" />
                        </SelectTrigger>
                        <SelectContent>
                          {inboundBranches.map((branch) => (
                            <SelectItem key={branch.id} value={branch.id}>
                              {branch.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </label>
                    <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                      Assign to Telecaller team
                      <Select value={defaultTeamId} onValueChange={setDefaultTeamId}>
                        <SelectTrigger className="[&>span]:truncate">
                          <SelectValue placeholder="Select team" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">Select a team</SelectItem>
                          {teams.map((team) => (
                            <SelectItem key={team.id} value={team.id}>
                              {team.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <span className="text-xs font-normal text-muted-foreground">
                        The team must use Round Robin or Least Assigned and contain active,
                        fresh-lead-eligible Telecallers.
                      </span>
                    </label>
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground sm:col-span-2">
                    OAuth uses the platform Meta app and redirects you to Facebook. Existing manual
                    credentials remain active until Facebook authorization and Page access checks
                    succeed.
                  </p>
                )}
              </div>
            )}
            {providerKey === 'whatsapp_cloud' && options.data && (
              <div className="grid gap-4 rounded-lg border p-4 sm:grid-cols-2">
                <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                  Default inbound branch
                  <Select
                    value={selectedInboundBranch}
                    onValueChange={(value) => {
                      setDefaultInboundBranchId(value);
                      setDefaultTeamId('none');
                    }}
                  >
                    <SelectTrigger className="[&>span]:truncate">
                      <SelectValue placeholder="Select branch" />
                    </SelectTrigger>
                    <SelectContent>
                      {inboundBranches.map((branch) => (
                        <SelectItem key={branch.id} value={branch.id}>
                          {branch.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                  Default team <span className="font-normal text-muted-foreground">(optional)</span>
                  <Select value={defaultTeamId} onValueChange={setDefaultTeamId}>
                    <SelectTrigger className="[&>span]:truncate">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">No default team</SelectItem>
                      {teams.map((team) => (
                        <SelectItem key={team.id} value={team.id}>
                          {team.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  Phone number ID
                  <Input
                    name="phoneNumberId"
                    required
                    minLength={3}
                    maxLength={80}
                    defaultValue={existing?.external_account_id ?? ''}
                    autoComplete="off"
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  WhatsApp Business Account ID
                  <Input
                    name="whatsappBusinessAccountId"
                    defaultValue={
                      existing?.provider_key === 'whatsapp_cloud' &&
                      typeof existing.connection_config?.whatsapp_business_account_id === 'string'
                        ? existing.connection_config.whatsapp_business_account_id
                        : ''
                    }
                    required
                    minLength={3}
                    maxLength={80}
                    autoComplete="off"
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                  Access token
                  <Input
                    name="accessToken"
                    type="password"
                    required={!existingSecretStored}
                    minLength={20}
                    maxLength={4096}
                    autoComplete="new-password"
                    placeholder={storedSecretPlaceholder}
                  />
                  <span className="text-[11px] text-muted-foreground">
                    {existingSecretStored
                      ? 'Stored encrypted. Leave blank to keep it, or enter a new token to rotate it.'
                      : 'Stored encrypted and never returned to the browser.'}
                  </span>
                </label>
                <div className="space-y-1 border-t pt-4 sm:col-span-2">
                  <p className="text-sm font-medium">
                    Your own Meta app{' '}
                    <span className="font-normal text-muted-foreground">(optional)</span>
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    Fill both to receive customer replies through your own Meta app, then create the
                    webhook link below. Paste it in Meta with the same verify token. Leave both
                    blank to use the Go Digital Marketing app.
                  </p>
                </div>
                <label className="grid gap-1.5 text-sm font-medium">
                  Meta app secret
                  <Input
                    name="whatsappAppSecret"
                    type="password"
                    minLength={16}
                    maxLength={256}
                    autoComplete="new-password"
                    placeholder={
                      existing?.connection_config.webhook_mode === 'DEALERSHIP_APP'
                        ? storedSecretPlaceholder
                        : undefined
                    }
                  />
                  <span className="text-[11px] text-muted-foreground">
                    App settings → Basic → App secret. Checks that events really come from Meta.
                  </span>
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  Webhook verify token
                  <Input
                    name="whatsappWebhookVerifyToken"
                    type="password"
                    minLength={16}
                    maxLength={128}
                    pattern="[!-~]+"
                    autoComplete="new-password"
                    placeholder={
                      existing?.connection_config.webhook_mode === 'DEALERSHIP_APP'
                        ? storedSecretPlaceholder
                        : undefined
                    }
                  />
                  <span className="text-[11px] text-muted-foreground">
                    Any value of 16+ characters, no spaces. Type the same value in Meta.
                  </span>
                </label>
                <div className="space-y-3 sm:col-span-2">
                  {whatsappSetup ? (
                    <WhatsAppWebhookSetup
                      webhookUrl={whatsappSetup.webhook_url}
                      mode={whatsappSetup.webhook_mode}
                      subscription={whatsappSetup.webhook_subscription}
                    />
                  ) : (
                    <>
                      <Button
                        type="submit"
                        variant="outline"
                        disabled={
                          mutation.isPending ||
                          options.isPending ||
                          !validScope ||
                          !selectedInboundBranch
                        }
                        onClick={(event) => {
                          const form = event.currentTarget.form;
                          if (!form) return;
                          const hasStoredWebhook =
                            existing?.connection_config.webhook_mode === 'DEALERSHIP_APP';
                          if (hasStoredWebhook) return;
                          for (const name of ['whatsappAppSecret', 'whatsappWebhookVerifyToken']) {
                            const input = form.elements.namedItem(name);
                            if (input instanceof HTMLInputElement && !input.value.trim()) {
                              event.preventDefault();
                              input.setCustomValidity(
                                name === 'whatsappAppSecret'
                                  ? 'Enter your Meta app secret to create a webhook link.'
                                  : 'Enter a webhook verify token to create a webhook link.',
                              );
                              input.reportValidity();
                              input.setCustomValidity('');
                              return;
                            }
                          }
                        }}
                      >
                        <Link2 className="size-4" />
                        {mutation.isPending ? 'Creating webhook link…' : 'Create webhook link'}
                      </Button>
                      <p className="text-[11px] text-muted-foreground">
                        Verifies and saves this connection, then shows its callback URL to copy into
                        Meta.
                      </p>
                    </>
                  )}
                </div>
              </div>
            )}
            {/* Legacy portal webhook connect — hidden, kept for re-enable. */}
            {providerKey === 'indiamart' && !usePortalInbox && options.data && (
              <div className="grid gap-4 rounded-lg border border-primary/20 bg-primary/5 p-4 sm:grid-cols-2">
                <div className="space-y-2 sm:col-span-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-primary">
                    <Cable className="size-4" />
                    <span>Automatic IndiaMART Seller Sync & Telecaller Routing</span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Connect your IndiaMART seller account. All buyer enquiries and RFQs generated on
                    IndiaMART will be captured automatically into the CRM and round-robined directly
                    to active Telecallers without manual entry.
                  </p>
                  <div className="flex items-center justify-between gap-2 rounded-md border bg-background p-3 text-xs">
                    <span className="text-muted-foreground">
                      Need your IndiaMART CRM Key? Log in to your IndiaMART Seller Portal (Lead
                      Manager → CRM Integration).
                    </span>
                    <a
                      href="https://seller.indiamart.com/leadmanager/crmapi/"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 font-medium text-primary hover:underline"
                    >
                      Open IndiaMART Portal <ExternalLink className="size-3" />
                    </a>
                  </div>
                </div>

                <label className="grid gap-1.5 text-sm font-medium">
                  IndiaMART Registered Mobile
                  <Input
                    name="indiamartMobile"
                    required
                    pattern="[0-9]{10,12}"
                    minLength={10}
                    maxLength={15}
                    defaultValue={existing?.external_account_id ?? ''}
                    placeholder="e.g. 9876543210"
                    autoComplete="off"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    Primary mobile number used to log in to IndiaMART seller account.
                  </span>
                </label>

                <label className="grid gap-1.5 text-sm font-medium">
                  IndiaMART CRM Key
                  <Input
                    name="indiamartCrmKey"
                    type="password"
                    required={!existingSecretStored}
                    minLength={6}
                    maxLength={256}
                    placeholder={storedSecretPlaceholder ?? 'Paste GLUSR_MOBILE_KEY'}
                    autoComplete="new-password"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    {existingSecretStored
                      ? 'Stored encrypted. Leave blank to keep it, or enter a new key to rotate it.'
                      : 'From IndiaMART Seller CRM API settings.'}
                  </span>
                </label>

                <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                  Assign to Telecaller Team
                  <Select value={defaultTeamId} onValueChange={setDefaultTeamId}>
                    <SelectTrigger className="[&>span]:truncate">
                      <SelectValue placeholder="Auto-round robin across all active telecallers" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">
                        Auto-round robin across all active telecallers
                      </SelectItem>
                      {options.data.teams.map((team) => (
                        <SelectItem key={team.id} value={team.id}>
                          {team.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <span className="text-[11px] text-muted-foreground">
                    Incoming IndiaMART leads are automatically round-robined among active
                    telecallers in this team.
                  </span>
                </label>
              </div>
            )}
            {providerKey === 'meta_ads' && (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  Reads campaign spend, impressions, clicks, leads and the ad account&apos;s funds
                  every 3 hours. Read-only: the CRM never changes your ads. Digital Marketing sees
                  it in Campaigns; GM, Sales Manager and Business Owner see it read-only.
                </p>
                <label className="grid gap-1.5 text-sm font-medium">
                  Ad account ID
                  <Input
                    name="metaAdAccountId"
                    required
                    inputMode="numeric"
                    maxLength={40}
                    defaultValue={
                      typeof existing?.connection_config.ad_account_id === 'string'
                        ? existing.connection_config.ad_account_id
                        : ''
                    }
                    placeholder="act_1234567890 or 1234567890"
                  />
                  <span className="text-xs font-normal text-muted-foreground">
                    Meta Business Suite → Settings → Ad accounts → the account&apos;s ID.
                  </span>
                </label>
                <div className="flex items-start justify-between gap-4 rounded-lg border p-3">
                  <span className="grid gap-0.5 text-sm font-medium">
                    Use the token saved in the WhatsApp Business connection
                    <span className="text-xs font-normal text-muted-foreground">
                      The same system user token, if it has ads_read and the system user has View
                      performance on this ad account. Nothing to paste; it stays on the server.
                    </span>
                  </span>
                  <Switch
                    checked={reuseWhatsappToken}
                    onCheckedChange={setReuseWhatsappToken}
                    aria-label="Use the token saved in the WhatsApp Business connection"
                  />
                </div>
                {reuseWhatsappToken ? null : (
                  <>
                    <label className="grid gap-1.5 text-sm font-medium">
                      System user access token
                      <Input
                        name="metaAdsAccessToken"
                        type="password"
                        required={!existingSecretStored}
                        autoComplete="new-password"
                        maxLength={4000}
                        placeholder={storedSecretPlaceholder ?? 'Paste a token with ads_read'}
                      />
                      <span className="text-xs font-normal text-muted-foreground">
                        {existingSecretStored
                          ? 'Leave blank to keep the stored token.'
                          : 'Business settings → System users → Generate token, with ads_read. Give that system user access to this ad account first.'}
                      </span>
                    </label>
                    <label className="grid gap-1.5 text-sm font-medium">
                      Meta app secret{' '}
                      <span className="font-normal text-muted-foreground">(optional)</span>
                      <Input
                        name="metaAdsAppSecret"
                        type="password"
                        autoComplete="new-password"
                        maxLength={200}
                        placeholder={
                          storedSecretPlaceholder ?? 'Adds appsecret_proof to every request'
                        }
                      />
                    </label>
                  </>
                )}
              </div>
            )}
            {providerKey === 'brevo' && (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  Connect Brevo for email campaigns in the selected branches. The account check does
                  not send an email. Templates and verified senders are managed in Brevo.
                </p>
                <label className="grid gap-1.5 text-sm font-medium">
                  Brevo API key
                  <Input
                    name="brevoApiKey"
                    type="password"
                    required={!existingSecretStored}
                    autoComplete="new-password"
                    maxLength={300}
                    placeholder={storedSecretPlaceholder ?? 'Paste the Brevo API key'}
                  />
                  <span className="text-xs font-normal text-muted-foreground">
                    {existingSecretStored
                      ? 'Leave blank to keep the stored key.'
                      : 'Brevo → SMTP & API → API keys. Authorize the server IP in Brevo Security settings.'}
                  </span>
                </label>
              </div>
            )}
            {providerKey === 'msg91' && (
              <div className="grid gap-4 rounded-lg border p-4 sm:grid-cols-2">
                <p className="text-xs text-muted-foreground sm:col-span-2">
                  Template SMS for drip campaigns and customer updates. Every SMS uses a
                  DLT-approved MSG91 template; marketing records each template&rsquo;s MSG91 id in
                  Drip Campaigns.
                </p>
                <label className="grid gap-1.5 text-sm font-medium">
                  MSG91 authkey
                  <Input
                    name="msg91Authkey"
                    type="password"
                    required={!existingSecretStored}
                    minLength={10}
                    maxLength={200}
                    placeholder={storedSecretPlaceholder ?? 'Paste the MSG91 authkey'}
                    autoComplete="new-password"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    {existingSecretStored
                      ? 'Stored encrypted. Leave blank to keep it, or enter a new key to rotate it.'
                      : 'MSG91 panel → API → Authkey. Allow this server in its IP whitelist.'}
                  </span>
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  Sender ID (optional)
                  <Input
                    name="msg91SenderId"
                    maxLength={6}
                    pattern="[A-Za-z]{6}"
                    defaultValue={existing?.connection_config.sender_id ?? ''}
                    placeholder="e.g. GODIGI"
                    autoComplete="off"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    Leave blank to use the sender set on each MSG91 template.
                  </span>
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  Test mobile (optional)
                  <Input name="msg91TestMobile" maxLength={20} placeholder="98765 43210" />
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  Test template id (optional)
                  <Input
                    name="msg91TestTemplateId"
                    maxLength={64}
                    placeholder="Approved MSG91 template id"
                    autoComplete="off"
                  />
                </label>
                <p className="text-[11px] text-muted-foreground sm:col-span-2">
                  With a test mobile and template id, one real SMS is sent before saving, which
                  proves the key works. Nothing is saved if it fails.
                </p>
              </div>
            )}
            {providerKey === 'digitaladd' && (
              <div className="grid gap-4 rounded-lg border p-4 sm:grid-cols-2">
                <p className="text-xs text-muted-foreground sm:col-span-2">
                  Template SMS for drip campaigns and customer updates. Each CRM SMS template
                  records its DLT template id; the message text is taken from the template
                  registered in the DigitalAdd panel, so it always matches DLT.
                </p>
                <Alert className="sm:col-span-2">
                  <AlertTitle>Lock the API key to this server</AlertTitle>
                  <AlertDescription>
                    The DigitalAdd panel only accepts plain HTTP, so the key is not encrypted on the
                    way to the provider. In the panel, allow only this server&rsquo;s IP address for
                    the API. A copied key then cannot be used anywhere else.
                  </AlertDescription>
                </Alert>
                <label className="grid gap-1.5 text-sm font-medium">
                  API key
                  <Input
                    name="digitaladdApiKey"
                    type="password"
                    required={!existingSecretStored}
                    minLength={8}
                    maxLength={200}
                    placeholder={storedSecretPlaceholder ?? 'Paste the API key'}
                    autoComplete="new-password"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    {existingSecretStored
                      ? 'Stored encrypted. Leave blank to keep it, or enter a new key to rotate it.'
                      : 'Panel → Developer API → API Credentials.'}
                  </span>
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  Client ID
                  <Input
                    name="digitaladdClientId"
                    type="password"
                    required={!existingSecretStored}
                    minLength={8}
                    maxLength={200}
                    placeholder={storedSecretPlaceholder ?? 'Paste the client ID'}
                    autoComplete="new-password"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    {existingSecretStored
                      ? 'Stored encrypted. Leave blank to keep it.'
                      : 'Shown next to the API key in the panel.'}
                  </span>
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  Sender ID
                  <Input
                    name="digitaladdSenderId"
                    required
                    maxLength={6}
                    pattern="[A-Za-z]{6}"
                    defaultValue={existing?.connection_config.sender_id ?? ''}
                    placeholder="e.g. GODIGI"
                    autoComplete="off"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    Your DLT-approved 6-letter header.
                  </span>
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  DLT entity ID
                  <Input
                    name="digitaladdEntityId"
                    required
                    inputMode="numeric"
                    pattern="[0-9]{10,25}"
                    maxLength={25}
                    defaultValue={existing?.connection_config.entity_id ?? ''}
                    placeholder="Principal entity (PE) id"
                    autoComplete="off"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    The PE id from your DLT portal registration.
                  </span>
                </label>
                <p className="text-[11px] text-muted-foreground sm:col-span-2">
                  Saving checks the key with a balance lookup; no SMS is sent. Nothing is saved if
                  the check fails.
                </p>
              </div>
            )}
            {/* Legacy portal webhook connect — hidden, kept for re-enable. */}
            {providerKey === 'carwale' && !usePortalInbox && options.data && (
              <div className="grid gap-4 rounded-lg border border-primary/20 bg-primary/5 p-4 sm:grid-cols-2">
                <div className="space-y-2 sm:col-span-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-primary">
                    <Cable className="size-4" />
                    <span>Automatic CarWale Dealer Sync & Telecaller Routing</span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Connect your CarWale dealership account. All buyer inquiries and model test
                    drive requests generated on CarWale DealerPlus will be captured automatically
                    into the CRM and round-robined directly to active Telecallers without manual
                    entry.
                  </p>
                  <div className="flex items-center justify-between gap-2 rounded-md border bg-background p-3 text-xs">
                    <span className="text-muted-foreground">
                      Need your CarWale Dealer API credentials? Check your CarWale DealerPlus
                      settings (Dealer Plus → CRM Integration).
                    </span>
                    <a
                      href="https://dealerplus.carwale.com/"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 font-medium text-primary hover:underline"
                    >
                      Open CarWale DealerPlus <ExternalLink className="size-3" />
                    </a>
                  </div>
                </div>

                <label className="grid gap-1.5 text-sm font-medium">
                  CarWale Dealer / Showroom ID
                  <Input
                    name="carwaleDealerId"
                    required
                    minLength={2}
                    maxLength={64}
                    defaultValue={existing?.external_account_id ?? ''}
                    placeholder="e.g. CW-DL-1049"
                    autoComplete="off"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    Your unique Dealer or Showroom ID assigned by CarWale.
                  </span>
                </label>

                <label className="grid gap-1.5 text-sm font-medium">
                  CarWale API Key / Secret Token
                  <Input
                    name="carwaleApiKey"
                    type="password"
                    required={!existingSecretStored}
                    minLength={6}
                    maxLength={256}
                    placeholder={storedSecretPlaceholder ?? 'Paste CarWale Dealer API Key'}
                    autoComplete="new-password"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    {existingSecretStored
                      ? 'Stored encrypted. Leave blank to keep it, or enter a new key to rotate it.'
                      : 'Secret API key from CarWale CRM settings.'}
                  </span>
                </label>

                <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                  Assign to Telecaller Team
                  <Select value={defaultTeamId} onValueChange={setDefaultTeamId}>
                    <SelectTrigger className="[&>span]:truncate">
                      <SelectValue placeholder="Auto-round robin across all active telecallers" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">
                        Auto-round robin across all active telecallers
                      </SelectItem>
                      {options.data.teams.map((team) => (
                        <SelectItem key={team.id} value={team.id}>
                          {team.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <span className="text-[11px] text-muted-foreground">
                    Incoming CarWale leads are automatically round-robined among active telecallers
                    in this team.
                  </span>
                </label>
              </div>
            )}
            {/* Legacy portal webhook connect — hidden, kept for re-enable. */}
            {providerKey === 'cardekho' && !usePortalInbox && options.data && (
              <div className="grid gap-4 rounded-lg border border-primary/20 bg-primary/5 p-4 sm:grid-cols-2">
                <div className="space-y-2 sm:col-span-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-primary">
                    <Cable className="size-4" />
                    <span>Automatic CarDekho Dealer Sync & Telecaller Routing</span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Connect your CarDekho dealership account. All buyer leads and vehicle inquiries
                    from CarDekho Dealer Central will be captured automatically into the CRM and
                    round-robined directly to active Telecallers without manual entry.
                  </p>
                  <div className="flex items-center justify-between gap-2 rounded-md border bg-background p-3 text-xs">
                    <span className="text-muted-foreground">
                      Need your CarDekho Dealer API credentials? Check your CarDekho Dealer Central
                      portal.
                    </span>
                    <a
                      href="https://dealer.cardekho.com/"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 font-medium text-primary hover:underline"
                    >
                      Open CarDekho Portal <ExternalLink className="size-3" />
                    </a>
                  </div>
                </div>

                <label className="grid gap-1.5 text-sm font-medium">
                  CarDekho Dealer ID / Showroom ID
                  <Input
                    name="cardekhoDealerId"
                    required
                    minLength={2}
                    maxLength={64}
                    defaultValue={existing?.external_account_id ?? ''}
                    placeholder="e.g. CD-SHOWROOM-823"
                    autoComplete="off"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    Your unique Dealer or Showroom ID assigned by CarDekho.
                  </span>
                </label>

                <label className="grid gap-1.5 text-sm font-medium">
                  CarDekho API Key / Auth Token
                  <Input
                    name="cardekhoApiKey"
                    type="password"
                    required={!existingSecretStored}
                    minLength={6}
                    maxLength={256}
                    placeholder={storedSecretPlaceholder ?? 'Paste CarDekho API Token'}
                    autoComplete="new-password"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    {existingSecretStored
                      ? 'Stored encrypted. Leave blank to keep it, or enter a new token to rotate it.'
                      : 'From CarDekho Dealer API configuration.'}
                  </span>
                </label>

                <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                  Assign to Telecaller Team
                  <Select value={defaultTeamId} onValueChange={setDefaultTeamId}>
                    <SelectTrigger className="[&>span]:truncate">
                      <SelectValue placeholder="Auto-round robin across all active telecallers" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">
                        Auto-round robin across all active telecallers
                      </SelectItem>
                      {options.data.teams.map((team) => (
                        <SelectItem key={team.id} value={team.id}>
                          {team.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <span className="text-[11px] text-muted-foreground">
                    Incoming CarDekho leads are automatically round-robined among active telecallers
                    in this team.
                  </span>
                </label>
              </div>
            )}
            {/* Legacy portal webhook connect — hidden, kept for re-enable. */}
            {providerKey === 'justdial' && !usePortalInbox && options.data && (
              <div className="grid gap-4 rounded-lg border border-primary/20 bg-primary/5 p-4 sm:grid-cols-2">
                <div className="space-y-2 sm:col-span-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-primary">
                    <Cable className="size-4" />
                    <span>Automatic Justdial Seller Sync & Telecaller Routing</span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Connect your Justdial vendor account. All customer phone queries and online
                    leads from Justdial will be captured automatically into the CRM and
                    round-robined directly to active Telecallers without manual entry.
                  </p>
                  <div className="flex items-center justify-between gap-2 rounded-md border bg-background p-3 text-xs">
                    <span className="text-muted-foreground">
                      Need your Justdial API Key? Check your Justdial Vendor / Lead Capture
                      dashboard.
                    </span>
                    <a
                      href="https://www.justdial.com/cms"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 font-medium text-primary hover:underline"
                    >
                      Open Justdial Portal <ExternalLink className="size-3" />
                    </a>
                  </div>
                </div>

                <label className="grid gap-1.5 text-sm font-medium">
                  Justdial Registered Mobile
                  <Input
                    name="justdialMobile"
                    required
                    pattern="[0-9]{10,12}"
                    minLength={10}
                    maxLength={15}
                    defaultValue={existing?.external_account_id ?? ''}
                    placeholder="e.g. 9876543210"
                    autoComplete="off"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    Primary mobile number registered with Justdial vendor account.
                  </span>
                </label>

                <label className="grid gap-1.5 text-sm font-medium">
                  Justdial Lead API Key / Token
                  <Input
                    name="justdialApiKey"
                    type="password"
                    required={!existingSecretStored}
                    minLength={6}
                    maxLength={256}
                    placeholder={storedSecretPlaceholder ?? 'Paste Justdial API Token'}
                    autoComplete="new-password"
                  />
                  <span className="text-[11px] text-muted-foreground">
                    {existingSecretStored
                      ? 'Stored encrypted. Leave blank to keep it, or enter a new token to rotate it.'
                      : 'From Justdial Lead Capture Webhook / API settings.'}
                  </span>
                </label>

                <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                  Assign to Telecaller Team
                  <Select value={defaultTeamId} onValueChange={setDefaultTeamId}>
                    <SelectTrigger className="[&>span]:truncate">
                      <SelectValue placeholder="Auto-round robin across all active telecallers" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">
                        Auto-round robin across all active telecallers
                      </SelectItem>
                      {options.data.teams.map((team) => (
                        <SelectItem key={team.id} value={team.id}>
                          {team.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <span className="text-[11px] text-muted-foreground">
                    Incoming Justdial leads are automatically round-robined among active telecallers
                    in this team.
                  </span>
                </label>
              </div>
            )}
            {providerKey === 'telecmi' && (
              <div className="grid gap-4 rounded-lg border p-4 sm:grid-cols-2">
                <p className="text-xs text-muted-foreground sm:col-span-2">
                  Website calls ring the mapped employee first — their logged-in TeleCMI client or
                  their registered mobile, whichever “Outbound call rings” is set to — then call and
                  bridge the customer, who sees the Caller ID below. Inbound calls can use an IVR, a
                  team, or parallel ringing. Completed recordings are copied server-side to private
                  Tigris storage.
                </p>
                <label className="grid gap-1.5 text-sm font-medium">
                  App ID
                  <Input
                    name="appId"
                    type="number"
                    required
                    min={1}
                    autoComplete="off"
                    value={telecmiAppId}
                    onChange={(event) => {
                      setTelecmiAppId(event.target.value);
                      setTelecmiAgents([]);
                      setTelecmiDefaultUserId('');
                    }}
                  />
                  <span className="text-xs font-normal text-muted-foreground">
                    TeleCMI dashboard → Developer → App Secret.
                  </span>
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  TeleCMI account user ID
                  <Input
                    name="defaultUserId"
                    required
                    placeholder="12345_67890"
                    autoComplete="off"
                    value={telecmiDefaultUserId}
                    onChange={(event) => setTelecmiDefaultUserId(event.target.value)}
                  />
                  <span className="text-xs font-normal text-muted-foreground">
                    Filled from the first selected agent, in extension_appid format.
                  </span>
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  Caller ID <span className="font-normal text-muted-foreground">(optional)</span>
                  <Input
                    name="callerId"
                    placeholder="919876543210"
                    autoComplete="off"
                    defaultValue={existing?.connection_config.caller_id_label ?? ''}
                  />
                  <span className="text-xs font-normal text-muted-foreground">
                    The dealership number your customers see. It must be a number this TeleCMI
                    account owns, not an employee&apos;s mobile &mdash; TeleCMI refuses a call
                    placed as a number it does not own.
                  </span>
                </label>
                <label className="grid gap-1.5 text-sm font-medium">
                  App secret
                  {existingSecretStored ? (
                    <span className="font-normal text-muted-foreground">(stored)</span>
                  ) : null}
                  <PasswordInput
                    name="appSecret"
                    // A stored secret is never sent to the browser, so the field
                    // stays empty. Leaving it empty on a re-save keeps the one
                    // already encrypted server-side.
                    required={!existingSecretStored}
                    minLength={8}
                    maxLength={512}
                    autoComplete="new-password"
                    placeholder={storedSecretPlaceholder}
                    value={telecmiAppSecret}
                    onChange={(event) => setTelecmiAppSecret(event.target.value)}
                  />
                  <span className="text-xs font-normal text-muted-foreground">
                    {existingSecretStored
                      ? 'A secret is already stored and encrypted. Leave this blank to keep it, or enter a new one to rotate it.'
                      : 'Stored encrypted and never shown again. Re-enter it to rotate.'}
                  </span>
                </label>
                <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                  Outbound call rings
                  <Select
                    value={outboundCallMode}
                    onValueChange={(value) => setOutboundCallMode(value as typeof outboundCallMode)}
                  >
                    <SelectTrigger className="[&>span]:truncate">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="WEBRTC">
                        The agent&apos;s logged-in TeleCMI client
                      </SelectItem>
                      <SelectItem value="FOLLOW_ME">
                        The agent&apos;s registered mobile (follow-me)
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  <span className="text-xs font-normal text-muted-foreground">
                    Follow-me is a TeleCMI account entitlement. If TeleCMI answers a call with
                    &ldquo;Follow-me calls are not allowed for this app&rdquo;, keep this on the
                    logged-in client.
                  </span>
                </label>
                <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                  Inbound web-flow action
                  <Select
                    value={inboundRoute}
                    onValueChange={(value) => setInboundRoute(value as typeof inboundRoute)}
                  >
                    <SelectTrigger className="[&>span]:truncate">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="PARALLEL_USERS">Ring agents in parallel</SelectItem>
                      <SelectItem value="IVR">TeleCMI IVR</SelectItem>
                      <SelectItem value="TEAM">TeleCMI team</SelectItem>
                    </SelectContent>
                  </Select>
                </label>
                <TelecmiAgentEditor
                  organizationId={organizationId}
                  connectionId={existing?.id}
                  scopeMode={scopeMode}
                  branchIds={effectiveBranchIds}
                  appId={telecmiAppId}
                  appSecret={telecmiAppSecret}
                  rows={telecmiAgents}
                  defaultUserId={telecmiDefaultUserId}
                  onChange={(agents) => {
                    setTelecmiAgents(agents);
                    if (!telecmiDefaultUserId && agents[0]?.user_id)
                      setTelecmiDefaultUserId(agents[0].user_id);
                  }}
                />
                {inboundRoute === 'IVR' ? (
                  <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                    IVR name
                    <Input
                      name="ivrName"
                      required
                      placeholder={`welcome@${telecmiAppId || 'appid'}`}
                      defaultValue={existing?.connection_config.ivr_name ?? ''}
                    />
                    <span className="text-xs font-normal text-muted-foreground">
                      Use the full TeleCMI name including the app ID, as name@appid.
                    </span>
                  </label>
                ) : null}
                {inboundRoute === 'TEAM' ? (
                  <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                    Team name
                    <Input
                      name="teamName"
                      required
                      placeholder={`sales_${telecmiAppId || 'appid'}`}
                      defaultValue={existing?.connection_config.team_name ?? ''}
                    />
                    <span className="text-xs font-normal text-muted-foreground">
                      Use the full TeleCMI name including the app ID, as name_appid.
                    </span>
                  </label>
                ) : null}
                <div className="flex items-start justify-between gap-3 rounded-md border p-3 sm:col-span-2">
                  <span className="grid gap-1 text-sm font-medium">
                    Ring the lead&rsquo;s own telecaller when a known customer calls
                    <span className="text-xs font-normal text-muted-foreground">
                      A caller whose number already has a lead rings that lead&rsquo;s owner
                      directly. Everyone else gets the inbound action above. The owner must be in
                      the agent list. For this to work, the TeleCMI number&rsquo;s call flow must be
                      the HTTP step with the call-flow URL, not a direct IVR.
                    </span>
                  </span>
                  <Switch
                    checked={knownCallerRouting}
                    onCheckedChange={setKnownCallerRouting}
                    aria-label="Ring the lead's own telecaller for known callers"
                  />
                </div>
                <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                  Greeting audio (optional)
                  <Input
                    name="inboundGreetingFile"
                    maxLength={120}
                    placeholder="welcome.wav"
                    defaultValue={existing?.connection_config.inbound_greeting_file ?? ''}
                  />
                  <span className="text-xs font-normal text-muted-foreground">
                    The file name of an audio already uploaded in TeleCMI. It plays before agents
                    ring. A TeleCMI IVR plays its own greeting.
                  </span>
                </label>
                <div className="grid gap-3 rounded-md border p-3 sm:col-span-2">
                  <div className="flex items-start justify-between gap-3">
                    <span className="grid gap-1 text-sm font-medium">
                      Live stereo audio stream
                      <span className="text-xs font-normal text-muted-foreground">
                        Sends one-way call audio to your WebSocket for live analytics. This is not a
                        voice bot; AI calling uses the separate AI voice gateway.
                      </span>
                    </span>
                    <Switch
                      checked={aiStreamEnabled}
                      onCheckedChange={setAiStreamEnabled}
                      aria-label="Enable TeleCMI stereo audio streaming"
                    />
                  </div>
                  {aiStreamEnabled ? (
                    <label className="grid gap-1.5 text-sm font-medium">
                      Stream WebSocket URL
                      <Input
                        value={aiStreamWsUrl}
                        onChange={(event) => setAiStreamWsUrl(event.target.value)}
                        placeholder="wss://stream.example.com/telecmi"
                        required
                        maxLength={2048}
                        autoComplete="off"
                      />
                      <span className="text-xs font-normal text-muted-foreground">
                        Must start with wss://. Saving applies this to TeleCMI immediately.
                      </span>
                    </label>
                  ) : null}
                </div>
              </div>
            )}
            {telecmiSetup ? (
              <Alert>
                <AlertTitle>TeleCMI connection saved</AlertTitle>
                <AlertDescription className="grid gap-2">
                  <span>
                    Copy these authenticated endpoints into TeleCMI now. Credential replacement
                    keeps the callback token and these URLs stable.
                  </span>
                  <Input
                    readOnly
                    aria-label="TeleCMI CDR webhook URL"
                    value={telecmiSetup.webhook_url}
                  />
                  <Input
                    readOnly
                    aria-label="TeleCMI HTTP web-flow URL"
                    value={telecmiSetup.call_flow_url}
                  />
                </AlertDescription>
              </Alert>
            ) : null}
            {portalSetup ? (
              <Alert
                className={
                  portalSetup.ready === false
                    ? 'border-amber-500/30 bg-amber-50 text-amber-900'
                    : 'border-emerald-500/30 bg-emerald-50 text-emerald-900'
                }
              >
                <CheckCircle2
                  className={`size-5 ${portalSetup.ready === false ? 'text-amber-600' : 'text-emerald-600'}`}
                />
                <AlertTitle
                  className={`font-semibold ${portalSetup.ready === false ? 'text-amber-800' : 'text-emerald-800'}`}
                >
                  {portalSetup.provider_name}{' '}
                  {portalSetup.ready === false
                    ? 'Callback configuration required'
                    : 'Account Connected & Synced'}
                </AlertTitle>
                <AlertDescription
                  className={`mt-1 grid gap-2 text-xs ${portalSetup.ready === false ? 'text-amber-700' : 'text-emerald-700'}`}
                >
                  <p>
                    Account <strong>{portalSetup.account_label}</strong> is connected.
                    {portalSetup.ready === false
                      ? ' Complete the provider callback step below before sending a test lead.'
                      : ` All new buyer enquiries from ${portalSetup.provider_name} are now synced in real time and automatically round-robined to your telecallers.`}
                  </p>
                  <div>
                    <span
                      className={`font-medium ${portalSetup.ready === false ? 'text-amber-800' : 'text-emerald-800'}`}
                    >
                      Your Live {portalSetup.provider_name} Webhook Endpoint:
                    </span>
                    <Input
                      readOnly
                      aria-label={`${portalSetup.provider_name} Push Webhook URL`}
                      className="mt-1 bg-white font-mono text-[11px] text-foreground"
                      value={portalSetup.webhook_url}
                    />
                    <span
                      className={`text-[11px] ${portalSetup.ready === false ? 'text-amber-700' : 'text-emerald-700'}`}
                    >
                      {portalSetup.instructions}
                    </span>
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}
            {isAiIntegrationProvider(providerKey) && (
              <div className="grid gap-4 rounded-lg border p-4 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  <p className="text-sm font-medium">AI capabilities</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Text, image, transcription, and call analysis use separate models. This prevents
                    incompatible AI work from being sent to the wrong model.
                  </p>
                </div>
                {providerKey !== 'groq' ? (
                  <label className="grid gap-1.5 text-sm font-medium">
                    Text model <span className="font-normal text-muted-foreground">(optional)</span>
                    <Input
                      name="textModel"
                      minLength={2}
                      maxLength={120}
                      // Keyed by provider so switching provider swaps in that provider's default.
                      key={`text-${providerKey}`}
                      defaultValue={
                        existingModels?.text_model ??
                        (providerKey === 'google_ai'
                          ? 'gemini-3.5-flash-lite'
                          : 'openai/gpt-5.4-mini')
                      }
                      autoComplete="off"
                    />
                  </label>
                ) : null}
                {providerKey !== 'groq' ? (
                  <label className="grid gap-1.5 text-sm font-medium">
                    Image model{' '}
                    <span className="font-normal text-muted-foreground">(optional)</span>
                    <Input
                      name="imageModel"
                      minLength={2}
                      maxLength={120}
                      key={`image-${providerKey}`}
                      defaultValue={
                        existingModels?.image_model ??
                        (providerKey === 'google_ai'
                          ? 'gemini-3.1-flash-image'
                          : 'google/gemini-3.1-flash-image')
                      }
                      placeholder="Provider image model ID"
                      autoComplete="off"
                    />
                  </label>
                ) : null}
                {providerKey === 'groq' ? (
                  <label className="grid gap-1.5 text-sm font-medium">
                    Transcription model
                    <Input
                      name="transcriptionModel"
                      required
                      minLength={2}
                      maxLength={120}
                      defaultValue={existingModels?.transcription_model ?? 'whisper-large-v3-turbo'}
                      autoComplete="off"
                    />
                  </label>
                ) : null}
                {providerKey === 'groq' ? (
                  <label className="grid gap-1.5 text-sm font-medium">
                    Call analysis model
                    <Input
                      name="analysisModel"
                      required
                      minLength={2}
                      maxLength={120}
                      defaultValue={existingModels?.analysis_model ?? 'qwen/qwen3.6-27b'}
                      autoComplete="off"
                    />
                  </label>
                ) : null}
                <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
                  API key
                  <Input
                    name="apiKey"
                    type="password"
                    required={!existingSecretStored}
                    minLength={10}
                    maxLength={512}
                    autoComplete="new-password"
                    placeholder={storedSecretPlaceholder}
                  />
                  <span className="text-xs font-normal text-muted-foreground">
                    {existingSecretStored
                      ? 'Stored encrypted. Leave blank to keep it, or enter a new key to rotate it.'
                      : 'Stored encrypted and never returned to the browser.'}
                  </span>
                </label>
              </div>
            )}
            {mutation.isError && (
              <Alert>
                <AlertTitle>Connection was not saved</AlertTitle>
                <AlertDescription>
                  {mutation.error instanceof IntegrationRequestError
                    ? mutation.error.message
                    : 'Verify provider access, branch scope and server configuration, then retry.'}
                </AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                {telecmiSetup || portalSetup || whatsappSetup || websiteSetup ? 'Done' : 'Cancel'}
              </Button>
              {!telecmiSetup && !portalSetup && !whatsappSetup && !websiteSetup ? (
                <Button
                  type="submit"
                  disabled={
                    mutation.isPending ||
                    options.isPending ||
                    !options.data ||
                    !validScope ||
                    (providerKey === 'whatsapp_cloud' && !selectedInboundBranch) ||
                    (providerKey === 'meta' &&
                      metaConnectionMode === 'MANUAL_API' &&
                      (!selectedInboundBranch || defaultTeamId === 'none')) ||
                    // The Edge Function requires at least one mapping, so an
                    // empty editor is stopped here rather than server-side.
                    (providerKey === 'telecmi' &&
                      !telecmiAgents.some((agent) => agent.user_id.trim() && agent.phone.trim()))
                  }
                >
                  <Link2 className="size-4" />
                  {mutation.isPending
                    ? 'Connecting…'
                    : providerKey === 'website'
                      ? 'Save website connection'
                      : providerKey === 'meta' && metaConnectionMode === 'MANUAL_API'
                        ? 'Verify and save'
                        : providerKey === 'meta' && existing
                          ? 'Reconnect with Facebook'
                          : ['indiamart', 'carwale', 'cardekho', 'justdial'].includes(providerKey)
                            ? 'Connect & Auto-Configure'
                            : providerKey === 'whatsapp_cloud'
                              ? 'Test and save'
                              : isAiIntegrationProvider(providerKey) || providerKey === 'telecmi'
                                ? 'Verify and save'
                                : 'Continue with provider'}
                </Button>
              ) : null}
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

// branchIds holds one branch, or several for an ad account or campaign that serves selected
// or all showrooms (AGENTS 15.2). A team applies only when exactly one branch is chosen.
type AssetSelection = { branchIds: string[]; teamId: string };

// Ad accounts and campaigns may serve several showrooms; a page, profile, number or location
// belongs to one (the database allows a page or a number on one branch only).
const MULTI_BRANCH_ASSET_TYPES = new Set(['GOOGLE_ADS_CUSTOMER', 'GOOGLE_ADS_CAMPAIGN']);
// A mapping's team only routes the leads an asset brings in. These bring no leads (a
// Business Profile location takes posts and gives the review link; ad accounts give spend),
// so they get no team choice.
const NO_LEAD_ASSET_TYPES = new Set(['GBP_LOCATION', 'GOOGLE_ADS_CUSTOMER', 'GOOGLE_ADS_CAMPAIGN']);

function BranchMultiPicker({
  branches,
  value,
  onChange,
}: {
  branches: Array<{ id: string; name: string }>;
  value: string[];
  onChange: (branchIds: string[]) => void;
}) {
  const chosen = new Set(value);
  const all = branches.length > 0 && branches.every((branch) => chosen.has(branch.id));
  const label = all
    ? 'All showrooms'
    : value.length === 0
      ? 'Not mapped'
      : value.length === 1
        ? (branches.find((branch) => branch.id === value[0])?.name ?? '1 showroom')
        : `${value.length} showrooms`;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" className="h-9 justify-between font-normal">
          <span className="truncate">{label}</span>
          <ChevronDown className="size-4 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-2">
        <label className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium hover:bg-muted">
          <Checkbox
            checked={all}
            onCheckedChange={(checked) =>
              onChange(checked === true ? branches.map((branch) => branch.id) : [])
            }
          />
          All showrooms
        </label>
        <div className="my-1 border-t" />
        <div className="max-h-60 overflow-y-auto">
          {branches.map((branch) => (
            <label
              key={branch.id}
              className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted"
            >
              <Checkbox
                checked={chosen.has(branch.id)}
                onCheckedChange={(checked) =>
                  onChange(
                    checked === true
                      ? branches
                          .filter((item) => chosen.has(item.id) || item.id === branch.id)
                          .map((item) => item.id)
                      : value.filter((id) => id !== branch.id),
                  )
                }
              />
              <span className="truncate">{branch.name}</span>
            </label>
          ))}
        </div>
        <p className="px-2 pt-2 text-xs text-muted-foreground">
          A showroom added later is not included until you tick it here.
        </p>
      </PopoverContent>
    </Popover>
  );
}

function ProviderAssetMappingDialog({
  organizationId,
  connection,
  onClose,
  onSaved,
}: {
  organizationId: string;
  connection: IntegrationRecord;
  onClose: () => void;
  onSaved: () => void;
}) {
  const options = useQuery({
    queryKey: ['integration-options', organizationId],
    queryFn: fetchIntegrationOptions,
  });
  const queryClient = useQueryClient();
  const [parentAssetId, setParentAssetId] = useState<string | undefined>();
  const assets = useQuery({
    queryKey: ['integration-provider-assets', organizationId, connection.id, parentAssetId],
    queryFn: () => fetchProviderAssets(organizationId, connection.id, parentAssetId),
  });
  const existingSelections = useMemo(() => {
    const next: Record<string, AssetSelection> = {};
    if (!assets.data) return next;
    for (const mapping of assets.data.selected_mappings) {
      const key = `${mapping.external_resource_type}:${mapping.external_resource_id}`;
      if (!assets.data.assets.some((asset) => `${asset.type}:${asset.id}` === key)) continue;
      const current = next[key];
      next[key] = current
        ? { branchIds: [...current.branchIds, mapping.branch_id], teamId: 'none' }
        : { branchIds: [mapping.branch_id], teamId: mapping.team_id ?? 'none' };
    }
    return next;
  }, [assets.data]);
  const [selectionOverrides, setSelectionOverrides] = useState<
    Record<string, AssetSelection | null>
  >({});
  // Listings whose review link should replace the showroom's current one once saved.
  const [replaceReviewLink, setReplaceReviewLink] = useState<Record<string, boolean>>({});
  const selections = useMemo(() => {
    const next = { ...existingSelections };
    for (const [key, selection] of Object.entries(selectionOverrides)) {
      if (selection) next[key] = selection;
      else delete next[key];
    }
    return next;
  }, [existingSelections, selectionOverrides]);
  const save = useMutation({
    mutationFn: async () => {
      await saveProviderAssetMappings({
        organizationId,
        connectionId: connection.id,
        parentAssetId,
        mappings: (assets.data?.assets ?? []).flatMap((asset) => {
          const selected = selections[`${asset.type}:${asset.id}`];
          if (!selected) return [];
          const single = selected.branchIds.length === 1;
          return selected.branchIds.map((branchId) => ({
            asset_type: asset.type,
            asset_id: asset.id,
            branch_id: branchId,
            team_id: single && selected.teamId !== 'none' ? selected.teamId : null,
          }));
        }),
      });
      // Replacing a review link needs the mapping saved first: the link is read from it.
      for (const asset of assets.data?.assets ?? []) {
        const key = `${asset.type}:${asset.id}`;
        const branchIds = selections[key]?.branchIds ?? [];
        if (asset.type !== 'GBP_LOCATION' || !replaceReviewLink[key] || branchIds.length !== 1)
          continue;
        await replaceBranchReviewUrlFromListing({
          connectionId: connection.id,
          locationId: asset.id,
          branchId: branchIds[0],
        });
      }
    },
    onSuccess: () => {
      // Reopening the dialog must show what was just saved, not the list cached before it.
      void queryClient.invalidateQueries({
        queryKey: ['integration-provider-assets', organizationId, connection.id],
      });
      void queryClient.invalidateQueries({ queryKey: ['integration-options', organizationId] });
      onSaved();
      onClose();
    },
  });
  const googleCustomers =
    assets.data?.assets.filter((asset) => asset.type === 'GOOGLE_ADS_CUSTOMER') ?? [];

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="xl">
        <DialogHeader>
          <DialogTitle>Map provider assets</DialogTitle>
          <DialogDescription>
            Choose which branch, and team if you like, each page, account, campaign, form or
            location belongs to.
          </DialogDescription>
        </DialogHeader>
        {connection.provider_key === 'google_ads' && googleCustomers.length > 0 && (
          <label className="mt-4 grid gap-1.5 text-sm font-medium">
            Google Ads account context
            <Select
              value={parentAssetId ?? 'none'}
              onValueChange={(value) => setParentAssetId(value === 'none' ? undefined : value)}
            >
              <SelectTrigger className="[&>span]:truncate">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Accounts only</SelectItem>
                {googleCustomers.map((asset) => (
                  <SelectItem key={asset.id} value={asset.id}>
                    {asset.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        )}
        {assets.isPending || options.isPending ? (
          <div className="mt-6 rounded-lg border p-8 text-center text-sm text-muted-foreground">
            Loading provider assets…
          </div>
        ) : assets.isError || options.isError || !assets.data || !options.data ? (
          <Alert className="mt-6">
            <AlertTitle>Provider assets unavailable</AlertTitle>
            <AlertDescription>
              Test or reconnect the provider, verify server credentials, and retry.
            </AlertDescription>
          </Alert>
        ) : (
          <div className="mt-6 space-y-3">
            {assets.data.assets.length === 0 ? (
              <div className="rounded-lg border p-8 text-center text-sm text-muted-foreground">
                This provider returned no accessible assets.
              </div>
            ) : (
              assets.data.assets.map((asset) => {
                const key = `${asset.type}:${asset.id}`;
                const selected = selections[key];
                const singleBranch =
                  selected?.branchIds.length === 1 ? selected.branchIds[0] : undefined;
                const teams = singleBranch
                  ? options.data.teams.filter((team) => team.branch_id === singleBranch)
                  : [];
                const setBranches = (branchIds: string[]) => {
                  setSelectionOverrides((current) => ({
                    ...current,
                    [key]: branchIds.length ? { branchIds, teamId: 'none' } : null,
                  }));
                  setReplaceReviewLink((current) => ({ ...current, [key]: false }));
                };
                return (
                  <div
                    key={key}
                    className="grid gap-3 rounded-lg border p-4 lg:grid-cols-[minmax(0,1fr)_200px_180px_96px] lg:items-end"
                  >
                    <div className="min-w-0">
                      <p className="line-clamp-2 font-medium" title={asset.label}>
                        {asset.label}
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {asset.type.replaceAll('_', ' ')} · {maskIdentifier(asset.id)}
                      </p>
                      {asset.type === 'GBP_LOCATION' && (
                        <ListingReviewLinkNote
                          listingUrl={asset.metadata?.review_url ?? null}
                          branch={options.data.branches.find(
                            (branch) => branch.id === singleBranch,
                          )}
                          replace={Boolean(replaceReviewLink[key])}
                          onReplaceChange={(value) =>
                            setReplaceReviewLink((current) => ({ ...current, [key]: value }))
                          }
                        />
                      )}
                    </div>
                    {MULTI_BRANCH_ASSET_TYPES.has(asset.type) ? (
                      <div className="grid gap-1 text-xs font-medium">
                        Showrooms
                        <BranchMultiPicker
                          branches={options.data.branches}
                          value={selected?.branchIds ?? []}
                          onChange={setBranches}
                        />
                      </div>
                    ) : (
                      <label className="grid gap-1 text-xs font-medium">
                        Branch
                        <Select
                          value={singleBranch ?? 'none'}
                          onValueChange={(branchId) =>
                            setBranches(branchId === 'none' ? [] : [branchId])
                          }
                        >
                          <SelectTrigger className="h-9 w-full min-w-0 [&>span]:truncate [&>span]:text-left">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">Not mapped</SelectItem>
                            {options.data.branches.map((branch) => (
                              <SelectItem key={branch.id} value={branch.id}>
                                {branch.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </label>
                    )}
                    {NO_LEAD_ASSET_TYPES.has(asset.type) ? (
                      <div className="grid gap-1 text-xs font-medium">
                        Team
                        <p className="flex h-9 items-center text-xs font-normal text-muted-foreground">
                          Not needed: brings no leads
                        </p>
                      </div>
                    ) : (
                      <label className="grid gap-1 text-xs font-medium">
                        Team
                        <Select
                          value={singleBranch ? (selected?.teamId ?? 'none') : 'none'}
                          disabled={!singleBranch}
                          onValueChange={(teamId) => {
                            if (!selected) return;
                            setSelectionOverrides((current) => ({
                              ...current,
                              [key]: { ...selected, teamId },
                            }));
                          }}
                        >
                          <SelectTrigger className="h-9 w-full min-w-0 [&>span]:truncate [&>span]:text-left">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">No default team</SelectItem>
                            {teams.map((team) => (
                              <SelectItem key={team.id} value={team.id}>
                                {team.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </label>
                    )}
                    <div className="lg:pb-1.5 lg:text-right">
                      <StatusBadge value={mappingState(existingSelections[key], selected)} />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
        {save.isError && (
          <Alert className="mt-4">
            <AlertTitle>Mappings were not saved</AlertTitle>
            <AlertDescription>
              Refresh provider assets and verify that every branch is within your scope.
            </AlertDescription>
          </Alert>
        )}
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            onClick={() => save.mutate()}
            disabled={save.isPending || !assets.data || !options.data}
          >
            <Settings2 className="size-4" />
            {save.isPending ? 'Saving…' : 'Save mappings'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** A row's badge says what is saved, so a choice not yet saved never reads as done. */
function mappingState(saved?: AssetSelection, chosen?: AssetSelection) {
  const same =
    (saved?.branchIds ?? []).join() === (chosen?.branchIds ?? []).join() &&
    (saved?.teamId ?? 'none') === (chosen?.teamId ?? 'none');
  if (same) return saved ? 'Mapped' : 'Not mapped';
  return chosen ? 'Not saved' : 'Removed on save';
}

/** What mapping a Business Profile listing does to its showroom's Google review link. */
function ListingReviewLinkNote({
  listingUrl,
  branch,
  replace,
  onReplaceChange,
}: {
  listingUrl: string | null;
  branch?: { name: string; google_review_url?: string | null };
  replace: boolean;
  onReplaceChange: (value: boolean) => void;
}) {
  if (!branch) return null;
  const current = branch.google_review_url?.trim() || null;
  if (!listingUrl)
    return (
      <p className="mt-2 text-xs text-muted-foreground">
        Google gives no review link for this listing yet, so {branch.name}&apos;s review link stays
        as it is.
      </p>
    );
  if (!current)
    return (
      <p className="mt-2 text-xs text-emerald-700">
        Saving sets {branch.name}&apos;s Google review link to this listing.
      </p>
    );
  if (current === listingUrl)
    return (
      <p className="mt-2 text-xs text-emerald-700">
        {branch.name}&apos;s Google review link is this listing.
      </p>
    );
  return (
    <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
      <p>
        {branch.name} already has a different review link:{' '}
        <a
          href={current}
          target="_blank"
          rel="noreferrer"
          className="break-all underline underline-offset-2"
          title={current}
        >
          {shortLink(current)}
        </a>
      </p>
      <label className="mt-1.5 flex items-center gap-2 font-medium">
        <Checkbox checked={replace} onCheckedChange={(value) => onReplaceChange(value === true)} />
        Replace it with this listing&apos;s review link
      </label>
    </div>
  );
}

function shortLink(url: string) {
  try {
    const parsed = new URL(url);
    const tail = `${parsed.pathname}${parsed.search}`;
    return `${parsed.host}${tail.length > 36 ? `${tail.slice(0, 33)}…` : tail}`;
  } catch {
    return url.length > 48 ? `${url.slice(0, 45)}…` : url;
  }
}

function ConnectionDetailSheet({
  connection,
  canManage,
  canManageTelecmi,
  testing,
  onClose,
  onTest,
  onMap,
  onReplace,
  onRemove,
}: {
  connection: IntegrationRecord;
  canManage: boolean;
  canManageTelecmi: boolean;
  testing: boolean;
  onClose: () => void;
  onTest: () => void;
  onMap: () => void;
  onReplace: () => void;
  onRemove: () => void;
}) {
  const isOAuth = oauthProviderKeys.includes(connection.provider_key);
  const isAi = isAiIntegrationProvider(connection.provider_key);
  const models = connection.connection_config.models;
  const capabilities = connection.connection_config.capabilities ?? [];
  const branchScope =
    connection.scope_mode === 'ALL_BRANCHES'
      ? 'All branches'
      : `${connection.mapped_branch_ids.length} mapped branch${connection.mapped_branch_ids.length === 1 ? '' : 'es'}`;

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
        <SheetHeader className="border-b px-6 py-4 pr-12">
          <div className="flex flex-wrap items-center gap-2">
            <SheetTitle>{connection.display_name}</SheetTitle>
            <StatusBadge value={connection.status} />
          </div>
          <SheetDescription>
            {providerLabel(connection.provider_key)} · {scopeLabels[connection.scope_mode]}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-slate-50/40 px-6 py-5">
          {connection.last_error_code ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900">
              <span className="font-semibold">Next:</span> Connection error recorded. Run{' '}
              <span className="font-medium">Test connection</span> or update the credentials below.
            </div>
          ) : isOAuth &&
            connection.status === 'CONNECTED' &&
            connection.connection_config.connection_type !== 'META_DIRECT' ? (
            <div className="rounded-lg border border-blue-200 bg-blue-50/70 px-3.5 py-2.5 text-xs text-blue-900">
              <span className="font-semibold">Tip:</span> Use{' '}
              <span className="font-medium">Map assets</span> below to assign pages, forms, or ad
              accounts to CRM branches.
            </div>
          ) : null}
          <section className="grid gap-3 rounded-lg border p-4 sm:grid-cols-2">
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Connection status
              </p>
              <div className="mt-2">
                <StatusBadge value={connection.status} />
              </div>
            </div>
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Health
              </p>
              <div className="mt-2">
                <StatusBadge value={connection.last_error_code ? 'Needs attention' : 'Healthy'} />
              </div>
            </div>
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Provider account
              </p>
              <p className="mt-1 text-sm font-medium">
                {maskIdentifier(connection.external_account_id)}
              </p>
            </div>
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Branch scope
              </p>
              <p className="mt-1 text-sm font-medium">{branchScope}</p>
            </div>
          </section>
          <section className="rounded-lg border p-4">
            <h3 className="font-medium">Connection activity</h3>
            <dl className="mt-3 divide-y text-sm">
              {[
                ['Last successful sync', formatDate(connection.last_sync_at)],
                ['Last connection test', formatDate(connection.last_tested_at)],
                ['Updated', formatDate(connection.updated_at)],
              ].map(([label, value]) => (
                <div key={label} className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="text-right font-medium">{value}</dd>
                </div>
              ))}
            </dl>
          </section>
          {connection.provider_key === 'telecmi' &&
            canManageTelecmi &&
            connection.status === 'CONNECTED' && (
              <TelecmiPlanCard
                organizationId={connection.organization_id}
                connectionId={connection.id}
              />
            )}
          {connection.provider_key === 'whatsapp_cloud' && canManage && (
            <WhatsAppWebhookSetup
              webhookUrl={connection.connection_config.webhook_url}
              mode={connection.connection_config.webhook_mode}
            />
          )}
          {connection.provider_key === 'whatsapp_cloud' &&
            canManage &&
            connection.status === 'CONNECTED' && (
              <WhatsAppTemplatesCard
                organizationId={connection.organization_id}
                connectionId={connection.id}
              />
            )}
          {isEmailInboxConnection(connection) && (
            <PortalInboxStatusCard
              organizationId={connection.organization_id}
              connectionId={connection.id}
              canManage={canManage}
            />
          )}
          {connection.provider_key === 'website' && connection.status === 'CONNECTED' && (
            <WebsiteConnectionPanel
              organizationId={connection.organization_id}
              connectionId={connection.id}
              publicKey={connection.connection_config.public_key}
              widget={connection.connection_config.widget}
              canManage={canManage}
            />
          )}
          {connection.provider_key === 'meta' && canManage && connection.status === 'CONNECTED' && (
            <MetaLeadSyncCard
              organizationId={connection.organization_id}
              connectionId={connection.id}
            />
          )}
          {(capabilities.length > 0 || models) && (
            <section className="rounded-lg border p-4">
              <h3 className="font-medium">Enabled configuration</h3>
              {capabilities.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {capabilities.map((capability) => (
                    <StatusBadge key={capability} value={capability.replaceAll('_', ' ')} />
                  ))}
                </div>
              )}
              {models && (
                <dl className="mt-3 divide-y text-sm">
                  {Object.entries(models)
                    .filter(([, value]) => Boolean(value))
                    .map(([key, value]) => (
                      <div key={key} className="flex items-center justify-between gap-4 py-2">
                        <dt className="capitalize text-muted-foreground">
                          {key.replaceAll('_', ' ')}
                        </dt>
                        <dd className="max-w-[60%] truncate text-right font-medium">{value}</dd>
                      </div>
                    ))}
                </dl>
              )}
            </section>
          )}
          {connection.last_error_code && (
            <Alert variant="destructive">
              <AlertTitle>Connection needs attention</AlertTitle>
              <AlertDescription>
                The provider error is recorded securely. Test or replace the credential to refresh
                its health.
              </AlertDescription>
            </Alert>
          )}
        </div>
        <SheetFooter>
          {canManage && (
            <Button
              variant="outline"
              className="border-rose-200 text-rose-700 hover:text-rose-800"
              onClick={onRemove}
            >
              <Trash2 className="size-4" />
              Remove
            </Button>
          )}
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
          {canManage &&
            (isOAuth ||
              isAi ||
              ['indiamart', 'carwale', 'cardekho', 'justdial', 'digitaladd'].includes(
                connection.provider_key,
              )) && (
              <Button variant="outline" onClick={onTest} disabled={testing}>
                <RefreshCw className="size-4" />
                {testing ? 'Testing…' : 'Test connection'}
              </Button>
            )}
          {canManage &&
            isOAuth &&
            connection.connection_config.connection_type !== 'META_DIRECT' &&
            connection.status === 'CONNECTED' && (
              <Button variant="outline" onClick={onMap}>
                <Settings2 className="size-4" />
                Map assets
              </Button>
            )}
          {canManage &&
            (connection.provider_key !== 'telecmi' || canManageTelecmi) &&
            [
              'whatsapp_cloud',
              'telecmi',
              'msg91',
              'digitaladd',
              'brevo',
              'meta_ads',
              'openrouter',
              'google_ai',
              'groq',
              'indiamart',
              'carwale',
              'cardekho',
              'justdial',
              'website',
              ...(connection.connection_config.connection_type === 'META_DIRECT' ? ['meta'] : []),
            ].includes(connection.provider_key) && (
              <Button onClick={onReplace}>
                {isEmailInboxConnection(connection)
                  ? 'Edit inbox settings'
                  : connection.provider_key === 'website'
                    ? 'Edit settings'
                    : 'Replace credential'}
              </Button>
            )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function IntegrationTable({
  records,
  total,
  query,
  isFetching,
  canManage,
  canManageTelecmi,
  testingId,
  onQueryChange,
  onTest,
  onView,
  onMap,
  onReplace,
  onRemove,
}: {
  records: IntegrationRecord[];
  total: number;
  query: IntegrationQuery;
  isFetching: boolean;
  canManage: boolean;
  canManageTelecmi: boolean;
  testingId: string | null;
  onQueryChange: (value: Partial<IntegrationQuery>) => void;
  onTest: (record: IntegrationRecord) => void;
  onView: (record: IntegrationRecord) => void;
  onMap: (record: IntegrationRecord) => void;
  onReplace: (record: IntegrationRecord) => void;
  onRemove: (record: IntegrationRecord) => void;
}) {
  const columns = useMemo<ColumnDef<IntegrationRecord>[]>(
    () => [
      {
        accessorKey: 'provider_key',
        header: 'Provider',
        cell: ({ row }) => {
          const meta = metaForProvider(row.original.provider_key);
          const Icon = meta.icon;
          return (
            <div className="flex items-start gap-2.5">
              <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-slate-100 text-slate-600">
                <Icon className="size-4" />
              </span>
              <div className="min-w-0">
                <p className="truncate font-medium text-heading">
                  {providerLabel(row.original.provider_key)}
                </p>
                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <Badge variant="secondary" className="rounded px-1.5 py-0 text-[10px]">
                    {providerCategoryLabels[meta.category]}
                  </Badge>
                  <span>{maskIdentifier(row.original.external_account_id)}</span>
                </div>
              </div>
            </div>
          );
        },
      },
      { accessorKey: 'display_name', header: 'Connection' },
      {
        accessorKey: 'scope_mode',
        header: 'Branch scope',
        cell: ({ row }) => (
          <div>
            <p>{scopeLabels[row.original.scope_mode]}</p>
            <p className="text-xs text-muted-foreground">
              {row.original.scope_mode === 'ALL_BRANCHES'
                ? 'Organization-wide'
                : `${row.original.mapped_branch_ids.length} mapped`}
            </p>
          </div>
        ),
      },
      {
        accessorKey: 'last_sync_at',
        header: 'Last sync',
        cell: ({ row }) => formatDate(row.original.last_sync_at),
      },
      {
        id: 'health',
        header: 'Health',
        cell: ({ row }) => (
          <StatusBadge value={row.original.last_error_code ? 'Needs attention' : 'Healthy'} />
        ),
      },
      {
        accessorKey: 'status',
        header: 'Status',
        cell: ({ row }) => <StatusBadge value={row.original.status} />,
      },
      {
        id: 'actions',
        header: '',
        cell: ({ row }) => {
          const record = row.original;
          const oauth = oauthProviderKeys.includes(record.provider_key);
          const aiProvider = isAiIntegrationProvider(record.provider_key);
          const canTest =
            canManage &&
            ((oauth && record.status === 'CONNECTED') ||
              aiProvider ||
              ['digitaladd', 'indiamart', 'carwale', 'cardekho', 'justdial'].includes(
                record.provider_key,
              ));
          const canMap =
            canManage &&
            oauth &&
            record.status === 'CONNECTED' &&
            record.connection_config.connection_type !== 'META_DIRECT';
          const canReplace =
            canManage &&
            (record.provider_key !== 'telecmi' || canManageTelecmi) &&
            [
              'whatsapp_cloud',
              'telecmi',
              'msg91',
              'digitaladd',
              'brevo',
              'meta_ads',
              'openrouter',
              'google_ai',
              'groq',
              'indiamart',
              'carwale',
              'cardekho',
              'justdial',
              'website',
              ...(record.connection_config.connection_type === 'META_DIRECT' ? ['meta'] : []),
            ].includes(record.provider_key);
          const replaceText =
            record.provider_key === 'website'
              ? 'Edit settings'
              : aiProvider
                ? 'Replace key'
                : 'Replace credential';
          const hasMenu = canManage || canTest || canMap || canReplace;
          return (
            <div
              className="flex items-center justify-end gap-1.5"
              onClick={(event) => event.stopPropagation()}
            >
              <Button
                size="sm"
                variant={record.last_error_code ? 'outline' : 'ghost'}
                className={record.last_error_code ? 'border-rose-200 text-rose-700' : undefined}
                onClick={() => onView(record)}
              >
                <Eye className="size-3.5" />
                {record.last_error_code ? 'Fix' : 'Open'}
              </Button>
              {hasMenu ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-8"
                      aria-label={`More actions for ${record.display_name}`}
                    >
                      <MoreHorizontal className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {canTest ? (
                      <DropdownMenuItem
                        disabled={testingId === record.id}
                        onClick={() => onTest(record)}
                      >
                        <RefreshCw className="size-3.5" />
                        Test connection
                      </DropdownMenuItem>
                    ) : null}
                    {canMap ? (
                      <DropdownMenuItem onClick={() => onMap(record)}>
                        <Settings2 className="size-3.5" />
                        Map assets
                      </DropdownMenuItem>
                    ) : null}
                    {canReplace ? (
                      <DropdownMenuItem onClick={() => onReplace(record)}>
                        {replaceText}
                      </DropdownMenuItem>
                    ) : null}
                    {canManage ? (
                      <DropdownMenuItem
                        className="text-red-600 focus:text-red-700"
                        onClick={() => onRemove(record)}
                      >
                        <Trash2 className="size-3.5" />
                        Remove connection
                      </DropdownMenuItem>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          );
        },
      },
    ],
    [canManage, canManageTelecmi, onMap, onRemove, onReplace, onTest, onView, testingId],
  );
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({ data: records, columns, getCoreRowModel: getCoreRowModel() });

  return (
    <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
      <CardHeader className="gap-3 border-b p-4">
        <UnderlineTabs
          ariaLabel="Connection status filter"
          value={query.status}
          onValueChange={(value) =>
            onQueryChange({ status: value as IntegrationStatusFilter, page: 1 })
          }
          tabs={integrationStatusValues.map((status) => ({
            value: status,
            label: statusLabels[status],
          }))}
        />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="relative min-w-56 flex-1 lg:max-w-sm">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query.search}
              onChange={(event) => onQueryChange({ search: event.target.value, page: 1 })}
              className="bg-white pl-9 pr-8"
              placeholder="Search connections or providers"
              maxLength={80}
            />
            {query.search ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => onQueryChange({ search: '', page: 1 })}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {query.search || query.status !== 'all' ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onQueryChange({ search: '', status: 'all', page: 1 })}
              >
                Clear filters
              </Button>
            ) : null}
            <Select
              value={query.sort}
              onValueChange={(value) =>
                onQueryChange({ sort: value as IntegrationQuery['sort'], page: 1 })
              }
            >
              <SelectTrigger className="w-[170px] bg-white [&>span]:truncate" aria-label="Sort">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="updated:desc">Recently updated</SelectItem>
                <SelectItem value="updated:asc">Oldest updated</SelectItem>
                <SelectItem value="name:asc">Connection A–Z</SelectItem>
                <SelectItem value="provider:asc">Provider A–Z</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        <div className="overflow-x-auto">
          <Table className={isFetching ? 'opacity-60' : undefined}>
            <TableHeader>
              {table.getHeaderGroups().map((group) => (
                <TableRow key={group.id}>
                  {group.headers.map((header) => (
                    <TableHead key={header.id}>
                      {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {table.getRowModel().rows.length ? (
                table.getRowModel().rows.map((row) => (
                  <TableRow
                    key={row.id}
                    className="cursor-pointer hover:bg-slate-50/80"
                    onClick={() => onView(row.original)}
                  >
                    {row.getVisibleCells().map((cell) => (
                      <TableCell key={cell.id}>
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              ) : (
                <TableRow>
                  <TableCell colSpan={columns.length} className="h-28 text-center">
                    No provider connections match this view.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <TablePagination
          page={query.page}
          pageSize={query.pageSize}
          total={total}
          onPageChange={(page) => onQueryChange({ page })}
          onPageSizeChange={(pageSize) => onQueryChange({ pageSize, page: 1 })}
        />
      </CardContent>
    </Card>
  );
}

type IntegrationView = 'apps' | 'connections' | 'auto-call';

const allConnectionsQuery: IntegrationQuery = {
  page: 1,
  pageSize: 100,
  status: 'all',
  sort: 'updated:desc',
  search: '',
};

/** A saved link with list filters still opens the list. */
function initialView(parameters: URLSearchParams): IntegrationView {
  const value = parameters.get('view');
  if (value === 'connections' || value === 'auto-call') return value;
  return !value && ['status', 'q', 'sort', 'page'].some((key) => parameters.has(key))
    ? 'connections'
    : 'apps';
}

function viewQueryString(view: IntegrationView, query: IntegrationQuery) {
  if (view === 'apps') return '';
  if (view === 'auto-call') return 'view=auto-call';
  return ['view=connections', toIntegrationQueryString(query)].filter(Boolean).join('&');
}

export function IntegrationWorkspace({ spec, role }: { spec: PageSpec; role: string }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const workspaceSession = useWorkspaceSession();
  const [query, setQuery] = useState<IntegrationQuery>(() => parseIntegrationQuery(searchParams));
  const [view, setView] = useState<IntegrationView>(() => initialView(searchParams));
  const [openApp, setOpenApp] = useState<string | null>(null);
  const [connectStart, setConnectStart] = useState<ConnectStart | null>(null);
  const [replaceConnection, setReplaceConnection] = useState<IntegrationRecord | null>(null);
  const [mappingConnection, setMappingConnection] = useState<IntegrationRecord | null>(null);
  const [detailConnection, setDetailConnection] = useState<IntegrationRecord | null>(null);
  const [removeConnection, setRemoveConnection] = useState<IntegrationRecord | null>(null);
  const permissionQuery = useQuery({
    queryKey: ['integration-workspace-permissions', ...workspaceQueryScope(workspaceSession)],
    queryFn: fetchIntegrationWorkspacePermissions,
    enabled: !workspaceSession,
  });
  const canView =
    hasWorkspacePermission(workspaceSession, 'integration.view') ||
    hasWorkspacePermission(workspaceSession, 'integration.manage');
  const bootstrapPermissions =
    workspaceSession?.organizationId && canView
      ? {
          organizationId: workspaceSession.organizationId,
          canManage: hasWorkspacePermission(workspaceSession, 'integration.manage'),
          canUseAllBranches: ['ORGANIZATION', 'ALL_BRANCHES'].includes(
            workspaceSession.dataScope ?? '',
          ),
        }
      : undefined;
  const permissions = {
    data: bootstrapPermissions ?? permissionQuery.data,
    isPending: !workspaceSession && permissionQuery.isPending,
    isError: workspaceSession ? !bootstrapPermissions : permissionQuery.isError,
  };
  const queryScope = workspaceQueryScope(workspaceSession);
  useTenantRealtimeInvalidation(permissions.data?.organizationId, [
    { resource: 'integrations', queryKeys: [['integration-workspace']] },
  ]);
  const debouncedSearch = useDebouncedValue(query.search, 300);
  const requestQuery = useMemo(
    () => ({ ...query, search: debouncedSearch }),
    [debouncedSearch, query],
  );
  const workspace = useQuery({
    queryKey: ['integration-workspace', ...queryScope, requestQuery],
    queryFn: () => fetchIntegrationWorkspace(requestQuery),
    enabled: Boolean(permissions.data) && view === 'connections',
    placeholderData: keepPreviousData,
  });
  // The cards show every connection of an app at once, so they do not follow the list filters.
  const apps = useQuery({
    queryKey: ['integration-workspace', ...queryScope, 'apps'],
    queryFn: () => fetchIntegrationWorkspace(allConnectionsQuery),
    enabled: Boolean(permissions.data),
  });
  const options = useQuery({
    queryKey: ['integration-options', permissions.data?.organizationId],
    queryFn: fetchIntegrationOptions,
    enabled: Boolean(permissions.data),
  });
  const testConnection = useMutation({
    mutationFn: (record: IntegrationRecord) =>
      isAiIntegrationProvider(record.provider_key)
        ? testAiProviderConnection(record.organization_id, record.id)
        : testIntegrationConnection(record.organization_id, record.id),
    onSuccess: (_result, record) => {
      toast.add({
        type: 'success',
        title: 'Connection test passed',
        description: `${record.display_name} is working cleanly.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['integration-workspace'] });
    },
    onError: () => {
      toast.add({
        type: 'error',
        title: 'Connection test failed',
        description: 'Reconnect or replace the credential, then try again.',
      });
    },
  });
  const changeQuery = useCallback(
    (next: Partial<IntegrationQuery>) => {
      const updated = { ...query, ...next };
      setQuery(updated);
      replaceQueryString(pathname, viewQueryString('connections', updated));
    },
    [pathname, query],
  );
  const changeView = (next: IntegrationView) => {
    setView(next);
    replaceQueryString(pathname, viewQueryString(next, query));
  };
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['integration-workspace'] });
  }, [queryClient]);

  if (permissions.isPending || ((apps.isPending || options.isPending) && permissions.data))
    return <IntegrationWorkspaceSkeleton />;
  if (permissions.isError || !permissions.data || !apps.data || !options.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Integrations could not be loaded"
          description="Confirm tenant access, the integration permission, and deployed provider migrations."
          onRetry={() => {
            void apps.refetch();
            void options.refetch();
          }}
          retrying={apps.isFetching || options.isFetching}
        />
      </PageShell>
    );

  const callbackStatus = searchParams.get('integration');
  const canSetUpAutoCall = permissions.data.canManage && permissions.data.canUseAllBranches;
  const visibleProviders = providerOptions.filter(
    (provider) =>
      provider.value !== 'telecmi' ||
      // TeleCMI is replaced by the built-in voice server where it runs.
      (role === 'client-admin' && !voiceCallingEnabled),
  );
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Connect WhatsApp, Meta, Google and other apps, for all branches or one at a time."
      />
      {callbackStatus === 'connected' && (
        <Alert>
          <AlertTitle>Provider connected</AlertTitle>
          <AlertDescription>
            Open its card below, press Open next to it, then Map assets to choose which page, form
            or account belongs to which branch.
          </AlertDescription>
        </Alert>
      )}
      {callbackStatus === 'error' && (
        <Alert>
          <AlertTitle>Provider authorization failed</AlertTitle>
          <AlertDescription>
            The request was safely closed. Verify the provider console callback and reconnect.
          </AlertDescription>
        </Alert>
      )}
      <ConnectionLimitNotice />
      <KpiGrid metrics={toMetrics(apps.data.kpis)} />
      <UnderlineTabs
        ariaLabel="Integration views"
        value={view}
        onValueChange={changeView}
        tabs={[
          { value: 'apps', label: 'Apps' },
          { value: 'connections', label: 'Connections', count: apps.data.total },
          ...(canSetUpAutoCall ? [{ value: 'auto-call' as const, label: 'Auto call' }] : []),
        ]}
      />
      {view === 'apps' ? (
        <IntegrationAppCards
          providers={visibleProviders}
          records={apps.data.records}
          branches={options.data.branches}
          onOpen={setOpenApp}
        />
      ) : view === 'auto-call' && canSetUpAutoCall ? (
        // One auto-call setup serves every branch.
        <AutoCallSettingsCard organizationId={permissions.data.organizationId} role={role} />
      ) : workspace.isError ? (
        <ErrorState
          title="Connections could not be loaded"
          description="Try again in a moment."
          onRetry={() => void workspace.refetch()}
          retrying={workspace.isFetching}
        />
      ) : workspace.isPending ? (
        <Skeleton className="h-96 w-full" />
      ) : (
        <IntegrationTable
          records={workspace.data.records}
          total={workspace.data.total}
          query={query}
          isFetching={workspace.isFetching}
          canManage={permissions.data.canManage}
          canManageTelecmi={
            !voiceCallingEnabled && permissions.data.canManage && role === 'client-admin'
          }
          testingId={testConnection.isPending ? (testConnection.variables?.id ?? null) : null}
          onQueryChange={changeQuery}
          onTest={(record) => testConnection.mutate(record)}
          onView={setDetailConnection}
          onMap={setMappingConnection}
          onReplace={setReplaceConnection}
          onRemove={setRemoveConnection}
        />
      )}
      {openApp && (
        <IntegrationAppSheet
          providerKey={openApp}
          label={providerLabel(openApp)}
          records={apps.data.records.filter((record) => record.provider_key === openApp)}
          branches={options.data.branches}
          canManage={permissions.data.canManage}
          canUseAllBranches={permissions.data.canUseAllBranches}
          onClose={() => setOpenApp(null)}
          onOpenConnection={(record) => {
            setOpenApp(null);
            setDetailConnection(record);
          }}
          onConnect={(start) => {
            setOpenApp(null);
            setConnectStart(start);
          }}
        />
      )}
      {connectStart && (
        <ProviderConnectionDialog
          organizationId={permissions.data.organizationId}
          role={role}
          canUseAllBranches={permissions.data.canUseAllBranches}
          existing={null}
          start={connectStart}
          onClose={() => setConnectStart(null)}
          onConnected={refresh}
        />
      )}
      {replaceConnection && (
        <ProviderConnectionDialog
          organizationId={permissions.data.organizationId}
          role={role}
          canUseAllBranches={permissions.data.canUseAllBranches}
          existing={replaceConnection}
          onClose={() => setReplaceConnection(null)}
          onConnected={refresh}
        />
      )}
      {mappingConnection && (
        <ProviderAssetMappingDialog
          organizationId={permissions.data.organizationId}
          connection={mappingConnection}
          onClose={() => setMappingConnection(null)}
          onSaved={refresh}
        />
      )}
      {detailConnection && (
        <ConnectionDetailSheet
          connection={detailConnection}
          canManage={permissions.data.canManage}
          canManageTelecmi={
            !voiceCallingEnabled && permissions.data.canManage && role === 'client-admin'
          }
          testing={testConnection.isPending && testConnection.variables?.id === detailConnection.id}
          onClose={() => setDetailConnection(null)}
          onTest={() => testConnection.mutate(detailConnection)}
          onMap={() => {
            setDetailConnection(null);
            setMappingConnection(detailConnection);
          }}
          onReplace={() => {
            setDetailConnection(null);
            setReplaceConnection(detailConnection);
          }}
          onRemove={() => {
            setDetailConnection(null);
            setRemoveConnection(detailConnection);
          }}
        />
      )}
      {removeConnection && (
        <RemoveConnectionDialog
          connection={removeConnection}
          onClose={() => setRemoveConnection(null)}
          onRemoved={() => {
            toast.add({ type: 'success', title: `${removeConnection.display_name} removed` });
            setRemoveConnection(null);
            refresh();
          }}
        />
      )}
    </PageShell>
  );
}
