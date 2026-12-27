"use client";
import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { ProblemSummary, TextField, Toolbar, fieldId, type Problem } from "./form";
import { plural, short } from "./format";
import type { Screenplay } from "./types";

// Editing keeps each element's own identity (its id) so history and approvals stay attached to the right line,
// and lets a line be spoken by one of the film's saved characters or by a name that is not saved.
type ELine = { key: string; id?: string; speaker: string; character_id?: string; text: string; parenthetical: string };
type EBeat = { key: string; id?: string; purpose: string; action: string; dialogue: ELine[] };
type EScene = { key: string; id?: string; heading: string; summary: string; beats: EBeat[] };

let counter = 0;
const key = () => `k${++counter}`;
const blankLine = (): ELine => ({ key: key(), speaker: "", text: "", parenthetical: "" });
const blankBeat = (): EBeat => ({ key: key(), purpose: "", action: "", dialogue: [] });
const blankScene = (): EScene => ({ key: key(), heading: "", summary: "", beats: [blankBeat()] });

type Loose = Record<string, any>;
const fromSaved = (sp: Screenplay): EScene[] => sp.scenes.map((sc: Loose) => ({
  key: key(), id: sc.id, heading: sc.heading ?? "", summary: sc.summary ?? "",
  beats: (sc.beats ?? []).map((b: Loose) => ({ key: key(), id: b.id, purpose: b.purpose ?? "", action: b.action ?? "",
    dialogue: (b.dialogue ?? []).map((d: Loose) => ({ key: key(), id: d.id, speaker: d.speaker ?? "", character_id: d.character_id, text: d.text ?? "", parenthetical: d.parenthetical ?? "" })) })),
}));

const opt = (k: string, v: string) => (v.trim() ? { [k]: v } : {});
const toDoc = (scenes: EScene[], base: number) => ({
  base_revision: base,
  scenes: scenes.map((sc) => ({ ...(sc.id ? { id: sc.id } : {}), heading: sc.heading, ...opt("summary", sc.summary),
    beats: sc.beats.map((b) => ({ ...(b.id ? { id: b.id } : {}), purpose: b.purpose, ...opt("action", b.action),
      dialogue: b.dialogue.map((d) => ({ ...(d.id ? { id: d.id } : {}), ...(d.character_id ? { character_id: d.character_id } : {}), ...opt("speaker", d.speaker), text: d.text, ...opt("parenthetical", d.parenthetical) })) })) })),
});

function move<T>(list: T[], i: number, by: number) { const j = i + by; if (j < 0 || j >= list.length) return; [list[i], list[j]] = [list[j]!, list[i]!]; }

// What the saved path means to a person: "Scene 2, beat 1, line 3".
function describe(path: string): string {
  const m = [...path.matchAll(/\/(scenes|beats|dialogue)\/(\d+)/g)].map((x) => `${x[1] === "scenes" ? "Scene" : x[1] === "beats" ? "beat" : "line"} ${Number(x[2]) + 1}`);
  const field = path.split("/").pop() ?? "";
  return [m.join(", ") || "Screenplay", /^[a-z_]+$/.test(field) && !["scenes", "beats", "dialogue"].includes(field) ? field.replace(/_/g, " ") : ""].filter(Boolean).join(", ");
}

type Cast = { id: string; role_name: string; actor_name: string; identity_type: string };
const KIND_WORD: Record<string, string> = { synthetic: "synthetic", licensed: "licensed", real: "real person" };

export function ScreenplayEditor({ projectId, initial, onSaved, onCancel }: { projectId: string; initial: Screenplay; onSaved: (note: string) => void; onCancel: () => void }) {
  const start = useMemo(() => fromSaved(initial), [initial]);
  const [scenes, setScenes] = useState<EScene[]>(start);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [status, setStatus] = useState(""), [busy, setBusy] = useState(false), [conflict, setConflict] = useState(false), [confirming, setConfirming] = useState(false);
  // The film's saved characters, for choosing who speaks a line. Until they arrive, a line's speaker cannot be changed.
  const [cast, setCast] = useState<Cast[] | null>(null), [castFail, setCastFail] = useState("");
  useEffect(() => { let live = true; api<{ characters: Cast[] }>(`/v1/projects/${projectId}/characters`).then((r) => { if (live) setCast(r.characters); }).catch((e) => { if (live) { setCastFail(`The film's saved characters could not be loaded, so speakers cannot be changed here. ${e.message}`); setCast([]); } }); return () => { live = false; }; }, [projectId]);
  const snapshot = (s: EScene[]) => JSON.stringify(toDoc(s, 0));
  const startSnap = useMemo(() => snapshot(start), [start]);
  const dirty = snapshot(scenes) !== startSnap;
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const edit = (fn: (d: EScene[]) => void) => { setScenes((s) => { const c = structuredClone(s); fn(c); return c; }); setConfirming(false); };
  const removed = useMemo(() => {
    const now = new Set(scenes.flatMap((s) => [s.id, ...s.beats.flatMap((b) => [b.id, ...b.dialogue.map((d) => d.id)])]).filter(Boolean));
    const was = initial.scenes.flatMap((s: Loose) => [{ k: "scene", id: s.id }, ...(s.beats ?? []).flatMap((b: Loose) => [{ k: "beat", id: b.id }, ...(b.dialogue ?? []).map((d: Loose) => ({ k: "line", id: d.id }))])]);
    const gone = was.filter((x) => !now.has(x.id));
    return { scenes: gone.filter((g) => g.k === "scene").length, beats: gone.filter((g) => g.k === "beat").length, lines: gone.filter((g) => g.k === "line").length };
  }, [scenes, initial]);
  const anyRemoved = removed.scenes + removed.beats + removed.lines > 0;

  async function save() {
    setBusy(true); setStatus("Saving"); setProblems([]); setConflict(false); setConfirming(false);
    try {
      await api(`/v1/projects/${projectId}/screenplay/revisions`, { method: "POST", body: JSON.stringify(toDoc(scenes, initial.revision)) }).then((r: any) => {
        const n = r?.impact?.shots?.length ?? 0;
        onSaved(n > 0 ? `Saved. ${plural(n, "shot")} already specified from lines you changed will need their specifications checked again.` : "Saved as a new revision. No specified shot was affected.");
      });
    } catch (e: any) {
      if (e.code === "REVISION_CONFLICT") { setConflict(true); setStatus(""); }
      else if (e.problems?.length) { setProblems(e.problems); setStatus(""); }
      else setStatus(`${e.message}${e.detail ? ` ${e.detail}` : ""}`);
    } finally { setBusy(false); }
  }

  const P = problems;
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); if (anyRemoved && !confirming) setConfirming(true); else save(); }} aria-label="Edit screenplay">
      {/* While a save is in flight nothing can be changed: the editor closes when it finishes, and a change made after the request was built would be lost. */}
      <fieldset className="bare" disabled={busy}>
      <p className="lede">Saving makes a new revision. Earlier revisions are kept, and each scene, beat and line keeps its history. Approvals tied to words you change will need to be given again.</p>
      <ProblemSummary problems={P} describe={describe} />
      {castFail && <p className="field-error" role="alert">{castFail}</p>}
      {conflict && <div className="error" role="alert"><strong>Someone saved a newer revision while you were editing.</strong> Your changes are still here and nothing was lost. Copy what you need, then load the latest version to continue from it. <button type="button" className="quiet" onClick={onCancel}>Load the latest version and discard my changes</button></div>}
      {scenes.map((sc, i) => (
        <section className="edit-scene" key={sc.key} aria-label={`Scene ${i + 1}`} id={fieldId(`/scenes/${i}`)}>
          <h2>Scene {i + 1}</h2>
          <TextField label="Scene heading" path={`/scenes/${i}/heading`} value={sc.heading} problems={P} onChange={(v) => edit((d) => { d[i]!.heading = v; })} />
          <TextField label="Summary (optional)" path={`/scenes/${i}/summary`} value={sc.summary} problems={P} multiline onChange={(v) => edit((d) => { d[i]!.summary = v; })} />
          {sc.beats.map((b, j) => (
            <div className="edit-beat" key={b.key} role="group" aria-label={`Scene ${i + 1}, beat ${j + 1}`} id={fieldId(`/scenes/${i}/beats/${j}`)}>
              <h3>Beat {j + 1}</h3>
              <TextField label="What happens" path={`/scenes/${i}/beats/${j}/purpose`} value={b.purpose} problems={P} onChange={(v) => edit((d) => { d[i]!.beats[j]!.purpose = v; })} />
              <TextField label="Action (optional)" path={`/scenes/${i}/beats/${j}/action`} value={b.action} problems={P} multiline onChange={(v) => edit((d) => { d[i]!.beats[j]!.action = v; })} />
              {b.dialogue.map((l, k) => (
                <div className="edit-line" key={l.key} role="group" aria-label={`Scene ${i + 1}, beat ${j + 1}, line ${k + 1}`} id={fieldId(`/scenes/${i}/beats/${j}/dialogue/${k}`)}>
                  <h4>Line {k + 1}</h4>
                  {P.filter((x) => x.path === `/scenes/${i}/beats/${j}/dialogue/${k}`).map((x, n) => <p className="field-error" key={n}>{x.message}</p>)}
                  {(cast === null || cast.length > 0 || l.character_id) && (
                    <div className="field">
                      <label htmlFor={`who-${l.key}`}>Spoken by</label>
                      <select id={`who-${l.key}`} value={l.character_id ?? ""} disabled={cast === null} onChange={(e) => edit((d) => { const t = d[i]!.beats[j]!.dialogue[k]!; if (e.target.value) { t.character_id = e.target.value; t.speaker = ""; } else delete t.character_id; })}>
                        <option value="">Someone who is not a saved character</option>
                        {(cast ?? []).map((c) => <option key={c.id} value={c.id}>{c.role_name} (played by {c.actor_name}, {KIND_WORD[c.identity_type] ?? c.identity_type})</option>)}
                        {l.character_id && !(cast ?? []).some((c) => c.id === l.character_id) && <option value={l.character_id}>{cast === null ? "A saved character" : "A saved character that is not in this film's cast"} ({short(l.character_id)})</option>}
                      </select>
                    </div>
                  )}
                  {!l.character_id && <TextField label="Speaker" path={`/scenes/${i}/beats/${j}/dialogue/${k}/speaker`} value={l.speaker} problems={P} onChange={(v) => edit((d) => { d[i]!.beats[j]!.dialogue[k]!.speaker = v; })} />}
                  <TextField label="Words" path={`/scenes/${i}/beats/${j}/dialogue/${k}/text`} value={l.text} problems={P} multiline onChange={(v) => edit((d) => { d[i]!.beats[j]!.dialogue[k]!.text = v; })} />
                  <TextField label="Direction (optional)" path={`/scenes/${i}/beats/${j}/dialogue/${k}/parenthetical`} value={l.parenthetical} problems={P} onChange={(v) => edit((d) => { d[i]!.beats[j]!.dialogue[k]!.parenthetical = v; })} />
                  <Toolbar label={`Line ${k + 1} actions`}>
                    <button type="button" className="quiet" disabled={k === 0} onClick={() => edit((d) => move(d[i]!.beats[j]!.dialogue, k, -1))}>Move line {k + 1} up</button>
                    <button type="button" className="quiet" disabled={k === b.dialogue.length - 1} onClick={() => edit((d) => move(d[i]!.beats[j]!.dialogue, k, 1))}>Move line {k + 1} down</button>
                    <button type="button" className="danger" onClick={() => edit((d) => { d[i]!.beats[j]!.dialogue.splice(k, 1); })}>Remove line {k + 1}</button>
                  </Toolbar>
                </div>
              ))}
              <Toolbar label={`Beat ${j + 1} actions`}>
                <button type="button" className="quiet" onClick={() => edit((d) => { d[i]!.beats[j]!.dialogue.push(blankLine()); })}>Add a line to beat {j + 1}</button>
                <button type="button" className="quiet" disabled={j === 0} onClick={() => edit((d) => move(d[i]!.beats, j, -1))}>Move beat {j + 1} up</button>
                <button type="button" className="quiet" disabled={j === sc.beats.length - 1} onClick={() => edit((d) => move(d[i]!.beats, j, 1))}>Move beat {j + 1} down</button>
                <button type="button" className="danger" onClick={() => edit((d) => { d[i]!.beats.splice(j, 1); })}>Remove beat {j + 1}</button>
              </Toolbar>
            </div>
          ))}
          <Toolbar label={`Scene ${i + 1} actions`}>
            <button type="button" className="quiet" onClick={() => edit((d) => { d[i]!.beats.push(blankBeat()); })}>Add a beat to scene {i + 1}</button>
            <button type="button" className="quiet" disabled={i === 0} onClick={() => edit((d) => move(d, i, -1))}>Move scene {i + 1} up</button>
            <button type="button" className="quiet" disabled={i === scenes.length - 1} onClick={() => edit((d) => move(d, i, 1))}>Move scene {i + 1} down</button>
            <button type="button" className="danger" onClick={() => edit((d) => { d.splice(i, 1); })}>Remove scene {i + 1}</button>
          </Toolbar>
        </section>
      ))}
      <Toolbar label="Screenplay actions"><button type="button" className="quiet" onClick={() => edit((d) => { d.push(blankScene()); })}>Add a scene</button></Toolbar>

      {confirming && (
        <div className="confirm" role="alertdialog" aria-label="Confirm removals">
          <p><strong>This removes {[removed.scenes && plural(removed.scenes, "scene"), removed.beats && plural(removed.beats, "beat"), removed.lines && plural(removed.lines, "line")].filter(Boolean).join(", ")} from the screenplay.</strong> Earlier revisions still contain them, but shots and approvals tied to them will need attention.</p>
          <Toolbar label="Confirm"><button type="submit" className="act">Remove them and save</button><button type="button" className="quiet" onClick={() => setConfirming(false)}>Keep editing</button></Toolbar>
        </div>
      )}
      <Toolbar label="Save">
        <button type="submit" className="act" disabled={busy || !dirty}>Save screenplay</button>
        <button type="button" className="quiet" onClick={() => { if (!dirty || window.confirm("Discard your unsaved changes?")) onCancel(); }}>Cancel</button>
        {dirty ? <span className="note">You have unsaved changes.</span> : <span className="note">No changes yet.</span>}
      </Toolbar>
      </fieldset>
      <p role="status" aria-live="polite">{status}</p>
    </form>
  );
}
