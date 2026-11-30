'use client';

import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  ChevronDown,
  LoaderCircle,
  QrCode,
  RefreshCw,
  ShieldAlert,
  Unplug,
} from 'lucide-react';
import { WhatsAppIcon } from '@/components/shared/whatsapp-icon';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import {
  disconnectPersonalWhatsApp,
  fetchPersonalWhatsAppStatus,
  personalWhatsAppReason,
  startPersonalWhatsApp,
  checkPersonalWhatsAppAvailability,
} from './personal-whatsapp-api';

const QR_SIZE = 224;
const CONSENT_KEY = 'gdm.personal-whatsapp.consent';
const CONSENT_VERSION = 'pilot-v1';

// Agreeing once per browser is enough; the risk notice stays on screen every time.
function hasConsent() {
  try {
    return window.localStorage.getItem(CONSENT_KEY) === CONSENT_VERSION;
  } catch {
    return false;
  }
}
function rememberConsent() {
  try {
    window.localStorage.setItem(CONSENT_KEY, CONSENT_VERSION);
  } catch {
    // Private windows may refuse storage; the user is simply asked again next time.
  }
}

function secondsAgo(iso: string | null, now: number) {
  if (!iso) return null;
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  return `${Math.round(seconds / 60)} min ago`;
}

function QrCanvas({ value }: { value: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (canvas.current) void QRCode.toCanvas(canvas.current, value, { width: QR_SIZE, margin: 1 });
    const current = canvas.current;
    return () => {
      current?.getContext('2d')?.clearRect(0, 0, QR_SIZE, QR_SIZE);
    };
  }, [value]);
  return (
    <canvas
      ref={canvas}
      width={QR_SIZE}
      height={QR_SIZE}
      aria-label="Scan this QR code using WhatsApp Linked devices"
      className="rounded-md"
    />
  );
}

const SCAN_STEPS = [
  'Open WhatsApp on your phone',
  'Tap Menu ⋮ or Settings, then Linked devices',
  'Tap Link a device and point your phone at this code',
];

function ScanSteps() {
  return (
    <ol className="space-y-2.5">
      {SCAN_STEPS.map((step, index) => (
        <li key={step} className="flex items-start gap-2.5 text-sm">
          <span className="grid size-5 shrink-0 place-items-center rounded-full bg-emerald-600 text-[11px] font-semibold text-white">
            {index + 1}
          </span>
          <span className="leading-5">{step}</span>
        </li>
      ))}
    </ol>
  );
}

/** Fixed-size frame so the dialog does not jump between preparing, QR and linking. */
function QrFrame({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="relative mx-auto grid place-items-center rounded-2xl border bg-white p-2.5 shadow-xs"
      style={{ width: QR_SIZE + 20, height: QR_SIZE + 20 }}
    >
      {children}
    </div>
  );
}

export function PersonalWhatsAppDialog({ scope }: { scope: readonly unknown[] }) {
  const [open, setOpen] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [gatewayStarting, setGatewayStarting] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // The QR last shown and how long it lives, for the countdown bar (WhatsApp's first code
  // lives longer than the ones after it). Set means a code was on screen this attempt.
  const [shownQr, setShownQr] = useState<{ qr: string; ms: number } | null>(null);
  const autoStarted = useRef(false);
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ['personal-whatsapp-link', ...scope],
    queryFn: ({ signal }) => fetchPersonalWhatsAppStatus(undefined, signal),
    enabled: open,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!open || !data?.enabled || query.state.error) return false;
      if (data.status === 'CONNECTED') return 15000;
      const qrShown = data.qr && data.qr_expires_at && Date.parse(data.qr_expires_at) > Date.now();
      // The server has a QR in about a second; check often until it is on screen, then
      // every second so a scan turns into "connected" without a visible wait.
      if (qrShown) return 1000;
      if (Date.parse(data.attempt_expires_at) > Date.now()) return 400;
      return data.masked_phone ? 2000 : false;
    },
    staleTime: 10000,
    gcTime: 0,
    retry: false,
    meta: { persist: false },
  });
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open]);
  // The header button's own read: is my number linked? Cheap (a database read, no QR,
  // does not wake the WhatsApp service), so the button says "connected" before opening.
  const summary = useQuery({
    queryKey: ['personal-whatsapp-summary', ...scope],
    queryFn: ({ signal }) => fetchPersonalWhatsAppStatus(undefined, signal),
    enabled: !open,
    staleTime: 60_000,
    retry: false,
    meta: { persist: false },
  });
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['personal-whatsapp-link', ...scope] }),
      queryClient.invalidateQueries({ queryKey: ['personal-whatsapp-summary', ...scope] }),
      queryClient.invalidateQueries({ queryKey: ['personal-whatsapp-status', ...scope] }),
      queryClient.invalidateQueries({ queryKey: ['shared-inbox', ...scope] }),
    ]);
  };
  const link = useMutation({
    mutationFn: startPersonalWhatsApp,
    onMutate: () => {
      rememberConsent();
      setShownQr(null);
    },
    onSuccess: refresh,
  });
  const availability = useMutation({
    mutationFn: () => checkPersonalWhatsAppAvailability(() => setGatewayStarting(true)),
    retry: false,
    meta: { toast: false },
    onMutate: () => setGatewayStarting(false),
    onSuccess: (data) => {
      queryClient.setQueryData(['personal-whatsapp-link', ...scope], data);
      setNow(Date.now());
      setShowDetails(false);
      setConfirmDisconnect(false);
      autoStarted.current = false;
      setOpen(true);
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'WhatsApp is unavailable',
        description: 'Connection service did not become ready. Try again shortly.',
      }),
    onSettled: () => setGatewayStarting(false),
  });
  const disconnect = useMutation({
    mutationFn: () => disconnectPersonalWhatsApp(status.data!.connection_id),
    onSuccess: async () => {
      setConfirmDisconnect(false);
      queryClient.setQueryData(['personal-whatsapp-link', ...scope], null);
      await refresh();
    },
  });
  const data = status.data;
  const connected = data?.enabled && data.status === 'CONNECTED';
  // Only a link in progress can expire; a disconnected number keeps its old attempt time.
  const expired =
    data?.enabled && Date.parse(data.attempt_expires_at) <= now && !connected && !data.masked_phone;
  const qrValid =
    data?.qr && data.qr_expires_at && Date.parse(data.qr_expires_at) > now && !expired;
  // Every socket is in use by someone online; the link is kept and retried.
  const serverBusy = data?.enabled && data.status === 'BUSY';
  const working = data?.enabled && !expired && !connected && !serverBusy;
  const busy = link.isPending || disconnect.isPending;
  const error = link.error ?? disconnect.error;

  if (qrValid && data?.qr && shownQr?.qr !== data.qr)
    setShownQr({ qr: data.qr, ms: Math.max(1000, Date.parse(data.qr_expires_at!) - now) });
  // The QR went away without the code expiring: the phone scanned it and is linking.
  const linking = working && !qrValid && shownQr !== null && !data?.masked_phone;
  const qrSecondsLeft = qrValid
    ? Math.max(0, Math.ceil((Date.parse(data.qr_expires_at!) - now) / 1000))
    : 0;
  const qrPercent =
    qrValid && shownQr
      ? Math.min(100, ((Date.parse(data.qr_expires_at!) - now) / shownQr.ms) * 100)
      : 0;

  // Someone who already agreed goes straight to the QR when the dialog opens.
  const idle = open && status.isSuccess && !data?.enabled && !link.isPending && !link.isError;
  useEffect(() => {
    if (!idle || autoStarted.current || !hasConsent()) return;
    autoStarted.current = true;
    link.mutate();
  }, [idle, link]);

  const usedPercent = data
    ? Math.min(100, (data.daily_sent / Math.max(1, data.daily_limit)) * 100)
    : 0;
  const lastCheck = secondsAgo(data?.heartbeat_at ?? null, now);
  const linked = open ? (data ?? summary.data) : summary.data;
  const linkedNumber = linked?.enabled && linked.status === 'CONNECTED';
  const live = data?.heartbeat_at ? now - Date.parse(data.heartbeat_at) < 60_000 : false;

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={availability.isPending}
        onClick={() => availability.mutate()}
        className={cn(
          'gap-2 bg-white text-heading shadow-none',
          linkedNumber
            ? 'border-emerald-200/90 pr-1.5 hover:border-emerald-300 hover:bg-emerald-50/40'
            : 'hover:bg-slate-50',
        )}
        title={
          linkedNumber
            ? `My WhatsApp connected${linked?.masked_phone ? ` (${linked.masked_phone.replace(/^[*•\s]+/, '')})` : ''}`
            : 'Connect your personal WhatsApp number'
        }
      >
        {availability.isPending ? (
          <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
        ) : (
          <WhatsAppIcon className="size-4 shrink-0 text-emerald-600" />
        )}
        {gatewayStarting ? (
          'Starting WhatsApp…'
        ) : availability.isPending ? (
          'Checking…'
        ) : linkedNumber ? (
          <>
            <span>My WhatsApp</span>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200/80 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-emerald-700">
              <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden />
              {linked?.masked_phone ? linked.masked_phone.replace(/^[*•\s]+/, '') : 'Connected'}
            </span>
          </>
        ) : (
          'Connect my WhatsApp'
        )}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          setOpen(value);
          if (!value) {
            queryClient.removeQueries({ queryKey: ['personal-whatsapp-link', ...scope] });
            void queryClient.invalidateQueries({
              queryKey: ['personal-whatsapp-summary', ...scope],
            });
            link.reset();
            disconnect.reset();
            setConfirmDisconnect(false);
          }
        }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-heading">
              My WhatsApp
              <Badge
                variant="outline"
                className="border-slate-200 bg-slate-100/80 px-2 py-0.5 text-[11px] font-medium text-slate-600"
              >
                Experimental
              </Badge>
            </DialogTitle>
            <DialogDescription>
              {connected
                ? 'Your number is linked to your customer inbox.'
                : 'Link your own number to chat with your customers from the CRM.'}
            </DialogDescription>
          </DialogHeader>

          {status.isPending ? (
            <div className="space-y-3">
              <Skeleton
                className="mx-auto rounded-2xl"
                style={{ width: QR_SIZE + 20, height: QR_SIZE + 20 }}
              />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ) : status.isError ? (
            <div className="space-y-3 rounded-xl border bg-slate-50/60 p-4 text-sm">
              <p className="text-heading-soft">Connection status is unavailable.</p>
              <Button variant="outline" size="sm" onClick={() => void status.refetch()}>
                Try again
              </Button>
            </div>
          ) : connected ? (
            <div className="space-y-3.5">
              <div className="flex items-center gap-3 rounded-xl border border-emerald-200/90 bg-emerald-50/50 p-3.5">
                <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-emerald-600 text-white shadow-2xs">
                  <CheckCircle2 className="size-5" aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-base font-semibold tracking-wide tabular-nums text-heading">
                    {data.masked_phone?.replace(/^\*+/, '•••• ')}
                  </p>
                  <p className="mt-0.5 flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                    <span
                      className={`size-2 rounded-full ${live ? 'animate-pulse bg-emerald-500' : 'bg-amber-500'}`}
                      aria-hidden
                    />
                    {live ? 'Online' : 'Waiting for your phone'}
                    {lastCheck ? ` · checked ${lastCheck}` : ''}
                  </p>
                </div>
                <Badge
                  variant="success"
                  className="shrink-0 border border-emerald-200 bg-white text-emerald-700"
                >
                  Connected
                </Badge>
              </div>

              <div className="space-y-3 rounded-xl border bg-slate-50/60 p-3.5">
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-heading-soft">
                      Messages sent from the CRM today
                    </span>
                    <span className="font-semibold tabular-nums text-heading">
                      {data.daily_sent} / {data.daily_limit}
                    </span>
                  </div>
                  <Progress
                    value={usedPercent}
                    className="h-1.5 bg-slate-200/80"
                    aria-label="Messages sent in the last 24 hours"
                  />
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {['Text messages', 'CRM contacts only', 'Last 30 days synced'].map((item) => (
                    <span
                      key={item}
                      className="rounded-md border border-slate-200/80 bg-white px-2 py-0.5 text-[11px] font-medium text-heading-soft"
                    >
                      {item}
                    </span>
                  ))}
                </div>

                <p className="border-t border-slate-200/70 pt-2.5 text-[11px] leading-relaxed text-muted-foreground">
                  Keep your phone connected to the internet. Chats appear in All enquiries.
                </p>
              </div>
            </div>
          ) : serverBusy ? (
            <div className="space-y-3 rounded-xl border bg-slate-50/60 p-4 text-sm">
              <p className="font-medium text-heading">
                WhatsApp server is busy. Try again in a few minutes.
              </p>
              <p className="text-xs text-muted-foreground">
                Your number stays linked. It reconnects on its own once there is room.
              </p>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => link.mutate()}>
                Try again
              </Button>
            </div>
          ) : working || (link.isPending && !data?.enabled) ? (
            <div className="space-y-4">
              <QrFrame>
                {qrValid ? (
                  <QrCanvas value={data!.qr!} />
                ) : (
                  <div className="flex flex-col items-center gap-3 text-center">
                    {linking ? (
                      <CheckCircle2 className="size-8 text-emerald-600" aria-hidden />
                    ) : (
                      <LoaderCircle className="size-7 animate-spin text-muted-foreground" />
                    )}
                    <p className="px-4 text-sm">
                      {linking
                        ? 'Scanned. Linking your WhatsApp…'
                        : data?.status === 'IDLE'
                          ? 'Paused while you were away. Reconnecting…'
                          : data?.masked_phone
                            ? 'Reconnecting your WhatsApp…'
                            : 'Preparing your QR code…'}
                    </p>
                  </div>
                )}
              </QrFrame>
              {qrValid ? (
                <div className="space-y-1">
                  <Progress
                    value={qrPercent}
                    className="h-1"
                    aria-label="Time left on this QR code"
                  />
                  <p className="text-center text-xs text-muted-foreground tabular-nums">
                    New code in {qrSecondsLeft}s
                  </p>
                </div>
              ) : null}
              {linking ? null : (
                <div className="rounded-xl border bg-slate-50/60 p-3.5">
                  <ScanSteps />
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4 text-sm">
              {expired ? (
                <p className="rounded-xl border bg-slate-50/70 px-3.5 py-2.5 text-xs text-heading-soft">
                  The QR code expired before it was scanned. Get a new one below.
                </p>
              ) : (
                <div className="rounded-xl border bg-slate-50/60 p-3.5">
                  <ScanSteps />
                </div>
              )}
              <p className="text-xs text-muted-foreground">
                Text only · CRM contacts only · 50 messages a day
              </p>
              <Button className="w-full" disabled={busy} onClick={() => link.mutate()}>
                <QrCode className="size-4" />
                {link.isPending
                  ? 'Starting…'
                  : expired
                    ? 'Get a new QR code'
                    : 'I agree, show QR code'}
              </Button>
            </div>
          )}

          <div className="flex items-start gap-2.5 rounded-xl border border-amber-200/80 bg-amber-50/70 px-3.5 py-2.5 text-xs leading-relaxed text-amber-900">
            <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-600" />
            <span>Unofficial connection. WhatsApp may restrict or ban this number.</span>
          </div>

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {personalWhatsAppReason(error.message)}
            </p>
          )}

          {data?.enabled &&
            (confirmDisconnect ? (
              <div className="space-y-2.5 rounded-xl border border-destructive/30 bg-destructive/5 p-3.5">
                <p className="text-xs leading-relaxed text-heading">
                  Disconnect this number? CRM chats stay; new messages stop syncing until you scan
                  again.
                </p>
                <div className="flex gap-2">
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={busy}
                    onClick={() => disconnect.mutate()}
                  >
                    {disconnect.isPending ? 'Disconnecting…' : 'Yes, disconnect'}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => setConfirmDisconnect(false)}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2.5">
                <Button
                  variant="outline"
                  className="bg-white hover:bg-slate-50"
                  disabled={busy}
                  onClick={() => disconnect.mutate(undefined, { onSuccess: () => link.mutate() })}
                >
                  <RefreshCw className="size-4" /> {connected ? 'Switch number' : 'New QR code'}
                </Button>
                <Button
                  variant="outline"
                  className="border-rose-200 bg-white text-rose-600 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700"
                  disabled={busy}
                  onClick={() => setConfirmDisconnect(true)}
                >
                  <Unplug className="size-4" /> Disconnect
                </Button>
              </div>
            ))}

          <div className="overflow-hidden rounded-xl border bg-slate-50/50">
            <button
              type="button"
              className="flex w-full cursor-pointer items-center justify-between px-3.5 py-2.5 text-xs font-medium text-heading-soft transition-colors hover:text-heading"
              aria-expanded={showDetails}
              aria-controls="whatsapp-connection-details"
              onClick={() => setShowDetails((value) => !value)}
            >
              <span>{showDetails ? 'Hide details' : 'How it works'}</span>
              <ChevronDown
                className={cn(
                  'size-4 text-muted-foreground transition-transform duration-200',
                  showDetails && 'rotate-180',
                )}
              />
            </button>
            {showDetails && (
              <ul
                id="whatsapp-connection-details"
                className="list-disc space-y-1.5 border-t bg-white px-7 py-3 text-xs leading-relaxed text-muted-foreground"
              >
                <li>
                  Send messages in existing CRM chats, even before a customer replies or after 24
                  hours. No campaigns or automatic messages.
                </li>
                <li>
                  Only accessible CRM contacts are saved. Groups and media are skipped. Available
                  history up to 30 days appears in All enquiries; keep your phone online.
                </li>
                <li>
                  Switching to another number keeps each customer in one chat; messages are shown in
                  the order they were sent.
                </li>
                <li>
                  Disconnect removes saved session keys. Existing CRM messages follow your
                  account&apos;s retention policy.
                </li>
              </ul>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
