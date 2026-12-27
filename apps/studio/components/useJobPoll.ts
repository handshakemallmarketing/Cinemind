"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";

export const POLL_MS = 2000;
const GIVE_UP_AFTER = 5;
export type JobState = { status: string; last_error: string | null };

// Follows one background job: asks how it is going, waits for the answer, then waits two seconds before asking again.
// Asking only after the last answer means a slow server is never hit by overlapping questions. It stops on unmount.
export function useJobPoll<J extends JobState>(url: (id: string) => string, onDone: (j: J) => void, onFail: (j: J) => void) {
  const [id, setId] = useState<string | null>(null);
  const last = useRef({ url, onDone, onFail });
  last.current = { url, onDone, onFail };
  useEffect(() => {
    if (!id) return;
    let live = true, timer: ReturnType<typeof setTimeout> | undefined, misses = 0;
    const ask = async () => {
      try {
        const j = await api<J>(last.current.url(id));
        if (!live) return;
        misses = 0;
        if (j.status === "queued" || j.status === "running") { timer = setTimeout(ask, POLL_MS); return; }
        setId(null);
        if (j.status === "succeeded") last.current.onDone(j); else last.current.onFail(j);
      } catch {
        if (!live) return;
        // A dropped connection is not the end of the job; only a run of them is worth telling the person about.
        if (++misses < GIVE_UP_AFTER) { timer = setTimeout(ask, POLL_MS); return; }
        setId(null);
        last.current.onFail({ status: "unknown", last_error: "We lost touch with the server. Reload this page to see how it went." } as J);
      }
    };
    timer = setTimeout(ask, POLL_MS);
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [id]);
  const follow = useCallback((next: string) => setId((cur) => cur ?? next), []);
  return { follow, following: id !== null };
}
