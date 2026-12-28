import { mkdtemp, writeFile, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { sandboxed, verifyMedia } from "../media";
import type { Storage } from "../storage";

// Joins the finished shots of a project, in the order given, into one film. Every shot must have SUCCEEDED, be a video, and still match
// its recorded checksum when it is read back; the film is stored like any other artifact and then decoded again before it is returned.
// This joins files; it does not go through the timeline editor, so it proves delivery, not editing.
export class FilmRefused extends Error { constructor(readonly code: "SHOT_NOT_READY" | "SHOT_NOT_VIDEO" | "SHOT_CHANGED" | "FILM_NOT_PLAYABLE", message: string) { super(message); } }

export async function assembleFilm(pool: Pool, storage: Storage, a: { tenantId: string; projectId: string; requestIds: readonly string[] }):
  Promise<{ key: string; sha256: string; bytes: number; seconds: number; shots: number }> {
  const rows = await withTenant(pool, a.tenantId, async (c) => {
    const out = [];
    for (const id of a.requestIds) {
      const r = (await c.query("SELECT status, output_key, output_sha256, output_mime, output_seconds FROM inference_requests WHERE id=$1 AND project_id=$2", [id, a.projectId])).rows[0];
      if (!r || r.status !== "succeeded") throw new FilmRefused("SHOT_NOT_READY", "A shot is not finished, so the film cannot be put together.");
      if (r.output_mime !== "video/mp4") throw new FilmRefused("SHOT_NOT_VIDEO", "Only finished video shots can go into the film.");
      out.push(r);
    }
    return out;
  });
  const dir = await mkdtemp(join(tmpdir(), "cm-film-"));
  const list: string[] = [];
  for (const [i, r] of rows.entries()) {
    const p = join(dir, `s${i}.mp4`);
    await storage.withLocalFile(r.output_key, async (src) => {
      const { createHash } = await import("node:crypto"); const { readFile } = await import("node:fs/promises");
      if (createHash("sha256").update(await readFile(src)).digest("hex") !== r.output_sha256) throw new FilmRefused("SHOT_CHANGED", "A stored shot no longer matches its checksum.");
      await copyFile(src, p);
    });
    list.push(`file '${p}'`);
  }
  await writeFile(join(dir, "list.txt"), list.join("\n") + "\n");
  const out = join(dir, "film.mp4");
  await sandboxed("ffmpeg", ["-nostdin", "-v", "error", "-f", "concat", "-safe", "0", "-i", join(dir, "list.txt"), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", "-metadata", "comment=SYNTHETIC SIMULATION. Test patterns, not model output.", out],
    { cwd: dir, timeoutMs: 120_000, fsizeBytes: 50_000_000, cpuSeconds: 120 });
  const stored = await storage.importFile(a.tenantId, out);
  const verdict = await storage.withLocalFile(stored.key, (p) => verifyMedia(p, "video/mp4"));
  if (!verdict.ok) throw new FilmRefused("FILM_NOT_PLAYABLE", "The finished film could not be decoded.");
  return { key: stored.key, sha256: stored.sha256, bytes: stored.bytes, seconds: rows.reduce((s, r) => s + Number(r.output_seconds), 0), shots: rows.length };
}
