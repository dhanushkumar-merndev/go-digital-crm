import { z } from 'zod';
import type { PortalEmailRule, PortalPollInterval } from '@/lib/providers/portal-email-parser';
import { createClient } from '@/lib/supabase/client';
import type { WebsiteWidgetConfig } from '@/lib/providers/website-lead-adapter';
import { buildOAuthStartPayload, type OAuthStartInput } from './integration-oauth-connection';
import {
  integrationSortOptions,
  toIntegrationSearchTerm,
  type IntegrationQuery,
} from './integration-workspace-query';

export type IntegrationProviderKey =
  | 'meta'
  | 'google_ads'
  | 'google_business_profile'
  | 'linkedin'
  | 'youtube'
  | 'x'
  | 'whatsapp_cloud'
  | 'whatsapp_personal_baileys'
  | 'openrouter'
  | 'google_ai'
  | 'groq'
  | 'telecmi'
  | 'indiamart'
  | 'carwale'
  | 'cardekho'
  | 'justdial'
  | 'msg91'
  | 'digitaladd'
  | 'brevo'
  | 'meta_ads'
  | 'website';
export type IntegrationScopeMode = 'ONE_BRANCH' | 'SELECTED_BRANCHES' | 'ALL_BRANCHES';

export type IntegrationRecord = {
  id: string;
  organization_id: string;
  provider_key: IntegrationProviderKey | string;
  display_name: string;
  scope_mode: IntegrationScopeMode;
  status: string;
  external_account_id: string | null;
  last_tested_at: string | null;
  last_sync_at: string | null;
  last_error_code: string | null;
  created_at: string;
  updated_at: string;
  mapped_branch_ids: string[];
  default_inbound_branch_id: string | null;
  default_team_id: string | null;
  connection_config: {
    connection_type?: string;
    /** Meta Ads: the ad account's digits, without act_. */
    ad_account_id?: string;
    capabilities?: string[];
    default_user_id?: string;
    caller_id_label?: string | null;
    inbound_route?: 'PARALLEL_USERS' | 'IVR' | 'TEAM';
    outbound_call_mode?: 'WEBRTC' | 'FOLLOW_ME';
    parallel_agents?: Array<{ user_id: string; phone: string }>;
    ivr_name?: string | null;
    team_name?: string | null;
    known_caller_routing?: boolean;
    inbound_greeting_file?: string | null;
    ai_stream_enabled?: boolean;
    ai_stream_ws_url?: string | null;
    app_id?: string;
    graph_api_version?: string;
    page_id?: string;
    subscription_status?: string;
    instagram_username?: string | null;
    /** Official WhatsApp: whose Meta app delivers the webhook, and its callback URL. */
    webhook_mode?: 'DEALERSHIP_APP' | 'PLATFORM_APP';
    /** Official WhatsApp: not a secret, shown when the connection is edited. */
    whatsapp_business_account_id?: string;
    webhook_url?: string;
    /** Portal email inbox (Justdial / CarWale / CarDekho / IndiaMART). Absent on
     * the legacy webhook connections of the same providers. */
    ingest_mode?: 'EMAIL_INBOX';
    imap_host?: string;
    imap_port?: number;
    sender_domains?: string[];
    poll_interval_minutes?: PortalPollInterval;
    parse_rules?: PortalEmailRule[];
    mailbox_source_connection_id?: string | null;
    /** MSG91: the default sender id, when one was set. DigitalAdd: always set. */
    sender_id?: string | null;
    /** DigitalAdd: the DLT principal entity id. */
    entity_id?: string | null;
    /** DigitalAdd: false while the panel is reached over plain HTTP. */
    secure_transport?: boolean;
    account_email?: string | null;
    /** Website chat & Lead API: the widget's public key and its settings. */
    public_key?: string;
    widget?: WebsiteWidgetConfig;
    models?: {
      text_model?: string;
      image_model?: string;
      transcription_model?: string;
      analysis_model?: string;
    };
  };
};

export type IntegrationKpis = {
  connected: number;
  healthy: number;
  attention: number;
  events_today: number;
};

export type IntegrationWorkspacePermissions = {
  organizationId: string;
  canManage: boolean;
  canUseAllBranches: boolean;
};

export type IntegrationOptions = {
  branches: Array<{ id: string; name: string; google_review_url?: string | null }>;
  teams: Array<{ id: string; branch_id: string; name: string }>;
};

type IntegrationMapping = {
  connected_account_id: string;
  branch_id: string;
  team_id: string | null;
  external_resource_type: string | null;
};

export async function fetchIntegrationWorkspacePermissions(): Promise<IntegrationWorkspacePermissions> {
  const supabase = createClient();
  const contextResponse = await supabase.rpc('get_access_context');
  if (contextResponse.error) throw contextResponse.error;
  const context = contextResponse.data as {
    destination?: string;
    organization_id?: string;
    data_scope?: string;
  } | null;
  if (context?.destination !== 'CRM' || !context.organization_id)
    throw new Error('CRM_ACCESS_CONTEXT_UNAVAILABLE');
  const organizationId = context.organization_id;
  const [view, manage] = await Promise.all(
    ['integration.view', 'integration.manage'].map((target_permission) =>
      supabase.rpc('authorize_action', {
        target_organization_id: organizationId,
        target_permission,
        target_branch_id: null,
      }),
    ),
  );
  if (view.error) throw view.error;
  if (manage.error) throw manage.error;
  if (!view.data && !manage.data) throw new Error('INTEGRATION_VIEW_DENIED');
  return {
    organizationId,
    canManage: Boolean(manage.data),
    canUseAllBranches: ['ORGANIZATION', 'ALL_BRANCHES'].includes(context.data_scope ?? ''),
  };
}

export async function fetchIntegrationWorkspace(query: IntegrationQuery) {
  const supabase = createClient();
  const sort = integrationSortOptions[query.sort];
  let listQuery = supabase
    .from('connected_accounts')
    .select(
      'id,organization_id,provider_key,display_name,scope_mode,status,external_account_id,last_tested_at,last_sync_at,last_error_code,created_at,updated_at,default_team_id,connection_config',
      { count: 'exact' },
    )
    .is('deleted_at', null)
    .order(sort.column, { ascending: sort.ascending })
    .order('id', { ascending: sort.ascending })
    .range((query.page - 1) * query.pageSize, query.page * query.pageSize - 1);
  if (query.status === 'connected') listQuery = listQuery.eq('status', 'CONNECTED');
  if (query.status === 'authorizing')
    listQuery = listQuery.in('status', ['PENDING', 'AUTHORIZING']);
  if (query.status === 'attention')
    listQuery = listQuery.or('status.eq.ERROR,status.eq.DISCONNECTED,last_error_code.not.is.null');
  if (query.search) {
    const term = toIntegrationSearchTerm(query.search);
    if (term)
      listQuery = listQuery.or(
        `display_name.ilike.%${term}%,provider_key.ilike.%${term}%,external_account_id.ilike.%${term}%`,
      );
  }
  const [listResponse, kpiResponse] = await Promise.all([
    listQuery,
    supabase.rpc('get_integration_workspace_kpis'),
  ]);
  if (listResponse.error) throw listResponse.error;
  if (kpiResponse.error) throw kpiResponse.error;
  const rawRecords = (listResponse.data ?? []) as Array<
    Omit<IntegrationRecord, 'mapped_branch_ids' | 'default_inbound_branch_id'>
  >;
  const ids = rawRecords.map((record) => record.id);
  let mappings: IntegrationMapping[] = [];
  if (ids.length) {
    const mappingResponse = await supabase
      .from('integration_branch_mappings')
      .select('connected_account_id,branch_id,team_id,external_resource_type')
      .in('connected_account_id', ids)
      .is('deleted_at', null);
    if (mappingResponse.error) throw mappingResponse.error;
    mappings = mappingResponse.data as IntegrationMapping[];
  }
  const rawKpis = (kpiResponse.data?.[0] ?? {}) as Partial<
    Record<keyof IntegrationKpis, string | number | null>
  >;
  return {
    records: rawRecords.map((record) => {
      const connectionMappings = mappings.filter(
        (mapping) => mapping.connected_account_id === record.id,
      );
      const inbound = connectionMappings.find((mapping) =>
        ['WHATSAPP_PHONE_NUMBER', 'META_PAGE'].includes(mapping.external_resource_type ?? ''),
      );
      return {
        ...record,
        mapped_branch_ids: [...new Set(connectionMappings.map((mapping) => mapping.branch_id))],
        default_inbound_branch_id: inbound?.branch_id ?? null,
        default_team_id: record.default_team_id ?? inbound?.team_id ?? null,
      };
    }),
    total: listResponse.count ?? 0,
    kpis: {
      connected: Number(rawKpis.connected ?? 0),
      healthy: Number(rawKpis.healthy ?? 0),
      attention: Number(rawKpis.attention ?? 0),
      events_today: Number(rawKpis.events_today ?? 0),
    } satisfies IntegrationKpis,
  };
}

export async function fetchIntegrationOptions(): Promise<IntegrationOptions> {
  const supabase = createClient();
  const [branches, teams] = await Promise.all([
    supabase.from('branches').select('id,name,google_review_url').eq('active', true).order('name'),
    supabase.from('teams').select('id,branch_id,name').eq('active', true).order('name'),
  ]);
  if (branches.error) throw branches.error;
  if (teams.error) throw teams.error;
  return {
    branches: branches.data as IntegrationOptions['branches'],
    teams: teams.data as IntegrationOptions['teams'],
  };
}

type EdgeEnvelope<T> = {
  ok: boolean;
  data: T | null;
  error: { code: string; message: string } | null;
};

export class IntegrationRequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'IntegrationRequestError';
    this.code = code;
  }
}

// supabase-js turns any non-2xx into a FunctionsHttpError whose body it never
// parses, which would drop the reason the Edge Function took the trouble to
// return. Reading the attached Response keeps that reason on screen.
async function readEdgeErrorBody(error: unknown) {
  const context = (error as { context?: unknown } | null)?.context;
  if (!(context instanceof Response)) return null;
  const parsed = await context
    .clone()
    .json()
    .catch(() => null);
  const envelopeError = (parsed as EdgeEnvelope<unknown> | null)?.error;
  if (!envelopeError?.code || typeof envelopeError.message !== 'string') return null;
  return new IntegrationRequestError(envelopeError.code, envelopeError.message);
}

export async function invokeIntegrationFunction<T>(name: string, body: Record<string, unknown>) {
  const { data, error } = await createClient().functions.invoke<EdgeEnvelope<T>>(name, { body });
  if (error) throw (await readEdgeErrorBody(error)) ?? error;
  if (!data?.ok || !data.data)
    throw new IntegrationRequestError(
      data?.error?.code ?? 'INTEGRATION_REQUEST_FAILED',
      data?.error?.message ?? 'The integration request failed.',
    );
  return data.data;
}

export function startOAuthConnection(input: OAuthStartInput) {
  return invokeIntegrationFunction<{ authorization_url: string; connection_id: string }>(
    'integration-oauth-start',
    buildOAuthStartPayload(input),
  );
}

export function connectWhatsApp(input: {
  organizationId: string;
  connectionId?: string;
  displayName: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  defaultInboundBranchId: string;
  defaultTeamId?: string;
  phoneNumberId: string;
  whatsappBusinessAccountId: string;
  accessToken: string;
  appSecret: string;
  webhookVerifyToken: string;
}) {
  return invokeIntegrationFunction<{
    connection_id: string;
    webhook_url: string;
    webhook_mode: 'DEALERSHIP_APP' | 'PLATFORM_APP';
    webhook_subscription?: 'SUBSCRIBED' | 'PENDING';
  }>('integration-connect-whatsapp', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    display_name: input.displayName,
    scope_mode: input.scopeMode,
    branch_ids: input.branchIds,
    default_inbound_branch_id: input.defaultInboundBranchId,
    default_team_id: input.defaultTeamId,
    phone_number_id: input.phoneNumberId,
    whatsapp_business_account_id: input.whatsappBusinessAccountId,
    access_token: input.accessToken,
    app_secret: input.appSecret,
    webhook_verify_token: input.webhookVerifyToken,
  });
}

export function connectMetaDirect(input: {
  organizationId: string;
  connectionId?: string;
  displayName: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  defaultBranchId: string;
  defaultTeamId: string;
  appId: string;
  appSecret: string;
  graphApiVersion: string;
  pageId: string;
  pageAccessToken: string;
  webhookVerifyToken: string;
}) {
  return invokeIntegrationFunction<{
    connection_id: string;
    account_label: string;
    status: string;
    subscription_status: 'SUBSCRIBED' | 'PENDING';
    webhook_url: string;
    /** Messenger replies: the token carries pages_messaging. */
    messenger?: boolean;
    /** Instagram Direct: the Page's linked Instagram account, when the token allows it. */
    instagram_account_id?: string | null;
  }>('integration-connect-meta', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    display_name: input.displayName,
    scope_mode: input.scopeMode,
    branch_ids: input.branchIds,
    default_branch_id: input.defaultBranchId,
    default_team_id: input.defaultTeamId,
    app_id: input.appId,
    app_secret: input.appSecret,
    graph_api_version: input.graphApiVersion,
    page_id: input.pageId,
    page_access_token: input.pageAccessToken,
    webhook_verify_token: input.webhookVerifyToken,
  });
}

export function connectIndiaMart(input: {
  organizationId: string;
  connectionId?: string;
  displayName: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  defaultTeamId?: string;
  mobile: string;
  crmKey: string;
}) {
  return invokeIntegrationFunction<{
    connection_id: string;
    account_label: string;
    status: string;
    webhook_url: string;
  }>('integration-connect-indiamart', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    display_name: input.displayName,
    scope_mode: input.scopeMode,
    branch_ids: input.branchIds,
    default_team_id: input.defaultTeamId,
    mobile: input.mobile,
    crm_key: input.crmKey,
  });
}

export function connectCarWale(input: {
  organizationId: string;
  connectionId?: string;
  displayName: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  defaultTeamId?: string;
  dealerId: string;
  apiKey: string;
}) {
  return invokeIntegrationFunction<{
    connection_id: string;
    account_label: string;
    status: string;
    webhook_url: string;
  }>('integration-connect-carwale', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    display_name: input.displayName,
    scope_mode: input.scopeMode,
    branch_ids: input.branchIds,
    default_team_id: input.defaultTeamId,
    dealer_id: input.dealerId,
    api_key: input.apiKey,
  });
}

/**
 * Tenant DigitalAdd SMS account. The server proves the API key, client ID and IP lock with a
 * balance check (no SMS is sent) before saving; the key and client ID are stored encrypted
 * and never returned. Blank key fields on an existing connection keep the stored values.
 */
export function connectDigitalAdd(input: {
  organizationId: string;
  connectionId?: string;
  displayName: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  apiKey: string;
  clientId: string;
  senderId: string;
  entityId: string;
}) {
  return invokeIntegrationFunction<{
    connection_id: string;
    provider_key: 'digitaladd';
    status: string;
    tested_at: string | null;
    secure_transport: boolean;
    credits: number;
  }>('integration-connect-digitaladd', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    display_name: input.displayName,
    scope_mode: input.scopeMode,
    branch_ids: input.branchIds,
    api_key: input.apiKey,
    client_id: input.clientId,
    sender_id: input.senderId,
    entity_id: input.entityId,
  });
}

/**
 * Tenant MSG91 account for template SMS. With a test mobile and an approved
 * template id, one real SMS is sent before the connection is saved.
 */
export function connectMsg91(input: {
  organizationId: string;
  connectionId?: string;
  displayName: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  authkey: string;
  senderId?: string;
  testMobile?: string;
  testTemplateId?: string;
}) {
  return invokeIntegrationFunction<{
    connection_id: string;
    provider_key: 'msg91';
    status: string;
    tested_at: string | null;
  }>('integration-connect-msg91', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    display_name: input.displayName,
    scope_mode: input.scopeMode,
    branch_ids: input.branchIds,
    authkey: input.authkey,
    sender_id: input.senderId ?? '',
    test_mobile: input.testMobile ?? '',
    test_template_id: input.testTemplateId ?? '',
  });
}

export function connectBrevo(input: {
  organizationId: string;
  connectionId?: string;
  displayName: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  apiKey: string;
}) {
  return invokeIntegrationFunction<{
    connection_id: string;
    provider_key: 'brevo';
    status: string;
    tested_at: string | null;
  }>('integration-connect-brevo', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    display_name: input.displayName,
    scope_mode: input.scopeMode,
    branch_ids: input.branchIds,
    api_key: input.apiKey || undefined,
    test_connection: true,
  });
}

/**
 * A Meta ad account for campaign KPIs and funds. The server reads the account and its insights
 * with Meta before saving, so a token without ads_read on it is refused here.
 */
export function connectMetaAds(input: {
  organizationId: string;
  connectionId?: string;
  displayName: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  adAccountId: string;
  accessToken: string;
  appSecret: string;
  /** Use the system user token saved in the WhatsApp Business connection. */
  reuseWhatsappToken: boolean;
}) {
  return invokeIntegrationFunction<{
    connection_id: string;
    account_name: string | null;
    currency: string;
    account_status: number | null;
  }>('integration-connect-meta-ads', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    display_name: input.displayName,
    scope_mode: input.scopeMode,
    branch_ids: input.branchIds,
    ad_account_id: input.adAccountId,
    access_token: input.accessToken || undefined,
    app_secret: input.appSecret || undefined,
    reuse_whatsapp_token: input.reuseWhatsappToken && !input.accessToken,
  });
}

export function connectCarDekho(input: {
  organizationId: string;
  connectionId?: string;
  displayName: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  defaultTeamId?: string;
  dealerId: string;
  apiKey: string;
}) {
  return invokeIntegrationFunction<{
    connection_id: string;
    account_label: string;
    status: string;
    webhook_url: string;
  }>('integration-connect-cardekho', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    display_name: input.displayName,
    scope_mode: input.scopeMode,
    branch_ids: input.branchIds,
    default_team_id: input.defaultTeamId,
    dealer_id: input.dealerId,
    api_key: input.apiKey,
  });
}

export function connectJustdial(input: {
  organizationId: string;
  connectionId?: string;
  displayName: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  defaultTeamId?: string;
  vendorMobile: string;
  apiKey: string;
}) {
  return invokeIntegrationFunction<{
    connection_id: string;
    account_label: string;
    status: string;
    webhook_url: string;
  }>('integration-connect-justdial', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    display_name: input.displayName,
    scope_mode: input.scopeMode,
    branch_ids: input.branchIds,
    default_team_id: input.defaultTeamId,
    vendor_mobile: input.vendorMobile,
    api_key: input.apiKey,
  });
}

export function connectTelecmi(input: {
  organizationId: string;
  connectionId?: string;
  displayName: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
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
}) {
  return invokeIntegrationFunction<{
    connection_id: string;
    tested_at: string;
    webhook_url: string;
    call_flow_url: string;
  }>('integration-connect-telecmi', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    display_name: input.displayName,
    scope_mode: input.scopeMode,
    branch_ids: input.branchIds,
    app_id: input.appId,
    app_secret: input.appSecret || undefined,
    default_user_id: input.defaultUserId,
    caller_id: input.callerId,
    inbound_route: input.inboundRoute,
    outbound_call_mode: input.outboundCallMode,
    parallel_agents: input.parallelAgents,
    ivr_name: input.ivrName,
    team_name: input.teamName,
    known_caller_routing: input.knownCallerRouting,
    inbound_greeting_file: input.inboundGreetingFile,
    ai_stream_enabled: input.aiStreamEnabled,
    ai_stream_ws_url: input.aiStreamWsUrl,
  });
}

export function provisionTelecmiAgent(input: {
  organizationId: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  appId: number;
  appSecret: string;
  extension: string;
  name: string;
  phone: string;
  password: string;
}) {
  return invokeIntegrationFunction<{ user_id: string; extension: number; phone: string }>(
    'integration-telecmi-provision-agent',
    {
      organization_id: input.organizationId,
      scope_mode: input.scopeMode,
      branch_ids: input.branchIds,
      app_id: input.appId,
      app_secret: input.appSecret,
      extension: input.extension,
      name: input.name,
      phone: input.phone,
      password: input.password,
    },
  );
}

/** AI providers connected with an API key and model names (text, image, analysis). */
export const aiIntegrationProviderKeys = ['openrouter', 'google_ai', 'groq'] as const;
export type AiIntegrationProviderKey = (typeof aiIntegrationProviderKeys)[number];
export function isAiIntegrationProvider(value: string): value is AiIntegrationProviderKey {
  return (aiIntegrationProviderKeys as readonly string[]).includes(value);
}

export function connectAiProvider(input: {
  organizationId: string;
  connectionId?: string;
  providerKey: AiIntegrationProviderKey;
  displayName: string;
  scopeMode: IntegrationScopeMode;
  branchIds: string[];
  textModel?: string;
  imageModel?: string;
  transcriptionModel?: string;
  analysisModel?: string;
  apiKey: string;
}) {
  return invokeIntegrationFunction<{
    connection_id: string;
    provider_key: string;
    models: { text_model?: string; image_model?: string };
    tested_at: string;
  }>('ai-provider-connect', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    provider_key: input.providerKey,
    display_name: input.displayName,
    scope_mode: input.scopeMode,
    branch_ids: input.branchIds,
    text_model: input.textModel,
    image_model: input.imageModel,
    transcription_model: input.transcriptionModel,
    analysis_model: input.analysisModel,
    api_key: input.apiKey,
  });
}

export function testIntegrationConnection(organizationId: string, connectionId: string) {
  return invokeIntegrationFunction<{ tested_at: string }>('integration-test', {
    organization_id: organizationId,
    connection_id: connectionId,
  });
}

export type LeadSyncResult = {
  pages: number;
  forms: number;
  found: number;
  queued: number;
  already_received: number;
  truncated: boolean;
  synced_at: string;
};

export function syncProviderLeads(organizationId: string, connectionId: string) {
  return invokeIntegrationFunction<LeadSyncResult>('provider-sync-leads', {
    organization_id: organizationId,
    connection_id: connectionId,
  });
}

export function testAiProviderConnection(organizationId: string, connectionId: string) {
  return invokeIntegrationFunction<{ tested_at: string }>('ai-provider-test', {
    organization_id: organizationId,
    connection_id: connectionId,
  });
}

export type ProviderAsset = {
  id: string;
  type:
    | 'META_PAGE'
    | 'INSTAGRAM_ACCOUNT'
    | 'GOOGLE_ADS_CUSTOMER'
    | 'GOOGLE_ADS_CAMPAIGN'
    | 'GOOGLE_ADS_LEAD_FORM'
    | 'GBP_LOCATION';
  label: string;
  parent_id?: string;
  /** A Business Profile location carries its Google write-a-review link here. */
  metadata?: { review_url?: string | null };
};

export type ProviderAssetMapping = {
  branch_id: string;
  team_id: string | null;
  external_resource_type: ProviderAsset['type'];
  external_resource_id: string;
};

export function fetchProviderAssets(
  organizationId: string,
  connectionId: string,
  parentAssetId?: string,
) {
  return invokeIntegrationFunction<{
    assets: ProviderAsset[];
    selected_mappings: ProviderAssetMapping[];
  }>('integration-assets-list', {
    organization_id: organizationId,
    connection_id: connectionId,
    parent_asset_id: parentAssetId,
  });
}

export function saveProviderAssetMappings(input: {
  organizationId: string;
  connectionId: string;
  parentAssetId?: string;
  mappings: Array<{
    asset_type: ProviderAsset['type'];
    asset_id: string;
    branch_id: string;
    team_id: string | null;
  }>;
}) {
  return invokeIntegrationFunction<{ mapped_assets: number }>('integration-assets-map', {
    organization_id: input.organizationId,
    connection_id: input.connectionId,
    parent_asset_id: input.parentAssetId,
    mappings: input.mappings,
  });
}

/** Puts a mapped Business Profile listing's review link on its showroom, replacing the old one. */
export async function replaceBranchReviewUrlFromListing(input: {
  connectionId: string;
  locationId: string;
  branchId: string;
}) {
  const supabase = createClient();
  const { error } = await supabase.rpc('replace_branch_review_url_from_gbp', {
    target_connected_account_id: input.connectionId,
    target_location_id: input.locationId,
    target_branch_id: input.branchId,
  });
  if (error) throw error;
}

const removalImpactSchema = z.object({
  leads_30_days: z.coerce.number(),
  conversations: z.coerce.number(),
  scheduled_posts: z.coerce.number(),
  api_keys: z.coerce.number(),
});

/** What stops when a connection is removed. */
export async function fetchConnectionRemovalImpact(connectionId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_connection_removal_impact', {
    target_connection_id: connectionId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return removalImpactSchema.parse(data);
}

/** Deletes the saved key and closes the connection. Its old leads and chats stay. */
export async function removeIntegrationConnection(input: {
  connectionId: string;
  reason: string;
  requestId: string;
}) {
  const { error } = await createClient().rpc('remove_integration_connection', {
    target_connection_id: input.connectionId,
    target_reason: input.reason,
    target_request_id: input.requestId,
  });
  if (error) throw error;
}
