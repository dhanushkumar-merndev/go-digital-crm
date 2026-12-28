'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import type { PageSpec } from '@/lib/domain';
import { formatDateTime } from '@/lib/format';
import { fetchQuestions } from './owner-desk-api';
import { QuestionBody } from './owner-question-host';

type Tab = 'ALL' | 'WAITING' | 'ANSWERED';

export function OwnerQuestionsPage({ spec }: { spec: PageSpec }) {
  const scope = workspaceQueryScope(useWorkspaceSession());
  const [tab, setTab] = useState<Tab>('ALL');
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: ['owner-questions', ...scope, tab, page],
    queryFn: ({ signal }) => fetchQuestions(tab, page, signal),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Press the question mark on any chart to ask a manager about it."
      />
      <UnderlineTabs
        ariaLabel="Questions"
        value={tab}
        onValueChange={(next) => {
          setTab(next);
          setPage(1);
        }}
        tabs={[
          { value: 'ALL', label: 'All' },
          { value: 'WAITING', label: 'Waiting', count: list.data?.waiting },
          { value: 'ANSWERED', label: 'Answered' },
        ]}
      />
      {list.isPending ? (
        <Skeleton className="h-48 rounded-xl" />
      ) : list.isError ? (
        <ErrorState
          title="Questions could not be loaded"
          onRetry={() => void list.refetch()}
          retrying={list.isFetching}
        />
      ) : list.data.rows.length ? (
        <>
          <div className="grid items-start gap-4 lg:grid-cols-2">
            {list.data.rows.map((row) => (
              <Card key={row.id} className="space-y-3 p-4 shadow-none">
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-heading">{row.topic}</p>
                    <p className="text-[11px] text-muted-foreground">
                      {[row.asked_to, row.branch, formatDateTime(row.asked_at)]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </div>
                  <Badge variant={row.answer ? 'success' : 'warning'}>
                    {row.answer ? 'Answered' : 'Waiting'}
                  </Badge>
                </div>
                <QuestionBody question={row} />
              </Card>
            ))}
          </div>
          {list.data.total > 25 ? (
            <TablePagination
              page={page}
              pageSize={25}
              total={list.data.total}
              onPageChange={setPage}
            />
          ) : null}
        </>
      ) : (
        <EmptyState
          title={tab === 'ALL' ? 'No questions yet' : 'Nothing here'}
          description="Open any chart and press the question mark in its corner."
        />
      )}
    </PageShell>
  );
}
