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
