'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import { createContext, useContext, type ReactNode } from 'react';
import { z } from 'zod';
import { toast } from '@/components/ui/toast';
import { createClient } from '@/lib/supabase/client';
import { isVersionConflictCode } from '@/lib/supabase/version-conflict';

const filledSchema = z.array(
  z.object({
    field_key: z.string(),
    extraction_run_id: z.uuid(),
    call_started_at: z.string().nullable(),
  }),
);

/** Fields of a lead that still hold the value AI took from a call. */
async function fetchAiFilledFields(leadId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_lead_ai_filled_fields', { target_lead_id: leadId });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return filledSchema.parse(data);
}

export async function undoAiFilledField(input: { extractionRunId: string; fieldKey: string }) {
  const { data, error } = await createClient().rpc('undo_ai_filled_field', {
    target_extraction_run_id: input.extractionRunId,
    target_field_key: input.fieldKey,
  });
  if (error) throw error;
  return z.object({ undone: z.boolean() }).parse(data);
}

/** Undo with its messages; `onUndone` refreshes the screen that shows the value. */
export function useUndoAiFilledField(onUndone: () => void) {
  const client = useQueryClient();
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['lead-ai-filled'] });
    void client.invalidateQueries({ queryKey: ['ai-call-field-review'] });
    void client.invalidateQueries({ queryKey: ['lead-journey'] });
    onUndone();
  };
  return useMutation({
    meta: { toast: false },
    mutationFn: undoAiFilledField,
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Undone. The field is empty again.' });
      refresh();
    },
    onError: (error) => {
      const code = (error as { code?: string }).code;
      toast.add({
        type: 'error',
        title: 'Could not undo',
        description: isVersionConflictCode(code)
          ? 'Someone changed this field since. It was left as it is.'
          : 'You may not have permission to change this lead. Try again.',
      });
      refresh();
    },
  });
}

type FilledContext = {
  fields: z.infer<typeof filledSchema>;
  canUndo: boolean;
  busy: boolean;
  undo: (input: { extractionRunId: string; fieldKey: string }) => void;
};

const AiFilledContext = createContext<FilledContext | null>(null);

export function AiFilledProvider({
  leadId,
  canUndo,
  onUndone,
  children,
}: {
  leadId: string;
  canUndo: boolean;
  onUndone: () => void;
  children: ReactNode;
}) {
  const filled = useQuery({
    queryKey: ['lead-ai-filled', leadId],
    queryFn: ({ signal }) => fetchAiFilledFields(leadId, signal),
  });
  const undo = useUndoAiFilledField(onUndone);
  return (
    <AiFilledContext.Provider
      value={{ fields: filled.data ?? [], canUndo, busy: undo.isPending, undo: undo.mutate }}
    >
      {children}
    </AiFilledContext.Provider>
  );
}

export function AiFilledBadge() {
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-violet-50 px-1.5 py-0.5 text-[11px] font-medium text-violet-700">
      <Sparkles className="size-3" /> Filled by AI
    </span>
  );
}

/** "Filled by AI" with Undo under a value; nothing when a person entered it. */
export function AiFilledMark({ fieldKey, label }: { fieldKey: string; label: string }) {
  const context = useContext(AiFilledContext);
  const field = context?.fields.find((item) => item.field_key === fieldKey);
  if (!context || !field) return null;
  return (
    <div className="mt-1 flex items-center gap-2">
      <AiFilledBadge />
      {context.canUndo && (
        <button
          type="button"
          className="text-[11px] font-medium text-primary hover:underline disabled:opacity-50"
          aria-label={`Undo ${label}`}
          disabled={context.busy}
          onClick={() =>
            context.undo({ extractionRunId: field.extraction_run_id, fieldKey: field.field_key })
          }
        >
          Undo
        </button>
      )}
    </div>
  );
}
