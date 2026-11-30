'use client';

import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

type UiState = {
  mobileNavigationOpen: boolean;
  setMobileNavigationOpen: (open: boolean) => void;
  /** Sidebar sections the user opened or closed, keyed `role:section`. Absent = default. */
  navigationGroups: Record<string, boolean>;
  setNavigationGroup: (key: string, open: boolean) => void;
  /** Where the calling desk sits: one of nine screen spots. */
  voiceDeskAnchor: VoiceDeskAnchor;
  setVoiceDeskAnchor: (anchor: VoiceDeskAnchor) => void;
  voiceDeskCollapsed: boolean;
  setVoiceDeskCollapsed: (collapsed: boolean) => void;
};

export type VoiceDeskAnchor = `${'top' | 'middle' | 'bottom'}-${'left' | 'center' | 'right'}`;

export const useUiStore = create<UiState>()(
  persist(
    (set) => ({
      mobileNavigationOpen: false,
      setMobileNavigationOpen: (mobileNavigationOpen) => set({ mobileNavigationOpen }),
      navigationGroups: {},
      setNavigationGroup: (key, open) =>
        set((state) => ({ navigationGroups: { ...state.navigationGroups, [key]: open } })),
      voiceDeskAnchor: 'bottom-right',
      setVoiceDeskAnchor: (voiceDeskAnchor) => set({ voiceDeskAnchor }),
      voiceDeskCollapsed: false,
      setVoiceDeskCollapsed: (voiceDeskCollapsed) => set({ voiceDeskCollapsed }),
    }),
    {
      name: 'gdm.ui',
      version: 1,
      // A per-browser convenience only. If storage is blocked the sidebar uses its defaults.
      storage: createJSONStorage(() => window.localStorage),
      partialize: (state) => ({
        navigationGroups: state.navigationGroups,
        voiceDeskAnchor: state.voiceDeskAnchor,
        voiceDeskCollapsed: state.voiceDeskCollapsed,
      }),
      // Loaded after the first render (AppSidebar), so the server HTML and the first
      // client render match.
      skipHydration: true,
    },
  ),
);
