"use client";
import { useCallback, useEffect, useState } from "react";

// Loads something for a page and says plainly when it could not, with a way to load it again.
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [state, set] = useState<{ data: T | null; error: string; loading: boolean }>({ data: null, error: "", loading: true });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    set((s) => ({ ...s, loading: true, error: "" }));
    load().then((data) => { if (live) set({ data, error: "", loading: false }); })
      .catch((e: { message?: string }) => { if (live) set({ data: null, error: e.message || "Something went wrong.", loading: false }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}
