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
  /** What the organisation was charged, GST included; null until priced. */
  charge: number | null;
  charge_pending: boolean;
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
  /** Platform fee, ₹ per minute. */
  rate_per_min: number;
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
}

export interface KnowledgeBase {
  id: string;
  name: string;
  created_at: string;
  documents: number;
  ready_documents: number;
  chunks: number;
  size_bytes: number;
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
