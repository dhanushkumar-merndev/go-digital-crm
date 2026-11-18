'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { voiceGet, voiceSend, voiceErrorMessage } from './voice-api';
import type { DeskCallState, DeskOffer, Me } from './voice-types';

/**
 * The staff desk (ported from voice-frontend's DeskProvider): one WebSocket to the voice
 * server carrying presence, call offers and the state of the person's own call. Audio
 * never goes through the browser: the voice server rings the person's mobile.
 *
 * The ticket comes from `POST desk/ticket` through the CRM bridge, so the socket is
 * opened as the signed-in CRM person. The ticket's URL is the voice server's public
 * WebSocket address.
 */
type Busy = 'offered' | 'ringing' | 'on_call' | null;

type Desk = {
  /** Staff calling is on for this dealership. */
  available: boolean;
  connected: boolean;
  online: boolean;
  busy: Busy;
  callsToday: number;
  phone: string | null;
  offer: DeskOffer | null;
  call: DeskCallState | null;
  error: string | null;
  setOnline: (online: boolean) => void;
  accept: () => void;
  decline: () => void;
  clearCall: () => void;
  savePhone: (phone: string) => Promise<void>;
  dial: (to: string, name: string) => Promise<void>;
};

const DeskContext = createContext<Desk | null>(null);
const ONLINE_KEY = 'gdm-voice-desk-online';
export const voiceMeQueryKey = ['voice-me'] as const;

export function VoiceDeskProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const me = useQuery({
    queryKey: voiceMeQueryKey,
    queryFn: ({ signal }) => voiceGet<Me>('me', signal),
    staleTime: 60_000,
    retry: 1,
  });
  const available =
    Boolean(me.data?.user) &&
    Boolean(me.data?.org.features.staff_calling) &&
    me.data?.org.status === 'active';
  const [connected, setConnected] = useState(false);
  const [online, setOnlineState] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [callsToday, setCallsToday] = useState(0);
  const [offer, setOffer] = useState<DeskOffer | null>(null);
  const [call, setCall] = useState<DeskCallState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const socket = useRef<WebSocket | null>(null);
  // What the person chose, sent again after a reconnect.
  const wantOnline = useRef(false);

  const send = useCallback((message: unknown) => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }, []);

  useEffect(() => {
    if (!available) return;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    try {
      wantOnline.current = sessionStorage.getItem(ONLINE_KEY) === '1';
    } catch {
      wantOnline.current = false;
    }

    async function open() {
      try {
        const ticket = await voiceSend<{ url: string; has_phone: boolean }>('POST', 'desk/ticket');
        if (stopped) return;
        const ws = new WebSocket(ticket.url);
        let opened = false;
        socket.current = ws;
        ws.onopen = () => {
          opened = true;
          attempt = 0;
          setConnected(true);
          setError(null);
          if (wantOnline.current) ws.send(JSON.stringify({ type: 'online', online: true }));
        };
        ws.onmessage = (event) => {
          let message: Record<string, unknown>;
          try {
            message = JSON.parse(String(event.data)) as Record<string, unknown>;
          } catch {
            return;
          }
          switch (message.type) {
            case 'state':
              setOnlineState(Boolean(message.online));
              setBusy((message.busy as Busy) ?? null);
              setCallsToday(Number(message.calls_today ?? 0));
              if (message.busy !== 'offered') setOffer(null);
              break;
            case 'offer':
              setOffer(message as unknown as DeskOffer);
              break;
            case 'offer_closed':
              setOffer((current) =>
                current && current.offer_id === message.offer_id ? null : current,
              );
              break;
            case 'call_state':
              setCall((previous) => {
                const next = message as unknown as DeskCallState;
                const same = previous?.call_id === next.call_id;
                const since =
                  next.state === 'connected'
                    ? (same && previous?.since_ms) || Date.now()
                    : same
                      ? previous?.since_ms
                      : undefined;
                return { ...next, since_ms: since };
              });
              setOffer(null);
              break;
          }
        };
        ws.onclose = () => {
          setConnected(false);
          setOffer(null);
          if (socket.current === ws) socket.current = null;
          if (!opened && !stopped && attempt >= 1)
            setError('The calling server cannot be reached. Retrying.');
          if (!stopped) {
            attempt += 1;
            retry = setTimeout(() => void open(), Math.min(15_000, 1000 * 2 ** attempt));
          }
        };
      } catch (caught) {
        if (stopped) return;
        setError(voiceErrorMessage(caught));
        attempt += 1;
        retry = setTimeout(() => void open(), Math.min(30_000, 2000 * 2 ** attempt));
      }
    }
    void open();
    return () => {
      stopped = true;
      if (retry) clearTimeout(retry);
      socket.current?.close();
      socket.current = null;
    };
  }, [available]);

  const setOnline = useCallback(
    (value: boolean) => {
      wantOnline.current = value;
      try {
        sessionStorage.setItem(ONLINE_KEY, value ? '1' : '0');
      } catch {
        // Session storage only remembers the choice across reloads.
      }
      send({ type: 'online', online: value });
    },
    [send],
  );
  const accept = useCallback(() => {
    if (offer) send({ type: 'accept', offer_id: offer.offer_id });
  }, [offer, send]);
  const decline = useCallback(() => {
    if (offer) send({ type: 'decline', offer_id: offer.offer_id });
    setOffer(null);
  }, [offer, send]);
  const clearCall = useCallback(() => setCall(null), []);
  const savePhone = useCallback(
    async (phone: string) => {
      await voiceSend('PUT', 'me/phone', { phone: phone.trim() || null });
      await queryClient.invalidateQueries({ queryKey: voiceMeQueryKey });
    },
    [queryClient],
  );
  const dial = useCallback(async (to: string, name: string) => {
    await voiceSend('POST', 'desk/calls', { to, name: name.slice(0, 100) });
  }, []);

  return (
    <DeskContext.Provider
      value={{
        available,
        connected,
        online,
        busy,
        callsToday,
        phone: me.data?.user?.phone ?? null,
        offer,
        call,
        error,
        setOnline,
        accept,
        decline,
        clearCall,
        savePhone,
        dial,
      }}
    >
      {children}
    </DeskContext.Provider>
  );
}

/** The desk, or null outside the provider (calling off, or a role without a desk). */
export function useVoiceDesk() {
  return useContext(DeskContext);
}

/** A customer number as E.164 for the voice server; ten digits are an Indian mobile. */
export function toE164(phone: string | null | undefined) {
  const raw = (phone ?? '').trim();
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+') && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return null;
}
