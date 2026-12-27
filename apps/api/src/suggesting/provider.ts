import { ANGLES, MOVEMENTS, SHOT_SIZES } from "../shot-spec";
import { MAX_SHOTS_PER_SCENE, textLength, type SuggestRequest } from "./request";

export type SuggestScenario = "succeed" | "malformed" | "too_big" | "zero_shots" | "fail_once" | "always_fail" | "lose_result";
// One "never left" error for every writer, so a refusal is recognised the same way whichever runner sees it.
import { NotSent } from "../drafting/provider";
export { NotSent };
export type WriterState = "none" | "done";

// A writer of shot suggestions. Only the stand-in exists: no company is connected and nothing leaves this machine.
export interface ShotWriter {
  id: "simulated_writer" | "live_writer";
  quote(r: SuggestRequest): number | null;
  // Asked twice with one dispatch key it runs once, as a real one would, so a retry never pays twice.
  write(dispatchKey: string, r: SuggestRequest, scenario: SuggestScenario, attempt: number): Promise<unknown>;
  lookup(dispatchKey: string): WriterState;
  // The writer's memory of an answer is dropped once the suggestion is settled, so no scene text stays in the process.
  forget(dispatchKey: string): void;
}

// One shot for each beat, at least one for a scene, framing taken in turn from the allowed lists. Not a real reading of the scene.
const validShots = (r: SuggestRequest) => {
  let i = 0;
  return r.scenes.map((sc) => {
    const texts = sc.beats.length ? sc.beats.map((b) => b.action) : [sc.heading];
    return { scene_id: sc.scene_id, shots: texts.slice(0, MAX_SHOTS_PER_SCENE).map((t) => {
      const n = i++;
      return { frames: 120, shot_size: SHOT_SIZES[n % SHOT_SIZES.length], angle: ANGLES[n % ANGLES.length], movement: MOVEMENTS[n % MOVEMENTS.length], note: (t || sc.heading).slice(0, 250) };
    }) };
  });
};

export class SimulatedShotWriter implements ShotWriter {
  id: "simulated_writer" | "live_writer" = "simulated_writer";
  runs = 0;
  // The writer's own memory of what it has answered. Pass one map to two instances to model a restart.
  // `delayMs` makes the stand-in as slow as a real writer would be. Tests only: it proves a reply does not wait for the writer.
  constructor(private memory: Map<string, unknown> = new Map(), private delayMs = 0) {}
  quote(r: SuggestRequest) { const n = textLength(r.scenes); return n > 0 ? Math.ceil(n / 4) * 10 : null; }
  forget(key: string) { this.memory.delete(key); }
  lookup(key: string): WriterState { return this.memory.has(key) ? "done" : "none"; }
  async write(key: string, r: SuggestRequest, scenario: SuggestScenario, attempt: number): Promise<unknown> {
    if (this.delayMs) await new Promise((res) => setTimeout(res, this.delayMs));
    if (this.memory.has(key)) {
      if (scenario === "lose_result" && attempt === 1) throw new Error("The simulated writer lost its answer");
      return this.memory.get(key);
    }
    this.runs++;
    if (scenario === "always_fail" || (scenario === "fail_once" && attempt === 1)) throw new NotSent("The simulated writer could not be reached");
    let out: unknown;
    if (scenario === "malformed") out = { scenes: "not a list" };
    else if (scenario === "zero_shots") out = { scenes: r.scenes.map((s) => ({ scene_id: s.scene_id, shots: [] })) };
    else if (scenario === "too_big") out = { scenes: r.scenes.map((s) => ({ scene_id: s.scene_id, shots: Array.from({ length: MAX_SHOTS_PER_SCENE + 1 }, () => ({ frames: 120, shot_size: "wide", angle: "eye_level", movement: "static", note: "x" })) })) };
    else out = { scenes: validShots(r) };
    this.memory.set(key, out);
    if (scenario === "lose_result" && attempt === 1) throw new Error("The simulated writer lost its answer");
    return out;
  }
}
