import { useEffect, useState } from 'react';
import { supabase } from './supabase';

type CrmLists = {
  lists: { FOLLOWUP_REASONS: { options: string[]; version: number } };
  sources_off: string[];
};

let loaded: { lists: CrmLists; at: number } | null = null;

/**
 * The dealership's own follow-up reasons (null while it uses the built-in ones) and the lead
 * sources it switched off. Kept for five minutes; without a connection the app's own lists stay.
 */
export function useCrmLists() {
  const [lists, setLists] = useState(loaded?.lists ?? null);
  useEffect(() => {
    if (loaded && Date.now() - loaded.at < 5 * 60_000) return;
    let current = true;
    void supabase.rpc('get_crm_lists').then(({ data }) => {
      if (!data) return;
      loaded = { lists: data as CrmLists, at: Date.now() };
      if (current) setLists(loaded.lists);
    });
    return () => {
      current = false;
    };
  }, []);
  const followup = lists?.lists.FOLLOWUP_REASONS;
  return {
    followupReasons: followup && followup.version > 0 ? followup.options : null,
    sourcesOff: lists?.sources_off ?? [],
  };
}
