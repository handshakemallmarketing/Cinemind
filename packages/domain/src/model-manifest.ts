import { createHash } from "node:crypto";
// The manifest of every file a model checkpoint needs, and its hash. This repeats manifest_hash() in migration 0038 exactly; a test
// builds the same manifest in the database and here and requires the two hashes to match. Paths are plain ASCII so that sorting by
// code unit here is the same as the database's "C" ordering.
export type ManifestFile = Readonly<{ kind: "weights" | "config" | "tokenizer" | "text_encoder" | "adapter" | "code" | "other"; path: string; sha256: string; bytes: number; sourceRepo: string; sourceRevision: string }>;
export type Manifest = Readonly<{ sourceRepo: string; revision: string; runtime: Readonly<{ engine: string; engine_version: string; precision: string }>; files: readonly ManifestFile[] }>;

export class ManifestInvalid extends Error {}
const HEX64 = /^[a-f0-9]{64}$/, HEX40 = /^[a-f0-9]{40}$/, PATH = /^[A-Za-z0-9._/-]+$/;
export function validateManifest(m: Manifest): void {
  const bad = (why: string): never => { throw new ManifestInvalid(why); };
  if (!m.sourceRepo || !HEX40.test(m.revision)) bad("The repository and a 40-character pinned revision are required.");
  if (!m.runtime.engine || !m.runtime.engine_version || !m.runtime.precision) bad("The runtime must name the engine, its version and the precision.");
  if (!m.files.some((f) => f.kind === "weights") || !m.files.some((f) => f.kind === "config")) bad("A manifest needs at least one weights file and one configuration file.");
  const seen = new Set<string>();
  for (const f of m.files) {
    if (!HEX64.test(f.sha256) || !HEX40.test(f.sourceRevision) || !(f.bytes > 0) || !f.sourceRepo) bad(`File ${f.path} needs a checksum, a size, its source repository and a pinned source revision.`);
    if (!PATH.test(f.path) || f.path.startsWith("/") || f.path.includes("..")) bad(`File path ${f.path} is not allowed.`);
    const key = `${f.kind}\u0000${f.path}`; if (seen.has(key)) bad(`File ${f.path} is listed twice.`); seen.add(key);
  }
}
export function manifestHash(m: Manifest): string {
  validateManifest(m);
  const files = [...m.files].sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => ["file", f.kind, f.path, f.sha256, String(f.bytes), f.sourceRepo, f.sourceRevision].join("|"));
  const text = ["cm.manifest.v1", `repo=${m.sourceRepo}`, `revision=${m.revision}`, `engine=${m.runtime.engine}`, `engine_version=${m.runtime.engine_version}`,
    `precision=${m.runtime.precision}`, files.join("\n")].join("\n") + "\n";
  return createHash("sha256").update(text, "utf8").digest("hex");
}
