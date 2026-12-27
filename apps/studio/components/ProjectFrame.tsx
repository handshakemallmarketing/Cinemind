"use client";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { api } from "./api";
import { useLoad } from "./useLoad";
import { SPEND_CHANGED } from "./spend";

const TABS: [string, string][] = [["", "Script"], ["screenplay", "Screenplay"], ["shots", "Shots"], ["timeline", "Timeline"], ["renders", "Renders"]];

// What is switched on and what has been spent, said once at the top of every project screen.
function Strip() {
  const { data, reload } = useLoad(async () => {
    const providers = await api<{ live_providers_enabled: number }>("/v1/gateway/providers");
    const budget = await api<{ committed_micros: number | string }>("/v1/budget").catch(() => null);
    return { live: providers.live_providers_enabled, spent: budget ? Number(budget.committed_micros) : null };
  }, []);
  // A draft spends from the ceiling while this page stays open, so the strip is read again when a draft is saved.
  useEffect(() => { window.addEventListener(SPEND_CHANGED, reload); return () => window.removeEventListener(SPEND_CHANGED, reload); }, [reload]);
  return (
    <div className="strip" role="status" aria-label="What is switched on">
      <span>Simulated only</span>
      <span>{data ? (data.live === 0 ? "No live providers are on" : `${data.live} live providers are on`) : "Checking providers"}</span>
      <span>{data?.spent === 0 ? "Nothing spent" : data?.spent ? `${data.spent} micro-units spent` : ""}</span>
    </div>
  );
}

export function ProjectFrame({ children }: { children: ReactNode }) {
  const { id } = useParams<{ id: string }>();
  const path = usePathname();
  const { data, error } = useLoad(() => api<{ brief: string }>(`/v1/projects/${id}`), [id]);
  return (
    <>
      <Strip />
      <div className="frame">
        <nav className="rail" aria-label="Project">
          <Link className="all" href="/projects">All projects</Link>
          <p className="project">{data?.brief ?? (error ? "Project not available" : "Loading project")}</p>
          <ul>
            {TABS.map(([seg, label]) => {
              const href = `/projects/${id}${seg ? `/${seg}` : ""}`;
              return <li key={label}><Link href={href} aria-current={path === href ? "page" : undefined}>{label}</Link></li>;
            })}
          </ul>
        </nav>
        <main className="content">
          {error ? <div className="error" role="alert"><strong>This project could not be opened.</strong> It may not exist, or you may not have access to it. {error}</div> : children}
        </main>
      </div>
    </>
  );
}
