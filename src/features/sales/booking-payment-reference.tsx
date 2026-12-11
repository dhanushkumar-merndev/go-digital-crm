'use client';

import { ImageIcon, Paperclip, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { uploadPrivateImage } from '@/lib/media-urls';
import { createClient } from '@/lib/supabase/client';

/** What a payment reference may be: a phone photo, screenshot or PDF receipt. */
const referenceMimeTypes = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'application/pdf',
] as const;
const maxReferenceBytes = 10 * 1024 * 1024;

/** Checks a picked file; returns the reason it can't be used, or null. */
export function paymentReferenceProblem(file: File) {
  if (!(referenceMimeTypes as readonly string[]).includes(file.type)) {
    return 'Use a photo (JPG, PNG, WebP, HEIC) or a PDF.';
  }
  if (file.size < 1 || file.size > maxReferenceBytes) return 'The file must be under 10 MB.';
  return null;
}

/** Uploads the picture to the booking's private files and returns its id. */
export function uploadPaymentReference(input: {
  organizationId: string;
  bookingId: string;
  file: File;
}) {
  return uploadPrivateImage({
    organizationId: input.organizationId,
    resourceType: 'booking',
    resourceId: input.bookingId,
    file: input.file,
    maxBytes: maxReferenceBytes,
    mimeTypes: referenceMimeTypes,
  });
}

/** Optional receipt / UPI screenshot / cheque photo for the payment being recorded. */
export function PaymentReferencePicker({
  file,
  onChange,
}: {
  file: File | null;
  onChange: (file: File | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <div className="grid gap-1.5 sm:col-span-2">
      <Label htmlFor="payment-reference-file">Reference photo (optional)</Label>
      <input
        ref={input}
        id="payment-reference-file"
        type="file"
        accept={referenceMimeTypes.join(',')}
        className="sr-only"
        onChange={(event) => {
          const picked = event.target.files?.[0] ?? null;
          event.target.value = '';
          if (!picked) return;
          const reason = paymentReferenceProblem(picked);
          setProblem(reason);
          onChange(reason ? null : picked);
        }}
      />
      {file ? (
        <div className="flex items-center gap-2 rounded-md border border-slate-200 px-3 py-2 text-sm">
          <ImageIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{file.name}</span>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7"
            aria-label="Remove reference photo"
            onClick={() => onChange(null)}
          >
            <X className="size-4" />
          </Button>
        </div>
      ) : (
        <Button
          type="button"
          variant="outline"
          className="justify-start font-normal text-muted-foreground"
          onClick={() => input.current?.click()}
        >
          <Paperclip className="size-4" />
          Attach receipt, UPI screenshot or cheque photo
        </Button>
      )}
      {problem ? <p className="text-xs text-destructive">{problem}</p> : null}
    </div>
  );
}

/** Opens the payment's reference picture through a short-lived signed link. */
export function PaymentReferenceLink({ fileId }: { fileId: string }) {
  const [state, setState] = useState<'idle' | 'opening' | 'failed'>('idle');
  return (
    <>
      {' · '}
      <button
        type="button"
        className="font-medium text-primary underline-offset-2 hover:underline disabled:opacity-60"
        disabled={state === 'opening'}
        onClick={async () => {
          // Open the tab inside the click so the browser does not block it, then point it at the link.
          const tab = window.open('', '_blank');
          setState('opening');
          const { data, error } = await createClient().functions.invoke<{
            ok: boolean;
            data: { download_url: string } | null;
          }>('presign-download', { body: { object_file_id: fileId } });
          if (error || !data?.ok || !data.data) {
            tab?.close();
            setState('failed');
            return;
          }
          if (tab) {
            tab.opener = null;
            tab.location.href = data.data.download_url;
          } else {
            window.location.assign(data.data.download_url);
          }
          setState('idle');
        }}
      >
        {state === 'failed' ? 'Photo unavailable, retry' : 'View photo'}
      </button>
    </>
  );
}
