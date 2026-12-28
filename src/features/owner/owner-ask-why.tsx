'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { askQuestion, fetchAnswerers } from './owner-desk-api';
import { useOwnerView } from './owner-view-store';

/** The owner asks a manager about a chart; the manager is told and answers from the notification. */
export function AskWhyDialog({ topic, onClose }: { topic: string; onClose: () => void }) {
  const { branchId } = useOwnerView();
  const scope = workspaceQueryScope(useWorkspaceSession());
  const client = useQueryClient();
  const [question, setQuestion] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const people = useQuery({
    queryKey: ['owner-answerers', ...scope, branchId],
    queryFn: ({ signal }) => fetchAnswerers(branchId, signal),
    staleTime: 5 * 60_000,
  });
  const userId = chosen ?? people.data?.[0]?.id ?? '';
  const ask = useMutation({
    meta: { toast: false },
    mutationFn: () => askQuestion({ topic, question: question.trim(), userId, branchId }),
    onSuccess: (sent) => {
      toast.add({
        type: 'success',
        title: `Sent to ${sent.asked_to}`,
        description: 'You get a notification when they answer.',
      });
      void client.invalidateQueries({ queryKey: ['owner-questions'] });
      onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(open) => (open || ask.isPending ? undefined : onClose())}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>Ask why</DialogTitle>
          <DialogDescription>About “{topic}”.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            ask.mutate();
          }}
        >
          <div className="grid gap-1.5">
            <Label htmlFor="ask-why-person">Who should answer</Label>
            <Select value={userId} onValueChange={(next) => setChosen(next)}>
              <SelectTrigger id="ask-why-person" disabled={!people.data?.length}>
                <SelectValue
                  placeholder={people.isPending ? 'Loading…' : 'No manager for this showroom'}
                />
              </SelectTrigger>
              <SelectContent>
                {(people.data ?? []).map((person) => (
                  <SelectItem key={person.id} value={person.id}>
                    {person.name} · {person.role}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="ask-why-question">Your question</Label>
            <Textarea
              id="ask-why-question"
              rows={3}
              maxLength={500}
              autoFocus
              placeholder="Why is this lower than last month?"
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
            />
          </div>
          {ask.isError || people.isError ? (
            <p role="alert" className="text-sm text-destructive">
              {platformErrorText(
                ask.error ?? people.error,
                { TOO_MANY_QUESTIONS: 'Too many questions in one hour. Try again later.' },
                'The question was not sent. Try again.',
              )}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={ask.isPending}>
              Cancel
            </Button>
            <Button type="submit" disabled={ask.isPending || !userId || question.trim().length < 3}>
              {ask.isPending ? 'Sending…' : 'Send'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
