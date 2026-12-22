/** Shapes returned by the voice server /v1 API (copied from voice-frontend/src/lib/types.ts). */

export type CallStatus =
  'queued' | 'ringing' | 'in_progress' | 'completed' | 'failed' | 'no_answer' | 'busy';

export interface CallSummary {
  call_id: string;
  status: CallStatus;
  to: string;
  lead_name: string;
  agent_id: string | null;
  agent_name: string | null;
  language: string;
  detected_language: string | null;
  created_at: string;
  answered_at: string | null;
  ended_at: string | null;
  duration_secs: number | null;
  end_reason: string | null;
  in_progress: boolean;
  interest_level: string | null;
  summary: string | null;
  appointments: number;
  voice_to_voice_p50_ms: number | null;
  review_score: number | null;
  rating: Rating | null;
  /** How the caller behaved, 1-5 stars (1-2: abusive language, flagged). */
  caller_rating: number | null;
  caller_rating_reason: string | null;
  /** What the organisation was charged, GST included; null until priced, absent for a role that
   * may not see money. */
  charge?: number | null;
  charge_pending?: boolean;
  direction: CallDirection;
  handled_by: HandledBy;
  /** The last menu option the caller pressed (inbound). */
  ivr_label: string | null;
  /** The staff member who talked to the customer. */
  staff_name: string | null;
  /** Real cost: platform admin only. */
  cost_excl_gst?: number;
  cost_incl_gst?: number;
  telephony_pending?: boolean;
}

export type CallDirection = 'outbound' | 'inbound';
export type HandledBy = 'ai' | 'staff' | 'ivr';

/** One step through the IVR: a key pressed (or none) in a menu. */
export interface IvrStep {
  menu: string;
  digit: string | null;
  label: string | null;
  at_ms: number;
}

export interface CallList {
  total: number;
  limit: number;
  offset: number;
  calls: CallSummary[];
}
export type ChargeKind = 'ai' | 'staff' | 'ivr';

export interface ChargeLine {
  kind: ChargeKind;
  label: string;
  secs: number;
  billed_secs: number;
  /** Platform fee, ₹ per minute. Like `cost` and `fee`, sent to the Super Admin only. */
  rate_per_min?: number;
  /** Real cost share (phone + AI), ₹ before GST. Missing on calls charged before cost-plus billing. */
  cost?: number;
  /** Platform fee, ₹ before GST. */
  fee?: number;
  /** Cost + fee, ₹ before GST. */
  amount: number;
}

/** What the organisation pays for a call. */
export interface CallCharge {
  /** GST included; null while the call is live or not yet priced. */
  total: number | null;
  pending: boolean;
  lines: ChargeLine[];
  pulse_secs?: number;
  /** Real cost (phone + AI) included, before GST. Missing on calls charged before cost-plus billing. */
  cost?: number;
  /** Platform fees included, before GST. */
  fee?: number;
  subtotal?: number;
  gst_percent?: number;
  gst?: number;
  /** Placed before billing started: not charged. */
  before_billing?: boolean;
}

/** A person's verdict on a call: 1 good, -1 bad. */
export type Rating = 1 | -1;
export type FieldKind = 'text' | 'number' | 'date' | 'boolean' | 'choice';

export interface LeadField {
  key: string;
  label: string;
  description: string;
  type: FieldKind;
  options?: string[];
  required: boolean;
}

export interface Agent {
  id: string;
  name: string;
  description: string;
  prompt: string;
  greeting: string | null;
  knowledge_base_id: string | null;
  language: string;
  voice: string | null;
  booking: boolean;
  max_duration_secs: number | null;
  fields: LeadField[];
  created_at: string;
  updated_at: string;
  calls?: number;
  last_call_at?: string | null;
  avg_review_score?: number | null;
  /** Lessons waiting for approval. */
  suggested_lessons?: number;
  /** TTS model of `voice`; null for each language's own voice. */
  tts_model?: string | null;
  /** What its calls were charged, GST included. */
  calls_charged_inr?: number;
  /** Times its prompt was edited with AI. */
  ai_edits?: number;
}

export interface KnowledgeBase {
  id: string;
  name: string;
  created_at: string;
  documents: number;
  ready_documents: number;
  chunks: number;
  size_bytes: number;
  /** What AI clean-up of this knowledge base has cost (₹). */
  ai_cost_inr?: number;
}

export type KbDocumentStatus = 'pending' | 'processing' | 'ready' | 'failed';

export interface KbDocument {
  id: string;
  filename: string;
  status: KbDocumentStatus;
  error: string | null;
  size_bytes: number | null;
  chunks: number;
  created_at: string;
  /** The page it came from (website import), or `kb-details:` for typed details. */
  source_url: string | null;
}

export type KbCrawlStatus = 'crawling' | 'optimising' | 'saving' | 'done' | 'failed';

export interface KbCrawl {
  id: string;
  url: string;
  max_pages: number;
  status: KbCrawlStatus;
  pages_found: number;
  pages_saved: number;
  pages_skipped: number;
  error: string | null;
  created_at: string;
  finished_at: string | null;
  pages_optimised: number | null;
  ai_cost_inr: number | null;
  /** Key details (Working hours, Prices…) the site does not state. */
  missing: string[] | null;
}

export interface KbCrawls {
  ai_cost_total_inr: number;
  document_runs: {
    name: string;
    result: string;
    reason: string | null;
    cost_inr: number;
    created_at: string;
  }[];
  crawls: KbCrawl[];
}

export interface KbDetails {
  checklist: string[];
  missing: string[] | null;
  details: Record<string, string>;
}

export type Role = 'super_admin' | 'org_admin' | 'staff';

export interface OrgFeatures {
  ai: boolean;
  ivr: boolean;
  staff_calling: boolean;
  api: boolean;
}

export interface Org {
  id: string;
  name: string;
  slug: string;
  status: 'active' | 'suspended';
  features: OrgFeatures;
  max_concurrent_calls: number;
}

/** GET /v1/me. */
export interface Me {
  /** super_admin | org_admin | staff, or root / api_key for keys. */
  role: Role | 'root' | 'api_key';
  platform: boolean;
  user: {
    id: string;
    username: string;
    display_name: string;
    role: Role;
    phone: string | null;
  } | null;
  scopes: string[] | null;
  org: Org;
  orgs: { id: string; name: string; slug: string; status: string }[] | null;
  api_base_url: string;
  /** Admins get the full account; staff only `mode`, `low` and `blocked`. */
  billing: Partial<BillingAccount> & Pick<BillingAccount, 'mode' | 'low' | 'blocked'>;
}

export type BillingMode = 'prepaid' | 'postpaid';

/** ₹ before GST. */
export interface Rates {
  ai_per_min: number;
  staff_per_min: number;
  ivr_per_min: number;
  /** 60 = per started minute, 1 = per second. */
  pulse_secs: number;
  number_rental_per_month: number;
  gst_percent: number;
}

export interface BillingAccount {
  mode: BillingMode;
  /** Prepaid: money left. Postpaid: negative = owed. */
  balance: number;
  /** Postpaid: how far below zero the balance may go; null = no limit. */
  credit_limit: number | null;
  /** What can still be spent; null = no limit. */
  available: number | null;
  low_balance: number;
  low: boolean;
  blocked: boolean;
  /** Effective rates. */
  rates: Rates;
  /** The organisation's own overrides of the default card. */
  custom_rates: Partial<Rates> | null;
}

export interface MonthUsage {
  month: string;
  charged_calls: number;
  by_kind: {
    kind: ChargeKind;
    label: string;
    calls: number;
    minutes: number;
    billed_minutes: number;
    amount: number;
  }[];
  /** Numbers rented this month and their rent, GST included. */
  numbers: number;
  number_rental: number;
  gst: number;
  total: number;
  credited: number;
}

export interface BillingSummary extends BillingAccount {
  currency: 'INR';
  /** Set aside for calls in progress; not charged yet. */
  held: number;
  this_month: MonthUsage;
}

export type LedgerKind = 'call' | 'number_rental' | 'topup' | 'adjustment';

export interface LedgerEntry {
  id: string;
  kind: LedgerKind;
  /** Signed: charges negative. */
  amount: number;
  balance_after: number;
  note: string;
  at: string;
  call_id: string | null;
  to: string | null;
  lead_name: string | null;
  duration_secs: number | null;
}

export interface LedgerPage {
  total: number;
  limit: number;
  offset: number;
  entries: LedgerEntry[];
}

export interface BillingOverview {
  month: string;
  default_rates: Rates;
  orgs: {
    id: string;
    name: string;
    slug: string;
    status: string;
    account: BillingAccount;
    calls: number;
    charged: number;
    charged_excl_gst: number;
    real_cost_excl_gst: number;
    margin_excl_gst: number;
  }[];
  totals: {
    charged: number;
    charged_excl_gst: number;
    real_cost_excl_gst: number;
    margin_excl_gst: number;
  };
}

export interface User {
  id: string;
  username: string;
  display_name: string;
  role: Role;
  phone: string | null;
  active: boolean;
  last_login_at: string | null;
  created_at: string;
}

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  /** Only in the create response. */
  key?: string;
}

export interface OrgSummary extends Org {
  created_at: string;
  users: number;
  calls_30d: number;
  billing: BillingAccount;
}

/** What happens next on an inbound call (a number's route, a menu key). */
export type IvrAction =
  | { type: 'menu'; id: string }
  | { type: 'agent'; id: string; greeting?: string }
  | { type: 'team'; id: string }
  | { type: 'message'; text: string }
  | { type: 'voicemail'; prompt?: string }
  | { type: 'hangup' };

export interface IvrOption {
  digit: string;
  label: string;
  action: IvrAction;
}

export interface IvrMenu {
  id: string;
  name: string;
  language: string;
  voice: string | null;
  prompt: string;
  options: IvrOption[];
  no_input: IvrAction;
  invalid_text: string;
  repeats: number;
  timeout_secs: number;
  updated_at: string;
}

export interface PhoneNumber {
  id: string;
  org_id: string | null;
  org_name: string | null;
  number: string;
  label: string;
  /** null = calls to it are not answered. */
  route: IvrAction | null;
  updated_at: string;
}

export interface AdminNumbers {
  numbers: PhoneNumber[];
  plivo_configured: boolean;
  answer_url: string;
  hangup_url: string;
}

export interface TeamMember {
  id: string;
  name: string;
  has_phone: boolean;
  active: boolean;
}

export interface Team {
  id: string;
  name: string;
  strategy: 'least_calls' | 'ring_all';
  offer_secs: number;
  phone_ring_secs: number;
  max_wait_secs: number;
  direct_ring: boolean;
  fallback: IvrAction;
  members: TeamMember[];
}

export interface LiveStage {
  name:
    | 'dialing'
    | 'ringing'
    | 'menu'
    | 'queue'
    | 'offered'
    | 'ringing_staff'
    | 'talking'
    | 'ai'
    | 'message'
    | 'voicemail';
  user_id?: string;
  user_name?: string;
  until_ms?: number;
  since_ms: number;
}

export interface LiveCall {
  call_id: string;
  direction: CallDirection;
  number: string;
  name: string;
  business_number: string | null;
  answered_at: string | null;
  agent_name: string | null;
  ivr_label: string | null;
  stage: LiveStage;
}

export interface LiveStaff {
  user_id: string;
  name: string;
  online: boolean;
  busy: 'offered' | 'ringing' | 'on_call' | null;
  call_id: string | null;
  calls_today: number;
  idle_secs: number | null;
}

export interface LiveBoard {
  now_ms: number;
  calls: LiveCall[];
  staff: LiveStaff[];
}

/** A waiting call shown on a staff screen. */
export interface DeskOffer {
  offer_id: string;
  call_id: string;
  caller: string;
  business_number: string;
  label: string | null;
  team: string;
  expires_ms: number;
  secs: number;
}

/** The person's own call, as the desk sees it. */
export interface DeskCallState {
  call_id: string;
  state: 'ringing_you' | 'dialing_customer' | 'connected' | 'missed' | 'ended';
  caller?: string;
  to?: string;
  reason?: string;
  /** Browser clock when the call connected (set by the desk). */
  since_ms?: number;
}

/** One speaker of a TTS model, from the voice server's catalog. */
export interface TtsVoice {
  id: string;
  name: string;
  /** Speaking style ("conversation"); empty for voices that speak every language. */
  style: string;
  languages: string[];
}

export interface TtsModel {
  model: string;
  label: string;
  about: string;
  /** Every voice speaks every language of the model. */
  multilingual: boolean;
  languages: string[];
  inr_per_1k_chars: number;
  voices: TtsVoice[];
  /** Voices Sarvam no longer lists (still usable where already chosen). */
  retired: string[];
}

export type ModelKind = 'stt' | 'llm' | 'tts';

/** A model agents may use, with its cost per minute of a typical call (₹, before GST). */
export interface VoiceModel {
  kind: ModelKind;
  id: string;
  label: string;
  note: string;
  enabled: boolean;
  added: boolean;
  price: Record<string, number> | null;
  per_min_low: number;
  per_min_high: number;
}

/** `GET /v1/options`: what an agent or script may choose. */
export interface VoiceOptions {
  tts_catalog: TtsModel[];
  /** The line a voice says on Play, by language. */
  voice_samples: Record<string, string>;
  models: VoiceModel[];
  model_defaults: {
    stt: string;
    llm: string;
    llm_fallback: string;
    llm_extract: string;
    tts: string;
  };
  default_llm_model: string;
  default_tts_model: string;
  embedding_model_ready: boolean;
}

/** One line of a call transcript. */
export interface TranscriptLine {
  seq: number;
  role: 'user' | 'assistant' | 'tool' | 'staff';
  text: string;
  language: string | null;
  interrupted: boolean;
  at: string;
}

/** What a call cost the platform (₹, before GST unless named). Super Admin only. */
export interface CallCost {
  ai: {
    stt: number;
    stt_retranscribe: number;
    stt_staff: number;
    stt_voicemail: number;
    tts: number;
    tts_greeting: number;
    tts_ivr: number;
    llm: number;
    extraction: number;
    review: number;
    total: number;
  };
  telephony: { call: number | null; billed_secs: number | null; pending: boolean };
  total_excl_gst: number;
  total_incl_gst: number;
  gst_percent: number;
}

export interface CallUsage {
  stt_seconds: number;
  tts_chars: number;
}

/** `GET /v1/calls/{id}`: the parts the CRM shows. */
export interface CallDetail extends Omit<
  CallSummary,
  'caller_rating' | 'caller_rating_reason' | 'charge' | 'charge_pending'
> {
  charge?: CallCharge;
  cost?: CallCost;
  usage?: CallUsage;
  transcript: TranscriptLine[];
  extracted_fields: Record<string, unknown> | null;
  follow_ups: { topic: string; at: string }[];
  /** Short-lived link to the recording; null when there is none. */
  recording_url: string | null;
  caller_rating: number | null;
  caller_rating_reason: string | null;
  caller_flagged: boolean;
  business_number: string | null;
  latency?: {
    turns: number;
    voice_to_voice_ms: LatencyFigure;
    stt_final_ms: LatencyFigure;
    llm_first_token_ms: LatencyFigure;
    tts_first_byte_ms: LatencyFigure;
    per_turn: { turn_seq: number; first_audio_sent_ms: number | null }[];
  };
}

/** Milliseconds: the usual time, and the slowest 1 in 20. */
export interface LatencyFigure {
  p50: number | null;
  p95: number | null;
}

/** `GET /v1/settings/sharing`. */
export interface SharingSettings {
  /** How long a recording link works; 0 = links are off. */
  recording_link_hours: number;
  max_hours: number;
}
