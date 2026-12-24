import * as Crypto from 'expo-crypto';
import { supabase } from '@/lib/supabase';

// Transcription, summary and field suggestions for a call. Processing runs on
// the server worker; the app asks for it (or the user's auto setting does) and
// polls the state. Suggestions are only written after the user reviews them.

export type CallAiJobStatus = 'QUEUED' | 'PROCESSING' | 'RETRY' | 'COMPLETED' | 'FAILED';

export type CallAiState = {
  call_id: string;
  lead_id: string | null;
  phone: string | null;
  call_source: string;
  recording_ready: boolean;
  job: {
    id: string;
    status: CallAiJobStatus;
    safe_error_code: string | null;
    updated_at: string;
    completed_at: string | null;
  } | null;
  transcript_status: string | null;
  has_summary: boolean;
  extraction_run_id: string | null;
  can_request: boolean;
  can_regenerate: boolean;
  can_create_lead: boolean;
  auto_process: boolean;
  /** Price of the known call length; null until the length is known. */
  estimated_credits?: number | null;
};

export type CallAiFieldKey =
  | 'customer_name'
  | 'phone'
  | 'email'
  | 'interested_model'
  | 'lifecycle_status'
  | 'temperature'
  | 'next_followup_at'
  | 'lost_reason'
  | 'variant'
  | 'budget_max'
  | 'purchase_timeline'
  | 'finance_required'
  | 'exchange_required'
  | 'test_drive_required'
  | 'competitors';

export type CallAiField = {
  field_key: CallAiFieldKey;
  suggested_value: unknown;
  current_value: unknown;
  decision: 'PENDING' | 'APPLIED' | 'REJECTED' | 'EDITED';
  applied_value: unknown;
  /** AI put this value in an empty field and it is still there. */
  filled_by_ai?: boolean;
};

export type CallAiReview = {
  call: {
    id: string;
    lead_id: string | null;
    customer_name: string;
    phone: string;
    interested_model: string | null;
    started_at: string;
    duration_seconds: number | null;
  };
  summary: string | null;
  extraction: { id: string; status: string; created_at: string; fields: CallAiField[] } | null;
};

export type CallAiDecision = {
  field_key: CallAiFieldKey;
  decision: 'APPLIED' | 'REJECTED' | 'EDITED';
  value?: unknown;
};

export type CallAiPreferences = { auto_process: boolean; auto_sync: boolean };

export const callAiFieldLabels: Record<CallAiFieldKey, string> = {
  customer_name: 'Customer name',
  phone: 'Phone',
  email: 'Email',
  interested_model: 'Interested model',
  lifecycle_status: 'Lead stage',
  temperature: 'Temperature',
  next_followup_at: 'Next follow-up',
  lost_reason: 'Lost reason',
  variant: 'Variant',
  budget_max: 'Budget',
  purchase_timeline: 'Buying timeline',
  finance_required: 'Needs finance',
  exchange_required: 'Has exchange',
  test_drive_required: 'Wants test drive',
  competitors: 'Also considering',
};

const yesNoFields = new Set<CallAiFieldKey>([
  'finance_required',
  'exchange_required',
  'test_drive_required',
]);

export function isCallAiRunning(state: CallAiState | null) {
  return Boolean(state?.job && ['QUEUED', 'PROCESSING', 'RETRY'].includes(state.job.status));
}

export async function fetchCallAiState(callId: string) {
  const { data, error } = await supabase.rpc('get_call_ai_processing_state', {
    target_call_id: callId,
  });
  if (error || !data) throw error ?? new Error('CALL_AI_STATE_UNAVAILABLE');
  return data as CallAiState;
}

export async function requestCallAiProcessing(callId: string, regenerate = false) {
  const { data, error } = await supabase.rpc('request_call_ai_processing', {
    target_call_id: callId,
    target_regenerate: regenerate,
  });
  if (error) throw error;
  return data as { job_id: string; status: CallAiJobStatus; queued: boolean };
}

export async function fetchCallAiReview(callId: string) {
  const { data, error } = await supabase.rpc('get_ai_call_field_review', {
    target_call_id: callId,
  });
  if (error || !data) throw error ?? new Error('CALL_AI_REVIEW_UNAVAILABLE');
  return data as CallAiReview;
}

export type AiFilledField = {
  field_key: CallAiFieldKey;
  extraction_run_id: string;
  call_started_at: string | null;
};

/** Fields of a lead that still hold what AI took from a call. Only a mark, so it never blocks the lead. */
export async function fetchAiFilledFields(leadId: string): Promise<AiFilledField[]> {
  const { data, error } = await supabase.rpc('get_lead_ai_filled_fields', {
    target_lead_id: leadId,
  });
  return error || !data ? [] : (data as AiFilledField[]);
}

export async function undoAiFilledField(extractionRunId: string, fieldKey: CallAiFieldKey) {
  const { error } = await supabase.rpc('undo_ai_filled_field', {
    target_extraction_run_id: extractionRunId,
    target_field_key: fieldKey,
  });
  if (error) throw error;
}

/** What `call-recording-result` reports, in one answer for one call. */
export type CallRecordingResultState =
  | 'NO_RECORDING'
  | 'RECORDING_FAILED'
  | 'RECORDING_PENDING'
  | 'NOT_REQUESTED'
  | 'PROCESSING'
  | 'READY'
  | 'FAILED';

export type CallRecordingResult = CallAiReview & {
  state: CallRecordingResultState | (string & {});
  recording: {
    id: string;
    object_file_id: string | null;
    status: string;
    source: string;
    duration_seconds: number | null;
    failure_code: string | null;
    created_at: string;
  } | null;
  processing: {
    id: string;
    status: CallAiJobStatus | 'WAITING_PROVIDER';
    safe_error_code: string | null;
    attempts: number;
    credits_consumed: number;
    requested_at: string;
    completed_at: string | null;
  } | null;
  /** A five-minute link to the recording; null until the recording is stored. */
  audio: {
    download_url: string;
    expires_at: string;
    file_name: string;
    mime_type: string | null;
    size_bytes: number;
  } | null;
  audio_error: string | null;
};

/**
 * Audio link, transcript, summary and suggested lead fields for an uploaded recording.
 * Poll it after an upload until `state` is READY or FAILED; it never starts the AI.
 */
export async function fetchCallRecordingResult(callId: string) {
  const { data, error } = await supabase.functions.invoke<{
    ok: boolean;
    data: CallRecordingResult | null;
    error: { code: string; message: string } | null;
  }>('call-recording-result', { body: { call_id: callId } });
  if (error || !data?.ok || !data.data)
    throw error ?? new Error(data?.error?.code ?? 'CALL_RECORDING_RESULT_UNAVAILABLE');
  return data.data;
}

export async function reviewCallAiFields(extractionRunId: string, decisions: CallAiDecision[]) {
  const { data, error } = await supabase.rpc('review_ai_call_fields', {
    target_extraction_run_id: extractionRunId,
    target_decisions: decisions,
    target_request_id: Crypto.randomUUID(),
  });
  if (error) throw error;
  return data as { lead_id: string; accepted_fields: string[] };
}

export async function createLeadFromCallReview(input: {
  callId: string;
  customerName: string;
  email: string | null;
  interestedModel: string | null;
  decisions: CallAiDecision[];
  requestId: string;
}) {
  const { data, error } = await supabase.rpc('create_lead_from_call_review', {
    target_call_id: input.callId,
    target_customer_name: input.customerName,
    target_email: input.email,
    target_interested_model: input.interestedModel,
    target_decisions: input.decisions,
    target_request_id: input.requestId,
  });
  if (error) throw error;
  return data as { lead_id: string; customer_id: string | null; accepted_fields: string[] };
}

export async function fetchCallAiPreferences() {
  const { data, error } = await supabase.rpc('get_my_call_ai_preferences');
  if (error || !data) throw error ?? new Error('CALL_AI_PREFERENCES_UNAVAILABLE');
  return data as CallAiPreferences;
}

export async function saveCallAiPreferences(input: Partial<CallAiPreferences>) {
  const { data, error } = await supabase.rpc('set_my_call_ai_preferences', {
    target_auto_process: input.auto_process ?? null,
    target_auto_sync: input.auto_sync ?? null,
  });
  if (error || !data) throw error ?? new Error('CALL_AI_PREFERENCES_UNAVAILABLE');
  return data as CallAiPreferences;
}

// Values the worker suggests are JSON; show them as plain text.
export function displayAiValue(value: unknown, key?: CallAiFieldKey) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.join(', ') || '—';
  if (key === 'budget_max' && Number.isFinite(Number(value)))
    return `₹${Number(value).toLocaleString('en-IN')}`;
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
      const date = new Date(value);
      if (!Number.isNaN(date.getTime()))
        return date.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
    }
    return value;
  }
  return String(value);
}

// Text the Edit box starts with.
export function aiEditText(key: CallAiFieldKey, value: unknown) {
  if (value === null || value === undefined) return '';
  if (yesNoFields.has(key)) return value === true ? 'Yes' : value === false ? 'No' : String(value);
  if (Array.isArray(value)) return value.join(', ');
  return String(value);
}

// The server stores requirement fields as booleans, numbers and lists, so an
// edited value is converted back before it is sent.
export function aiEditValue(key: CallAiFieldKey, text: string): unknown {
  const trimmed = text.trim();
  if (yesNoFields.has(key)) return /^(y|yes|true)$/i.test(trimmed);
  if (key === 'budget_max') {
    const lakh = /^([\d.]+)\s*(l|lakh|lakhs)$/i.exec(trimmed);
    if (lakh) return Math.round(Number(lakh[1]) * 100_000);
    const digits = Number(trimmed.replace(/[₹,\s]/g, ''));
    return Number.isFinite(digits) && digits > 0 ? Math.round(digits) : null;
  }
  if (key === 'competitors')
    return trimmed
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  return trimmed;
}

const friendlyErrors: Record<string, string> = {
  AI_FIELD_CHANGED_SINCE: 'Someone changed this field since. It was left as it is.',
  AI_ALREADY_DONE: 'This call already has a transcript and summary.',
  CALL_RECORDING_NOT_READY: 'Upload the recording first.',
  CALL_AI_NOT_SUPPORTED: 'AI is not available for this call.',
  PERMISSION_DENIED: 'You do not have permission for this call.',
  CALL_ALREADY_HAS_LEAD: 'This call is already linked to a lead.',
  INVALID_LEAD_FROM_CALL_REQUEST: 'Check the name and email.',
  LEAD_UPDATE_PERMISSION_REQUIRED: 'You cannot update this lead.',
  SARVAM_API_KEY_MISSING: 'AI transcription is not configured yet.',
  GROQ_API_KEY_MISSING: 'AI transcription is not configured yet.',
  INSUFFICIENT_CREDITS: 'The dealership does not have enough AI credits for this call.',
  SARVAM_AUDIO_TOO_LONG: 'Recordings longer than two hours cannot be transcribed.',
  SARVAM_EMPTY_TRANSCRIPT: 'No speech was found in this recording.',
  SARVAM_JOB_FAILED: 'The recording could not be transcribed. Credits were returned.',
  SARVAM_TIMEOUT: 'Transcription took too long. Credits were returned.',
  GROQ_ANALYSIS_MODEL_MISSING: 'AI transcription is not configured yet.',
  CALL_RECORDING_EMPTY: 'The recording file is empty. Upload it again.',
  CALL_RECORDING_UNREADABLE: 'The recording file could not be read. Upload it again.',
  LEAD_REQUIREMENTS_VERSION_CONFLICT: 'Someone else changed this lead. Reload and try again.',
  LEAD_REQUIREMENTS_INVALID: 'One of the edited values is not valid.',
};

// Provider and credit failures share one message per family: the person only
// needs to know it is not their recording.
const familyErrors: Array<[RegExp, string]> = [
  [/\b(SARVAM|GROQ)_[A-Z_]+/, 'The AI service had a problem. Try again in a few minutes.'],
  [/\bAI_CREDIT_[A-Z_]+/, 'AI credits could not be reserved. Try again shortly.'],
];

export function callAiErrorMessage(error: unknown) {
  const message =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message: unknown }).message)
      : String(error ?? '');
  const code = Object.keys(friendlyErrors).find((key) => message.includes(key));
  if (code) return friendlyErrors[code];
  return (
    familyErrors.find(([pattern]) => pattern.test(message))?.[1] ??
    'Something went wrong. Try again.'
  );
}
