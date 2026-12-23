"use client";
import { use, useEffect, useState } from "react";
import { api, apiBlob } from "../../../../components/api";
import { plural, short, when } from "../../../../components/format";
import { useLoad } from "../../../../components/useLoad";

type Check = { check: string; status: "pass" | "warn" | "fail"; detail: string };
type Render = { id: string; revision_no: number; status: "succeeded" | "failed"; failure: string | null; qc: Check[]; qc_status: "pass" | "warn" | "fail" | null; output_sha256: string | null; output_bytes: number | null; original_render_id: string | null; matches_original: boolean | null; created_at: string; renderer: { decoder?: string } | null; captions?: Record<string, string> };

const CHECKS: Record<string, string> = { picture_size: "Picture size", frame_count: "Number of frames", frame_rate: "Frame rate", audio_present: "Sound is present", audio_length: "Sound matches the picture length", audio_level: "Sound level", black_picture: "Picture covers every frame", decodes: "Plays without errors" };
const WORD = { pass: "Passed", warn: "Needs a look", fail: "Failed" } as const;

// The cues of a WebVTT file as plain text lines, for people who read captions rather than watch them.
const cuesOf = (vtt: string) => vtt.trim().split(/\n\n+/).slice(1).map((c) => { const [, time, ...text] = c.split("\n"); return { time: (time ?? "").replace(/\.\d+/g, "").replace(" --> ", " to "), text: text.join(" ") }; });

function Film({ projectId, render }: { projectId: string; render: Render }) {
  const [src, setSrc] = useState<string | null>(null), [tracks, setTracks] = useState<{ lang: string; url: string }[]>([]), [problem, setProblem] = useState("");
  useEffect(() => {
    let live = true; const urls: string[] = [];
    setSrc(null); setProblem(""); setTracks([]);
    apiBlob(`/v1/projects/${projectId}/renders/${render.id}/film`).then((b) => {
      if (!live) return;
      const film = URL.createObjectURL(b); urls.push(film); setSrc(film);
      setTracks(Object.entries(render.captions ?? {}).map(([lang, vtt]) => { const u = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" })); urls.push(u); return { lang, url: u }; }));
    }).catch((e: Error) => { if (live) setProblem(e.message); });
    return () => { live = false; urls.forEach((u) => URL.revokeObjectURL(u)); };
  }, [projectId, render.id, render.captions]);
  if (problem) return <p className="error" role="alert">The film could not be shown. {problem}</p>;
  if (!src) return <p role="status">Preparing the film</p>;
  return (
    <video controls src={src} aria-label={`Film for revision ${render.revision_no}`} width={640}>
      {tracks.map((t) => <track key={t.lang} kind="captions" srcLang={t.lang} label={t.lang} src={t.url} />)}
    </video>
  );
}

export default function RendersPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [pick, setPick] = useState<string | null>(null), [status, setStatus] = useState(""), [busy, setBusy] = useState(false);
  const { data, error, loading, reload } = useLoad(async () => {
    const list = (await api<Render[]>(`/v1/projects/${id}/renders`)).reverse();
    const chosen = list.find((r) => r.id === pick) ?? list.find((r) => r.status === "succeeded") ?? list[0];
    const full = chosen ? await api<Render>(`/v1/projects/${id}/renders/${chosen.id}`) : null;
    return { list, full };
  }, [id, pick]);

  async function rebuild(r: Render) {
    setBusy(true); setStatus("Rendering again from the saved inputs");
    try {
      const again = await api<Render>(`/v1/projects/${id}/timeline/revisions/${r.revision_no}/renders`, { method: "POST", body: JSON.stringify({ rebuild: true }) });
      setStatus(again.status !== "succeeded" ? "The second render did not finish, so nothing was compared." : again.matches_original ? "The second render is identical to the first, byte for byte." : "The second render is different from the first. This build of the renderer does not reproduce it exactly.");
      reload();
    } catch (e: any) { setStatus(`${e.message}${e.detail ? ` ${e.detail}` : ""}`); } finally { setBusy(false); }
  }

  return (
    <>
      <h1>Renders</h1>
      <p className="lede">Private films built from a saved timeline with local tools only. No generation provider is contacted, and a film can be rebuilt from the same inputs.</p>
      {error && <div className="error" role="alert">The renders could not be loaded. {error} <button className="quiet" onClick={reload}>Try again</button></div>}
      {loading && !data && !error && <p role="status">Loading the renders</p>}
      {data && data.list.length === 0 && <p className="empty">Nothing has been rendered yet. Open the Timeline and choose Render this revision.</p>}
      {data && data.full && (() => {
        const r = data.full;
        return (
          <div className="two">
            <div>
              <h2>All renders</h2>
              <ul className="plain" aria-label="Renders">
                {data.list.map((x) => (
                  <li key={x.id}><button className="quiet" aria-pressed={x.id === r.id} onClick={() => { setStatus(""); setPick(x.id); }}>
                    Revision {x.revision_no}, {when(x.created_at)}</button>{" "}
                    <span className={`chip ${x.status === "failed" ? "fail" : x.qc_status ?? ""}`}>{x.status === "failed" ? "Did not finish" : WORD[x.qc_status ?? "pass"]}</span>
                    {x.original_render_id && <span className="note"> rebuild</span>}</li>
                ))}
              </ul>
            </div>
            <section aria-label="Selected render">
              <h2>Revision {r.revision_no}</h2>
              {r.status === "failed" ? <p className="error" role="alert"><strong>This render did not finish.</strong> {r.failure}</p> : (
                <>
                  {r.qc_status !== "fail" ? <Film projectId={id} render={r} /> : <p className="error">This film failed its technical checks and is not shown.</p>}
                  <dl className="facts">
                    <dt>Rendered</dt><dd>{when(r.created_at)}</dd>
                    <dt>File</dt><dd>{r.output_bytes ? `${(r.output_bytes / 1024).toFixed(0)} KB` : ""}, fingerprint <span className="mono">{short(r.output_sha256 ?? "")}</span></dd>
                    <dt>Made with</dt><dd>{r.renderer?.decoder ?? "Local tools"}</dd>
                    {r.original_render_id && <><dt>Rebuild</dt><dd>{r.matches_original ? "Identical to the first render" : "Different from the first render"}</dd></>}
                  </dl>
                  <h3>Technical checks</h3>
                  <ul className="plain checks" aria-label="Technical checks">
                    {r.qc.map((c) => <li key={c.check}><span className={`chip ${c.status}`}>{WORD[c.status]}</span><span>{CHECKS[c.check] ?? c.check}: {c.detail}</span></li>)}
                  </ul>
                  {r.captions && Object.keys(r.captions).length > 0 && Object.entries(r.captions).map(([lang, vtt]) => (
                    <details key={lang}><summary>Captions ({lang}), {plural(cuesOf(vtt).length, "cue")}</summary>
                      <ul className="plain">{cuesOf(vtt).map((c, i) => <li key={i}><span className="mono">{c.time}</span> {c.text}</li>)}</ul></details>
                  ))}
                  <p><button className="quiet" onClick={() => rebuild(r)} disabled={busy}>Render again to confirm it is identical</button></p>
                </>
              )}
              <p role="status" aria-live="polite">{status}</p>
            </section>
          </div>
        );
      })()}
    </>
  );
}
