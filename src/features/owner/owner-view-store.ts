'use client';

import { create } from 'zustand';
import { performanceToday, type PerformanceDateRange } from '@/lib/performance-date-range';

type OwnerView = {
  /** null = this month so far, worked out each time so an open tab never shows yesterday's. */
  range: PerformanceDateRange | null;
  branchId: string | null;
  setRange: (range: PerformanceDateRange) => void;
  setBranch: (branchId: string | null) => void;
};

export function thisMonth(): PerformanceDateRange {
  const to = performanceToday();
  return { from: `${to.slice(0, 7)}-01`, to };
}

const useStore = create<OwnerView>()((set) => ({
  range: null,
  branchId: null,
  setRange: (range) => {
    const month = thisMonth();
    set({ range: range.from === month.from && range.to === month.to ? null : range });
  },
  setBranch: (branchId) => set({ branchId }),
}));

/** One date and showroom choice, kept while the owner moves between pages. */
export function useOwnerView() {
  const view = useStore();
  return { ...view, range: view.range ?? thisMonth() };
}
