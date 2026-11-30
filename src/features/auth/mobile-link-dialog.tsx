'use client';

import Image from 'next/image';
import QRCode from 'qrcode';
import { LoaderCircle } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { createClient, hasSupabaseConfig } from '@/lib/supabase/client';

type ThemedQr = {
  size: number;
  modulesPath: string;
};

function isFinderModule(row: number, col: number, size: number) {
  return (row < 7 && col < 7) || (row < 7 && col >= size - 7) || (row >= size - 7 && col < 7);
}

function roundedSquarePath(x: number, y: number, side: number, radius: number) {
  const inner = side - 2 * radius;
  return `M${(x + radius).toFixed(2)},${y.toFixed(2)}h${inner.toFixed(2)}a${radius},${radius} 0 0 1 ${radius},${radius}v${inner.toFixed(2)}a${radius},${radius} 0 0 1 -${radius},${radius}h-${inner.toFixed(2)}a${radius},${radius} 0 0 1 -${radius},-${radius}v-${inner.toFixed(2)}a${radius},${radius} 0 0 1 ${radius},-${radius}z`;
}

function buildThemedQr(payload: string): ThemedQr {
  const qr = QRCode.create(payload, { errorCorrectionLevel: 'H' });
  const size = qr.modules.size;
  const logoModules = Math.max(5, Math.floor(size * 0.2) | 1);
  const logoStart = Math.floor((size - logoModules) / 2);
  const logoEnd = logoStart + logoModules;

  const paths: string[] = [];
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (isFinderModule(row, col, size)) continue;
      if (row >= logoStart && row < logoEnd && col >= logoStart && col < logoEnd) continue;
      if (qr.modules.get(row, col)) {
        paths.push(roundedSquarePath(col + 0.08, row + 0.08, 0.84, 0.24));
      }
    }
  }
  return { size, modulesPath: paths.join('') };
}

function ThemedQrCode({ qr }: { qr: ThemedQr }) {
  const quiet = 1;
  const total = qr.size + quiet * 2;
  const finders: Array<[number, number]> = [
    [0, 0],
    [qr.size - 7, 0],
    [0, qr.size - 7],
  ];

  return (
    <div className="relative grid size-[216px] place-items-center">
      <svg
        viewBox={`-${quiet} -${quiet} ${total} ${total}`}
        className="size-full"
        role="img"
        aria-label="One-time mobile app linking QR code"
      >
        <rect x={-quiet} y={-quiet} width={total} height={total} fill="#ffffff" />
        <path d={qr.modulesPath} fill="#17233d" />
        {finders.map(([fx, fy]) => (
          <g key={`${fx}-${fy}`}>
            <rect x={fx} y={fy} width={7} height={7} rx={1.6} fill="#17233d" />
            <rect x={fx + 1} y={fy + 1} width={5} height={5} rx={1} fill="#ffffff" />
            <rect x={fx + 2} y={fy + 2} width={3} height={3} rx={0.75} className="fill-blue-500" />
          </g>
        ))}
      </svg>
      <div className="pointer-events-none absolute grid size-10 place-items-center rounded-xl border border-slate-100 bg-white p-1 shadow-xs">
        <Image src="/logo.webp" alt="" width={28} height={28} className="size-7 object-contain" />
      </div>
    </div>
  );
}

export function MobileLinkDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [qr, setQr] = useState<ThemedQr>();
  const [expiresAt, setExpiresAt] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const challengeInFlight = useRef(false);

  const createChallenge = useCallback(
    async (force = false) => {
      const expired = expiresAt ? Date.parse(expiresAt) <= Date.now() : false;
      if ((qr && !force && !expired) || challengeInFlight.current) return;
      if (!hasSupabaseConfig()) {
        setError('Configure Supabase to create a secure one-time mobile link.');
        return;
      }
      challengeInFlight.current = true;
      if (force || expired) {
        setQr(undefined);
        setExpiresAt(undefined);
      }
      setLoading(true);
      setError(undefined);
      try {
        const { data, error: functionError } = await createClient().functions.invoke<{
          ok: boolean;
          data?: { qr_payload: string; expires_at: string };
        }>('mobile-link-create', { body: {} });
        if (functionError || !data?.data) throw functionError ?? new Error('CHALLENGE_MISSING');
        const challenge = data.data;
        setQr(buildThemedQr(challenge.qr_payload));
        setExpiresAt(challenge.expires_at);
      } catch {
        setError('A mobile link could not be created. Check your session and try again.');
      } finally {
        challengeInFlight.current = false;
        setLoading(false);
      }
    },
    [expiresAt, qr],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="sm"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
          void createChallenge();
        }}
      >
        <DialogHeader>
          <DialogTitle>Link mobile app</DialogTitle>
          <DialogDescription>
            Scan this short-lived, one-time challenge with the Go Digital Marketing CRM mobile app.
          </DialogDescription>
        </DialogHeader>
        <div className="mx-auto grid size-[248px] place-items-center rounded-2xl border bg-white p-4 shadow-xs">
          {loading ? (
            <LoaderCircle className="size-6 animate-spin text-primary" />
          ) : qr ? (
            <ThemedQrCode qr={qr} />
          ) : (
            <p className="max-w-[200px] text-center text-sm text-destructive">{error}</p>
          )}
        </div>
        <div className="space-y-3">
          {expiresAt && (
            <p className="text-center text-xs text-muted-foreground">
              Expires at{' '}
              {new Date(expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.
              It becomes invalid immediately after use.
            </p>
          )}
          <Button
            type="button"
            variant="outline"
            className="w-full"
            onClick={() => void createChallenge(true)}
          >
            Generate a new code
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
