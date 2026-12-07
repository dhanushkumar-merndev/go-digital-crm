'use client';

import { useState } from 'react';

/**
 * Page history for keyset (cursor) pagination: page N is reached by the cursor page N-1
 * returned. `reset` goes back to page 1 when a filter changes.
 */
export function useCursorPages<Cursor>() {
  const [history, setHistory] = useState<Array<Cursor | null>>([null]);
  return {
    cursor: history[history.length - 1] ?? null,
    page: history.length,
    next: (cursor: Cursor | null) => {
      if (cursor) setHistory((current) => [...current, cursor]);
    },
    previous: () => setHistory((current) => (current.length > 1 ? current.slice(0, -1) : current)),
    reset: () => setHistory([null]),
  };
}
