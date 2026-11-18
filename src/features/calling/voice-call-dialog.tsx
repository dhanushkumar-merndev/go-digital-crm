'use client';

import { Headset, PhoneCall } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { toast } from '@/components/ui/toast';
import { voiceErrorMessage } from './voice-api';
import { toE164, useVoiceDesk } from './voice-desk-provider';

/** Why a call cannot be placed right now, or null when it can. */
function useDialBlock(phone: string | null | undefined) {
  const desk = useVoiceDesk();
  const to = toE164(phone);
  const reason = !desk?.available
    ? 'Calling from the CRM is for Telecallers and Sales Consultants with calling turned on.'
    : !to
      ? 'This customer has no number that can be dialled.'
      : !desk.phone
        ? 'Add your mobile number in the calling desk (bottom right) first.'
        : desk.busy === 'on_call' || desk.busy === 'ringing'
          ? 'Finish your current call first.'
          : null;
  return { desk, to, reason };
}

function useDial(name: string, phone: string | null | undefined, onDialed?: () => void) {
  const { desk, to, reason } = useDialBlock(phone);
  const [pending, setPending] = useState(false);
  async function dial() {
    if (!desk || !to || reason) return;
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
  return { reason, pending, dial };
}

/**
 * "Call through CRM" on the built-in voice server. Takes the place of the TeleCMI call
 * dialog where calling is on: same props, so every place that opens it is unchanged.
 */
export function VoiceCallDialog({
  open,
  onOpenChange,
  customerName,
  customerPhone,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  customerName: string;
  customerPhone: string | null;
  onStarted: () => void;
}) {
  const { reason, pending, dial } = useDial(customerName, customerPhone, () => {
    onOpenChange(false);
    onStarted();
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <PhoneCall className="size-5 text-primary" /> Call through CRM
          </DialogTitle>
          <DialogDescription>
            The dealership line rings your mobile first. After you answer, it calls {customerName}
            {customerPhone ? ` (${customerPhone})` : ''} and connects you.
          </DialogDescription>
        </DialogHeader>
        {reason ? <p className="text-sm text-amber-700">{reason}</p> : null}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={Boolean(reason) || pending} onClick={() => void dial()}>
            <Headset className="size-4" />
            {pending ? 'Starting call…' : 'Call now'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The same call start, as a panel inside another dialog (Calls page "Log call"). */
export function VoiceStartCall({
  name,
  phone,
  onDialed,
}: {
  name: string;
  phone: string | null;
  onDialed: () => void;
}) {
  const { reason, pending, dial } = useDial(name, phone, onDialed);
  return (
    <div className="grid gap-3 rounded-lg border p-3">
      <div>
        <p className="text-sm font-semibold">Start a call</p>
        <p className="mt-1 text-xs text-muted-foreground">
          The dealership line rings your mobile first. After you answer, it calls and connects the
          customer.
        </p>
      </div>
      <Button type="button" disabled={Boolean(reason) || pending} onClick={() => void dial()}>
        <Headset className="size-4" />
        {pending ? 'Starting call…' : 'Call through CRM'}
      </Button>
      {reason ? <p className="text-xs text-amber-700">{reason}</p> : null}
    </div>
  );
}
