import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const resultSchema = z.object({
  id: z.uuid(),
  status: z.literal('PUBLISH_REQUESTED'),
  replayed: z.boolean(),
});

/**
 * Moves a reviewed draft into the publish queue. The connection is pinned
 * here rather than resolved at send time, so the account a person chose is the
 * account that posts.
 */
export async function requestSocialPostPublish(input: {
  postId: string;
  connectedAccountId: string;
  assetId: string | null;
  scheduledFor: string | null;
}) {
  const { data, error } = await createClient().rpc('request_social_post_publish', {
    target_post_id: input.postId,
    target_connected_account_id: input.connectedAccountId,
    target_asset_id: input.assetId,
    target_scheduled_for: input.scheduledFor,
    target_request_id: globalThis.crypto.randomUUID(),
  });
  if (error) throw error;
  return resultSchema.parse(data);
}

const publishOptionsSchema = z.object({
  platform: z.string(),
  publishable: z.boolean(),
  media: z.enum(['VIDEO_REQUIRED', 'IMAGE_REQUIRED', 'IMAGE_OPTIONAL']),
  connections: z.array(z.object({ id: z.uuid(), display_name: z.string() })),
  assets: z.array(z.object({ id: z.uuid(), name: z.string(), mime_type: z.string() })),
});
export type SocialPublishOptions = z.infer<typeof publishOptionsSchema>;

/** Connections of the post's provider and the library assets it can carry. */
export async function fetchSocialPublishOptions(postId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_social_publish_options', { target_post_id: postId });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return publishOptionsSchema.parse(data);
}

export function getSocialPublishErrorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message.includes('SOCIAL_IMAGE_REQUIRED'))
    return 'Instagram will not accept a caption without an image. Attach an asset first.';
  if (message.includes('SOCIAL_VIDEO_REQUIRED'))
    return 'YouTube needs a video. Upload an MP4 to the asset library and pick it.';
  if (message.includes('SOCIAL_VIDEO_NOT_SUPPORTED'))
    return 'Only YouTube posts can carry a video. Pick an image or no media.';
  if (message.includes('SOCIAL_TEXT_TOO_LONG'))
    return 'Too long for this channel: X allows 280 characters, Google Business Profile 1,500. Shorten the post first.';
  if (message.includes('SOCIAL_GBP_LOCATION_NOT_MAPPED'))
    return "Map this post's branch to a Business Profile location in Integrations first. A post without a branch needs exactly one mapped location.";
  if (message.includes('SOCIAL_PLATFORM_NOT_PUBLISHABLE'))
    return 'Facebook, Instagram, LinkedIn, YouTube, X and Google Business Profile posts can be published from here.';
  if (message.includes('SOCIAL_CONNECTION_NOT_AVAILABLE'))
    return 'Connect an account for this channel under Integrations before publishing.';
  if (message.includes('SOCIAL_ASSET_NOT_FOUND'))
    return 'That asset is no longer in the library. Pick another.';
  if (message.includes('SOCIAL_POST_NOT_PUBLISHABLE'))
    return 'This post has already been published or cannot be published in its current state.';
  if (message.includes('SOCIAL_POST_SCOPE_DENIED'))
    return 'This post belongs to a branch outside your scope.';
  if (message.includes('MARKETING_SOCIAL_PERMISSION_REQUIRED'))
    return 'You are not allowed to publish social posts.';
  return 'The post could not be queued for publishing. Try again in a moment.';
}
