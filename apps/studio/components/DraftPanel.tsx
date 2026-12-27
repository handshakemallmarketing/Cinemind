"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useLoad } from "./useLoad";
import { spendChanged } from "./spend";
import { useJobPoll } from "./useJobPoll";
import { LiveWriterSetting, type LiveWriterInfo } from "./LiveWriterSetting";

type Info = {
  enabled: boolean; can_draft: boolean; can_switch: boolean; provider_label: string; sends: string[]; script_revision: number | null;
  quote_micros: number | null; ceiling_available_micros: number; blocked_reason: string | null; active?: { id: string; status: string } | null; live_writer?: LiveWriterInfo;
};
type Draft = { id: string; status: string; last_error: string | null; result_revision_no: number | null; outcome_unknown?: boolean; quote_micros?: number | null };
type Failure = { message: string; detail?: string; problems?: { path: string; message: string }[] };

const SENT: Record<string, string> = { script_text: "the text of your script", instruction: "a fixed instruction", screenplay_shape: "the screenplay structure" };
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const CHECK = "Check every scene before you approve.";
const asFailure = (e: unknown): Failure => { const x = e as { message?: string; detail?: string; problems?: Failure["problems"] }; return { message: x.message || "Something went wrong.", detail: x.detail, problems: x.problems }; };

// The drafting panel for a film that has no scenes yet. A person always edits and approves the result in the editor.
export function DraftPanel({ projectId, onSaved }: { projectId: string; onSaved: (note: string) => void }) {
  const { data: info, error, loading, reload } = useLoad(() => api<Info>(`/v1/projects/${projectId}/screenplay/drafting`), [projectId]);
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [fail, setFail] = useState<Failure | null>(null);
  const [request, setRequest] = useState(""), [pasted, setPasted] = useState(""), [importFail, setImportFail] = useState<Failure | null>(null), [importBusy, setImportBusy] = useState(false);
  // One key per opening of the panel, so pressing twice (or retrying a lost reply) can only ever make one draft.
  const key = useRef(""), inFlight = useRef(false), send = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (open) send.current?.focus(); }, [open]);
  // A draft is made behind the reply, so the page follows it, and picks it up again if the person left and came back.
  const finished = (d: Draft) => { spendChanged(); onSaved(`Draft saved as revision ${d.result_revision_no}. ${CHECK}`); };
  const stopped = (d: Draft) => { reload(); setFail({ message: d.status === "cancelled" ? "The draft was cancelled. Nothing was charged." : (d.last_error ?? "The draft did not finish. Nothing was charged.") + (d.outcome_unknown && d.quote_micros ? ` Counted as spent: ${d.quote_micros} micro-units.` : "") }); };
  const { follow, following } = useJobPoll<Draft>((id) => `/v1/screenplay/drafts/${id}`, finished, stopped);
  const activeId = info?.active?.id;
  useEffect(() => { if (activeId) follow(activeId); }, [activeId, follow]);
  const working = busy || following;

  if (error) return <section aria-labelledby="draft-h"><h2 id="draft-h">Draft a screenplay</h2><div className="error" role="alert">Drafting could not be checked. {error} <button className="quiet" onClick={reload}>Try again</button></div></section>;
  if (loading && !info) return null;
  if (!info || !info.can_draft) return null;

  async function toggle(on: boolean) {
    setFail(null);
    try { await api("/v1/features/screenplay-drafting", { method: "POST", body: JSON.stringify({ on }) }); reload(); } catch (e) { setFail(asFailure(e)); }
  }
  async function draft() {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setFail(null);
    try {
      const d = await api<Draft>(`/v1/projects/${projectId}/screenplay/drafts`, { method: "POST", headers: { "idempotency-key": key.current }, body: "{}" });
      if (d.status === "queued" || d.status === "running") { follow(d.id); return; }
      if (d.status === "succeeded") finished(d); else stopped(d);
    } catch (e) { setFail(asFailure(e)); } finally { inFlight.current = false; setBusy(false); }
  }
  async function getRequest() {
    setImportFail(null);
    try {
      const r = await api<{ text: string }>(`/v1/projects/${projectId}/screenplay/request-text`);
      setRequest(r.text);
      try { await navigator.clipboard?.writeText(r.text); } catch { /* the text is on screen to copy by hand */ }
    } catch (e) { setImportFail(asFailure(e)); }
  }
  async function importIt() {
    setImportBusy(true); setImportFail(null);
    try {
      const r = await api<{ revision_no: number }>(`/v1/projects/${projectId}/screenplay/import`, { method: "POST", body: JSON.stringify({ text: pasted }) });
      onSaved(`Pasted screenplay saved as revision ${r.revision_no}. ${CHECK}`);
    } catch (e) { setImportFail(asFailure(e)); } finally { setImportBusy(false); }
  }
  const shown = (f: Failure) => (
    <div className="error" role="alert">
      <p>{f.message}{f.detail ? ` ${f.detail}` : ""}</p>
      {f.problems && f.problems.length > 0 && <ul>{f.problems.map((p, i) => <li key={i}>{p.path ? `${p.path}: ` : ""}{p.message}</li>)}</ul>}
    </div>
  );

  return (
    <section aria-labelledby="draft-h" className="draft-panel">
      <h2 id="draft-h">Draft a screenplay</h2>
      {!info.enabled && (
        <>
          <p>Screenplay drafting is off for this company. {info.can_switch ? "Switching it on lets owners and editors ask a simulated writer for a first draft. Nothing is sent anywhere, and nothing is spent until a spending ceiling is set." : "An owner can switch it on."}</p>
          {info.can_switch && <p><button className="act" onClick={() => toggle(true)}>Switch on drafting</button></p>}
        </>
      )}
      {info.enabled && info.blocked_reason && <p className="note">{info.blocked_reason}</p>}
      {info.enabled && !info.blocked_reason && !open && !working && (
        <p><button className="act" onClick={() => { key.current = crypto.randomUUID(); setFail(null); setOpen(true); }}>Draft a screenplay from this script</button></p>
      )}
      {info.enabled && !info.blocked_reason && open && (
        <div>
          <p>Uses script version {info.script_revision}. Sends {list(info.sends.map((s) => SENT[s] ?? s))} to: {info.provider_label}.</p>
          <p>Estimated cost: {info.quote_micros === null ? "not known" : `${info.quote_micros} micro-units`}. Spending ceiling left: {info.ceiling_available_micros} micro-units.</p>
          <p className="note">The draft is only a start. It is saved as a new revision marked not reviewed, and you edit and approve it yourself.</p>
          <p>
            <button className="act" ref={send} disabled={working || info.quote_micros === null} onClick={draft}>Send the script and draft</button>{" "}
            <button className="quiet" disabled={working} onClick={() => setOpen(false)}>Cancel</button>
          </p>
        </div>
      )}
      {working && <p role="status">Working on it. You can leave this page.</p>}
      {fail && shown(fail)}
      {info.enabled && info.can_switch && <p><button className="quiet" onClick={() => toggle(false)}>Switch off drafting</button></p>}

      {info.live_writer && <LiveWriterSetting projectId={projectId} info={info.live_writer} reload={reload} />}

      <h3>Or use another tool</h3>
      <p className="note">This sends nothing anywhere and costs nothing. Copy the request, use it in any tool you already have, then paste the screenplay it gives back.</p>
      {!info.blocked_reason?.includes("no script") && <p><button className="quiet" onClick={getRequest}>Copy a request to use elsewhere</button></p>}
      {request && (
        <div className="field">
          <label htmlFor="draft-request">Request to copy</label>
          <textarea id="draft-request" readOnly rows={5} value={request} />
        </div>
      )}
      <div className="field">
        <label htmlFor="draft-paste">Screenplay pasted from elsewhere</label>
        <textarea id="draft-paste" rows={5} value={pasted} onChange={(e) => setPasted(e.target.value)} />
      </div>
      <p><button className="quiet" disabled={importBusy || !pasted.trim()} onClick={importIt}>Save pasted screenplay</button></p>
      {importFail && shown(importFail)}
    </section>
  );
}
