"use client";
import { use, useEffect, useState } from "react";
import { api } from "../../../../components/api";
import { plural, short, timecode } from "../../../../components/format";
import { useLoad } from "../../../../components/useLoad";
import { JobChip, type Job } from "../../../../components/JobChip";
import { AddShot, EditShot, MoveShot } from "../../../../components/ShotEdit";
import type { Screenplay } from "../../../../components/types";

type Take = { id: string; take_no: number; status: string; job: Job | null };
type Shot = { shot_id: string; scene_id: string; position: number; version_no: number; duration_frames: number | null; spec: { revision: number; narrative_purpose: string | null; framing: { shot_size?: string; angle?: string; movement?: string } | null } | null; takes: Take[] };

export default function ShotsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [note, setNote] = useState("");
  const { data, error, loading, reload } = useLoad(async () => ({
    board: await api<{ shots: Shot[] }>(`/v1/projects/${id}/shots`),
    play: await api<Screenplay>(`/v1/projects/${id}/screenplay`),
  }), [id]);
  // While any job is still waiting or running, look again two seconds after each load so its label changes without a reload.
  const running = !!data?.board.shots.some((s) => s.takes.some((t) => t.job && ["queued", "leased", "submitted"].includes(t.job.status)));
  // The next look is scheduled only after the current one has finished. A timer that fired regardless would cancel a slow load
  // before its answer arrived, and on a slow connection the board would never update.
  useEffect(() => { if (!running || loading) return; const t = setTimeout(reload, 2000); return () => clearTimeout(t); }, [running, loading, reload]);
  const scenes = data ? [...data.play.scenes.map((s) => ({ key: s.scene_id ?? s.id, heading: s.heading })), ...(data.board.shots.some((s) => !data.play.scenes.some((p) => p.scene_id === s.scene_id)) ? [{ key: "", heading: "Shots not in the screenplay" }] : [])] : [];
  const inScene = (key: string) => data!.board.shots.filter((s) => (key ? s.scene_id === key : !data!.play.scenes.some((p) => p.scene_id === s.scene_id)));
  return (
    <>
      <h1>Shots</h1>
      <p className="lede">Every shot, the take made for it, and where that take&rsquo;s job stands. Hatched labels mark simulated results, which are placeholders and not generated footage.</p>
      {note && <p className="good" role="status">{note}</p>}
      {running && <p className="note" role="status">Some jobs are still running. This list updates by itself. <button className="quiet" onClick={reload}>Refresh now</button></p>}
      {error && <div className="error" role="alert">The shots could not be loaded. {error} <button className="quiet" onClick={reload}>Try again</button></div>}
      {loading && !data && <p role="status">Loading the shots</p>}
      {data && data.board.shots.length === 0 && <p className="empty">No shots yet. Shots appear here once they are added to a scene.</p>}
      {data && scenes.map((sc) => {
        const rows = inScene(sc.key);
        if (rows.length === 0 && !sc.key) return null;
        return (
          <section className="scene-block" key={sc.key || "other"} aria-label={sc.heading}>
            <h2>{sc.heading}</h2>
            <div className="scroll"><table className="shots">
              <thead><tr><th scope="col">Shot</th><th scope="col">Length</th><th scope="col">What it is for</th><th scope="col">Takes</th><th scope="col">Change</th></tr></thead>
              <tbody>
                {rows.length === 0 && <tr><td colSpan={5}><span className="note">No shots in this scene yet.</span></td></tr>}
                {rows.map((s, i) => (
                  <tr key={s.shot_id}>
                    <th scope="row">Shot {i + 1}<br /><span className="note mono">{short(s.shot_id)}</span></th>
                    <td className="mono">{s.duration_frames ? <>{timecode(s.duration_frames)}<br />{plural(s.duration_frames, "frame")}</> : "Not set"}</td>
                    <td>{s.spec ? <>{s.spec.narrative_purpose ?? "No purpose written"}<br /><span className="note">{[s.spec.framing?.shot_size, s.spec.framing?.angle, s.spec.framing?.movement].filter(Boolean).join(", ").replace(/_/g, " ")}</span></> : <span className="note">No specification yet</span>}</td>
                    <td>{s.takes.length === 0 ? <span className="note">No takes yet</span> : <div className="takes">{s.takes.map((t) => <span key={t.id}>Take {t.take_no} <JobChip job={t.job} /></span>)}</div>}</td>
                  <td><EditShot shotId={s.shot_id} label={`${sc.heading}, shot ${i + 1}`} versionNo={s.version_no} frames={s.duration_frames} onDone={(n) => { setNote(n); reload(); }} /><MoveShot shotId={s.shot_id} label={`${sc.heading}, shot ${i + 1}`} sceneId={s.scene_id} scenes={scenes} onDone={(n) => { setNote(n); reload(); }} /></td>
                  </tr>
                ))}
              </tbody>
            </table></div>
            {sc.key && <AddShot sceneId={sc.key} heading={sc.heading} onDone={(n) => { setNote(n); reload(); }} />}
          </section>
        );
      })}
    </>
  );
}
