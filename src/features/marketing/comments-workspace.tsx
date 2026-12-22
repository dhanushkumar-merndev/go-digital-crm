'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  Clock,
  ExternalLink,
  MessageSquareMore,
  MessageSquareWarning,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Star,
} from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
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
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric, PageSpec } from '@/lib/domain';
import { useObjectImageUrls } from '@/lib/media-urls';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { platformLabels } from './marketing-desk-api';
import {
  dateTime,
  minutesText,
  PostPicture,
  useMarketingAction,
  whole,
} from './marketing-desk-shared';
import {
  aiFailureText,
  commentFailureText,
  commentPlatforms,
  commentStatusLabels,
  fetchComment,
  fetchComments,
  ignoreComment,
  sendCommentReply,
  sentimentLabels,
  writeCommentDraft,
  type CommentPlatform,
  type CommentsPage,
  type CommentStatus,
  type CommentTab,
  type Sentiment,
  type SocialComment,
} from './social-comments-api';

// Comments & Reviews (owner plan 2026-12-22), for the Digital Marketing Manager and Executive. AI
// reads every comment; happy ones are answered by the Manager's rules in Settings, the rest wait
// here with a draft. A reply sent here goes out within about a minute.

const tableHead = 'h-9 bg-slate-50 text-xs font-semibold uppercase tracking-wide text-heading-soft';
const tabs: Array<{ value: CommentTab; label: string }> = [
  { value: 'NEEDS_REPLY', label: 'Needs reply' },
  { value: 'NEGATIVE', label: 'Negative' },
  { value: 'AUTO', label: 'Answered by AI' },
  { value: 'ALL', label: 'All' },
];
const sentimentVariant: Record<Sentiment, BadgeVariant> = {
  POSITIVE: 'success',
  NEUTRAL: 'secondary',
  NEGATIVE: 'rose',
};
const statusVariant: Record<CommentStatus, BadgeVariant> = {
  NEW: 'secondary',
  NEEDS_REPLY: 'warning',
  SENDING: 'info',
  AUTO_REPLIED: 'violet',
  REPLIED: 'success',
  IGNORED: 'secondary',
  FAILED: 'destructive',
};

function SentimentBadge({ value }: { value: Sentiment | null }) {
  if (!value) return <span className="text-xs text-muted-foreground">Not read yet</span>;
  return <Badge variant={sentimentVariant[value]}>{sentimentLabels[value]}</Badge>;
}

function Stars({ rating }: { rating: number | null }) {
  if (!rating) return null;
  return (
    <span
      className="inline-flex items-center gap-0.5 text-xs font-medium text-amber-700"
      aria-label={`${rating} of 5 stars`}
    >
      {rating}
      <Star className="size-3.5 fill-amber-400 text-amber-400" aria-hidden />
    </span>
  );
}

export function CommentsWorkspace({ spec, role }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const urlTab = searchParams.get('tab') as CommentTab | null;
  const tab = tabs.some((item) => item.value === urlTab) ? (urlTab as CommentTab) : 'NEEDS_REPLY';
  const openId = searchParams.get('comment');
  const setParam = (key: string, value: string | null) => {
    const params = new URLSearchParams(searchParams.toString());
    if (value) params.set(key, value);
    else params.delete(key);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };
  const [searchInput, setSearchInput] = useState('');
  const [platform, setPlatform] = useState<CommentPlatform | 'ALL'>('ALL');
  const [branch, setBranch] = useState('ALL');
  const [sentiment, setSentiment] = useState<Sentiment | 'ALL'>('ALL');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const search = useDebouncedValue(searchInput.trim(), 300);
  const filters = {
    tab,
    platform: platform === 'ALL' ? null : platform,
    branchId: branch === 'ALL' ? null : branch,
    sentiment: sentiment === 'ALL' ? null : sentiment,
    search,
    page,
    pageSize,
  };
  const list = useQuery({
    queryKey: ['marketing-desk', 'comments', ...workspaceQueryScope(session), filters],
    queryFn: ({ signal }) => fetchComments(filters, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const data = list.data;
  const pictures = useObjectImageUrls((data?.rows ?? []).map((row) => row.picture_file_id));
  const filtered =
    Boolean(searchInput) || platform !== 'ALL' || branch !== 'ALL' || sentiment !== 'ALL';
  const change =
    <Value,>(set: (value: Value) => void) =>
    (value: Value) => {
      setPage(1);
      set(value);
    };
  const metrics: Metric[] = data
    ? [
        {
          label: 'New today',
          value: whole(data.kpis.new_today),
          helper: 'Comments and reviews that came in',
          icon: MessageSquareMore,
          tone: 'bg-blue-50 text-blue-700',
        },
        {
          label: 'Negative waiting',
          value: whole(data.kpis.negative_waiting),
          helper: `${whole(data.kpis.waiting)} waiting in all`,
          icon: MessageSquareWarning,
          tone:
            data.kpis.negative_waiting > 0
              ? 'bg-rose-50 text-rose-700'
              : 'bg-slate-50 text-slate-600',
        },
        {
          label: 'Answered in 7 days',
          value: whole(data.kpis.replied_week),
          helper: `${whole(data.kpis.auto_week)} of them by AI`,
          icon: Send,
          tone: 'bg-emerald-50 text-emerald-700',
        },
        {
          label: 'Usual time to answer',
          value: minutesText(data.kpis.median_reply_minutes),
          helper: 'Half are answered faster, last 30 days',
          icon: Clock,
          tone: 'bg-amber-50 text-amber-700',
        },
      ]
    : [];
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <Button variant="outline" disabled={list.isFetching} onClick={() => void list.refetch()}>
            <RefreshCw className={cn('size-4', list.isFetching && 'animate-spin')} />
            Refresh
          </Button>
        }
      />
      <UnderlineTabs
        ariaLabel="Comments"
        tabs={tabs.map((item) => ({ ...item, count: data?.tabs[item.value] }))}
        value={tab}
        onValueChange={(next) => {
          setPage(1);
          setParam('tab', next);
        }}
      />
      {data ? <Notices data={data} /> : null}
      {data ? (
        <KpiGrid metrics={metrics} />
      ) : list.isError ? null : (
        <Skeleton className="h-24 rounded-xl" />
      )}
      <div className="sales-consultant-list-card overflow-hidden rounded-xl border border-slate-200/90 bg-white">
        <div className="flex flex-wrap items-end gap-3 border-b p-4">
          <label className="grid min-w-56 flex-1 gap-1 text-xs font-medium text-[var(--label)]">
            Search
            <span className="relative">
              <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-8 bg-white pl-9"
                value={searchInput}
                maxLength={80}
                onChange={(event) => change(setSearchInput)(event.target.value)}
                placeholder="Name or words in the comment"
              />
            </span>
          </label>
          <Filter
            label="Platform"
            all="All platforms"
            value={platform}
            onChange={(value) => change(setPlatform)(value as CommentPlatform | 'ALL')}
            options={commentPlatforms.map((value) => [value, platformLabels[value] ?? value])}
          />
          {(data?.branches.length ?? 0) > 1 ? (
            <Filter
              label="Showroom"
              all="All showrooms"
              value={branch}
              onChange={change(setBranch)}
              options={(data?.branches ?? []).map((row) => [row.id, row.name])}
            />
          ) : null}
          <Filter
            label="Feeling"
            all="Any"
            value={sentiment}
            onChange={(value) => change(setSentiment)(value as Sentiment | 'ALL')}
            options={Object.entries(sentimentLabels)}
          />
          {filtered ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8"
              onClick={() => {
                setSearchInput('');
                setPlatform('ALL');
                setBranch('ALL');
                setSentiment('ALL');
                setPage(1);
              }}
            >
              Clear filters
            </Button>
          ) : null}
        </div>
        {list.isError ? (
          <div className="p-4">
            <ErrorState
              title="Comments could not be loaded"
              reference="GDM-MARKETING-COMMENTS"
              onRetry={() => void list.refetch()}
              retrying={list.isFetching}
            />
          </div>
        ) : !data ? (
          <Skeleton className="m-4 h-56 rounded-xl" />
        ) : (
          <>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className={cn(tableHead, 'pl-4')}>Comment</TableHead>
                    <TableHead className={tableHead}>Where</TableHead>
                    <TableHead className={tableHead}>Feeling</TableHead>
                    <TableHead className={tableHead}>Status</TableHead>
                    <TableHead className={cn(tableHead, 'pr-4')}>When</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5}>
                        <EmptyState
                          bare
                          title={
                            filtered
                              ? 'No comment matches'
                              : tab === 'NEEDS_REPLY'
                                ? 'Nothing waits for a reply'
                                : 'No comments here yet'
                          }
                          description={
                            filtered
                              ? 'Clear the filters to see the rest.'
                              : 'New comments and Google reviews show here as they come in.'
                          }
                        />
                      </TableCell>
                    </TableRow>
                  ) : (
                    data.rows.map((row) => (
                      <TableRow
                        key={row.id}
                        className="cursor-pointer hover:bg-slate-50/80"
                        tabIndex={0}
                        onClick={() => setParam('comment', row.id)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') setParam('comment', row.id);
                        }}
                      >
                        <TableCell className="max-w-[34rem] pl-4">
                          <span className="flex items-center gap-2">
                            <span className="truncate font-medium text-heading">
                              {row.author_name ?? 'Someone'}
                            </span>
                            <Stars rating={row.rating} />
                          </span>
                          <span
                            className="mt-0.5 block truncate text-xs text-heading-soft"
                            title={row.body}
                          >
                            {row.body || 'Stars only, no words'}
                          </span>
                        </TableCell>
                        <TableCell>
                          <span className="flex items-center gap-2">
                            {row.platform === 'GOOGLE_BUSINESS_PROFILE' ? null : (
                              <PostPicture
                                url={
                                  row.picture_file_id ? pictures.data?.[row.picture_file_id] : null
                                }
                                size={32}
                                label={row.post_text ?? 'Post'}
                              />
                            )}
                            <span className="min-w-0">
                              <span className="block text-xs font-medium text-heading">
                                {platformLabels[row.platform]}
                              </span>
                              <span
                                className="block max-w-52 truncate text-xs text-muted-foreground"
                                title={row.post_text ?? undefined}
                              >
                                {[row.branch, row.post_text].filter(Boolean).join(' · ') || '—'}
                              </span>
                            </span>
                          </span>
                        </TableCell>
                        <TableCell>
                          <SentimentBadge value={row.sentiment} />
                        </TableCell>
                        <TableCell>
                          <Badge variant={statusVariant[row.status]}>
                            {commentStatusLabels[row.status]}
                          </Badge>
                          {row.dm_sent || (row.has_draft && row.status === 'NEEDS_REPLY') ? (
                            <span className="mt-0.5 block text-xs text-muted-foreground">
                              {row.dm_sent ? 'Keyword message sent' : 'Draft ready'}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="whitespace-nowrap pr-4 text-xs text-heading-soft">
                          {dateTime(row.commented_at)}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
            <TablePagination
              page={page}
              pageSize={pageSize}
              total={data.total}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          </>
        )}
      </div>
      {openId ? (
        <CommentSheet
          key={openId}
          commentId={openId}
          role={role}
          onClose={() => setParam('comment', null)}
        />
      ) : null}
    </PageShell>
  );
}

function Filter({
  label,
  all,
  value,
  onChange,
  options,
}: {
  label: string;
  all: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<[string, string]>;
}) {
  return (
    <label className="grid w-44 gap-1 text-xs font-medium text-[var(--label)]">
      {label}
      <Select value={value} onValueChange={(next) => onChange(String(next))}>
        <SelectTrigger className="h-8 bg-white" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="ALL">{all}</SelectItem>
          {options.map(([key, name]) => (
            <SelectItem key={key} value={key}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );
}

/** What stops comments coming in or being answered: the admin's reconnect, or no Credits. */
function Notices({ data }: { data: CommentsPage }) {
  const reconnect = data.connections.filter((row) => row.state === 'RECONNECT');
  const reconnectNames = [...new Set(reconnect.map((row) => platformLabels[row.platform]))];
  if (data.connections.length === 0)
    return (
      <Alert>
        <AlertTitle>No account is connected</AlertTitle>
        <AlertDescription>
          Ask your Client Admin to connect Facebook, Instagram, YouTube or Google Business Profile
          under Integrations.
        </AlertDescription>
      </Alert>
    );
  return (
    <>
      {reconnect.length ? (
        <Alert className="border-amber-200 bg-amber-50/60">
          <AlertTitle>Reconnect to read and answer comments</AlertTitle>
          <AlertDescription>
            {reconnectNames.join(' and ')} {reconnectNames.length === 1 ? 'has' : 'have'} not
            allowed comments yet. Ask your Client Admin to reconnect under Integrations and allow
            comments.
          </AlertDescription>
        </Alert>
      ) : null}
      {data.credits_left < 1 ? (
        <Alert className="border-amber-200 bg-amber-50/60">
          <AlertTitle>No Credits left</AlertTitle>
          <AlertDescription>
            AI cannot write replies until your admin adds Credits. Comments still come in and you
            can answer them yourself.
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}

function CommentSheet({
  commentId,
  role,
  onClose,
}: {
  commentId: string;
  role: string;
  onClose: () => void;
}) {
  const comment = useQuery({
    queryKey: ['marketing-desk', 'comment', commentId],
    queryFn: ({ signal }) => fetchComment(commentId, signal),
    retry: retryRpcRead,
    // A reply on its way goes out within about a minute; show it when it does.
    refetchInterval: (query) =>
      ['SENDING', 'NEW'].includes(query.state.data?.status ?? '') ? 10_000 : false,
  });
  const data = comment.data;
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
        <SheetHeader className="border-b px-6 py-4 pr-12">
          <SheetTitle className="flex flex-wrap items-center gap-2">
            {data ? (data.author_name ?? 'Someone') : 'Comment'}
            {data ? <SentimentBadge value={data.sentiment} /> : null}
            {data ? (
              <Badge variant={statusVariant[data.status]}>{commentStatusLabels[data.status]}</Badge>
            ) : null}
          </SheetTitle>
          <SheetDescription>
            {data
              ? [platformLabels[data.platform], data.branch, dateTime(data.commented_at)]
                  .filter(Boolean)
                  .join(' · ')
              : 'Loading…'}
          </SheetDescription>
        </SheetHeader>
        {comment.isError ? (
          <div className="p-6">
            <ErrorState
              title="This comment could not be opened"
              reference="GDM-MARKETING-COMMENT"
              onRetry={() => void comment.refetch()}
              retrying={comment.isFetching}
            />
          </div>
        ) : !data ? (
          <Skeleton className="m-6 h-64 rounded-xl" />
        ) : (
          <CommentBody data={data} role={role} />
        )}
      </SheetContent>
    </Sheet>
  );
}

function CommentBody({ data, role }: { data: SocialComment; role: string }) {
  const router = useRouter();
  const pictures = useObjectImageUrls([data.picture_file_id]);
  const review = data.platform === 'GOOGLE_BUSINESS_PROFILE';
  const answered = data.status === 'REPLIED' || data.status === 'AUTO_REPLIED';
  return (
    <>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-slate-50/40 px-6 py-5">
        <section className="rounded-xl border border-slate-200/90 bg-white p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              {review ? 'Google review' : 'Comment'}
            </h3>
            <Stars rating={data.rating} />
          </div>
          <p className="mt-1.5 whitespace-pre-wrap break-words text-sm text-heading">
            {data.body || 'Stars only, no words.'}
          </p>
          {data.permalink ? (
            <a
              href={data.permalink}
              target="_blank"
              rel="noreferrer"
              className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              Open on {platformLabels[data.platform]}
              <ExternalLink className="size-3" aria-hidden />
            </a>
          ) : null}
        </section>
        {data.post_text ? (
          <section className="flex items-start gap-3 rounded-xl border border-slate-200/90 bg-white p-4">
            <PostPicture
              url={data.picture_file_id ? pictures.data?.[data.picture_file_id] : null}
              size={56}
              label="Post"
            />
            <div className="min-w-0">
              <h3 className="text-xs font-medium text-muted-foreground">On this post</h3>
              <p className="mt-0.5 line-clamp-3 text-sm text-heading-soft">{data.post_text}</p>
              {data.post_group_id ? (
                <Button
                  size="sm"
                  variant="link"
                  className="h-auto p-0 text-xs"
                  onClick={() =>
                    router.push(`/${role}/content-planner?group=${data.post_group_id}`)
                  }
                >
                  Open in Content Planner
                </Button>
              ) : null}
            </div>
          </section>
        ) : null}
        {data.thread.length ? (
          <section className="rounded-xl border border-slate-200/90 bg-white p-4">
            <h3 className="text-xs font-medium text-muted-foreground">Same conversation</h3>
            <ul className="mt-2 space-y-3">
              {data.thread.map((row) => (
                <li key={row.id} className="border-l-2 border-slate-200 pl-3 text-sm">
                  <span className="font-medium text-heading">{row.author_name ?? 'Someone'}</span>{' '}
                  <span className="text-xs text-muted-foreground">
                    {dateTime(row.commented_at)}
                  </span>
                  <p className="text-heading-soft">{row.body}</p>
                  {row.reply_body ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Our answer: {row.reply_body}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {data.dm_rule && (data.dm_sent_at || data.dm_error_code) ? (
          <Alert className={data.dm_error_code ? 'border-amber-200 bg-amber-50/60' : undefined}>
            <AlertTitle>
              {data.dm_error_code ? 'Keyword message not sent' : 'Keyword message sent'} ·{' '}
              {data.dm_rule}
            </AlertTitle>
            <AlertDescription>
              {data.dm_error_code
                ? commentFailureText(data.dm_error_code)
                : `Sent ${dateTime(data.dm_sent_at)}. If they answer, it shows in the Inbox.`}
            </AlertDescription>
          </Alert>
        ) : null}
        {(answered || data.status === 'SENDING') && data.reply_body ? (
          <section className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-4">
            <h3 className="text-xs font-medium text-emerald-800">
              {data.status === 'SENDING'
                ? 'Going out within about a minute'
                : [
                    data.status === 'AUTO_REPLIED'
                      ? data.dm_rule
                        ? 'Answered by the keyword rule'
                        : 'Answered by AI'
                      : data.replied_by
                        ? `Answered by ${data.replied_by}`
                        : `Answered on ${platformLabels[data.platform]}`,
                    data.replied_at ? dateTime(data.replied_at) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
            </h3>
            <p className="mt-1.5 whitespace-pre-wrap break-words text-sm text-heading">
              {data.reply_body}
            </p>
          </section>
        ) : null}
        {data.status === 'FAILED' ? (
          <Alert className="border-rose-200 bg-rose-50/60">
            <AlertTitle>Your reply was not sent</AlertTitle>
            <AlertDescription>{commentFailureText(data.reply_error_code)}</AlertDescription>
          </Alert>
        ) : null}
        {data.status === 'NEW' ? (
          <p className="text-xs text-muted-foreground">AI is reading this comment.</p>
        ) : null}
      </div>
      {['NEEDS_REPLY', 'FAILED', 'IGNORED'].includes(data.status) && data.can_reply ? (
        <ReplyBox data={data} />
      ) : null}
    </>
  );
}

function ReplyBox({ data }: { data: SocialComment }) {
  const [text, setText] = useState(data.draft_reply ?? data.reply_body ?? '');
  const send = useMarketingAction(sendCommentReply, 'Reply on its way');
  const ignore = useMarketingAction(ignoreComment, 'Marked as no reply needed');
  const write = useMarketingAction(
    writeCommentDraft,
    'New draft written · 1 Credit used',
    (result) => setText(result.draft),
  );
  const limit = data.platform === 'INSTAGRAM' ? 1000 : 2000;
  const busy = send.isPending || ignore.isPending || write.isPending;
  const aiNote = data.draft_reply ? null : aiFailureText(data.ai_error_code);
  return (
    <form
      className="space-y-3 border-t bg-white px-6 py-4"
      onSubmit={(event) => {
        event.preventDefault();
        send.mutate({ id: data.id, body: text.trim(), version: data.version });
      }}
    >
      <label className="grid gap-1.5 text-xs font-medium text-heading">
        <span className="flex items-center justify-between gap-2">
          {data.draft_reply ? 'Reply · AI draft, change it as you like' : 'Your reply'}
          <span className="font-normal text-muted-foreground">
            {text.length} / {limit}
          </span>
        </span>
        <Textarea
          value={text}
          rows={5}
          maxLength={limit}
          onChange={(event) => setText(event.target.value)}
          aria-label="Reply"
        />
      </label>
      {aiNote ? <p className="text-xs text-amber-700">{aiNote}</p> : null}
      <p className="text-xs text-muted-foreground">Everyone can see this reply.</p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => write.mutate({ id: data.id, requestId: crypto.randomUUID() })}
        >
          <Sparkles className="size-4" />
          {write.isPending ? 'Writing…' : 'Write with AI · 1 Credit'}
        </Button>
        <span className="flex gap-2">
          {data.status === 'IGNORED' ? null : (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => ignore.mutate({ id: data.id, version: data.version })}
            >
              No reply needed
            </Button>
          )}
          <Button type="submit" disabled={busy || !text.trim()}>
            <Send className="size-4" />
            {send.isPending ? 'Sending…' : 'Send reply'}
          </Button>
        </span>
      </div>
    </form>
  );
}
