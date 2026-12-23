"use client";
import { useState } from "react";
import { api } from "./api";
import { TextField, Toolbar, type Problem } from "./form";
import { FPS, plural, timecode } from "./format";

// People think in seconds; the film is made of whole frames. This turns one into the other and says what it came to.
const framesOf = (seconds: string) => { const n = Number(seconds); return seconds.trim() !== "" && Number.isFinite(n) && n > 0 ? Math.round(n * FPS) : 0; };
const said = (frames: number) => (frames > 0 ? `That is ${plural(frames, "frame")}, ${timecode(frames)}.` : "");
const MAX_SECONDS = 600;

function Length({ id, value, onChange, problems }: { id: string; value: string; onChange: (v: string) => void; problems: Problem[] }) {
  const f = framesOf(value);
  return <TextField label="Length in seconds" path={id} value={value} onChange={onChange} problems={problems} type="number" min={0.5} step={0.5} hint={said(f)} narrow />;
}
const check = (seconds: string, path: string): Problem[] => {
  const f = framesOf(seconds);
  if (f <= 0) return [{ path, message: "Enter a length above zero." }];
  if (Number(seconds) > MAX_SECONDS) return [{ path, message: `A single shot can be at most ${MAX_SECONDS} seconds.` }];
  return [];
};

export function AddShot({ sceneId, heading, onDone }: { sceneId: string; heading: string; onDone: (note: string) => void }) {
  const [open, setOpen] = useState(false), [seconds, setSeconds] = useState("5"), [problems, setProblems] = useState<Problem[]>([]), [busy, setBusy] = useState(false), [fail, setFail] = useState("");
  if (!open) return <button className="quiet" onClick={() => setOpen(true)}>Add a shot to {heading}</button>;
  async function add() {
    const p = check(seconds, `/add-${sceneId}`); setProblems(p); if (p.length) return;
    setBusy(true); setFail("");
    try { await api(`/v1/scenes/${sceneId}/shots`, { method: "POST", body: JSON.stringify({ duration_frames: framesOf(seconds) }) }); setOpen(false); onDone(`Added a ${seconds} second shot to ${heading}.`); }
    catch (e: any) { setFail(`${e.message}${e.detail ? ` ${e.detail}` : ""}`); } finally { setBusy(false); }
  }
  return (
    <form noValidate className="inline-form" onSubmit={(e) => { e.preventDefault(); add(); }} aria-label={`Add a shot to ${heading}`}>
      <Length id={`/add-${sceneId}`} value={seconds} onChange={setSeconds} problems={problems} />
      {fail && <p className="field-error" role="alert">{fail}</p>}
      <Toolbar label="Add shot"><button className="act" type="submit" disabled={busy}>Add shot</button><button type="button" className="quiet" onClick={() => setOpen(false)}>Cancel</button></Toolbar>
    </form>
  );
}

export function EditShot({ shotId, label, versionNo, frames, onDone }: { shotId: string; label: string; versionNo: number; frames: number | null; onDone: (note: string) => void }) {
  const [open, setOpen] = useState(false), [seconds, setSeconds] = useState(frames ? String(frames / FPS) : "5"), [notes, setNotes] = useState(""), [loaded, setLoaded] = useState(false);
  // The version this draft was started from. The board can refresh underneath the form, but the draft is still of this one.
  const [base, setBase] = useState(versionNo);
  const [problems, setProblems] = useState<Problem[]>([]), [busy, setBusy] = useState(false), [fail, setFail] = useState("");
  async function openIt() {
    setOpen(true); setFail(""); setBase(versionNo);
    try { const v = await api<{ version_no: number; duration_frames: number; instructions: string }[]>(`/v1/shots/${shotId}/versions`); const last = v[v.length - 1];
      // Length, words and base all come from the one version the server just gave, never a mix with what the board showed earlier.
      setNotes(last?.instructions ?? ""); if (last) { setBase(last.version_no); setSeconds(String(last.duration_frames / FPS)); } setLoaded(true); }
    catch (e: any) { setFail(`The shot's instructions could not be loaded. ${e.message}`); }
  }
  if (!open) return <button className="quiet" onClick={openIt} aria-label={`Edit ${label}`}>Edit</button>;
  async function save() {
    const p = check(seconds, `/edit-${shotId}`); setProblems(p); if (p.length) return;
    setBusy(true); setFail("");
    try { await api(`/v1/shots/${shotId}/versions`, { method: "POST", body: JSON.stringify({ duration_frames: framesOf(seconds), instructions: notes, base_version: base }) }); setOpen(false); onDone(`Saved ${label} as a new version. Approvals given to the earlier version will need to be given again.`); }
    catch (e: any) { setFail(e.code === "REVISION_CONFLICT" ? "Someone changed this shot while you were editing. Close this, reload the shots and try again." : `${e.message}${e.detail ? ` ${e.detail}` : ""}`); } finally { setBusy(false); }
  }
  return (
    <form noValidate className="inline-form" onSubmit={(e) => { e.preventDefault(); save(); }} aria-label={`Edit ${label}`}>
      {/* Locked until the version has loaded: the length and words are filled from it, and anything typed before then would be overwritten. */}
      <fieldset className="bare" disabled={busy || !loaded}>
      <Length id={`/edit-${shotId}`} value={seconds} onChange={setSeconds} problems={problems} />
      <TextField label="Instructions" path={`/notes-${shotId}`} value={notes} onChange={setNotes} problems={[]} multiline disabled={!loaded} hint="Saving makes a new version of this shot; the earlier one is kept." />
      {fail && <p className="field-error" role="alert">{fail}</p>}
      <Toolbar label="Edit shot"><button className="act" type="submit" disabled={busy || !loaded}>Save shot</button><button type="button" className="quiet" onClick={() => setOpen(false)}>Cancel</button></Toolbar>
      </fieldset>
    </form>
  );
}

// Moves a shot to the end of another scene. Only a shot nothing has been built on can move; the server says so in words if not.
export function MoveShot({ shotId, label, sceneId, scenes, onDone }: { shotId: string; label: string; sceneId: string; scenes: { key: string; heading: string }[]; onDone: (note: string) => void }) {
  const others = scenes.filter((s) => s.key && s.key !== sceneId);
  const [open, setOpen] = useState(false), [to, setTo] = useState(""), [busy, setBusy] = useState(false), [fail, setFail] = useState(""), [problems, setProblems] = useState<Problem[]>([]);
  if (others.length === 0) return null;
  if (!open) return <button className="quiet" onClick={() => { setOpen(true); setTo(""); setFail(""); setProblems([]); }} aria-label={`Move ${label} to another scene`}>Move</button>;
  const id = `move-${shotId}`;
  async function move() {
    if (!to) { setProblems([{ path: `/${id}`, message: "Choose the scene to move it to." }]); return; }
    setProblems([]); setBusy(true); setFail("");
    try { await api(`/v1/shots/${shotId}/move`, { method: "POST", body: JSON.stringify({ to_scene_id: to }) }); setOpen(false); onDone(`Moved ${label} to the end of ${others.find((s) => s.key === to)?.heading ?? "the other scene"}.`); }
    catch (e: any) { setFail(e.code === "SHOT_HAS_WORK" ? `This shot cannot move, because work has been built on it. ${e.detail}` : e.code === "ALREADY_THERE" || e.code === "REVISION_CONFLICT" ? "This shot has just been moved by someone else. Reload the shots and try again." : `${e.message}${e.detail ? ` ${e.detail}` : ""}`); }
    finally { setBusy(false); }
  }
  return (
    <form noValidate className="inline-form" onSubmit={(e) => { e.preventDefault(); move(); }} aria-label={`Move ${label}`}>
      <fieldset className="bare" disabled={busy}>
        <div className="field">
          <label htmlFor={id}>Move to scene</label>
          <select id={id} value={to} onChange={(e) => setTo(e.target.value)} aria-invalid={problems.length > 0 || undefined} aria-describedby={`${id}-hint${problems.length ? ` ${id}-err` : ""}`}>
            <option value="">Choose a scene</option>
            {others.map((s) => <option key={s.key} value={s.key}>{s.heading}</option>)}
          </select>
          <p className="note" id={`${id}-hint`}>It goes to the end of that scene. A shot that has a specification, a take or a production context cannot move.</p>
          {problems.length > 0 && <p className="field-error" id={`${id}-err`} role="alert">{problems[0]!.message}</p>}
        </div>
        {fail && <p className="field-error" role="alert">{fail}</p>}
        <Toolbar label="Move shot"><button className="act" type="submit" disabled={busy}>Move shot</button><button type="button" className="quiet" onClick={() => setOpen(false)}>Cancel</button></Toolbar>
      </fieldset>
    </form>
  );
}
