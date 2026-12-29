'use client';

import { createClient } from '@/lib/supabase/client';

type RealtimeEvent = { payload?: { table?: string } };
/** Called with the event, or with nothing after a reconnect, when some changes may have been missed. */
type Listener = (event?: RealtimeEvent) => void;

const feeds = new Map<
  string,
  { listeners: Set<Listener>; close: () => void; closing?: ReturnType<typeof setTimeout> }
>();
/** A page change unmounts one listener just before the next one mounts; the feed stays for it. */
const CLOSE_AFTER_MS = 1_000;

/**
 * One live feed per topic, however many components on the page listen to it. The client library gives
 * every caller of a topic the same channel, so a second `subscribe` threw and the first component to
 * unmount closed the feed for the others.
 */
export function listenToTopic(topic: string, listener: Listener): () => void {
  let feed = feeds.get(topic);
  if (feed) clearTimeout(feed.closing);
  else {
    const supabase = createClient();
    const listeners = new Set<Listener>();
    const tell: Listener = (event) => listeners.forEach((each) => each(event));
    const channel = supabase
      .channel(topic, { config: { private: true } })
      .on('broadcast', { event: 'insert' }, tell)
      .on('broadcast', { event: 'update' }, tell);
    let open = true;
    feed = {
      listeners,
      close: () => {
        open = false;
        void supabase.removeChannel(channel);
      },
    };
    feeds.set(topic, feed);
    void supabase.realtime.setAuth().then(() => {
      if (!open) return;
      let joined = false;
      channel.subscribe((status) => {
        if (status !== 'SUBSCRIBED') return;
        // Catch changes missed while the socket was down. The first join is
        // skipped: the page has just fetched, and each channel confirming
        // a moment apart used to chain one reload per channel on open.
        if (joined) tell();
        joined = true;
      });
    });
  }
  const current = feed;
  current.listeners.add(listener);
  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size) return;
    current.closing = setTimeout(() => {
      if (current.listeners.size || feeds.get(topic) !== current) return;
      feeds.delete(topic);
      current.close();
    }, CLOSE_AFTER_MS);
  };
}
