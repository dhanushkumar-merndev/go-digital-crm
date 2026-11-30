/** Labels for voice-server call rows, shared by the Calling page and the lead's calls. */

export const callStatus: Record<
  string,
  { label: string; variant: 'success' | 'warning' | 'destructive' | 'info' | 'secondary' }
> = {
  completed: { label: 'Completed', variant: 'success' },
  in_progress: { label: 'In progress', variant: 'warning' },
  ringing: { label: 'Ringing', variant: 'info' },
  queued: { label: 'Queued', variant: 'info' },
  failed: { label: 'Failed', variant: 'destructive' },
  no_answer: { label: 'No answer', variant: 'secondary' },
  busy: { label: 'Busy', variant: 'secondary' },
};

export const handledByLabel = { ai: 'AI agent', staff: 'Staff', ivr: 'IVR' };
