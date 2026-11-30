'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { LoaderCircle, Send } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import {
  fetchSocialPublishOptions,
  getSocialPublishErrorMessage,
  requestSocialPostPublish,
} from './social-publish-api';

const publishablePlatforms = new Set([
  'FACEBOOK',
  'INSTAGRAM',
  'LINKEDIN',
  'YOUTUBE',
  'X',
  'GOOGLE_BUSINESS_PROFILE',
]);
const publishableStatuses = new Set(['DRAFT', 'SCHEDULED', 'FAILED']);
const noMedia = 'none';

export function canPublishSocialPost(post: { platform: string; status: string }) {
  return publishablePlatforms.has(post.platform) && publishableStatuses.has(post.status);
}

/** Publish button for one post row; the dialog loads its options only when opened. */
export function SocialPublishAction({ postId }: { postId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Send className="size-3.5" /> Publish
      </Button>
      {open && <SocialPublishDialog postId={postId} onClose={() => setOpen(false)} />}
    </>
  );
}

function SocialPublishDialog({ postId, onClose }: { postId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const options = useQuery({
    queryKey: ['social-publish-options', postId],
    queryFn: ({ signal }) => fetchSocialPublishOptions(postId, signal),
    staleTime: 0,
  });
  const [connectionId, setConnectionId] = useState('');
  const [assetId, setAssetId] = useState(noMedia);
  const [scheduledFor, setScheduledFor] = useState('');
  const data = options.data;
  const effectiveConnection = connectionId || data?.connections[0]?.id || '';
  const mediaRequired = data?.media === 'VIDEO_REQUIRED' || data?.media === 'IMAGE_REQUIRED';
  const effectiveAsset =
    assetId === noMedia && mediaRequired ? (data?.assets[0]?.id ?? '') : assetId;
  const mutation = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      requestSocialPostPublish({
        postId,
        connectedAccountId: effectiveConnection,
        assetId: effectiveAsset && effectiveAsset !== noMedia ? effectiveAsset : null,
        scheduledFor: scheduledFor ? new Date(scheduledFor).toISOString() : null,
      }),
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: scheduledFor ? 'Post scheduled' : 'Post queued',
        description: 'It goes out within a minute of its time. The status updates here.',
      });
      void queryClient.invalidateQueries({ queryKey: ['marketing-workspace'] });
      void queryClient.invalidateQueries({ queryKey: ['social-content-calendar'] });
      onClose();
    },
  });
  const ready =
    Boolean(effectiveConnection) &&
    (!mediaRequired || (Boolean(effectiveAsset) && effectiveAsset !== noMedia)) &&
    !mutation.isPending;
  const mediaWord = data?.media === 'VIDEO_REQUIRED' ? 'video' : 'image';

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Publish post</DialogTitle>
          <DialogDescription>
            Choose the account it posts from. Leave the time empty to post now.
          </DialogDescription>
        </DialogHeader>
        {options.isPending ? (
          <div className="space-y-3">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
          </div>
        ) : options.isError || !data ? (
          <Alert>
            <AlertTitle>Publish options could not be loaded</AlertTitle>
            <AlertDescription className="flex items-center justify-between gap-3">
              Check your permission and try again.
              <Button size="sm" variant="outline" onClick={() => void options.refetch()}>
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        ) : data.connections.length === 0 ? (
          <Alert>
            <AlertTitle>No connected account</AlertTitle>
            <AlertDescription>
              Connect an account for this channel under Integrations, then publish.
            </AlertDescription>
          </Alert>
        ) : (
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (ready) mutation.mutate();
            }}
          >
            <label className="grid gap-1.5 text-sm font-medium">
              Account
              <Select value={effectiveConnection} onValueChange={setConnectionId}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {data.connections.map((connection) => (
                    <SelectItem key={connection.id} value={connection.id}>
                      {connection.display_name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              {mediaRequired ? `${mediaWord[0]?.toUpperCase()}${mediaWord.slice(1)}` : 'Image'}
              {mediaRequired && data.assets.length === 0 ? (
                <span className="text-sm font-normal text-destructive">
                  This channel needs a {mediaWord}. Upload one in the asset library first.
                </span>
              ) : (
                <Select value={effectiveAsset || noMedia} onValueChange={setAssetId}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {!mediaRequired && <SelectItem value={noMedia}>No image</SelectItem>}
                    {data.assets.map((asset) => (
                      <SelectItem key={asset.id} value={asset.id}>
                        {asset.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Post at (optional)
              <Input
                type="datetime-local"
                value={scheduledFor}
                onChange={(event) => setScheduledFor(event.target.value)}
              />
            </label>
            {mutation.isError && (
              <p className="text-sm text-destructive">
                {getSocialPublishErrorMessage(mutation.error)}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={!ready}>
                {mutation.isPending && <LoaderCircle className="size-4 animate-spin" />}
                {scheduledFor ? 'Schedule' : 'Publish now'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
