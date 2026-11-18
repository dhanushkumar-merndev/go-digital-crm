'use client';

import { Headset, PhoneIncoming, PhoneOff, Smartphone } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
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
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { voiceErrorMessage } from './voice-api';
import { useVoiceDesk } from './voice-desk-provider';

const callStateLabel: Record<string, string> = {
  ringing_you: 'Ringing your mobile',
  dialing_customer: 'Calling the customer',
  connected: 'On call',
  missed: 'Missed',
  ended: 'Call ended',
};

function useSecondsLeft(expiresMs: number | undefined) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresMs) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [expiresMs]);
  return expiresMs ? Math.max(0, Math.ceil((expiresMs - now) / 1000)) : 0;
}

function useElapsed(sinceMs: number | undefined) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!sinceMs) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [sinceMs]);
  if (!sinceMs) return null;
  const seconds = Math.max(0, Math.floor((now - sinceMs) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * The Telecaller and Sales Consultant calling desk, pinned to the bottom right: the
 * Online switch, a waiting call to accept or decline, and the state of their own call.
 * Hidden when the dealership has no staff calling.
 */
export function VoiceDeskBar() {
  const desk = useVoiceDesk();
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [phone, setPhone] = useState('');
  const [saving, setSaving] = useState(false);
  const secondsLeft = useSecondsLeft(desk?.offer?.expires_ms);
  const elapsed = useElapsed(desk?.call?.state === 'connected' ? desk.call.since_ms : undefined);
  const callState = desk?.call?.state;
  const clearCall = desk?.clearCall;

  // A finished call stays on screen briefly, then the bar returns to its idle size.
  useEffect(() => {
    if (!clearCall || (callState !== 'ended' && callState !== 'missed')) return;
    const timer = setTimeout(clearCall, 6000);
    return () => clearTimeout(timer);
  }, [callState, clearCall]);

  if (!desk?.available) return null;

  async function savePhone() {
    if (!desk) return;
    setSaving(true);
    try {
      await desk.savePhone(phone);
      setPhoneOpen(false);
      toast.add({ type: 'success', title: 'Mobile number saved', description: phone });
    } catch (error) {
      toast.add({
        type: 'error',
        title: 'Number not saved',
        description: voiceErrorMessage(error),
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    // Sits above the demo role switcher when that is shown, which otherwise hides under it.
    <div className="fixed right-4 bottom-4 z-40 w-[320px] max-w-[calc(100vw-2rem)] [body:has([data-role-switcher])_&]:bottom-24">
      <Card className="border-slate-200 shadow-lg">
        <CardContent className="space-y-3 p-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <Headset className="size-4 shrink-0 text-slate-500" />
              <span className="truncate text-sm font-medium text-heading">Calling desk</span>
              <Badge variant={desk.online ? 'success' : 'secondary'}>
                {desk.connected ? (desk.online ? 'Online' : 'Offline') : 'Connecting'}
              </Badge>
            </div>
            <Switch
              aria-label="Take incoming calls"
              checked={desk.online}
              disabled={!desk.connected || !desk.phone}
              onCheckedChange={(value: boolean) => desk.setOnline(value)}
            />
          </div>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{desk.callsToday} calls today</span>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-primary hover:underline"
              onClick={() => {
                setPhone(desk.phone ?? '');
                setPhoneOpen(true);
              }}
            >
              <Smartphone className="size-3" />
              {desk.phone ?? 'Add your mobile'}
            </button>
          </div>
          {!desk.phone ? (
            <p className="text-xs text-amber-700">
              Add the mobile number we should ring before going online.
            </p>
          ) : null}
          {desk.error ? <p className="text-xs text-destructive">{desk.error}</p> : null}

          {desk.offer ? (
            <div className="rounded-md border border-blue-200 bg-blue-50 p-3">
              <div className="flex items-center gap-2 text-sm font-medium text-blue-900">
                <PhoneIncoming className="size-4" />
                Incoming call {desk.offer.caller}
              </div>
              <p className="mt-1 text-xs text-blue-800">
                {desk.offer.label ?? desk.offer.team} · {desk.offer.business_number} · {secondsLeft}
                s
              </p>
              <div className="mt-3 flex gap-2">
                <Button size="sm" className="flex-1" onClick={desk.accept}>
                  Accept
                </Button>
                <Button size="sm" variant="outline" className="flex-1" onClick={desk.decline}>
                  Decline
                </Button>
              </div>
            </div>
          ) : null}

          {desk.call ? (
            <div className="flex items-center justify-between rounded-md border border-slate-200 p-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-heading">
                  {desk.call.caller ?? desk.call.to ?? 'Customer'}
                </p>
                <p className="text-xs text-muted-foreground">
                  {callStateLabel[desk.call.state] ?? desk.call.state}
                  {elapsed ? ` · ${elapsed}` : ''}
                  {desk.call.reason ? ` · ${desk.call.reason}` : ''}
                </p>
              </div>
              {desk.call.state === 'ended' || desk.call.state === 'missed' ? (
                <Button size="icon" variant="ghost" aria-label="Dismiss" onClick={desk.clearCall}>
                  <PhoneOff className="size-4" />
                </Button>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Dialog open={phoneOpen} onOpenChange={setPhoneOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Your mobile number</DialogTitle>
            <DialogDescription>
              Calls you accept or start ring this phone first, then the customer.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="voice-desk-phone">Mobile (E.164, e.g. +919876543210)</Label>
            <Input
              id="voice-desk-phone"
              value={phone}
              inputMode="tel"
              onChange={(event) => setPhone(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPhoneOpen(false)}>
              Cancel
            </Button>
            <Button disabled={saving} onClick={() => void savePhone()}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
