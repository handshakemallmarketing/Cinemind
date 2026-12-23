"use client";
import { use, useEffect, useState } from "react";
import { api } from "../../../components/api";
import { Impact } from "../../../components/Impact";

type Proj = { brief: string; script: { revision: number; body: string; version_id?: string } | null };
type Ver = { revision: number; hash: string };

export default function Project({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [proj, setProj] = useState<Proj | null>(null);
  const [versions, setVersions] = useState<Ver[]>([]);
  const [text, setText] = useState("");
  const [status, setStatus] = useState("");
  const [loaded, setLoaded] = useState(false);
  // After a save, only replace the editor text if it is still what was sent; newer typing is kept.
  async function load(sent?: string) {
    const p = await api<Proj>(`/v1/projects/${id}`);
    setProj(p);
    setText((cur) => (sent === undefined || cur === sent ? p.script?.body ?? "" : cur));
    setVersions(await api<Ver[]>(`/v1/projects/${id}/scripts`));
    setLoaded(true);
  }
  useEffect(() => { load().catch((e) => setStatus(e.message)); }, [id]);
  async function save() {
    const sent = text;
    try {
      await api(`/v1/projects/${id}/scripts`, { method: "POST", body: JSON.stringify({ content: sent, base_revision: proj?.script?.revision ?? 0 }) });
      setStatus("Script saved."); await load(sent);
    } catch (e: any) { setStatus(e.code === "REVISION_CONFLICT" ? "Someone else changed this script. Reload to see their version." : e.message); }
  }
  async function restore(v: number) {
    try { await api(`/v1/projects/${id}/restore`, { method: "POST", body: JSON.stringify({ version: v }) }); setStatus(`Restored version ${v} as a new version.`); await load(); }
    catch (e: any) { setStatus(e.message); }
  }
  return (
    <>
      <h1>Script</h1>
      <p className="lede">The written script this project starts from. Saving never overwrites: each save is a new version you can restore.</p>
      <section aria-label="Script">
        <label>Script text <textarea value={text} disabled={!loaded} onChange={(e) => setText(e.target.value)} rows={10} style={{ width: "100%" }} /></label>
        <button className="act" onClick={save} disabled={!loaded}>Save script</button>
        <h2>Versions</h2>
        <ul>{versions.map((v) => <li key={v.revision}>Version {v.revision} <button className="quiet" onClick={() => restore(v.revision)} aria-label={`Restore version ${v.revision}`}>Restore</button></li>)}</ul>
      </section>
      <p role="status" aria-live="polite">{status}</p>
      {proj?.script?.version_id && <Impact versionId={proj.script.version_id} />}
    </>
  );
}
