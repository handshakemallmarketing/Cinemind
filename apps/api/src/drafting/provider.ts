import type { DraftRequest } from "./request";

export type DraftScenario = "succeed" | "malformed" | "too_big" | "zero_scenes" | "fail_once" | "always_fail" | "lose_result";
// Thrown by a writer only when the request certainly never left, so trying again cannot cost anything. Any other failure may have been sent.
export class NotSent extends Error {}
export type WriterState = "none" | "done";

// A text writer. Only the stand-in exists: no company is connected and nothing leaves this machine.
export interface TextProvider {
  id: "simulated_writer" | "live_writer";
  quote(r: DraftRequest): number | null;
  // Asked twice with one dispatch key it runs once, as a real one would, so a retry never pays twice.
  write(dispatchKey: string, r: DraftRequest, scenario: DraftScenario, attempt: number): Promise<unknown>;
  lookup(dispatchKey: string): WriterState;
  // The writer's memory of an answer is dropped once the draft is settled, so no script-derived text stays in the process.
  forget(dispatchKey: string): void;
}

// A script in screenplay form is split at INT. and EXT. headings. One written as a document is split at its markdown headings instead,
// and the marks (#, *) are dropped from the heading. This is only the stand-in writer's way of finding scenes, not a screenplay reader.
const SCREENPLAY_HEADING = /\n(?=(?:INT|EXT)\.)/, MARKDOWN_HEADING = /\n(?=#{1,6}\s)/;
const plainHeading = (line: string) => line.replace(/^#{1,6}\s*/, "").replace(/[*_`]+/g, "").trim();
const validScenes = (script: string) => {
  const byScreenplay = script.split(SCREENPLAY_HEADING).map((s) => s.trim()).filter(Boolean);
  const hasScreenplayHeadings = /(^|\n)(?:INT|EXT)\./.test(script);
  const heads = (hasScreenplayHeadings ? byScreenplay : script.split(MARKDOWN_HEADING).map((s) => s.trim()).filter(Boolean)).slice(0, 5);
  return (heads.length ? heads : [script.trim().slice(0, 80)]).map((h, i) => ({
    heading: plainHeading(h.split("\n")[0] ?? "").slice(0, 100) || `Scene ${i + 1}`,
    summary: "Simulated writer: not a real AI draft.",
    beats: [{ purpose: "Open the scene", action: h.split("\n").slice(1).join(" ").trim().slice(0, 300) || undefined }],
  }));
};

export class SimulatedWriter implements TextProvider {
  id: "simulated_writer" | "live_writer" = "simulated_writer";
  runs = 0;
  // The writer's own memory of what it has answered. Pass one map to two instances to model a restart.
  // `delayMs` makes the stand-in as slow as a real writer would be. Tests only: it proves a reply does not wait for the writer.
  constructor(private memory: Map<string, unknown> = new Map(), private delayMs = 0) {}
  quote(r: DraftRequest) { return typeof r.script_text === "string" && r.script_text.length ? Math.ceil(r.script_text.length / 4) * 10 : null; }
  forget(key: string) { this.memory.delete(key); }
  lookup(key: string): WriterState { return this.memory.has(key) ? "done" : "none"; }
  async write(key: string, r: DraftRequest, scenario: DraftScenario, attempt: number): Promise<unknown> {
    if (this.delayMs) await new Promise((res) => setTimeout(res, this.delayMs));
    if (this.memory.has(key)) {
      if (scenario === "lose_result" && attempt === 1) throw new Error("The simulated writer lost its answer");
      return this.memory.get(key);
    }
    this.runs++;
    if (scenario === "always_fail" || (scenario === "fail_once" && attempt === 1)) throw new NotSent("The simulated writer could not be reached");
    let out: unknown;
    if (scenario === "malformed") out = { scenes: "not a list" };
    else if (scenario === "zero_scenes") out = { scenes: [] };
    else if (scenario === "too_big") out = { scenes: Array.from({ length: 201 }, (_, i) => ({ heading: `Scene ${i + 1}` })) };
    else out = { scenes: validScenes(r.script_text) };
    this.memory.set(key, out);
    if (scenario === "lose_result" && attempt === 1) throw new Error("The simulated writer lost its answer");
    return out;
  }
}
