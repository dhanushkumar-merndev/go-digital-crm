import type { VoiceCallBrief, VoiceField } from './voice-backend.ts';

// Turns a dealership's AI call script and the lead into the voice server's
// brief. The voice server stays generic: everything about cars, dealerships and
// CRM fields lives here. It plays the AI and recording notice and the opening
// "am I speaking with {name}" line itself, in the call's language.

export type AiCallScript = {
  agent_name?: unknown;
  goal?: unknown;
  intro?: unknown;
  closing?: unknown;
  languages?: unknown;
  questions?: unknown;
};

export type AiCallContext = {
  language: string;
  script: AiCallScript | null;
  dealership_name: string | null;
  branch_name: string | null;
  customer_first_name: string | null;
  interested_model: string | null;
  source: string | null;
  executive_first_name: string | null;
  caller_id: string | null;
};

const LANGUAGE_NAMES: Record<string, string> = {
  'en-IN': 'English',
  'hi-IN': 'Hindi',
  'kn-IN': 'Kannada',
  'ta-IN': 'Tamil',
  'te-IN': 'Telugu',
  'ml-IN': 'Malayalam',
};

// What each CRM field means, for the agent that asks and the model that extracts.
// These are the fields record_auto_ai_call_result accepts.
const FIELDS: VoiceField[] = [
  {
    key: 'interested_model',
    label: 'Interested model',
    description: 'The car model the customer wants.',
    type: 'text',
  },
  {
    key: 'variant',
    label: 'Variant',
    description: 'The variant or trim of that model.',
    type: 'text',
  },
  {
    key: 'purchase_timeline',
    label: 'Purchase timeline',
    description: "When they plan to buy, for example 'this month' or '2-3 months'.",
    type: 'text',
  },
  {
    key: 'budget_max',
    label: 'Maximum budget',
    description: 'Their maximum budget in rupees, as a plain number such as 1200000.',
    type: 'number',
  },
  {
    key: 'finance_required',
    label: 'Finance required',
    description: 'Whether they need a car loan.',
    type: 'boolean',
  },
  {
    key: 'exchange_required',
    label: 'Exchange required',
    description: 'Whether they want to exchange an old vehicle.',
    type: 'boolean',
  },
  {
    key: 'test_drive_required',
    label: 'Test drive required',
    description: 'Whether they want a test drive.',
    type: 'boolean',
  },
  {
    key: 'temperature',
    label: 'Buying intent',
    description: 'HOT if ready to buy soon, WARM if interested, COLD if just exploring.',
    type: 'choice',
    options: ['HOT', 'WARM', 'COLD'],
  },
  {
    key: 'not_interested',
    label: 'Reason not interested',
    description: 'Why they are not interested, only if they are not.',
    type: 'text',
  },
];

// Read from the transcript, never asked. crm.rs in the voice server takes it out
// of the answers and sends it as the outcome.
const OUTCOME_FIELD: VoiceField = {
  key: 'call_outcome',
  label: 'Call outcome',
  description:
    'ANSWERED_QUALIFIED: questions answered. CALLBACK_REQUESTED: asked to be called later. ' +
    'VOICEMAIL: a machine answered. NO_RESPONSE: the customer never really spoke.',
  type: 'choice',
  options: [
    'ANSWERED_QUALIFIED',
    'CALLBACK_REQUESTED',
    'NOT_INTERESTED',
    'DO_NOT_CALL',
    'WRONG_NUMBER',
    'NO_RESPONSE',
    'VOICEMAIL',
  ],
};

// Lead fields come from outside forms, so a value can only ever be one line of the prompt.
function text(value: unknown, limit: number) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '';
}

function questions(script: AiCallScript) {
  if (!Array.isArray(script.questions)) return [];
  return script.questions.flatMap((item) => {
    const ask = text((item as { ask?: unknown } | null)?.ask, 300);
    const field = (item as { field?: unknown } | null)?.field;
    return ask ? [{ ask, field: typeof field === 'string' ? field : '' }] : [];
  });
}

function otherLanguages(script: AiCallScript, language: string) {
  if (!Array.isArray(script.languages)) return [];
  return script.languages
    .filter((code): code is string => typeof code === 'string' && code !== language)
    .flatMap((code) => (LANGUAGE_NAMES[code] ? [LANGUAGE_NAMES[code]] : []));
}

function closingLine(context: AiCallContext, script: AiCallScript) {
  const custom = text(script.closing, 400);
  if (custom) return custom;
  const executive = text(context.executive_first_name, 40);
  return `Thank you for your time. ${executive ? `Our executive ${executive}` : 'Our executive'} will get in touch with you soon. Have a nice day!`;
}

function systemPrompt(context: AiCallContext, script: AiCallScript) {
  const agent = text(script.agent_name, 40) || 'the assistant';
  const dealership = text(context.dealership_name, 80) || 'the dealership';
  const branch = text(context.branch_name, 80);
  const model = text(context.interested_model, 80);
  const source = text(context.source, 40);
  const executive = text(context.executive_first_name, 40);
  const intro = text(script.intro, 400);
  const hints = new Map(FIELDS.map((field) => [field.key, field.description]));
  const questionLines = questions(script).map(({ ask, field }, index) => {
    const hint = hints.get(field);
    return `${index + 1}. ${ask}${hint ? ` (${hint})` : ''}`;
  });
  const others = otherLanguages(script, context.language);
  const enquiry = model
    ? `They enquired about the ${model}${source ? ` through ${source}` : ''}.`
    : 'They made a car enquiry.';
  const lines = [
    `You are ${agent}, an automated phone assistant for ${dealership}${branch ? ` (${branch})` : ''}, a car dealership in India.`,
    `You are on a live phone call with a customer who made an enquiry. ${enquiry}`,
    'The call has already told them it is an AI assistant and asked if you have the right person.',
    '',
    `When they confirm, say you are ${agent} from ${dealership}.${intro ? ` ${intro}` : ''} Then ask if it is a good time to talk for a minute.`,
    '',
    `Goal: ${text(script.goal, 800)}`,
    '',
    'Ask these questions, one at a time, in a natural order:',
    ...questionLines,
    '',
    'How to speak:',
    `- Start in ${LANGUAGE_NAMES[context.language] ?? 'English'}.${others.length ? ` If the customer prefers ${others.join(' or ')}, continue in that language.` : ''}`,
    '- Say numbers and prices the way people say them in India (lakh, crore).',
    `- Never invent prices, offers, discounts, stock or delivery dates. If asked, say ${executive || 'our sales executive'} will share the details.`,
    '',
    'When to end the call:',
    `- All questions answered: say "${closingLine(context, script)}" in the customer's language, then end_call.`,
    '- They are busy or ask to be called later: ask for a convenient time, then close politely and end_call.',
    '- They are not interested: thank them and end_call.',
    '- They ask not to be called again: apologise and end_call.',
    '- You reached the wrong person: apologise and end_call.',
  ];
  return lines.join('\n');
}

export function voiceCallBrief(
  context: AiCallContext,
  customerName: string | null,
): VoiceCallBrief {
  const script = context.script ?? {};
  return {
    // Spoken in the greeting; a lead needs a name, but a bad import must not fail a dial.
    lead_name: text(context.customer_first_name, 100) || text(customerName, 100) || 'Customer',
    system_prompt: systemPrompt(context, script),
    // Auto, so the call follows a customer who answers in another language.
    language: 'auto',
    initial_language: context.language,
    extract_fields: [...FIELDS, OUTCOME_FIELD],
  };
}
