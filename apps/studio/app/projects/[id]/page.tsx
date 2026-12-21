"use client";
import { use, useEffect, useState } from "react";
import { api } from "../../../components/api";
import { Timeline } from "../../../components/Timeline";
import { Impact } from "../../../components/Impact";

type Proj = { brief: string; script: { revision: number; body: string; version_id?: string } | null };
type Ver = { revision: number; hash: string };

export default function Project({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [proj, setProj] = useState<Proj | null>(null);
  const [versions, setVersions] = useState<Ver[]>([]);
  const [text, setText] = useState("");
  const [status, setStatus] = useState("");
  // After a save, only replace the editor text if it is still what was sent; newer typing is kept.
  async function load(sent?: string) {
    const p = await api<Proj>(`/v1/projects/${id}`);
    setProj(p);
    setText((cur) => (sent === undefined || cur === sent ? p.script?.body ?? "" : cur));
    setVersions(await api<Ver[]>(`/v1/projects/${id}/scripts`));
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
      <p><a href="/projects">All projects</a></p>
      <h1>{proj?.brief ?? "Project"}</h1>
      <section aria-label="Screenplay">
        <h2>Screenplay</h2>
        <label>Script text <textarea value={text} onChange={(e) => setText(e.target.value)} rows={10} style={{ width: "100%" }} /></label>
        <button onClick={save}>Save script</button>
        <h3>Versions</h3>
        <ul>{versions.map((v) => <li key={v.revision}>Version {v.revision} <button onClick={() => restore(v.revision)} aria-label={`Restore version ${v.revision}`}>Restore</button></li>)}</ul>
      </section>
      <p role="status" aria-live="polite">{status}</p>
      {proj?.script?.version_id && <Impact versionId={proj.script.version_id} />}
      <Timeline clips={[{ assetVersionId: "demo", inFrame: 0, outFrame: 48, startFrame: 0 }, { assetVersionId: "demo", inFrame: 0, outFrame: 72, startFrame: 48 }]} />
    </>
  );
}
