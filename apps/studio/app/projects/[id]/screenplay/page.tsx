"use client";
import { use, useState } from "react";
import { api } from "../../../../components/api";
import { plural } from "../../../../components/format";
import { useLoad } from "../../../../components/useLoad";
import type { Screenplay } from "../../../../components/types";
import { ScreenplayEditor } from "../../../../components/ScreenplayEditor";
import { DraftPanel } from "../../../../components/DraftPanel";

export default function ScreenplayPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data, error, loading, reload } = useLoad(() => api<Screenplay>(`/v1/projects/${id}/screenplay`), [id]);
  const [editing, setEditing] = useState(false), [note, setNote] = useState("");
  return (
    <>
      <h1>Screenplay</h1>
      {!editing && <p className="lede">The structured screenplay as last saved. Each scene, beat and line has its own history, so a change shows exactly what it touched.</p>}
      {note && <p className="good" role="status">{note}</p>}
      {data && !editing && data.scenes.length > 0 && data.source && data.source !== "manual" && (
        <div className="note-box" role="note" aria-label="Where this revision came from">
          <p><strong>{data.source === "ai_draft" ? "AI draft, not reviewed." : "Imported, not reviewed."}</strong> {data.source === "ai_draft" && "Simulated writer: not a real AI draft. "}Check every scene before you approve.</p>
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
