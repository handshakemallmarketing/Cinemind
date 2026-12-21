"use client";
import { useEffect, useState } from "react";
import { api } from "./api";

type Row = { versionId: string; kind: string; hasCurrentApproval: boolean };

// Read-only: what depends on this script version, and how many approved items would go stale if it changed.
export function Impact({ versionId }: { versionId: string }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setRows(null); setFailed(false);
    api<Row[]>(`/v1/artifact-versions/${versionId}/impact`).then((r) => { if (live) setRows(r); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [versionId]);
  if (failed) return <section aria-label="Impact of changing this script"><h2>Impact</h2><p role="status">Could not check what depends on this version.</p></section>;
  if (!rows) return null;
  const n = rows.filter((r) => r.hasCurrentApproval).length;
  const message = rows.length === 0 ? "Nothing depends on this version."
    : n === 0 ? `${rows.length} item${rows.length === 1 ? "" : "s"} depend on this version; none are approved.`
    : `${n} item${n === 1 ? "" : "s"} would go stale.`;
  return (
    <section aria-label="Impact of changing this script">
      <h2>Impact</h2>
      <p role="status" aria-live="polite">{message}</p>
      <ul>{rows.map((r) => <li key={r.versionId}>{r.kind} {r.hasCurrentApproval ? "(approved)" : "(not approved)"}</li>)}</ul>
    </section>
  );
}
