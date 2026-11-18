import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { AppState, Modal, StyleSheet, Switch, Text, View } from 'react-native';
import { PrimaryButton } from '@/components/ui/basics';
import { Icon } from '@/components/ui/icon';
import { supabase } from '@/lib/supabase';
import {
  voiceCallingEnabled,
  voiceGet,
  voiceSend,
  type DeskCallState,
  type DeskOffer,
  type VoiceMe,
} from '@/lib/voice-api';
import { tick } from '@/motion/haptics';
import { colors, font, radius, space } from '@/theme';

/**
 * The staff calling desk on mobile, the same desk the web shows bottom right: one
 * WebSocket to the voice server with presence, incoming-call offers and the state of the
 * person's own call. Audio never goes through the app; the dealership line rings the
 * person's mobile number, so a call here is an ordinary phone call.
 *
 * The socket is open while the app is in the foreground. Offers while the app is closed
 * need the Android full-screen call alert (a native module, AGENTS.md rule 28 exception,
 * dev build only); until then an offer reaches the person when the app is open.
 */
type Busy = 'offered' | 'ringing' | 'on_call' | null;

type VoiceDesk = {
  available: boolean;
  connected: boolean;
  online: boolean;
  busy: Busy;
  phone: string | null;
  setOnline: (online: boolean) => void;
  dial: (to: string, name: string) => Promise<void>;
};

const DeskContext = createContext<VoiceDesk | null>(null);
const ONLINE_KEY = 'gdm-voice-desk-online';

export function useVoiceDesk() {
  return useContext(DeskContext);
}

export function VoiceDeskProvider({ children }: PropsWithChildren) {
  if (!voiceCallingEnabled) return <>{children}</>;
  return <Desk>{children}</Desk>;
}

function Desk({ children }: PropsWithChildren) {
  const [me, setMe] = useState<VoiceMe | null>(null);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const [connected, setConnected] = useState(false);
  const [online, setOnlineState] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [offer, setOffer] = useState<DeskOffer | null>(null);
  const [call, setCall] = useState<DeskCallState | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const wantOnline = useRef(false);

  // Who the person is on the voice server; again after each sign-in.
  useEffect(() => {
    let stopped = false;
    const load = () =>
      voiceGet<VoiceMe>('me')
        .then((value) => !stopped && setMe(value))
        .catch(() => !stopped && setMe(null));
    void load();
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_IN') void load();
      if (event === 'SIGNED_OUT') setMe(null);
    });
    return () => {
      stopped = true;
      subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) =>
      setForeground(state === 'active'),
    );
    return () => subscription.remove();
  }, []);

  const available =
    Boolean(me?.user) && Boolean(me?.org.features.staff_calling) && me?.org.status === 'active';

  const send = useCallback((message: unknown) => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }, []);

  useEffect(() => {
    if (!available || !foreground) return;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    async function open() {
      try {
        wantOnline.current = (await AsyncStorage.getItem(ONLINE_KEY)) === '1';
      } catch {
        wantOnline.current = false;
      }
      try {
        const ticket = await voiceSend<{ url: string }>('POST', 'desk/ticket');
        if (stopped) return;
        const ws = new WebSocket(ticket.url);
        socket.current = ws;
        ws.onopen = () => {
          attempt = 0;
          setConnected(true);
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
              if (message.busy !== 'offered') setOffer(null);
              break;
            case 'offer':
              tick();
              setOffer(message as unknown as DeskOffer);
              break;
            case 'offer_closed':
              setOffer((current) =>
                current && current.offer_id === message.offer_id ? null : current,
              );
              break;
            case 'call_state': {
              const next = message as unknown as DeskCallState;
              setCall(next.state === 'ended' || next.state === 'missed' ? null : next);
              setOffer(null);
              break;
            }
          }
        };
        ws.onclose = () => {
          setConnected(false);
          setOffer(null);
          if (socket.current === ws) socket.current = null;
          if (!stopped) {
            attempt += 1;
            retry = setTimeout(() => void open(), Math.min(15_000, 1000 * 2 ** attempt));
          }
        };
      } catch {
        if (stopped) return;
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
      setConnected(false);
    };
  }, [available, foreground]);

  const setOnline = useCallback(
    (value: boolean) => {
      wantOnline.current = value;
      AsyncStorage.setItem(ONLINE_KEY, value ? '1' : '0').catch(() => undefined);
      send({ type: 'online', online: value });
    },
    [send],
  );
  const dial = useCallback(async (to: string, name: string) => {
    await voiceSend('POST', 'desk/calls', { to, name: name.slice(0, 100) });
  }, []);

  const value: VoiceDesk = {
    available,
    connected,
    online,
    busy,
    phone: me?.user?.phone ?? null,
    setOnline,
    dial,
  };

  return (
    <DeskContext.Provider value={value}>
      {children}
      <Modal
        visible={Boolean(offer)}
        transparent
        animationType="fade"
        onRequestClose={() => offer && send({ type: 'decline', offer_id: offer.offer_id })}
      >
        <View style={styles.scrim}>
          {offer ? (
            <View style={styles.offer} accessibilityLiveRegion="assertive">
              <Icon name="call" size={28} color={colors.primary} />
              <Text style={styles.offerTitle}>Incoming call</Text>
              <Text style={styles.offerCaller}>{offer.caller}</Text>
              <Text style={styles.offerMeta}>
                {offer.team}
                {offer.label ? ` · ${offer.label}` : ''}
              </Text>
              <Text style={styles.offerHint}>Accept and your mobile rings with the customer.</Text>
              <View style={styles.offerActions}>
                <PrimaryButton
                  label="Decline"
                  variant="danger"
                  icon="close"
                  style={styles.grow}
                  onPress={() => {
                    send({ type: 'decline', offer_id: offer.offer_id });
                    setOffer(null);
                  }}
                />
                <PrimaryButton
                  label="Accept"
                  variant="success"
                  icon="call"
                  style={styles.grow}
                  onPress={() => send({ type: 'accept', offer_id: offer.offer_id })}
                />
              </View>
            </View>
          ) : null}
        </View>
      </Modal>
      {call ? <CallBanner call={call} /> : null}
    </DeskContext.Provider>
  );
}

const callLabels: Record<DeskCallState['state'], string> = {
  ringing_you: 'Answer your mobile to connect',
  dialing_customer: 'Calling the customer',
  connected: 'On call',
  missed: 'Missed',
  ended: 'Call ended',
};

function CallBanner({ call }: { call: DeskCallState }) {
  return (
    <View style={styles.banner} pointerEvents="none" accessibilityLiveRegion="polite">
      <Icon name="call" size={16} color={colors.onColor} />
      <Text style={styles.bannerText} numberOfLines={1}>
        {callLabels[call.state]}
        {call.to || call.caller ? ` · ${call.to ?? call.caller}` : ''}
      </Text>
    </View>
  );
}

/** The Online switch for the Today header. Renders nothing where calling is off. */
export function VoiceOnlineSwitch() {
  const desk = useVoiceDesk();
  if (!desk?.available) return null;
  const label = !desk.connected
    ? 'Connecting'
    : desk.busy === 'on_call'
      ? 'On call'
      : desk.online
        ? 'Online'
        : 'Offline';
  return (
    <View style={styles.switchWrap}>
      <Text style={[styles.switchLabel, desk.online && styles.switchLabelOn]}>{label}</Text>
      <Switch
        value={desk.online}
        disabled={!desk.connected}
        onValueChange={desk.setOnline}
        accessibilityLabel="Take incoming calls"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  grow: { flex: 1 },
  scrim: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.55)',
    justifyContent: 'center',
    padding: space.xl,
  },
  offer: {
    backgroundColor: colors.card,
    borderRadius: radius.lg,
    padding: space.xl,
    alignItems: 'center',
    gap: space.sm,
  },
  offerTitle: { color: colors.muted, fontSize: font.small, fontWeight: '600' },
  offerCaller: { color: colors.text, fontSize: font.display, fontWeight: '700' },
  offerMeta: { color: colors.muted, fontSize: font.row },
  offerHint: { color: colors.faint, fontSize: font.small, textAlign: 'center' },
  offerActions: { flexDirection: 'row', gap: space.md, marginTop: space.md, alignSelf: 'stretch' },
  banner: {
    position: 'absolute',
    top: 48,
    left: space.lg,
    right: space.lg,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    backgroundColor: colors.success,
    borderRadius: radius.pill,
    paddingVertical: space.sm,
    paddingHorizontal: space.lg,
  },
  bannerText: { color: colors.onColor, fontSize: font.row, fontWeight: '600', flex: 1 },
  switchWrap: { alignItems: 'center', marginRight: space.sm },
  switchLabel: { color: colors.muted, fontSize: font.caption, fontWeight: '700' },
  switchLabelOn: { color: colors.success },
});
