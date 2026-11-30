'use client';

import {
  ChevronDown,
  GripVertical,
  Headset,
  PhoneIncoming,
  PhoneOff,
  Smartphone,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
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
import { cn } from '@/lib/utils';
import { CANVAS_ZOOM_CHANGED_EVENT, readCanvasZoom } from '@/lib/layout/viewport-scale';
import { useUiStore, type VoiceDeskAnchor } from '@/stores/ui-store';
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

const MARGIN = 16;
// Clears the app header at the top.
const TOP_INSET = 72;
const rows = ['top', 'middle', 'bottom'] as const;
const columns = ['left', 'center', 'right'] as const;

function splitAnchor(anchor: VoiceDeskAnchor) {
  const [row, column] = anchor.split('-') as [(typeof rows)[number], (typeof columns)[number]];
  return { row, column };
}

/** Top-left pixel of the desk for one of the nine spots. */
function anchorPoint(
  anchor: VoiceDeskAnchor,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
) {
  const { row, column } = splitAnchor(anchor);
  const maxX = Math.max(MARGIN, viewport.width - size.width - MARGIN);
  // The demo role switcher sits bottom right; the desk stays above it there.
  const switcher =
    anchor === 'bottom-right' && document.querySelector('[data-role-switcher]') ? 80 : 0;
  const maxY = Math.max(TOP_INSET, viewport.height - size.height - MARGIN - switcher);
  const x =
    column === 'left' ? MARGIN : column === 'right' ? maxX : (viewport.width - size.width) / 2;
  const y =
    row === 'top' ? TOP_INSET : row === 'bottom' ? maxY : (viewport.height - size.height) / 2;
  return { x: Math.min(Math.max(x, MARGIN), maxX), y: Math.min(Math.max(y, TOP_INSET), maxY) };
}

/** The nearest of the nine spots to where the desk was dropped, by screen thirds. */
function nearestAnchor(
  point: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): VoiceDeskAnchor {
  const third = (value: number, total: number) =>
    value < total / 3 ? 0 : value > (total * 2) / 3 ? 2 : 1;
  const row = rows[third(point.y + size.height / 2, viewport.height)];
  const column = columns[third(point.x + size.width / 2, viewport.width)];
  return `${row}-${column}`;
}

/**
 * The window in the page's own units. The CRM zooms the whole page to fit the screen
 * (viewport-scale), so a fixed box's left/top are screen pixels divided by that zoom.
 */
function useViewport() {
  const read = () => {
    // Server render has no window; the effect below measures again in the browser.
    if (typeof window === 'undefined') return { width: 1440, height: 900, zoom: 1 };
    const zoom = readCanvasZoom();
    return { width: window.innerWidth / zoom, height: window.innerHeight / zoom, zoom };
  };
  const [viewport, setViewport] = useState(read);
  useEffect(() => {
    const update = () => setViewport(read());
    update();
    window.addEventListener('resize', update);
    window.addEventListener(CANVAS_ZOOM_CHANGED_EVENT, update);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener(CANVAS_ZOOM_CHANGED_EVENT, update);
    };
  }, []);
  return viewport;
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
  const anchor = useUiStore((state) => state.voiceDeskAnchor);
  const setAnchor = useUiStore((state) => state.setVoiceDeskAnchor);
  const collapsed = useUiStore((state) => state.voiceDeskCollapsed);
  const setCollapsed = useUiStore((state) => state.setVoiceDeskCollapsed);
  const viewport = useViewport();
  const panelRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 320, height: 96 });
  const [drag, setDrag] = useState<{ x: number; y: number; dx: number; dy: number } | null>(null);

  // The height changes with an incoming call or collapse; the spot is kept by re-measuring.
  useLayoutEffect(() => {
    const element = panelRef.current;
    if (!element) return;
    // Layout size, in the page's own units like left/top (not zoomed screen pixels).
    const observer = new ResizeObserver(() =>
      setSize({ width: element.offsetWidth, height: element.offsetHeight }),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [desk?.available]);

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

  const resting = anchorPoint(anchor, size, viewport);
  const position = drag ? { x: drag.x, y: drag.y } : resting;

  function moveBy(rowStep: number, columnStep: number) {
    const { row, column } = splitAnchor(anchor);
    const nextRow = rows[Math.min(2, Math.max(0, rows.indexOf(row) + rowStep))];
    const nextColumn = columns[Math.min(2, Math.max(0, columns.indexOf(column) + columnStep))];
    setAnchor(`${nextRow}-${nextColumn}`);
  }

  return (
    <div
      ref={panelRef}
      className={cn(
        'fixed z-40 w-[344px] max-w-[calc(100vw-2rem)]',
        // Slides into its spot when dropped; follows the pointer exactly while dragged.
        !drag && 'transition-[left,top] duration-300 ease-out motion-reduce:transition-none',
      )}
      style={{ left: position.x, top: position.y }}
    >
      <Card
        className={cn('border-slate-200 shadow-lg', drag && 'shadow-2xl ring-2 ring-primary/20')}
      >
        <CardContent className="p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                aria-label="Move the calling desk (drag, or use the arrow keys)"
                title="Drag to move"
                className="-ml-1 flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-600 active:cursor-grabbing"
                onPointerDown={(event) => {
                  event.currentTarget.setPointerCapture(event.pointerId);
                  setDrag({
                    x: position.x,
                    y: position.y,
                    dx: event.clientX / viewport.zoom - position.x,
                    dy: event.clientY / viewport.zoom - position.y,
                  });
                }}
                onPointerMove={(event) => {
                  if (!drag) return;
                  setDrag({
                    ...drag,
                    x: event.clientX / viewport.zoom - drag.dx,
                    y: event.clientY / viewport.zoom - drag.dy,
                  });
                }}
                onPointerUp={() => {
                  if (!drag) return;
                  setAnchor(nearestAnchor(drag, size, viewport));
                  setDrag(null);
                }}
                onPointerCancel={() => setDrag(null)}
                onKeyDown={(event) => {
                  const step = {
                    ArrowUp: [-1, 0],
                    ArrowDown: [1, 0],
                    ArrowLeft: [0, -1],
                    ArrowRight: [0, 1],
                  }[event.key];
                  if (!step) return;
                  event.preventDefault();
                  moveBy(step[0], step[1]);
                }}
              >
                <GripVertical className="size-4" />
              </button>
              <Headset className="size-4 shrink-0 text-slate-500" />
              <span className="truncate text-sm font-medium text-heading">Calling desk</span>
              <Badge variant={desk.online ? 'success' : 'secondary'}>
                {desk.connected ? (desk.online ? 'Online' : 'Offline') : 'Connecting'}
              </Badge>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Switch
                aria-label="Take incoming calls"
                checked={desk.online}
                disabled={!desk.connected || !desk.phone}
                onCheckedChange={(value: boolean) => desk.setOnline(value)}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                aria-expanded={!collapsed}
                aria-label={collapsed ? 'Expand the calling desk' : 'Collapse the calling desk'}
                onClick={() => setCollapsed(!collapsed)}
              >
                <ChevronDown
                  className={cn(
                    'size-4 transition-transform duration-300',
                    collapsed && '-rotate-180',
                  )}
                />
              </Button>
            </div>
          </div>
          {/* Collapses smoothly; an incoming or current call below always stays visible. */}
          <div
            className={cn(
              'grid transition-[grid-template-rows,opacity] duration-300 ease-out motion-reduce:transition-none',
              collapsed ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr] opacity-100',
            )}
            inert={collapsed}
          >
            <div className="min-h-0 overflow-hidden">
              <div className="flex items-center justify-between pt-3 text-xs text-muted-foreground">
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
                <p className="pt-2 text-xs text-amber-700">
                  Add the mobile number we should ring before going online.
                </p>
              ) : null}
              {desk.error ? <p className="pt-2 text-xs text-destructive">{desk.error}</p> : null}
            </div>
          </div>

          {desk.offer ? (
            <div className="mt-3 rounded-md border border-blue-200 bg-blue-50 p-3">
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
            <div className="mt-3 flex items-center justify-between rounded-md border border-slate-200 p-3">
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
