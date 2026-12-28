"use client";
import { use, useState } from "react";
import { api } from "../../../../components/api";
import { FPS, plural, short, timecode, when } from "../../../../components/format";
import { useLoad } from "../../../../components/useLoad";
import type { Job } from "../../../../components/JobChip";
import { TimelineEditor } from "../../../../components/TimelineEditor";

type Item = { id: string; label?: string; asset_version_id?: string; src_in_frame?: number; src_out_frame?: number; start_frame: number; take_id?: string; gain_db?: number; text?: string; duration_frames?: number; language?: string };
type Track = { id: string; kind: "video" | "audio" | "caption"; name: string; items: Item[] };
type Rev = { revision_no: number; edl: { fps: number; width: number; height: number; tracks: Track[] }; edl_hash: string; duration_frames: number; warnings: { code: string; message: string }[]; created_at: string };
type Board = { shots: { takes: { id: string; job: Job | null }[] }[] };
type Compare = { items: { added: string[]; removed: string[]; changed: string[]; retimed: string[]; moved_track: string[] }; same: boolean };

const length = (i: Item) => i.duration_frames ?? ((i.src_out_frame ?? 0) - (i.src_in_frame ?? 0));
const KIND: Record<Track["kind"], string> = { video: "Picture", audio: "Sound", caption: "Captions" };

// Tick spacing that leaves about ten labelled marks however long the film is.
function ticks(total: number): number[] {
  const secs = total / FPS, step = [1, 2, 5, 10, 15, 30, 60, 120, 300].find((s) => secs / s <= 12) ?? 600;
  return Array.from({ length: Math.floor(secs / step) + 1 }, (_, k) => k * step * FPS);
}

export default function TimelinePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [pick, setPick] = useState<number | null>(null);
  const [chosen, setChosen] = useState<{ track: Track; item: Item; color: string } | null>(null);
  const [status, setStatus] = useState(""), [busy, setBusy] = useState(false), [editing, setEditing] = useState(false), [note, setNote] = useState("");
  const { data, error, loading, reload } = useLoad(async () => {
    const list = await api<{ revision_no: number }[]>(`/v1/projects/${id}/timeline/revisions`);
    if (list.length === 0) return null;
    const n = pick ?? list[list.length - 1]!.revision_no;
    const [rev, board, cmp] = await Promise.all([
      api<Rev>(`/v1/projects/${id}/timeline/revisions/${n}`),
      api<Board>(`/v1/projects/${id}/shots`),
      n > 1 ? api<Compare>(`/v1/projects/${id}/timeline/compare?from=${n - 1}&to=${n}`) : Promise.resolve(null),
    ]);
    // A clip stands in for a simulated take when the take it cites has a simulated job.
    const simulated = new Set(board.shots.flatMap((s) => s.takes).filter((t) => t.job?.simulated).map((t) => t.id));
    return { list: list.map((r) => r.revision_no), rev, cmp, simulated };
  }, [id, pick]);

  async function render() {
    if (!data) return;
    setBusy(true); setStatus("Rendering. This can take a minute for a long film.");
    try {
      // Rendering needs a recorded authorization of this exact edit; pressing the button is that decision.
      await api(`/v1/projects/${id}/production/render-authorizations`, { method: "POST", body: JSON.stringify({ revision_no: data.rev.revision_no, edl_hash: data.rev.edl_hash }) });
      const r = await api<{ status: string; qc_status: string | null; reused?: boolean }>(`/v1/projects/${id}/timeline/revisions/${data.rev.revision_no}/renders`, { method: "POST", body: JSON.stringify({}) });
      setStatus(r.status === "succeeded" ? `Rendered. Technical checks: ${r.qc_status === "pass" ? "passed" : r.qc_status === "warn" ? "passed with notes" : "failed"}. Open Renders to watch it.` : "The render did not produce a film. Open Renders to see why.");
    } catch (e: any) { setStatus(e.code === "SHOTS_NOT_APPROVED" ? "Some shots have no current approval. Approve them, then render." : e.code === "SOURCE_NOT_READY" ? "A media file used here is not ready or has changed. Check the media again, then render." : `${e.message}${e.detail ? ` ${e.detail}` : ""}`); }
    finally { setBusy(false); }
  }

  let audioSeen = 0;
  const colorOf = (t: Track) => (t.kind === "video" ? "c0" : t.kind === "caption" ? "c3" : audioSeen++ === 0 ? "c1" : "c2");

  return (
    <>
      <h1>Timeline</h1>
      <p className="lede">The edit as saved, drawn to scale. Saving a timeline never changes an earlier one, so every revision can be rendered again exactly.</p>
      {error && <div className="error" role="alert">The timeline could not be loaded. {error} <button className="quiet" onClick={reload}>Try again</button></div>}
      {loading && !data && !error && <p role="status">Loading the timeline</p>}
      {!loading && !error && data === null && <p className="empty">This project has no timeline yet. One appears here as soon as it is saved.</p>}
      {data && (() => {
        const { rev, list, cmp, simulated } = data;
        const total = Math.max(1, rev.duration_frames);
        const pos = (f: number) => `${(f / total) * 100}%`;
        audioSeen = 0;
        const latest = rev.revision_no === list[list.length - 1];
        if (editing && latest) return <TimelineEditor projectId={id} rev={rev} onCancel={() => { setEditing(false); reload(); }} onSaved={(n) => { setNote(n); setEditing(false); setChosen(null); setPick(null); reload(); }} />;
        return (
          <>
            {note && <p className="good" role="status">{note}</p>}
            <div className="pick">
              <label>Revision{" "}
                <select value={rev.revision_no} onChange={(e) => { setChosen(null); setPick(Number(e.target.value)); }}>
                  {list.map((n) => <option key={n} value={n}>Revision {n}{n === list[list.length - 1] ? " (latest)" : ""}</option>)}
                </select>
              </label>
              <span className="mono">{timecode(rev.duration_frames)} at {rev.edl.fps} frames per second, {rev.edl.width}x{rev.edl.height}</span>
              <button className="act" onClick={render} disabled={busy}>Render this revision</button>
              {latest ? <button className="quiet" onClick={() => { setNote(""); setEditing(true); }}>Edit this timeline</button> : <span className="note">Only the latest revision can be edited. Open it to make changes.</span>}
            </div>
            <p className="note">Rendering this revision records your authorization of this exact edit.</p>
            <p role="status" aria-live="polite">{status}</p>
            <p className="note">Saved {when(rev.created_at)}. Fingerprint <span className="mono">{short(rev.edl_hash)}</span>.{cmp && (cmp.same ? ` Identical to revision ${rev.revision_no - 1}.` : ` Since revision ${rev.revision_no - 1}: ${plural(cmp.items.added.length, "clip")} added, ${plural(cmp.items.removed.length, "clip")} removed, ${plural(cmp.items.changed.length + cmp.items.retimed.length + cmp.items.moved_track.length, "clip")} changed.`)}</p>

            <div className="lanes" role="group" aria-label={`Revision ${rev.revision_no} timeline`}>
              <div className="row"><span /><div className="ruler" aria-hidden="true">{ticks(total).map((f) => <span key={f} className="mono" style={{ left: pos(f) }}>{timecode(f).slice(3, 8)}</span>)}</div></div>
              {rev.edl.tracks.map((t) => {
                const color = colorOf(t);
                const items = [...t.items].sort((a, b) => a.start_frame - b.start_frame);
                return (
                  <div className="row" key={t.id}>
                    <span className="name" title={t.name}>{KIND[t.kind]}: {t.name}</span>
                    <div className="lane" role="group" aria-label={`${KIND[t.kind]} track ${t.name}, ${plural(items.length, "clip")}`}>
                      {items.map((it) => {
                        const sim = !!it.take_id && simulated.has(it.take_id);
                        const label = it.text ?? it.label ?? (it.asset_version_id ? `Media ${short(it.asset_version_id)}` : "Clip");
                        return (
                          <button key={it.id} className={`clip ${color} ${sim ? "hatch" : ""}`} aria-pressed={chosen?.item.id === it.id}
                            style={{ left: pos(it.start_frame), width: pos(length(it)) }}
                            aria-label={`${label}, from ${timecode(it.start_frame)} for ${plural(length(it), "frame")}${sim ? ", stands in for a simulated take" : ""}`}
                            onClick={() => setChosen(chosen?.item.id === it.id ? null : { track: t, item: it, color })}>{label}</button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="note">Hatched clips stand in for a take from the simulated provider. They are placeholders, not generated footage.</p>

            <div aria-live="polite">
              {chosen && (
                <section aria-label="Selected clip">
                  <h2>{chosen.item.text ?? chosen.item.label ?? "Clip"}</h2>
                  <dl className="facts">
                    <dt>Track</dt><dd>{KIND[chosen.track.kind]}: {chosen.track.name}</dd>
                    <dt>Starts</dt><dd className="mono">{timecode(chosen.item.start_frame)} (frame {chosen.item.start_frame})</dd>
                    <dt>Length</dt><dd className="mono">{timecode(length(chosen.item))} ({plural(length(chosen.item), "frame")})</dd>
                    {chosen.item.asset_version_id && <><dt>Source file</dt><dd className="mono">{chosen.item.asset_version_id}</dd></>}
                    {chosen.item.src_in_frame !== undefined && <><dt>Uses source frames</dt><dd className="mono">{chosen.item.src_in_frame} to {chosen.item.src_out_frame}</dd></>}
                    {chosen.item.gain_db !== undefined && <><dt>Volume change</dt><dd>{chosen.item.gain_db} dB</dd></>}
                    {chosen.item.language && <><dt>Language</dt><dd>{chosen.item.language}</dd></>}
                    {chosen.item.take_id && <><dt>Take</dt><dd className="mono">{chosen.item.take_id}{simulated.has(chosen.item.take_id) ? " (simulated)" : ""}</dd></>}
                  </dl>
                </section>
              )}
            </div>

            <h2>Checks on this timeline</h2>
            {(() => {
              // A gap in the picture shows as black, so it needs a look. Silence between lines or between captions is usual.
              const where = (w: Rev["warnings"][number] & { track_id?: string; at_frame?: number; frames?: number }) => {
                const t = rev.edl.tracks.find((x) => x.id === w.track_id);
                return t && w.at_frame !== undefined ? ` On ${KIND[t.kind]}: ${t.name}, from ${timecode(w.at_frame)} for ${plural(w.frames ?? 0, "frame")}.` : "";
              };
              const problems = rev.warnings.filter((w) => w.code !== "TRACK_GAP"), notes = rev.warnings.filter((w) => w.code === "TRACK_GAP");
              return (
                <>
                  {problems.length === 0 ? <p>The picture has no gaps and nothing runs past it.</p> : (
                    <ul className="plain" aria-label="Problems">{problems.map((w, i) => <li key={i}><span className="chip warn">Needs a look</span> {w.message}.{where(w)}</li>)}</ul>
                  )}
                  {notes.length > 0 && (
                    <>
                      <h3>Notes</h3>
                      <p className="note">Gaps in sound or captions are usual, for example silence between lines.</p>
                      <ul className="plain" aria-label="Notes">{notes.map((w, i) => <li key={i}><span className="chip">Note</span> {w.message}.{where(w)}</li>)}</ul>
                    </>
                  )}
                </>
              );
            })()}
          </>
        );
      })()}
    </>
  );
}
