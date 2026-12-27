"use client";
import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { ProblemSummary, TextField, Toolbar, fieldId, type Problem } from "./form";
import { FPS, plural, short, timecode, when } from "./format";

// The editor changes timing, captions and loudness, removes things, and adds picture or sound from the company's checked media.
// It never invents media: the choices come from the server's list of files it has checked, and the server checks the
// clip again when the timeline is saved.
type Item = { id: string; label?: string; asset_version_id?: string; src_in_frame?: number; src_out_frame?: number; start_frame: number; take_id?: string; gain_db?: number; text?: string; duration_frames?: number; language?: string };
type Track = { id: string; kind: "video" | "audio" | "caption"; name: string; items: Item[] };
export type Rev = { revision_no: number; edl: { fps: number; width: number; height: number; tracks: Track[] } };

type EItem = { key: string; id?: string; avail?: number; kind: Track["kind"]; label: string; asset_version_id?: string; take_id?: string; src_in: number; startSec: string; lenSec: string; gain: string; text: string; language: string };
type ETrack = { key: string; id: string; kind: Track["kind"]; name: string; items: EItem[] };

let counter = 0; const key = () => `t${++counter}`;
const sec = (frames: number) => String(Math.round((frames / FPS) * 1000) / 1000);
const framesOf = (s: string) => { const n = Number(s); return s.trim() !== "" && Number.isFinite(n) ? Math.round(n * FPS) : NaN; };
const say = (s: string) => { const f = framesOf(s); return Number.isFinite(f) && f >= 0 ? `${plural(f, "frame")}, ${timecode(f)}.` : ""; };

const fromRev = (r: Rev): ETrack[] => r.edl.tracks.map((t) => ({ key: key(), id: t.id, kind: t.kind, name: t.name, items: t.items.map((i) => ({
  key: key(), id: i.id, kind: t.kind, label: i.label ?? i.text ?? "", asset_version_id: i.asset_version_id, take_id: i.take_id, src_in: i.src_in_frame ?? 0,
  startSec: sec(i.start_frame), lenSec: sec(i.duration_frames ?? ((i.src_out_frame ?? 0) - (i.src_in_frame ?? 0))), gain: i.gain_db === undefined ? "" : String(i.gain_db), text: i.text ?? "", language: i.language ?? "en" })) }));

const toDoc = (tracks: ETrack[], r: Rev) => ({ base_revision: r.revision_no, width: r.edl.width, height: r.edl.height, tracks: tracks.map((t) => ({ id: t.id, kind: t.kind, name: t.name, items: t.items.map((i) => {
  const start = framesOf(i.startSec), len = framesOf(i.lenSec);
  if (t.kind === "caption") return { ...(i.id ? { id: i.id } : {}), text: i.text, start_frame: start, duration_frames: len, language: i.language };
  return { ...(i.id ? { id: i.id } : {}), asset_version_id: i.asset_version_id, ...(i.take_id ? { take_id: i.take_id } : {}), ...(i.label ? { label: i.label } : {}), src_in_frame: i.src_in, src_out_frame: i.src_in + len, start_frame: start,
    ...(t.kind === "audio" && i.gain.trim() !== "" ? { gain_db: Number(i.gain) } : {}) };
}) })) });

// What a path means to a person: "Picture, item 2, length".
function describe(tracks: ETrack[]) {
  return (path: string) => {
    const m = path.match(/^\/tracks\/(\d+)(?:\/items\/(\d+))?(?:\/(\w+))?/);
    if (!m) return "Timeline";
    const t = tracks[Number(m[1])];
    return [t?.name ?? `Track ${Number(m[1]) + 1}`, m[2] !== undefined ? `item ${Number(m[2]) + 1}` : "", m[3] ? m[3].replace(/_/g, " ") : ""].filter(Boolean).join(", ");
  };
}

export function TimelineEditor({ projectId, rev, onSaved, onCancel }: { projectId: string; rev: Rev; onSaved: (note: string) => void; onCancel: () => void }) {
  const start = useMemo(() => fromRev(rev), [rev]);
  const [tracks, setTracks] = useState<ETrack[]>(start);
  const [problems, setProblems] = useState<Problem[]>([]), [blockers, setBlockers] = useState<string[]>([]);
  const [status, setStatus] = useState(""), [busy, setBusy] = useState(false), [conflict, setConflict] = useState(false), [confirming, setConfirming] = useState(false);
  const snap = (t: ETrack[]) => JSON.stringify(toDoc(t, rev));
  const startSnap = useMemo(() => snap(start), [start]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = snap(tracks) !== startSnap;
  useEffect(() => { if (!dirty) return; const w = (e: BeforeUnloadEvent) => e.preventDefault(); window.addEventListener("beforeunload", w); return () => window.removeEventListener("beforeunload", w); }, [dirty]);

  const edit = (fn: (d: ETrack[]) => void) => { setTracks((s) => { const c = structuredClone(s); fn(c); return c; }); setConfirming(false); };
  // Counted by identity, not by totals: adding a caption must not hide that a picture clip was taken out.
  const removed = useMemo(() => {
    const kept = new Set(tracks.flatMap((t) => t.items.map((i) => i.id)).filter(Boolean));
    return start.flatMap((t) => t.items).filter((i) => !kept.has(i.id)).length;
  }, [tracks, start]);

  // Checks the browser can make before asking the server, so a typo gets a message beside the box and not a failed save.
  function localProblems(): Problem[] {
    const out: Problem[] = [];
    tracks.forEach((t, i) => t.items.forEach((it, j) => {
      const p = `/tracks/${i}/items/${j}`, s = framesOf(it.startSec), l = framesOf(it.lenSec);
      if (!Number.isFinite(s) || s < 0) out.push({ path: `${p}/start_frame`, message: "Enter a start time of zero or more seconds." });
      if (!Number.isFinite(l) || l < 1) out.push({ path: `${p}/${t.kind === "caption" ? "duration_frames" : "src_out_frame"}`, message: "Enter a length of at least one frame." });
      if (it.avail !== undefined && Number.isFinite(l) && l > it.avail) out.push({ path: `${p}/src_out_frame`, message: `This file has only ${plural(it.avail, "frame")} (${timecode(it.avail)}) of ${t.kind === "video" ? "picture" : "sound"}. Enter a shorter length.` });
      if (t.kind === "audio" && it.gain.trim() !== "" && !Number.isFinite(Number(it.gain))) out.push({ path: `${p}/gain_db`, message: "Enter a number of decibels, from -60 to 12." });
    }));
    return out;
  }

  async function save() {
    const local = localProblems(); setProblems(local); setBlockers([]); setConflict(false); setConfirming(false);
    if (local.length) { setStatus(""); return; }
    setBusy(true); setStatus("Saving");
    try {
      const r = await api<{ revision_no: number; changes: { same: boolean } | null }>(`/v1/projects/${projectId}/timeline/revisions`, { method: "POST", body: JSON.stringify(toDoc(tracks, rev)) });
      onSaved(`Saved as revision ${r.revision_no}. Earlier revisions are unchanged and can still be rendered.`);
    } catch (e: any) {
      if (e.code === "REVISION_CONFLICT") { setConflict(true); setStatus(""); }
      else if (e.problems?.length) { setProblems(e.problems); setStatus(""); }
      else if (e.code === "NOT_READY") { setBlockers(e.blockers?.length ? e.blockers.map((b: { message: string; corrective_action?: string }) => `${b.message}.${b.corrective_action ? ` ${b.corrective_action}` : ""}`) : [e.detail ?? "Something this timeline needs is not ready."]); setStatus(""); }
      else setStatus(`${e.message}${e.detail ? ` ${e.detail}` : ""}`);
    } finally { setBusy(false); }
  }

  const P = problems;
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); if (removed > 0 && !confirming) setConfirming(true); else save(); }} aria-label="Edit timeline">
      {/* While a save is in flight nothing can be changed: the editor closes when it finishes, and a change made after the request was built would be lost. */}
      <fieldset className="bare" disabled={busy}>
      <p className="lede">You are editing revision {rev.revision_no}. Saving makes revision {rev.revision_no + 1} and leaves this one as it is. Times are in seconds; the film runs at {FPS} frames a second, so each time is rounded to a whole frame.</p>
      <ProblemSummary problems={P} describe={describe(tracks)} />
      {blockers.length > 0 && <div className="error" role="alert"><strong>This timeline cannot be saved yet.</strong><ul>{blockers.map((b, k) => <li key={k}>{b}</li>)}</ul></div>}
      {conflict && <div className="error" role="alert"><strong>Someone saved a newer revision while you were editing.</strong> Your changes are still here and nothing was lost. <button type="button" className="quiet" onClick={onCancel}>Load the latest revision and discard my changes</button></div>}
      {tracks.map((t, i) => (
        <section className="edit-scene" key={t.key} aria-label={t.name} id={fieldId(`/tracks/${i}`)}>
          <h2>{t.name}</h2>
          {t.items.length === 0 && <p className="note">Nothing on this track.</p>}
          {t.items.map((it, j) => {
            const p = `/tracks/${i}/items/${j}`, name = it.kind === "caption" ? `caption ${j + 1}` : `${t.name} item ${j + 1}`;
            return (
              <div className="edit-beat" key={it.key} role="group" aria-label={`${t.name}, item ${j + 1}`} id={fieldId(p)}>
                <h3>{it.kind === "caption" ? `Caption ${j + 1}` : it.label || `Item ${j + 1}`}</h3>
                {it.kind === "caption" && <TextField label="Words" path={`${p}/text`} value={it.text} problems={P} onChange={(v) => edit((d) => { d[i]!.items[j]!.text = v; })} />}
                {it.kind === "caption" && <TextField label="Language (two letters)" path={`${p}/language`} value={it.language} problems={P} narrow onChange={(v) => edit((d) => { d[i]!.items[j]!.language = v; })} />}
                <TextField label="Starts at (seconds)" path={`${p}/start_frame`} value={it.startSec} problems={P} type="number" min={0} step={1 / FPS} narrow hint={say(it.startSec)} onChange={(v) => edit((d) => { d[i]!.items[j]!.startSec = v; })} />
                <TextField label="Length (seconds)" path={`${p}/${it.kind === "caption" ? "duration_frames" : "src_out_frame"}`} value={it.lenSec} problems={P} type="number" min={1 / FPS} step={1 / FPS} narrow hint={say(it.lenSec)} onChange={(v) => edit((d) => { d[i]!.items[j]!.lenSec = v; })} />
                {it.kind === "audio" && <TextField label="Loudness change (dB, optional)" path={`${p}/gain_db`} value={it.gain} problems={P} type="number" step={0.5} narrow onChange={(v) => edit((d) => { d[i]!.items[j]!.gain = v; })} />}
                <Toolbar label={`${name} actions`}><button type="button" className="danger" onClick={() => edit((d) => { d[i]!.items.splice(j, 1); })}>Remove {name}</button></Toolbar>
              </div>
            );
          })}
          {t.kind !== "caption" && <AddMedia kind={t.kind} trackName={t.name} onAdd={(m) => edit((d) => {
            const end = d[i]!.items.reduce((mx, x) => Math.max(mx, (Number.isFinite(framesOf(x.startSec)) ? framesOf(x.startSec) : 0) + (Number.isFinite(framesOf(x.lenSec)) ? framesOf(x.lenSec) : 0)), 0);
            const have = (t.kind === "video" ? m.video_frames : m.audio_frames) ?? 0;
            d[i]!.items.push({ key: key(), kind: t.kind, label: "", asset_version_id: m.asset_version_id, avail: have, src_in: 0, startSec: sec(end), lenSec: sec(have), gain: "", text: "", language: "en" });
          })} />}
          {t.kind === "caption" && <Toolbar label={`${t.name} actions`}><button type="button" className="quiet" onClick={() => edit((d) => { const end = d[i]!.items.reduce((m, x) => Math.max(m, (Number.isFinite(framesOf(x.startSec)) ? framesOf(x.startSec) : 0) + (Number.isFinite(framesOf(x.lenSec)) ? framesOf(x.lenSec) : 0)), 0); d[i]!.items.push({ key: key(), kind: "caption", label: "", src_in: 0, startSec: sec(end), lenSec: "2", gain: "", text: "", language: "en" }); })}>Add a caption</button></Toolbar>}
        </section>
      ))}
      {confirming && (
        <div className="confirm" role="alertdialog" aria-label="Confirm removals">
          <p><strong>This takes {plural(removed, "item")} off the timeline.</strong> The earlier revision still has {removed === 1 ? "it" : "them"}.</p>
          <Toolbar label="Confirm"><button type="submit" className="act">Remove and save</button><button type="button" className="quiet" onClick={() => setConfirming(false)}>Keep editing</button></Toolbar>
        </div>
      )}
      <Toolbar label="Save">
        <button type="submit" className="act" disabled={busy || !dirty}>Save as a new revision</button>
        <button type="button" className="quiet" onClick={() => { if (!dirty || window.confirm("Discard your unsaved changes?")) onCancel(); }}>Cancel</button>
        <span className="note">{dirty ? "You have unsaved changes." : "No changes yet."}</span>
      </Toolbar>
      </fieldset>
      <p role="status" aria-live="polite">{status}</p>
    </form>
  );
}


type Media = { asset_version_id: string; mime: string; bytes: number; created_at: string; video_frames: number | null; audio_frames: number | null };
const KIND_WORD = { video: "picture", audio: "sound" } as const;

// Offers the company's checked files that have the right kind of stream, and adds the one chosen at the end of this track, at its full length.
function AddMedia({ kind, trackName, onAdd }: { kind: "video" | "audio"; trackName: string; onAdd: (m: Media) => void }) {
  const [open, setOpen] = useState(false), [list, setList] = useState<Media[] | null>(null), [choice, setChoice] = useState(""), [fail, setFail] = useState(""), [problem, setProblem] = useState("");
  async function openIt() {
    setOpen(true); setFail(""); setProblem(""); setChoice(""); setList(null);
    try { setList((await api<{ media: Media[] }>(`/v1/media?kind=${kind}`)).media); }
    catch (e: any) { setFail(e.message?.includes("all projects") ? `Choosing media needs access to all projects. Ask a workspace owner to add it, or have them add the ${KIND_WORD[kind]} for you.` : `The media list could not be loaded. ${e.message}`); setList([]); }
  }
  if (!open) return <Toolbar label={`${trackName} actions`}><button type="button" className="quiet" onClick={openIt}>Add {KIND_WORD[kind]} to {trackName}</button></Toolbar>;
  const id = `media-${kind}`;
  const label = (m: Media) => { const f = (kind === "video" ? m.video_frames : m.audio_frames) ?? 0; return `${timecode(f)} of ${KIND_WORD[kind]}, ${m.mime.split("/")[1]}, added ${when(m.created_at)}, ${short(m.asset_version_id)}`; };
  return (
    <div className="inline-form" role="group" aria-label={`Add ${KIND_WORD[kind]} to ${trackName}`}>
      <div className="field">
        <label htmlFor={id}>Media to add</label>
        <select id={id} value={choice} disabled={list === null || list.length === 0} aria-invalid={problem ? true : undefined} aria-describedby={`${id}-hint${problem ? ` ${id}-err` : ""}`} onChange={(e) => { setChoice(e.target.value); setProblem(""); }}>
          <option value="">{list === null ? "Loading the media" : list.length === 0 ? "No checked media" : "Choose a file"}</option>
          {(list ?? []).map((m) => <option key={m.asset_version_id} value={m.asset_version_id}>{label(m)}</option>)}
        </select>
        <p className="note" id={`${id}-hint`}>Only files that have been checked are listed. It is added at the end of this track at its full length; you can shorten it before saving. Files have no names yet, so each is shown by its length, type, date added and ID.</p>
        {problem && <p className="field-error" id={`${id}-err`} role="alert">{problem}</p>}
      </div>
      {fail && <p className="field-error" role="alert">{fail}</p>}
      <Toolbar label={`Add ${KIND_WORD[kind]}`}>
        <button type="button" className="act" disabled={list === null || list.length === 0} onClick={() => { const m = list?.find((x) => x.asset_version_id === choice); if (!m) { setProblem("Choose a file to add."); return; } onAdd(m); setOpen(false); }}>Add {KIND_WORD[kind]}</button>
        <button type="button" className="quiet" onClick={() => setOpen(false)}>Cancel</button>
      </Toolbar>
    </div>
  );
}
