'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Megaphone, TriangleAlert, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { closeAnnouncement, useMyAnnouncements } from './platform-desk-api';

type Shown = { title: string; body?: string | null; tone: 'INFO' | 'WARNING' };

export function AnnouncementStrip({
  announcement,
  onClose,
  className,
}: {
  announcement: Shown;
  onClose?: () => void;
  className?: string;
}) {
  const warning = announcement.tone === 'WARNING';
  const Icon = warning ? TriangleAlert : Megaphone;
  return (
    <div
      className={cn(
        'flex items-start gap-3 border-b px-4 py-2 text-sm md:px-6',
        warning
          ? 'border-amber-200 bg-amber-50 text-amber-950'
          : 'border-blue-200 bg-blue-50 text-blue-950',
        className,
      )}
    >
      <Icon className="mt-0.5 size-4 shrink-0" />
      <p className="min-w-0 flex-1 break-words">
        <span className="font-semibold">{announcement.title}</span>
        {announcement.body ? <span className="opacity-90"> {announcement.body}</span> : null}
      </p>
      {onClose ? (
        <button
          type="button"
          aria-label="Close this message"
          onClick={onClose}
          className="rounded p-0.5 opacity-70 hover:opacity-100"
        >
          <X className="size-4" />
        </button>
      ) : null}
    </div>
  );
}

/** A message from Go Digital Marketing, across the top of the dealership's CRM until it is closed. */
export function AnnouncementBar() {
  const client = useQueryClient();
  const query = useMyAnnouncements(true);
  const close = useMutation({
    meta: { toast: false },
    mutationFn: closeAnnouncement,
    onMutate: (id) =>
      client.setQueryData(['my-announcements'], (rows: { id: string }[] | undefined) =>
        rows?.filter((row) => row.id !== id),
      ),
    onError: () => void client.invalidateQueries({ queryKey: ['my-announcements'] }),
  });
  if (!query.data?.length) return null;
  return (
    <div role="status" className="lg:ml-[252px]">
      {query.data.map((row) => (
        <AnnouncementStrip key={row.id} announcement={row} onClose={() => close.mutate(row.id)} />
      ))}
    </div>
  );
}
