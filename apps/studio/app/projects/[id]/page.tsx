"use client";
import { use, useEffect, useState } from "react";
import { api } from "../../../components/api";
import { Timeline } from "../../../components/Timeline";

type Proj = { brief: string; script: { revision: number; body: string } | null };
type Ver = { revision: number; hash: string };

export default function Project({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [proj, setProj] = useState<Proj | null>(null);
  const [versions, setVersions] = useState<Ver[]>([]);
  const [text, setText] = useState("");
  const [status, setStatus] = useState("");
  async function load() {
    const p = await api<Proj>(`/v1/projects/${id}`);
    setProj(p); setText(p.script?.body ?? "");
    setVersions(await api<Ver[]>(`/v1/projects/${id}/scripts`));
  }
  useEffect(() => { load().catch((e) => setStatus(e.message)); }, [id]);
  async function save() {
    try {
      await api(`/v1/projects/${id}/scripts`, { method: "POST", body: JSON.stringify({ content: text, base_revision: proj?.script?.revision ?? 0 }) });
      setStatus("Script saved."); await load();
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
      <Timeline clips={[{ assetVersionId: "demo", inFrame: 0, outFrame: 48, startFrame: 0 }, { assetVersionId: "demo", inFrame: 0, outFrame: 72, startFrame: 48 }]} />
    </>
  );
}
