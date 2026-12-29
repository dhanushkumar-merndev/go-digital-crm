'use client';

import { useQuery } from '@tanstack/react-query';
import { CalendarClock, Check, Pencil, Undo2, X, XCircle } from 'lucide-react';
import { useState } from 'react';
import { StoredPicture } from '@/components/shared/stored-picture';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { Input } from '@/components/ui/input';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import {
  cancelPostGroup,
  decideMarketingItem,
  fetchPostGroup,
  platformLabels,
  reschedulePostGroup,
  withdrawMarketingApproval,
  type PostGroup,
} from './marketing-desk-api';
import {
  dateTime,
  istDate,
  PlanStatusBadge,
  PostPicture,
  postFailureText,
  publishedPostUrl,
  TextDialog,
  useMarketingAction,
} from './marketing-desk-shared';
import { useObjectImageUrls } from '@/lib/media-urls';

// One post across its platforms (owner plan 2026-12-17): what each platform did, the Manager's
// approve / not approve, and edit, move, cancel or take back for the people allowed to.

const eventLabels: Record<string, string> = {
  created: 'Written',
  edited: 'Edited',
  approval_requested: 'Sent for approval',
  approved: 'Approved',
  rejected: 'Not approved',
  withdrawn: 'Taken back',
  scheduled: 'Scheduled',
  rescheduled: 'Moved',
  cancelled: 'Cancelled',
};

const metricNames: Array<[string, string]> = [
  ['likes', 'likes'],
  ['comments', 'comments'],
  ['shares', 'shares'],
  ['views', 'views'],
  ['clicks', 'clicks'],
];

export function PostGroupSheet({
  groupId,
  onClose,
  onEdit,
}: {
  groupId: string;
  onClose: () => void;
  onEdit: (group: PostGroup) => void;
}) {
  const detail = useQuery({
    queryKey: ['marketing-desk', 'post-group', groupId],
    queryFn: ({ signal }) => fetchPostGroup(groupId, signal),
    retry: retryRpcRead,
  });
  const data = detail.data;
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl">
        <SheetHeader className="border-b px-6 py-4 pr-12">
          <div className="flex flex-wrap items-center gap-2">
            <SheetTitle>{data?.title ?? 'Post'}</SheetTitle>
            {data ? <PlanStatusBadge status={data.view_status} /> : null}
          </div>
          <SheetDescription>
            {data
              ? `${data.scheduled_for ? `Goes out ${dateTime(data.scheduled_for)}` : 'No time set'} · ${data.branch ?? 'Every branch'} · written by ${data.created_by_name ?? '—'}`
              : 'Loading…'}
          </SheetDescription>
        </SheetHeader>
        {detail.isError ? (
          <div className="p-6">
            <ErrorState
              title="This post could not be opened"
              description="It may have been removed, or it belongs to a branch you cannot see."
              reference="GDM-MARKETING-POST"
              onRetry={() => void detail.refetch()}
              retrying={detail.isFetching}
            />
          </div>
        ) : !data ? (
          <div className="p-6">
            <Skeleton className="h-80 rounded-xl" />
          </div>
        ) : (
          <GroupBody group={data} onClose={onClose} onEdit={onEdit} />
        )}
      </SheetContent>
    </Sheet>
  );
}

function GroupBody({
  group,
  onClose,
  onEdit,
}: {
  group: PostGroup;
  onClose: () => void;
  onEdit: (group: PostGroup) => void;
}) {
  const [dialog, setDialog] = useState<'reject' | 'cancel' | 'move' | null>(null);
  const decide = useMarketingAction(decideMarketingItem, (input) =>
    input.approve ? 'Approved; it goes out as planned' : 'Sent back with your reason',
  );
  const withdraw = useMarketingAction(withdrawMarketingApproval, 'Taken back to a draft');
  const cancel = useMarketingAction(cancelPostGroup, 'Post cancelled', () => setDialog(null));
  const mine = group.created_by === group.viewer_id;
  const waiting = group.status === 'PENDING_APPROVAL';
  const live = !['PUBLISHED', 'PARTLY_PUBLISHED', 'PUBLISHING', 'CANCELLED'].includes(
    group.view_status,
  );
  const canCancel =
    live &&
    group.status !== 'CANCELLED' &&
    (group.is_lead || (mine && group.status !== 'APPROVED'));
  const canMove = live && group.status !== 'REJECTED' && (group.is_lead || mine);
  return (
    <>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-slate-50/40 px-6 py-5">
        <GroupPicture fileId={group.picture_file_id} title={group.title} />
        {group.status === 'REJECTED' && group.rejection_reason ? (
          <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
            Not approved: {group.rejection_reason.replace(/[.\s]+$/, '')}. Edit it and send it
            again.
          </p>
        ) : null}
        {waiting ? (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            Waiting for the Digital Marketing Manager since {dateTime(group.approval?.requested_at)}
            {group.approval?.note ? ` · “${group.approval.note}”` : ''}.
          </p>
        ) : null}
        {group.occasion ? (
          <p className="text-xs text-heading-soft">
            For {group.occasion.name} ({group.occasion.date})
            {group.occasion.idea ? ` · idea: ${group.occasion.idea}` : ''}
          </p>
        ) : null}
        {group.posts
          .filter((post) => post.status !== 'CANCELLED')
          .map((post) => {
            const metrics = post.metrics ?? {};
            const counts = metricNames
              .map(([key, word]) =>
                typeof metrics[key] === 'number'
                  ? `${(metrics[key] as number).toLocaleString('en-IN')} ${word}`
                  : null,
              )
              .filter(Boolean);
            return (
              <SectionCard
                key={post.id}
                title={platformLabels[post.platform] ?? post.platform}
                description={post.account ? `From ${post.account}` : 'No account picked'}
                action={<PlanStatusBadge status={post.status} />}
              >
                <p className="whitespace-pre-wrap break-words text-sm text-heading">
                  {post.content}
                </p>
                {post.safe_error_code ? (
                  <p className="mt-2 text-xs text-rose-700">
                    {postFailureText(post.safe_error_code)}
                  </p>
                ) : null}
                {post.published_at ? (
                  <p className="mt-2 text-xs text-muted-foreground">
                    Published {dateTime(post.published_at)}
                    {counts.length ? ` · ${counts.join(' · ')}` : ' · no likes or views read yet'}
                    {publishedPostUrl(post.platform, post.provider_post_id) ? (
                      <>
                        {' · '}
                        <a
                          href={publishedPostUrl(post.platform, post.provider_post_id) ?? undefined}
                          target="_blank"
                          rel="noreferrer"
                          className="font-medium text-blue-700 hover:underline"
                        >
                          Open the post
                        </a>
                      </>
                    ) : null}
                  </p>
                ) : null}
              </SectionCard>
            );
          })}
        <SectionCard title="Timeline" flush>
          <ul className="divide-y divide-slate-100">
            {group.events.map((event, index) => (
              <li key={index} className="flex items-start justify-between gap-3 px-4 py-2 text-sm">
                <span className="min-w-0">
                  <span className="block font-medium text-heading">
                    {eventLabels[event.event] ?? event.event}
                  </span>
                  {event.note ? (
                    <span className="block text-xs text-heading-soft">{event.note}</span>
                  ) : null}
                </span>
                <span className="shrink-0 text-right text-xs text-muted-foreground">
                  {event.actor ?? 'System'}
                  <br />
                  {dateTime(event.at)}
                </span>
              </li>
            ))}
          </ul>
        </SectionCard>
      </div>
      <SheetFooter className="flex-row flex-wrap items-center justify-end gap-2 border-t bg-slate-50/60 px-6 py-3.5">
        {group.can_approve && group.approval ? (
          <>
            <Button
              variant="outline"
              disabled={decide.isPending}
              onClick={() => setDialog('reject')}
            >
              <X className="size-4" />
              Not approved
            </Button>
            <Button
              disabled={decide.isPending}
              onClick={() =>
                decide.mutate({ approvalId: group.approval!.id, approve: true, note: null })
              }
            >
              <Check className="size-4" />
              Approve
            </Button>
          </>
        ) : null}
        {waiting && mine && !group.is_lead && group.approval ? (
          <Button
            variant="outline"
            disabled={withdraw.isPending}
            onClick={() => withdraw.mutate(group.approval!.id)}
          >
            <Undo2 className="size-4" />
            Take back
          </Button>
        ) : null}
        {group.can_edit ? (
          <Button variant="outline" onClick={() => onEdit(group)}>
            <Pencil className="size-4" />
            Edit
          </Button>
        ) : null}
        {canMove ? (
          <Button variant="outline" onClick={() => setDialog('move')}>
            <CalendarClock className="size-4" />
            Move
          </Button>
        ) : null}
        {canCancel ? (
          <Button
            variant="outline"
            className="text-destructive"
            onClick={() => setDialog('cancel')}
          >
            <XCircle className="size-4" />
            Cancel post
          </Button>
        ) : null}
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </SheetFooter>
      {dialog === 'reject' && group.approval ? (
        <TextDialog
          title={`Not approve · ${group.title}`}
          description="The person who wrote it sees your reason and can fix it."
          label="Reason"
          submitLabel="Send back"
          minLength={3}
          pending={decide.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(reason) =>
            decide.mutate(
              { approvalId: group.approval!.id, approve: false, note: reason },
              { onSuccess: () => setDialog(null) },
            )
          }
        />
      ) : null}
      {dialog === 'cancel' ? (
        <TextDialog
          title={`Cancel · ${group.title}`}
          description="Posts not yet published are stopped. Published ones stay on the platform."
          label="Reason"
          submitLabel="Cancel post"
          destructive
          minLength={3}
          pending={cancel.isPending}
          onClose={() => setDialog(null)}
          onSubmit={(reason) =>
            cancel.mutate({ groupId: group.id, version: group.version, reason })
          }
        />
      ) : null}
      {dialog === 'move' ? (
        <MoveDialog group={group} isLead={group.is_lead} onClose={() => setDialog(null)} />
      ) : null}
    </>
  );
}

function MoveDialog({
  group,
  isLead,
  onClose,
}: {
  group: PostGroup;
  isLead: boolean;
  onClose: () => void;
}) {
  const [date, setDate] = useState(istDate(1));
  const [time, setTime] = useState('10:00');
  const move = useMarketingAction(
    reschedulePostGroup,
    (_, result) =>
      result.status === 'PENDING_APPROVAL' ? 'Moved; sent to the Manager again' : 'Moved',
    onClose,
  );
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Move · ${group.title}`}
      description={
        isLead || group.status !== 'APPROVED'
          ? 'Every platform moves to the new time.'
          : 'Moving an approved post sends it to the Manager again.'
      }
      size="sm"
      submitLabel="Move"
      pending={move.isPending}
      submitDisabled={!date || time.length !== 5}
      onSubmit={(event) => {
        event.preventDefault();
        move.mutate({ groupId: group.id, version: group.version, at: `${date}T${time}:00+05:30` });
      }}
    >
      <FormDialogSection title="New time">
        <FormDialogField label="Day" required>
          <DatePickerInput
            value={date}
            min={istDate()}
            onChange={setDate}
            clearable={false}
            aria-label="Day"
          />
        </FormDialogField>
        <FormDialogField label="Time (India)" required>
          <Input
            type="time"
            value={time}
            onChange={(event) => setTime(event.target.value)}
            aria-label="Time"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

/** The post's picture, large enough to judge before approving. */
function GroupPicture({ fileId, title }: { fileId: string | null; title: string }) {
  const urls = useObjectImageUrls([fileId]);
  const url = fileId ? urls.data?.[fileId] : null;
  if (!fileId)
    return (
      <p className="rounded-lg border border-dashed border-slate-300 bg-white px-3 py-2 text-xs text-heading-soft">
        No picture on this post.
      </p>
    );
  return (
    <div className="overflow-hidden rounded-xl border border-slate-200/90 bg-white">
      {url ? (
        <StoredPicture src={url} alt={title} className="max-h-80 w-full object-contain" />
      ) : (
        <div className="flex h-40 items-center justify-center">
          <PostPicture url={null} size={48} label={title} />
        </div>
      )}
    </div>
  );
}
