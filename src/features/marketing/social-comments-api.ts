import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// Comments & Reviews (owner plan 2026-12-22): Facebook, Instagram and YouTube comments and Google
// reviews. The database decides who sees what and that a negative comment is never answered
// without a person; the worker posts what is sent here (migration 202612230013).

const count = z.coerce.number().int().nonnegative();
const nullableString = z.string().nullable();
const version = z.coerce.number().int().nonnegative();

export const commentPlatforms = [
  'FACEBOOK',
  'INSTAGRAM',
  'YOUTUBE',
  'GOOGLE_BUSINESS_PROFILE',
] as const;
const platform = z.enum(commentPlatforms);
export type CommentPlatform = z.infer<typeof platform>;
const sentiment = z.enum(['POSITIVE', 'NEUTRAL', 'NEGATIVE']);
export type Sentiment = z.infer<typeof sentiment>;
const status = z.enum([
  'NEW',
  'NEEDS_REPLY',
  'SENDING',
  'AUTO_REPLIED',
  'REPLIED',
  'IGNORED',
  'FAILED',
]);
export type CommentStatus = z.infer<typeof status>;

export const sentimentLabels: Record<Sentiment, string> = {
  POSITIVE: 'Positive',
  NEUTRAL: 'Neutral',
  NEGATIVE: 'Negative',
};
export const commentStatusLabels: Record<CommentStatus, string> = {
  NEW: 'Being read',
  NEEDS_REPLY: 'Needs reply',
  SENDING: 'Sending',
  AUTO_REPLIED: 'Answered by AI',
  REPLIED: 'Replied',
  IGNORED: 'No reply needed',
  FAILED: 'Not sent',
};

const pageSchema = z.object({
  total: count,
  tabs: z.object({ NEEDS_REPLY: count, NEGATIVE: count, AUTO: count, ALL: count }),
  kpis: z.object({
    new_today: count,
    waiting: count,
    negative_waiting: count,
    replied_week: count,
    auto_week: count,
    median_reply_minutes: z.coerce.number().nullable(),
  }),
  can_reply: z.boolean(),
  is_lead: z.boolean(),
  credits_left: z.coerce.number(),
  connections: z.array(
    z.object({
      platform,
      name: nullableString,
      state: z.enum(['OK', 'RECONNECT', 'RETRYING', 'NOT_READ']),
      last_read_at: nullableString,
    }),
  ),
  branches: z.array(z.object({ id: z.string(), name: z.string() })),
  rows: z.array(
    z.object({
      id: z.string(),
      version,
      platform,
      author_name: nullableString,
      body: z.string(),
      rating: z.number().nullable(),
      sentiment: sentiment.nullable(),
      status,
      commented_at: z.string(),
      branch: nullableString,
      post_text: nullableString,
      has_draft: z.boolean(),
      dm_sent: z.boolean(),
      picture_file_id: nullableString,
    }),
  ),
});
export type CommentsPage = z.infer<typeof pageSchema>;

const commentSchema = z.object({
  id: z.string(),
  version,
  platform,
  author_name: nullableString,
  body: z.string(),
  rating: z.number().nullable(),
  commented_at: z.string(),
  sentiment: sentiment.nullable(),
  sentiment_source: nullableString,
  status,
  draft_reply: nullableString,
  reply_body: nullableString,
  reply_automatic: z.boolean(),
  replied_at: nullableString,
  replied_by: nullableString,
  reply_error_code: nullableString,
  ai_error_code: nullableString,
  dm_rule: nullableString,
  dm_sent_at: nullableString,
  dm_error_code: nullableString,
  post_text: nullableString,
  permalink: nullableString,
  post_group_id: nullableString,
  picture_file_id: nullableString,
  branch: nullableString,
  can_reply: z.boolean(),
  thread: z.array(
    z.object({
      id: z.string(),
      author_name: nullableString,
      body: z.string(),
      reply_body: nullableString,
      commented_at: z.string(),
    }),
  ),
});
export type SocialComment = z.infer<typeof commentSchema>;

export type CommentTab = 'NEEDS_REPLY' | 'NEGATIVE' | 'AUTO' | 'ALL';
export type CommentFilters = {
  tab: CommentTab;
  platform: CommentPlatform | null;
  branchId: string | null;
  sentiment: Sentiment | null;
  search: string;
  page: number;
  pageSize: number;
};

export async function fetchComments(filters: CommentFilters, signal?: AbortSignal) {
  return pageSchema.parse(
    await readRpc(
      createClient().rpc('get_social_comments_page', {
        target_tab: filters.tab,
        target_platform: filters.platform,
        target_branch_id: filters.branchId,
        target_sentiment: filters.sentiment,
        target_search: filters.search || null,
        target_page: filters.page,
        target_page_size: filters.pageSize,
      }),
      signal,
    ),
  );
}

export async function fetchComment(id: string, signal?: AbortSignal) {
  return commentSchema.parse(
    await readRpc(createClient().rpc('get_social_comment', { target_comment_id: id }), signal),
  );
}

async function change<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
  const { data, error } = await createClient().rpc(name, args);
  if (error) throw error;
  return schema.parse(data);
}

export function sendCommentReply(input: { id: string; body: string; version: number }) {
  return change(
    'reply_social_comment',
    { target_comment_id: input.id, target_body: input.body, expected_version: input.version },
    commentSchema,
  );
}

export function ignoreComment(input: { id: string; version: number }) {
  return change(
    'ignore_social_comment',
    { target_comment_id: input.id, expected_version: input.version },
    commentSchema,
  );
}

/** A new AI draft for 1 Credit. The request id makes a repeated click charge once. */
export async function writeCommentDraft(input: { id: string; requestId: string }) {
  const { data, error } = await createClient().functions.invoke<{
    ok: boolean;
    data: unknown;
    error: { code: string } | null;
  }>('ai-comment-reply', { body: { comment_id: input.id, request_id: input.requestId } });
  if (error) {
    const context = (error as { context?: Response }).context;
    const body = context ? await context.json().catch(() => null) : null;
    throw new Error(body?.error?.code ?? 'CAPTION_FAILED');
  }
  if (!data?.ok) throw new Error(data?.error?.code ?? 'CAPTION_FAILED');
  return z.object({ draft: z.string(), version }).parse(data.data);
}

// ------------------------------------------------------------------ rules (Manager)
export const replyModes = {
  AUTO: 'AI answers by itself',
  DRAFT: 'AI writes, a person sends',
  OFF: 'No AI',
} as const;
export type ReplyMode = keyof typeof replyModes;

const replyRuleSchema = z.object({
  platform,
  sentiment,
  mode: z.enum(['AUTO', 'DRAFT', 'OFF']),
  instructions: z.string(),
  sign_off: nullableString,
  version,
});
export type ReplyRule = z.infer<typeof replyRuleSchema>;
const keywordRuleSchema = z.object({
  id: z.string(),
  version,
  name: z.string(),
  keywords: z.array(z.string()),
  post_scope: z.enum(['ALL', 'CHOSEN']),
  post_ids: z.array(z.string()),
  dm_text: z.string(),
  public_reply: nullableString,
  active: z.boolean(),
  sent: count,
});
export type KeywordRule = z.infer<typeof keywordRuleSchema>;
const rulesSchema = z.object({
  is_lead: z.boolean(),
  reply_rules: z.array(replyRuleSchema),
  keyword_rules: z.array(keywordRuleSchema),
  posts: z.array(
    z.object({ id: z.string(), platform, title: z.string(), published_at: nullableString }),
  ),
});
export type CommentRulesData = z.infer<typeof rulesSchema>;

export async function fetchCommentRules(signal?: AbortSignal) {
  return rulesSchema.parse(await readRpc(createClient().rpc('get_social_comment_rules'), signal));
}

export function saveReplyRule(rule: ReplyRule) {
  return change(
    'save_social_reply_rule',
    {
      target_platform: rule.platform,
      target_sentiment: rule.sentiment,
      target_mode: rule.mode,
      target_instructions: rule.instructions,
      target_sign_off: rule.sign_off,
      expected_version: rule.version,
    },
    rulesSchema,
  );
}

export type KeywordRuleDraft = Omit<KeywordRule, 'id' | 'version' | 'sent'>;
export function saveKeywordRule(input: {
  id: string | null;
  version: number | null;
  rule: KeywordRuleDraft;
}) {
  return change(
    'save_social_keyword_dm_rule',
    { target_rule_id: input.id, expected_version: input.version, target_rule: input.rule },
    rulesSchema,
  );
}

export function removeKeywordRule(input: { id: string; version: number }) {
  return change(
    'archive_social_keyword_dm_rule',
    { target_rule_id: input.id, expected_version: input.version },
    rulesSchema,
  );
}

// ------------------------------------------------------------------ reasons in words
/** Why a reply or a keyword message did not go out; never the raw code (docs/ui-standards.md). */
export function commentFailureText(code: string | null) {
  switch (code) {
    case null:
      return '';
    case 'SOCIAL_REPLY_UNKNOWN':
      return 'We could not tell whether it went out. Open the post and look before you send it again.';
    case 'SOCIAL_REPLY_PERMISSION_MISSING':
      return 'The connected account may not answer comments yet. Ask your admin to reconnect it and allow comments.';
    case 'SOCIAL_RECONNECT_REQUIRED':
    case 'SOCIAL_CREDENTIAL_NOT_FOUND':
      return 'The account needs reconnecting. Ask your admin, then send again.';
    case 'SOCIAL_PROVIDER_RATE_LIMITED':
      return 'The platform is limiting replies. It is tried again in a few minutes.';
    case 'SOCIAL_PROVIDER_UNAVAILABLE':
      return 'The platform did not answer. Open the post and look before you send it again.';
    case 'SOCIAL_COMMENT_GONE':
      return 'The comment is no longer there, so it cannot be answered.';
    case 'SOCIAL_COMMENTS_CLOSED':
      return 'Comments are switched off on this video.';
    default:
      return 'The platform refused it. Change the text and send again, or ask your admin.';
  }
}

export function aiFailureText(code: string | null) {
  switch (code) {
    case null:
      return null;
    case 'INSUFFICIENT_CREDITS':
      return 'No Credits left, so AI did not write a reply. You can write your own.';
    case 'AI_DAILY_LIMIT':
      return 'AI has written 200 replies for this account in a day, its limit. You can write your own.';
    case 'AI_FEATURE_DISABLED':
    case 'AI_NOT_CONFIGURED':
      return 'AI replies are switched off here. You can write your own.';
    default:
      return 'AI could not write a reply for this one. No Credit was used.';
  }
}
