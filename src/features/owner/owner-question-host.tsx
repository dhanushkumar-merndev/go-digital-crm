'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { formatDateTime } from '@/lib/format';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { answerQuestion, fetchQuestion, type OwnerQuestion } from './owner-desk-api';

/** The owner's question, opened from its notification on any page (`?question=<id>`). */
export function OwnerQuestionHost() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const id = searchParams.get('question');
  const scope = workspaceQueryScope(useWorkspaceSession());
  const question = useQuery({
    queryKey: ['owner-question', ...scope, id],
    queryFn: ({ signal }) => fetchQuestion(id!, signal),
    enabled: Boolean(id),
    staleTime: 0,
  });
  if (!id) return null;
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (open) return;
        const params = new URLSearchParams(searchParams);
        params.delete('question');
        replaceQueryString(pathname, params.toString());
      }}
    >
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-md">
        <SheetHeader className="border-b">
          <SheetTitle>{question.data?.topic ?? 'Question from the owner'}</SheetTitle>
          <SheetDescription>
            {question.data
              ? [question.data.branch, formatDateTime(question.data.asked_at)]
                  .filter(Boolean)
                  .join(' · ')
              : 'Asked by the Business Owner'}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {question.isPending ? (
            <Skeleton className="h-32" />
          ) : question.isError ? (
            <ErrorState
              className="border-0"
              title="The question could not be loaded"
              onRetry={() => void question.refetch()}
            />
          ) : question.data ? (
            <QuestionBody key={question.data.id} question={question.data} />
          ) : (
            <EmptyState bare title="This question was not sent to you" />
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function QuestionBody({ question }: { question: OwnerQuestion }) {
  const client = useQueryClient();
  const [answer, setAnswer] = useState('');
  const send = useMutation({
    meta: { toast: false },
    mutationFn: () => answerQuestion(question.id, answer.trim()),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Answer sent', description: 'The owner is told now.' });
      void client.invalidateQueries({ queryKey: ['owner-question'] });
    },
  });
  return (
    <div className="space-y-3">
      <div className="mr-8 rounded-xl rounded-tl-sm bg-muted p-3">
        <p className="text-[11px] font-semibold text-muted-foreground">{question.asked_by}</p>
        <p className="mt-1 whitespace-pre-wrap break-words text-sm text-heading">
          {question.question}
        </p>
      </div>
      {question.answer ? (
        <div className="ml-8 rounded-xl rounded-tr-sm bg-blue-50 p-3">
          <p className="text-[11px] font-semibold text-blue-700">{question.asked_to}</p>
          <p className="mt-1 whitespace-pre-wrap break-words text-sm text-heading">
            {question.answer}
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {question.answered_at ? formatDateTime(question.answered_at) : null}
          </p>
        </div>
      ) : question.mine_to_answer ? (
        <form
          className="grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            send.mutate();
          }}
        >
          <Label htmlFor="owner-answer">Your answer</Label>
          <Textarea
            id="owner-answer"
            rows={5}
            maxLength={1000}
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
            placeholder="What happened, and what you are doing about it"
          />
          {send.isError ? (
            <p role="alert" className="text-sm text-destructive">
              {platformErrorText(
                send.error,
                { QUESTION_ALREADY_ANSWERED: 'This was already answered.' },
                'The answer was not sent. Try again.',
              )}
            </p>
          ) : null}
          <Button type="submit" disabled={send.isPending || !answer.trim()}>
            {send.isPending ? 'Sending…' : 'Send answer'}
          </Button>
        </form>
      ) : (
        <p className="text-center text-xs text-muted-foreground">
          Waiting for {question.asked_to} to answer.
        </p>
      )}
    </div>
  );
}
