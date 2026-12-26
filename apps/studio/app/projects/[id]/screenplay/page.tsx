"use client";
import { use, useState } from "react";
import { api } from "../../../../components/api";
import { plural } from "../../../../components/format";
import { useLoad } from "../../../../components/useLoad";
import type { Provenance, Screenplay } from "../../../../components/types";
import { ScreenplayEditor } from "../../../../components/ScreenplayEditor";
import { DraftPanel } from "../../../../components/DraftPanel";

export default function ScreenplayPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data, error, loading, reload } = useLoad(() => api<Screenplay>(`/v1/projects/${id}/screenplay`), [id]);
  const [editing, setEditing] = useState(false), [note, setNote] = useState(""), [reviewing, setReviewing] = useState(false), [reviewErr, setReviewErr] = useState("");
  // Older replies carry only `source`; they are read as a draft or paste that nobody has reviewed.
  const origin: Provenance | null = data ? (data.provenance !== undefined ? data.provenance : data.source && data.source !== "manual" ? { source: data.source, revision_no: data.revision, reviewed: false, reviewed_at: null, reviewed_by_you: false, can_review: false } : null) : null;
  async function review() {
    if (reviewing) return;
    setReviewing(true); setReviewErr("");
    try { await api(`/v1/projects/${id}/screenplay/review`, { method: "POST", body: "{}" }); reload(); }
    catch (e) { const x = e as { message?: string; detail?: string }; setReviewErr(`${x.message ?? "That did not work."}${x.detail ? ` ${x.detail}` : ""}`); }
    finally { setReviewing(false); }
  }
  return (
    <>
      <h1>Screenplay</h1>
      {!editing && <p className="lede">The structured screenplay as last saved. Each scene, beat and line has its own history, so a change shows exactly what it touched.</p>}
      {note && <p className="good" role="status">{note}</p>}
      {data && !editing && data.scenes.length > 0 && origin && (
        <div className="note-box" role="note" aria-label="Where this revision came from">
          <p><strong>{origin.source === "ai_draft" ? "AI draft" : "Imported"}, {origin.reviewed ? "reviewed" : "not reviewed"}.</strong> {origin.source === "ai_draft" && "Simulated writer: not a real AI draft. "}
            {origin.reviewed ? `${origin.reviewed_by_you ? "You" : "Someone"} said every scene was checked${origin.reviewed_at ? ` on ${origin.reviewed_at.slice(0, 10)}` : ""}. Approvals are separate.` : "Check every scene before you approve. Saving your own changes does not clear this."}</p>
          {!origin.reviewed && origin.can_review && <p><button className="act" disabled={reviewing} onClick={review}>I have checked every scene</button></p>}
          {reviewErr && <div className="error" role="alert">{reviewErr}</div>}
        </div>
      )}
      {data && editing && <ScreenplayEditor projectId={id} initial={data} onCancel={() => { setEditing(false); reload(); }} onSaved={(n) => { setNote(n); setEditing(false); reload(); }} />}
      {error && <div className="error" role="alert">The screenplay could not be loaded. {error} <button className="quiet" onClick={reload}>Try again</button></div>}
      {loading && !data && <p role="status">Loading the screenplay</p>}
      {data && !editing && <p><button className="act" onClick={() => { setNote(""); setEditing(true); }}>{data.scenes.length === 0 ? "Write the first scene" : "Edit screenplay"}</button></p>}
      {data && !editing && data.scenes.length === 0 && <p className="empty">This project has no screenplay yet.</p>}
      {data && !editing && data.scenes.length === 0 && <DraftPanel projectId={id} onSaved={(n) => { setNote(n); reload(); }} />}
      {data && !editing && data.scenes.length > 0 && (
        <>
          <p className="note" role="status">Revision {data.revision}, {plural(data.scenes.length, "scene")}.</p>
          <article className="script" aria-label="Screenplay text">
            {data.scenes.map((sc) => (
              <section className="scene" key={sc.id} aria-label={sc.heading}>
                <h2 className="heading">{sc.heading}</h2>
                {sc.summary && <p className="action">{sc.summary}</p>}
                {sc.beats.map((b) => (
                  <div key={b.id}>
                    <p className="action">{b.action ?? b.purpose}</p>
                    {b.dialogue.map((d) => (
                      <div className="line" key={d.id}>
                        <p className="who">{d.speaker}</p>
                        <p className="said">{d.text}</p>
                      </div>
                    ))}
                  </div>
                ))}
              </section>
            ))}
          </article>
        </>
      )}
    </>
  );
}
