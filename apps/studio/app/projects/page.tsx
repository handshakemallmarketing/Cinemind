"use client";
import { useEffect, useState } from "react";
import { api } from "../../components/api";

type P = { id: string; brief: string; revision: number; status: string };

export default function Projects() {
  const [items, setItems] = useState<P[]>([]);
  const [brief, setBrief] = useState("");
  const [status, setStatus] = useState("");
  const load = () => api<P[]>("/v1/projects").then(setItems).catch((e) => setStatus(e.message));
  useEffect(() => { load(); }, []);
  async function create(e: React.FormEvent) {
    e.preventDefault();
    try { await api("/v1/projects", { method: "POST", body: JSON.stringify({ brief }) }); setBrief(""); setStatus("Project created."); load(); }
    catch (err: any) { setStatus(err.message); }
  }
  return (
    <main className="content">
      <h1>Projects</h1>
      <form onSubmit={create}>
        <label>New production brief <input value={brief} onChange={(e) => setBrief(e.target.value)} style={{ width: 360 }} /></label>{" "}
        <button type="submit">Create project</button>
      </form>
      <p role="status" aria-live="polite">{status}</p>
      <ul>{items.map((p) => <li key={p.id}><a href={`/projects/${p.id}`}>{p.brief}</a> (revision {p.revision})</li>)}</ul>
    </main>
  );
}
