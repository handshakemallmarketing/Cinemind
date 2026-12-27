"use client";
import { useState } from "react";
import { api } from "./api";

export type LiveWriterInfo = { state: "no_key" | "company_off" | "film_not_marked" | "open"; key_connected: boolean; can_switch: boolean; company_on: boolean; film_marked: boolean };

// Where an owner decides whether this company, and this film, may ever be sent to a live writer. Both are off until switched on.
// No live writer is built yet, so even with everything on nothing is sent; the page says so.
export function LiveWriterSetting({ projectId, info, reload }: { projectId: string; info: LiveWriterInfo; reload: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  async function set(path: string, body: object) {
    setBusy(true); setError(null);
    try { await api(path, { method: "POST", body: JSON.stringify(body) }); reload(); }
    catch (e) { setError((e as { message?: string }).message || "That could not be changed."); }
    finally { setBusy(false); }
  }
  const status = !info.key_connected ? "not connected. This server has no key for a live writer."
    : !info.company_on ? "connected, but switched off for this company."
    : !info.film_marked ? "switched on for this company, but this film is not allowed to go to it."
    : "switched on for this company and allowed for this film.";
  return (
    <div>
      <h3>Live writer</h3>
      <p>Live writer: {status} Only the simulated writer runs today, so nothing is sent anywhere.</p>
      {info.can_switch && (
        <p>
          <button className="quiet" disabled={busy} onClick={() => set("/v1/features/live-writer", { on: !info.company_on })}>
            {info.company_on ? "Switch the live writer off for this company" : "Switch the live writer on for this company"}
          </button>{" "}
          <button className="quiet" disabled={busy} onClick={() => set(`/v1/projects/${projectId}/live-writer`, { allowed: !info.film_marked })}>
            {info.film_marked ? "Stop allowing this film to go to a live writer" : "Allow this film to go to a live writer"}
          </button>
        </p>
      )}
      {info.can_switch && <p className="note">Allowing a film lets its script, or its scenes, be sent to a live writer once one is connected. Leave it off for any film you would not want to leave this system.</p>}
      {error && <div className="error" role="alert"><p>{error}</p></div>}
    </div>
  );
}
