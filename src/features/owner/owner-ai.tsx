'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  Eye,
  Send,
  Sparkles,
  ThumbsUp,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { useSearchParams, usePathname } from 'next/navigation';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { EChart } from '@/components/charts/e-chart';
import { PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { roleNavigation } from '@/config/navigation';
import { OwnerAiBusinessSummaryWorkspace } from '@/features/dashboards/owner-ai-business-summary';
import type { PageSpec } from '@/lib/domain';
import { formatDateTime } from '@/lib/format';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { useOwnerOverview } from './owner-api';
import {
  askOwnerAi,
  fetchAiAnswers,
  fetchAiSummaries,
  type OwnerAiAnswer,
  type OwnerAiSummary,
} from './owner-desk-api';
import { OwnerPageHeader, periodText } from './owner-parts';
import { useOwnerView } from './owner-view-store';

type Tab = 'summary' | 'ask' | 'calls';
const tabs: Array<{ value: Tab; label: string }> = [
  { value: 'summary', label: 'Business summary' },
  { value: 'ask', label: 'Ask AI' },
  { value: 'calls', label: 'Call summaries' },
];

export function OwnerAiPage({ spec }: { spec: PageSpec }) {
  const view = useOwnerView();
  const pathname = usePathname();
  const chosen = useSearchParams().get('tab') as Tab | null;
  const [tab, setTab] = useState<Tab>(
    tabs.some((item) => item.value === chosen) ? chosen! : 'summary',
  );
  const overview = useOwnerOverview(view.range, view.branchId);
  return (
    <PageShell>
      <OwnerPageHeader
        spec={spec}
        description="AI reads the same numbers your pages show, and says them in words."
        branches={overview.data?.branches ?? []}
        withoutDates={tab === 'calls'}
      />
      <UnderlineTabs
        ariaLabel="AI"
        value={tab}
        onValueChange={(next) => {
          setTab(next);
          replaceQueryString(pathname, `tab=${next}`);
        }}
        tabs={tabs}
      />
      {tab === 'summary' ? (
        <Summary />
      ) : tab === 'ask' ? (
        <Ask />
      ) : (
        <OwnerAiBusinessSummaryWorkspace spec={spec} view="SUMMARY" embedded />
      )}
    </PageShell>
  );
}

function useAskAi(onDone?: () => void) {
  const view = useOwnerView();
  const client = useQueryClient();
  return useMutation({
    meta: { toast: false },
    mutationFn: (input: { kind: 'SUMMARY' | 'QUESTION'; question?: string }) =>
      askOwnerAi({ ...input, ...view.range, branchId: view.branchId }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['owner-ai'] });
      void client.invalidateQueries({ queryKey: ['header-credit-balance'] });
      onDone?.();
    },
  });
}

const about = (row: OwnerAiSummary | OwnerAiAnswer) =>
  [periodText(row), row.branch ?? 'All showrooms', formatDateTime(row.created_at)].join(' · ');

const groups: Array<{
  key: 'act' | 'watch' | 'good';
  title: string;
  icon: LucideIcon;
  chip: string;
  line: string;
}> = [
  {
    key: 'act',
    title: 'Do first',
    icon: TriangleAlert,
    chip: 'bg-rose-50 text-rose-700',
    line: '#f43f5e',
  },
  { key: 'watch', title: 'Watch', icon: Eye, chip: 'bg-amber-50 text-amber-700', line: '#f59e0b' },
  {
    key: 'good',
    title: 'Going well',
    icon: ThumbsUp,
    chip: 'bg-emerald-50 text-emerald-700',
    line: '#10b981',
  },
];

function Summary() {
  const view = useOwnerView();
  const scope = workspaceQueryScope(useWorkspaceSession());
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ['owner-ai', 'SUMMARY', ...scope, page],
    queryFn: ({ signal }) => fetchAiSummaries(page, signal),
    staleTime: 60_000,
  });
  const write = useAskAi(() => {
    setPage(1);
    setOpenId(null);
  });
  if (list.isPending) return <Skeleton className="h-72 rounded-xl" />;
  if (list.isError)
    return (
      <ErrorState
        title="Your summaries could not be loaded"
        onRetry={() => void list.refetch()}
        retrying={list.isFetching}
      />
    );
  const shown = list.data.rows.find((row) => row.id === openId) ?? list.data.rows[0];
  return (
    <>
      <Card className="flex flex-wrap items-center gap-3 p-4 shadow-none">
        <span className="grid size-9 place-items-center rounded-lg bg-violet-50 text-violet-700">
          <Sparkles className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-heading">
            Write a summary for {periodText(view.range)}
          </p>
          <p className="text-[11px] text-muted-foreground">
            Uses 2 Credits. Reading an old one is free.
          </p>
        </div>
        <Button disabled={write.isPending} onClick={() => write.mutate({ kind: 'SUMMARY' })}>
          {write.isPending ? 'Writing…' : 'Write summary'}
        </Button>
        {write.isError ? (
          <p role="alert" className="w-full text-sm text-destructive">
            {write.error.message}
          </p>
        ) : null}
      </Card>
      {write.isPending ? (
        <Skeleton className="h-72 rounded-xl" />
      ) : shown ? (
        <div className="space-y-4">
          <div>
            {shown.answer.headline ? (
              <p className="text-lg font-bold leading-7 text-heading">{shown.answer.headline}</p>
            ) : null}
            <p className="text-xs text-muted-foreground">{about(shown)}</p>
          </div>
          <div className="grid items-start gap-4 lg:grid-cols-3">
            {groups.map((group) =>
              shown.answer[group.key].length ? (
                <Card key={group.key} className="overflow-hidden p-0 shadow-none">
                  <div className="h-1" style={{ background: group.line }} />
                  <div className="flex items-center gap-2 px-4 pt-3">
                    <span className={`grid size-7 place-items-center rounded-lg ${group.chip}`}>
                      <group.icon className="size-3.5" />
                    </span>
                    <p className="text-sm font-semibold text-heading">{group.title}</p>
                  </div>
                  <ul className="divide-y px-4 pb-1">
                    {shown.answer[group.key].map((item) => (
                      <li key={item.text} className="py-3">
                        <p className="text-sm leading-6 text-heading-soft">{item.text}</p>
                        <PageLink page={item.page} />
                      </li>
                    ))}
                  </ul>
                </Card>
              ) : null,
            )}
          </div>
        </div>
      ) : (
        <EmptyState
          icon={Sparkles}
          title="No summary yet"
          description="Press Write summary. It says what is going well, what to watch and what to do first."
        />
      )}
      {list.data.total > 1 ? (
        <SectionCard title="Earlier summaries" flush>
          <ul className="divide-y">
            {list.data.rows.map((row) => (
              <li key={row.id}>
                <button
                  type="button"
                  onClick={() => setOpenId(row.id)}
                  aria-current={row.id === shown?.id}
                  className="w-full px-4 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary aria-[current=true]:bg-blue-50/60"
                >
                  <span className="block truncate text-sm text-heading">
                    {row.answer.headline ?? row.answer.act[0]?.text ?? 'Summary'}
                  </span>
                  <span className="block text-[11px] text-muted-foreground">{about(row)}</span>
                </button>
              </li>
            ))}
          </ul>
          {list.data.total > 10 ? (
            <TablePagination
              page={page}
              pageSize={10}
              total={list.data.total}
              onPageChange={setPage}
              className="border-t"
            />
          ) : null}
        </SectionCard>
      ) : null}
    </>
  );
}

/** The page of the owner's own menu that shows what the sentence says. */
function PageLink({ page }: { page: string | null }) {
  const item = roleNavigation['business-owner'].items.find((entry) => entry.slug === page);
  if (!item) return null;
  return (
    <Link
      href={`/business-owner/${item.slug}`}
      className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:underline"
    >
      See {item.title} <ArrowRight className="size-3" />
    </Link>
  );
}

const examples = [
  'Which showroom needs me most?',
  'Where is my money stuck?',
  'Which cars should I sell first?',
  'Which source brings real buyers?',
];

function Ask() {
  const view = useOwnerView();
  const scope = workspaceQueryScope(useWorkspaceSession());
  const [question, setQuestion] = useState('');
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: ['owner-ai', 'QUESTION', ...scope, page],
    queryFn: ({ signal }) => fetchAiAnswers(page, signal),
    staleTime: 60_000,
  });
  const ask = useAskAi(() => {
    setQuestion('');
    setPage(1);
  });
  const text = question.trim();
  return (
    <>
      <Card className="space-y-3 p-4 shadow-none">
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (text.length >= 5 && !ask.isPending)
              ask.mutate({ kind: 'QUESTION', question: text });
          }}
        >
          <Input
            aria-label="Your question"
            placeholder="Ask about your dealership"
            value={question}
            maxLength={300}
            onChange={(event) => setQuestion(event.target.value)}
          />
          <Button type="submit" disabled={ask.isPending || text.length < 5}>
            <Send className="size-4" /> {ask.isPending ? 'Thinking…' : 'Ask'}
          </Button>
        </form>
        <div className="flex flex-wrap gap-2">
          {examples.map((example) => (
            <Button
              key={example}
              type="button"
              size="sm"
              variant="outline"
              className="h-7 rounded-full text-xs"
              disabled={ask.isPending}
              onClick={() => setQuestion(example)}
            >
              {example}
            </Button>
          ))}
        </div>
        <p className="text-[11px] text-muted-foreground">
          Uses 1 Credit. Answers are about {periodText(view.range)}.
        </p>
        {ask.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {ask.error.message}
          </p>
        ) : null}
      </Card>
      {ask.isPending ? <Skeleton className="h-28 rounded-xl" /> : null}
      {list.isPending ? (
        <Skeleton className="h-40 rounded-xl" />
      ) : list.isError ? (
        <ErrorState
          title="Your questions could not be loaded"
          onRetry={() => void list.refetch()}
          retrying={list.isFetching}
        />
      ) : list.data.rows.length ? (
        <div className="space-y-3">
          {list.data.rows.map((row) => (
            <Card key={row.id} className="p-4 shadow-none">
              <p className="break-words text-sm font-semibold text-heading">{row.question}</p>
              <p className="mt-1.5 whitespace-pre-wrap text-sm leading-6 text-heading-soft">
                {row.answer.text}
              </p>
              {row.answer.chart ? (
                <div className="mt-3 max-w-2xl">
                  <p className="text-xs font-medium text-heading">{row.answer.chart.title}</p>
                  <EChart
                    kind="bar"
                    horizontal
                    className={row.answer.chart.bars.length > 4 ? 'h-72' : 'h-44'}
                    seriesNames={[row.answer.chart.title, '']}
                    data={row.answer.chart.bars.map((bar) => ({
                      name: bar.label,
                      value: bar.value,
                    }))}
                  />
                </div>
              ) : null}
              <PageLink page={row.answer.page} />
              <p className="mt-1 text-[11px] text-muted-foreground">{about(row)}</p>
            </Card>
          ))}
          {list.data.total > 10 ? (
            <TablePagination
              page={page}
              pageSize={10}
              total={list.data.total}
              onPageChange={setPage}
            />
          ) : null}
        </div>
      ) : (
        <EmptyState
          icon={Sparkles}
          title="Nothing asked yet"
          description="Pick a question above or write your own."
        />
      )}
    </>
  );
}
