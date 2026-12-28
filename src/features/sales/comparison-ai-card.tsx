'use client';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createClient } from '@/lib/supabase/client';
import { z } from 'zod';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';

/** AI text with its **titles** and "- " points drawn as headings and lists. */
function AiText({ text }: { text: string }) {
  const lines = text.split('\n').filter((line) => line.trim());
  return (
    <div className="space-y-1 text-sm leading-6">
      {lines.map((line, index) => {
        const plain = line.trim().replaceAll('**', '');
        const title = /^(#{1,6}\s+.+|\*\*[^*]+\*\*:?)$/.test(line.trim());
        if (title)
          return (
            <p key={index} className="pt-2 font-semibold text-heading first:pt-0">
              {plain.replace(/^#+\s*/, '')}
            </p>
          );
        const point = /^([-*•]|\d+[.)])\s+(.*)$/.exec(plain);
        return point ? (
          <p key={index} className="flex gap-2 pl-1 text-heading-soft">
            <span className="shrink-0 text-muted-foreground">
              {/\d/.test(point[1]!) ? point[1] : '•'}
            </span>
            <span className="min-w-0 break-words">{point[2]}</span>
          </p>
        ) : (
          <p key={index} className="break-words text-heading-soft">
            {plain}
          </p>
        );
      })}
    </div>
  );
}

export function ComparisonAiCard({ ourId, otherId }: { ourId: string; otherId: string }) {
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const client = useQueryClient();
  const session = useWorkspaceSession();
  const mutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await createClient().functions.invoke('vehicle-comparison-ai', {
        body: { our_id: ourId, other_id: otherId, request_id: requestId },
      });
      let response = data;
      if (error && 'context' in error && error.context instanceof Response)
        response = await error.context.json().catch(() => null);
      if (error || !response?.ok) {
        if (
          response?.error?.code === 'AI_REQUEST_FAILED' ||
          response?.error?.message?.includes('refunded')
        )
          setRequestId(crypto.randomUUID());
        throw new Error(
          response?.error?.message ??
            'AI is unavailable. Retry to check this request; it will not charge twice.',
        );
      }
      return z.object({ summary: z.string(), credits: z.number() }).parse(response.data);
    },
    onSettled: () => {
      void client.invalidateQueries({
        queryKey: ['header-credit-balance', ...workspaceQueryScope(session)],
      });
    },
  });
  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle className="text-base">AI comparison support</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Generate talking points from these specifications using your configured AI provider. Costs
          1 Credit; only runs when you press the button.
        </p>
        <Button
          disabled={mutation.isPending || mutation.isSuccess}
          onClick={() => mutation.mutate()}
        >
          {mutation.isPending
            ? 'Generating…'
            : mutation.isSuccess
              ? 'Generated · 1 credit'
              : 'Generate comparison · 1 credit'}
        </Button>
        {mutation.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {mutation.error.message}
          </p>
        ) : null}
        {mutation.data ? (
          <>
            <AiText text={mutation.data.summary} />
            <p className="text-xs text-muted-foreground">
              AI-generated — review against dealer-provided specifications before sharing with a
              customer.
            </p>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
