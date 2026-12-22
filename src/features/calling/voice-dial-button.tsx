'use client';

import { Headset } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import { voiceErrorMessage } from './voice-api';
import { toE164, useVoiceDesk } from './voice-desk-provider';

/**
 * Click-to-call through the built-in voice server: it rings the signed-in person's
 * mobile, then the customer, from the dealership's number. Renders nothing when the
 * person has no live desk (calling off, no staff calling, or not a calling role).
 */
export function VoiceDialButton({
  phone,
  name,
  className,
  onDialed,
  label,
}: {
  phone: string | null | undefined;
  name: string;
  className?: string;
  /** Called after the voice server accepted the call, e.g. to log the contact. */
  onDialed?: () => void;
  /** Shows a full button with these words instead of the icon alone. */
  label?: string;
}) {
  const desk = useVoiceDesk();
  const [pending, setPending] = useState(false);
  if (!desk?.available) return null;
  const to = toE164(phone);
  const blocked = !to || !desk.phone || desk.busy === 'on_call' || desk.busy === 'ringing';
  const reason = !to
    ? 'This number cannot be dialled.'
    : !desk.phone
      ? 'Add your mobile number in the calling desk first.'
      : blocked
        ? 'Finish your current call first.'
        : `Call ${name} through the dealership line`;

  async function dial() {
    if (!desk || !to) return;
    setPending(true);
    try {
      await desk.dial(to, name);
      toast.add({
        type: 'success',
        title: 'Calling',
        description: 'Your mobile rings first, then the customer.',
      });
      onDialed?.();
    } catch (error) {
      toast.add({
        type: 'error',
        title: 'Call not started',
        description: voiceErrorMessage(error),
      });
    } finally {
      setPending(false);
    }
  }

  return (
    <Button
      type="button"
      variant={label ? 'outline' : 'ghost'}
      size={label ? 'sm' : 'icon'}
      className={cn(!label && 'size-7 text-blue-600', className)}
      aria-label={label ?? reason}
      title={reason}
      disabled={blocked || pending}
      onClick={() => void dial()}
    >
      <Headset className="size-3.5" />
      {label}
    </Button>
  );
}
