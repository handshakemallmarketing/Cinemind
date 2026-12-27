"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useLoad } from "./useLoad";
import { spendChanged } from "./spend";
import { plural } from "./format";
import { useJobPoll } from "./useJobPoll";
import { LiveWriterSetting, type LiveWriterInfo } from "./LiveWriterSetting";

type Info = {
  enabled: boolean; can_suggest: boolean; can_switch: boolean; provider_label: string; sends: string[]; scene_count: number;
  quote_micros: number | null; ceiling_available_micros: number; blocked_reason: string | null; active?: { id: string; status: string } | null; live_writer?: LiveWriterInfo;
};
type Made = { id: string; status: string; last_error: string | null; shots_added: number; outcome_unknown?: boolean; quote_micros?: number | null };
type Failure = { message: string; detail?: string };

const SENT: Record<string, string> = { scenes: "the text of the scenes below that have no shots", instruction: "a fixed instruction", shot_shape: "the shot structure" };
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const asFailure = (e: unknown): Failure => { const x = e as { message?: string; detail?: string }; return { message: x.message || "Something went wrong.", detail: x.detail }; };

// Asks the simulated writer to suggest shots for the scenes that have none. A person always reviews and changes the result.
// `shotCount` changes whenever the board does, so the scene count and the figures shown are read again after a suggestion.
export function SuggestPanel({ projectId, shotCount, onDone }: { projectId: string; shotCount: number; onDone: (note: string) => void }) {
  const { data: info, error, loading, reload } = useLoad(() => api<Info>(`/v1/projects/${projectId}/shots/suggesting`), [projectId, shotCount]);
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [fail, setFail] = useState<Failure | null>(null);
  // One key per opening of the panel, so pressing twice (or retrying a lost reply) can only ever make one suggestion.
  const key = useRef(""), inFlight = useRef(false), send = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (open) send.current?.focus(); }, [open]);
  // Suggestions are made behind the reply, so the page follows the job, and picks it up again if the person left and came back.
  const finished = (m: Made) => { spendChanged(); setOpen(false); onDone(`Added ${plural(m.shots_added, "suggested shot")}. Check them before you rely on them.`); };
  const stopped = (m: Made) => { reload(); setFail({ message: m.status === "cancelled" ? "The suggestion was cancelled. Nothing was charged." : (m.last_error ?? "The suggestion did not finish. Nothing was charged.") + (m.outcome_unknown && m.quote_micros ? ` Counted as spent: ${m.quote_micros} micro-units.` : "") }); };
  const { follow, following } = useJobPoll<Made>((id) => `/v1/shots/suggestions/${id}`, finished, stopped);
  const activeId = info?.active?.id;
  useEffect(() => { if (activeId) follow(activeId); }, [activeId, follow]);
  const working = busy || following;

  if (error) return <section aria-labelledby="suggest-h"><h2 id="suggest-h">Suggest shots</h2><div className="error" role="alert">Shot suggestions could not be checked. {error} <button className="quiet" onClick={reload}>Try again</button></div></section>;
  if (loading && !info) return null;
  if (!info || !info.can_suggest) return null;
  // Nothing to suggest for once every scene has shots; the panel returns by itself if a scene is left without.
  if (info.scene_count === 0 && !working) return null;

  async function toggle(on: boolean) {
    setFail(null);
    try { await api("/v1/features/shot-suggestions", { method: "POST", body: JSON.stringify({ on }) }); reload(); } catch (e) { setFail(asFailure(e)); }
  }
  async function suggest() {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setFail(null);
    try {
      const m = await api<Made>(`/v1/projects/${projectId}/shots/suggestions`, { method: "POST", headers: { "idempotency-key": key.current }, body: "{}" });
      if (m.status === "queued" || m.status === "running") { follow(m.id); return; }
      if (m.status === "succeeded") finished(m); else stopped(m);
    } catch (e) { setFail(asFailure(e)); } finally { inFlight.current = false; setBusy(false); }
  }
  const shown = (f: Failure) => <div className="error" role="alert"><p>{f.message}{f.detail ? ` ${f.detail}` : ""}</p></div>;

  return (
    <section aria-labelledby="suggest-h" className="note-box">
      <h2 id="suggest-h">Suggest shots</h2>
      {!info.enabled && (
        <>
          <p>Shot suggestions are off for this company. {info.can_switch ? "Switching them on lets a simulated writer propose shots for the scenes that have none. Nothing is sent anywhere, and nothing is spent until a spending ceiling is set." : "An owner can switch it on."}</p>
          {info.can_switch && <p><button className="act" onClick={() => toggle(true)}>Switch on shot suggestions</button></p>}
        </>
      )}
      {info.enabled && info.blocked_reason && <p className="note">{info.blocked_reason}</p>}
      {info.enabled && !info.blocked_reason && !open && !working && (
        <p><button className="act" onClick={() => { key.current = crypto.randomUUID(); setFail(null); setOpen(true); }}>Suggest shots for these scenes</button></p>
      )}
      {info.enabled && !info.blocked_reason && open && (
        <div>
          <p>Sends {list(info.sends.map((s) => SENT[s] ?? s))} to: {info.provider_label}.</p>
          <p>Scenes: {info.scene_count}. Estimated cost: {info.quote_micros === null ? "not known" : `${info.quote_micros} micro-units`}. Spending ceiling left: {info.ceiling_available_micros} micro-units.</p>
          <p className="note">The shots are only a start. Each is marked not reviewed until you change it, and nothing is generated.</p>
          <p>
            <button className="act" ref={send} disabled={working || info.quote_micros === null} onClick={suggest}>Send the scenes and suggest shots</button>{" "}
            <button className="quiet" disabled={working} onClick={() => setOpen(false)}>Cancel</button>
          </p>
        </div>
      )}
      {working && <p role="status">Working on it. You can leave this page.</p>}
      {fail && shown(fail)}
      {info.enabled && info.can_switch && !open && <p><button className="quiet" onClick={() => toggle(false)}>Switch off shot suggestions</button></p>}
      {info.live_writer && <LiveWriterSetting projectId={projectId} info={info.live_writer} reload={reload} />}
    </section>
  );
}
