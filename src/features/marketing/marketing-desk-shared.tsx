'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { usePathname } from 'next/navigation';
import { ImageIcon, Mail, MessageCircle, MessageSquareText } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { toast } from '@/components/ui/toast';
import {
  fetchMarketingApprovals,
  isMarketingConflict,
  marketingErrorText,
  marketingQueryFamilies,
  planStatusLabels,
  planStatusTone,
  platformLabels,
} from './marketing-desk-api';

// Layout helpers and dates are the same as the other desks'.
export { dateOnly, dateTime, InfoItem, todayIso } from '@/features/finance/finance-case-shared';
export { TextDialog } from '@/features/accessories/accessories-shared';

/** ₹ with Indian grouping; a missing figure is "—", never ₹0. */
export function rupees(value: number | null | undefined, digits = 0) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `₹${value.toLocaleString('en-IN', { maximumFractionDigits: digits, minimumFractionDigits: 0 })}`;
}

export function whole(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-IN', { maximumFractionDigits: 0 });
}

export function percent(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toLocaleString('en-IN', { maximumFractionDigits: 1 })}%`;
}

/** Minutes as "45 min", "3 h 10 min", "2 d 4 h". */
export function minutesText(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const minutes = Math.round(value);
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return `${Math.floor(minutes / 1440)} d ${Math.floor((minutes % 1440) / 60)} h`;
}

/** "2026-12-17" in India time, for date inputs and RPC ranges. */
export function istDate(offsetDays = 0) {
  const now = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
}

export function useInvalidateMarketing() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of marketingQueryFamilies)
      void queryClient.invalidateQueries({ queryKey: [key] });
  };
}

/** A desk change: success toast, every marketing view refreshed, the reason in words on failure. */
export function useMarketingAction<Input, Result>(
  run: (input: Input) => Promise<Result>,
  success: string | ((input: Input, result: Result) => string),
  onSuccess?: (result: Result, input: Input) => void,
) {
  const invalidate = useInvalidateMarketing();
  return useMutation({
    meta: { toast: false },
    mutationFn: run,
    onSuccess: (result, input) => {
      toast.add({
        type: 'success',
        title: typeof success === 'function' ? success(input, result) : success,
      });
      invalidate();
      onSuccess?.(result, input);
    },
    onError: (error) => {
      toast.add({ type: 'error', title: 'Not saved', description: marketingErrorText(error) });
      if (isMarketingConflict(error)) invalidate();
    },
  });
}

export function PlanStatusBadge({ status }: { status: string }) {
  return (
    <Badge variant={planStatusTone(status)} className="rounded px-2 py-0 text-[11px]">
      {planStatusLabels[status] ?? status}
    </Badge>
  );
}

export function PlatformChips({ platforms }: { platforms: string[] }) {
  return (
    <span className="flex flex-wrap gap-1">
      {platforms.map((platform) => (
        <span
          key={platform}
          className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600"
        >
          {platformLabels[platform] ?? platform}
        </span>
      ))}
    </span>
  );
}

/**
 * A post's picture as a small square. `url` comes from one batched `useObjectImageUrls` call in the
 * list, so a page asks for its pictures once; no picture shows a plain icon, never a broken image.
 */
export function PostPicture({
  url,
  size = 40,
  label,
}: {
  url: string | null | undefined;
  size?: number;
  label: string;
}) {
  return (
    <span
      className="grid shrink-0 place-items-center overflow-hidden rounded-md border border-slate-200 bg-slate-50 text-slate-400"
      style={{ width: size, height: size }}
    >
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element -- short-lived private link
        <img src={url} alt={label} className="size-full object-cover" />
      ) : (
        <ImageIcon className="size-1/2" aria-label="No picture" />
      )}
    </span>
  );
}

/** Why a platform did not take a post, in words; never the raw code (docs/ui-standards.md). */
export function postFailureText(code: string) {
  if (code.includes('CONNECTION') || code.includes('CREDENTIAL') || code.includes('TOKEN'))
    return 'Did not go out: the account needs reconnecting. Ask your admin, then edit and send again.';
  if (code.includes('IMAGE') || code.includes('VIDEO') || code.includes('MEDIA'))
    return 'Did not go out: the platform refused the picture or video. Pick another and send again.';
  if (code.includes('TEXT_TOO_LONG'))
    return 'Did not go out: the text is too long for this platform.';
  if (code.includes('RATE'))
    return 'Did not go out yet: the platform is limiting posts; it tries again.';
  return 'Did not go out: the platform refused it. Edit and send again, or ask your admin.';
}

/** A link to the published post where the platform's id makes one; demo ids never link. */
export function publishedPostUrl(platform: string, providerPostId: string | null) {
  if (!providerPostId || providerPostId.startsWith('demo-')) return null;
  const id = encodeURIComponent(providerPostId);
  if (platform === 'FACEBOOK') return `https://www.facebook.com/${id}`;
  if (platform === 'X') return `https://x.com/i/web/status/${id}`;
  if (platform === 'LINKEDIN') return `https://www.linkedin.com/feed/update/${providerPostId}`;
  if (platform === 'YOUTUBE') return `https://youtu.be/${id}`;
  return null;
}

/** The Digital Marketing Executive's pages: switching something on asks the Manager first. */
export function useIsMarketingExecutive() {
  return (usePathname() ?? '').startsWith('/digital-marketing-executive');
}

/** Drips, automations and sends someone asked the Manager to switch on, by their id. */
export function useWaitingForManager() {
  const approvals = useQuery({
    queryKey: ['marketing-desk', 'approvals', 'waiting-ids'],
    queryFn: ({ signal }) => fetchMarketingApprovals('PENDING', signal),
    staleTime: 30_000,
  });
  return new Set((approvals.data?.rows ?? []).map((row) => row.resource_id));
}

const channelNames: Record<string, string> = {
  WHATSAPP: 'WhatsApp',
  WHATSAPP_BUSINESS: 'WhatsApp',
  PERSONAL_WHATSAPP: 'My WhatsApp',
  SMS: 'SMS',
  EMAIL: 'Email',
  MANUAL: 'Sent by hand',
};

/** A message channel in words ("WHATSAPP" never reaches the screen). */
export function channelLabel(channel: string | null | undefined) {
  if (!channel) return '—';
  return (
    channelNames[channel.toUpperCase()] ??
    channel.charAt(0).toUpperCase() + channel.slice(1).toLowerCase().replaceAll('_', ' ')
  );
}

/** The channel's icon and name, for tables and sheets. */
export function ChannelName({ channel }: { channel: string | null | undefined }) {
  const code = (channel ?? '').toUpperCase();
  const Icon = code === 'EMAIL' ? Mail : code === 'SMS' ? MessageSquareText : MessageCircle;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <Icon className="size-4 text-muted-foreground" aria-hidden />
      {channelLabel(channel)}
    </span>
  );
}

const statusWords: Record<string, string> = {
  APPROVED: 'approved',
  PENDING: 'waiting for approval',
  REJECTED: 'not approved',
  PAUSED: 'paused',
  DISABLED: 'switched off',
  ACTIVE: 'active',
  DRAFT: 'draft',
  ARCHIVED: 'archived',
};
/** A template's or drip's status inside an option label: "approved", never "APPROVED". */
export function templateStatusLabel(status: string) {
  return statusWords[status] ?? status.toLowerCase().replaceAll('_', ' ');
}
