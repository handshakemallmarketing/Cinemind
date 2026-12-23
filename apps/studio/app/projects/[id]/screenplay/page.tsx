"use client";
import { use } from "react";
import { api } from "../../../../components/api";
import { plural } from "../../../../components/format";
import { useLoad } from "../../../../components/useLoad";
import type { Screenplay } from "../../../../components/types";

export default function ScreenplayPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data, error, loading, reload } = useLoad(() => api<Screenplay>(`/v1/projects/${id}/screenplay`), [id]);
  return (
    <>
      <h1>Screenplay</h1>
      <p className="lede">The structured screenplay as last saved. Each scene, beat and line has its own history, so a change shows exactly what it touched.</p>
      {error && <div className="error" role="alert">The screenplay could not be loaded. {error} <button className="quiet" onClick={reload}>Try again</button></div>}
      {loading && !data && <p role="status">Loading the screenplay</p>}
      {data && data.scenes.length === 0 && <p className="empty">This project has no screenplay yet. Scenes appear here as soon as one is saved.</p>}
      {data && data.scenes.length > 0 && (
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
