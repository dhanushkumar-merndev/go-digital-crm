'use client';

import { ImagePlus, LoaderCircle, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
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
import { Label } from '@/components/ui/label';
import {
  completeProfileAvatarUpload,
  getProfileSettingsErrorMessage,
  isPresignReusable,
  prepareProfileAvatar,
  presignProfileAvatar,
  ProfileSettingsError,
  saveMyProfile,
  type PresignedProfileAvatar,
  type ProfileAvatarAction,
  type SavedProfile,
} from './profile-settings-api';
import { NotificationPushSettings } from '@/features/notifications/notification-push-settings';

type CurrentProfile = {
  fullName: string;
  avatarObjectFileId: string | null;
  version: number;
};

function initials(value: string) {
  const result = value
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0])
    .join('')
    .toUpperCase();
  return result || 'A';
}

export function ProfileSettingsDialog({
  open,
  onOpenChange,
  profile,
  phone,
  organizationId,
  userId,
  currentAvatarUrl,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profile: CurrentProfile;
  /** Shown read-only: an admin sets it on the Users page. */
  phone: string | null;
  organizationId: string | null;
  userId: string;
  currentAvatarUrl?: string;
  onSaved: (profile: SavedProfile) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [fullName, setFullName] = useState(profile.fullName);
  const [selectedFile, setSelectedFile] = useState<File>();
  const [previewUrl, setPreviewUrl] = useState<string>();
  const [avatarAction, setAvatarAction] = useState<ProfileAvatarAction>('KEEP');
  const [error, setError] = useState<string>();
  const [preparingPhoto, setPreparingPhoto] = useState(false);
  // Started when a photo is chosen so Save skips the presign round trip. Its
  // failure is not shown here: Save simply presigns again.
  const presignRef = useRef<Promise<PresignedProfileAvatar> | null>(null);

  useEffect(
    () => () => {
      if (previewUrl?.startsWith('blob:')) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );

  const mutation = useMutation({
    mutationFn: async () => {
      const normalizedName = fullName.trim().replace(/\s+/g, ' ');
      if (normalizedName.length < 2 || normalizedName.length > 160)
        throw new ProfileSettingsError('INVALID_PROFILE_NAME');

      let nextAvatarObjectFileId: string | null = null;
      if (avatarAction === 'REPLACE') {
        if (!organizationId || !selectedFile)
          throw new ProfileSettingsError('PROFILE_AVATAR_INVALID');
        const early = await presignRef.current?.catch(() => null);
        const presigned =
          early && isPresignReusable(early, selectedFile)
            ? early
            : await presignProfileAvatar({ organizationId, userId, file: selectedFile });
        nextAvatarObjectFileId = await completeProfileAvatarUpload(presigned);
      }
      return saveMyProfile({
        fullName: normalizedName,
        expectedVersion: profile.version,
        avatarAction,
        avatarObjectFileId: nextAvatarObjectFileId,
      });
    },
    onSuccess: (saved) => {
      onSaved(saved);
      onOpenChange(false);
    },
    onError: (nextError) => setError(getProfileSettingsErrorMessage(nextError)),
  });

  async function choosePhoto(file: File | undefined) {
    setError(undefined);
    if (!file) return;
    // Resized here rather than on Save, so Save only sends a small image.
    setPreparingPhoto(true);
    try {
      const prepared = await prepareProfileAvatar(file);
      if (organizationId) {
        const presign = presignProfileAvatar({ organizationId, userId, file: prepared });
        presign.catch(() => undefined);
        presignRef.current = presign;
      }
      setSelectedFile(prepared);
      setPreviewUrl(URL.createObjectURL(prepared));
      setAvatarAction('REPLACE');
    } catch (nextError) {
      setError(getProfileSettingsErrorMessage(nextError));
    } finally {
      setPreparingPhoto(false);
    }
  }

  function clearPhoto() {
    if (inputRef.current) inputRef.current.value = '';
    presignRef.current = null;
    setSelectedFile(undefined);
    setPreviewUrl(undefined);
    setAvatarAction(profile.avatarObjectFileId ? 'REMOVE' : 'KEEP');
  }

  const visibleAvatarUrl = previewUrl ?? (avatarAction === 'REMOVE' ? undefined : currentAvatarUrl);
  const canUploadAvatar = Boolean(organizationId);
  const canRemoveAvatar = Boolean(selectedFile || profile.avatarObjectFileId);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>My profile</DialogTitle>
          <DialogDescription>
            Update your name and photo, and choose which CRM alerts reach this device.
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-2 space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            setError(undefined);
            mutation.mutate();
          }}
        >
          <div className="flex items-center gap-4 rounded-xl border bg-slate-50/60 p-4">
            <Avatar className="size-20 border-2 border-white shadow-sm">
              {visibleAvatarUrl ? (
                <AvatarImage
                  src={visibleAvatarUrl}
                  alt={`${fullName || 'Account'} profile photo`}
                />
              ) : null}
              <AvatarFallback className="text-xl">{initials(fullName)}</AvatarFallback>
            </Avatar>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-slate-900">Profile photo</p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                JPEG, PNG or WebP, up to 5 MB.
              </p>
              {canUploadAvatar ? (
                <div className="mt-3 flex flex-wrap gap-2">
                  {/* A plain hidden input: the shared Input adds w-full and padding,
                      which outweighed sr-only and widened the dialog sideways. */}
                  <input
                    ref={inputRef}
                    id="profile-photo"
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    className="hidden"
                    onChange={(event) => void choosePhoto(event.target.files?.[0])}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={mutation.isPending || preparingPhoto}
                    onClick={() => inputRef.current?.click()}
                  >
                    {preparingPhoto ? (
                      <LoaderCircle className="size-4 animate-spin" />
                    ) : (
                      <ImagePlus className="size-4" />
                    )}
                    {profile.avatarObjectFileId || selectedFile ? 'Change photo' : 'Add photo'}
                  </Button>
                  {canRemoveAvatar ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={mutation.isPending}
                      onClick={clearPhoto}
                    >
                      <Trash2 className="size-4" /> Remove
                    </Button>
                  ) : null}
                </div>
              ) : (
                <p className="mt-3 text-xs leading-5 text-muted-foreground">
                  Profile photo upload is available for dealership accounts.
                </p>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="profile-full-name">Display name</Label>
            <Input
              id="profile-full-name"
              value={fullName}
              maxLength={160}
              autoComplete="name"
              disabled={mutation.isPending}
              onChange={(event) => setFullName(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Use the name colleagues should see in the CRM.
            </p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="profile-phone">Mobile number</Label>
            <Input
              id="profile-phone"
              value={phone ?? 'Not added'}
              readOnly
              disabled
              tabIndex={-1}
              className="disabled:opacity-100 text-muted-foreground"
            />
            <p className="text-xs text-muted-foreground">
              Set by your admin. Calls from the CRM ring this phone first; ask your admin to change
              it.
            </p>
          </div>

          {error ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={mutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={mutation.isPending || preparingPhoto}>
              {mutation.isPending ? <LoaderCircle className="size-4 animate-spin" /> : null}
              {mutation.isPending ? 'Saving…' : 'Save profile'}
            </Button>
          </DialogFooter>
        </form>
        <NotificationPushSettings userId={userId} />
      </DialogContent>
    </Dialog>
  );
}
