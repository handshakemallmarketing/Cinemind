import { describe, it, expect } from "vitest";
import { buildSuggestRequest, checkSuggestOutput, suggestRequestHash, SUGGEST_SENT_FIELDS, MAX_SUGGEST_CHARS, type SceneText } from "../src/suggesting/request";
import { SimulatedShotWriter, type SuggestScenario } from "../src/suggesting/provider";

const S1 = "11111111-1111-4111-8111-111111111111", S2 = "22222222-2222-4222-8222-222222222222";
const SCENES: SceneText[] = [
  { scene_id: S1, heading: "INT. KITCHEN - DAY", beats: [{ action: "Ama stirs a pot." }, { action: "Kofi waits at the door." }] },
  { scene_id: S2, heading: "EXT. YARD - NIGHT", beats: [] },
];
const shot = (o: object = {}) => ({ frames: 120, shot_size: "close_up", angle: "eye_level", movement: "static", note: "Ama stirs a pot.", ...o });
const answer = (a: object[], b: object[] = [shot()]) => ({ scenes: [{ scene_id: S1, shots: a }, { scene_id: S2, shots: b }] });
const ASKED = [S1, S2];

describe("the fixed request", () => {
  it("contains the scenes, the instruction and the shot shape, and nothing else", () => {
    const r = buildSuggestRequest(SCENES);
    expect(Object.keys(r).sort()).toEqual(["instruction", "instruction_version", "scenes", "shot_shape"]);
    expect(SUGGEST_SENT_FIELDS).toEqual(["scenes", "instruction", "shot_shape"]);
    expect(r.scenes).toEqual(SCENES);
  });
  it("hashes the same for the same scenes and differently for changed ones", () => {
    expect(suggestRequestHash(buildSuggestRequest(SCENES))).toBe(suggestRequestHash(buildSuggestRequest(SCENES)));
    const changed = [{ ...SCENES[0]!, heading: "INT. KITCHEN - NIGHT" }, SCENES[1]!];
    expect(suggestRequestHash(buildSuggestRequest(SCENES))).not.toBe(suggestRequestHash(buildSuggestRequest(changed)));
  });
  it("refuses no scenes, or too much text, with a plain sentence", () => {
    expect(() => buildSuggestRequest([])).toThrow(/no scenes/);
    expect(() => buildSuggestRequest([{ scene_id: S1, heading: "x".repeat(MAX_SUGGEST_CHARS + 1), beats: [] }])).toThrow(/longer than/);
  });
});

describe("checking a writer's answer", () => {
  const ok = (raw: unknown) => checkSuggestOutput(raw, ASKED).ok;
  it("accepts a valid answer and writes the framing into one note per shot", () => {
    const c = checkSuggestOutput(answer([shot(), shot({ frames: 48, shot_size: "wide", movement: "pan", note: "Kofi waits." })]), ASKED);
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.shots.map((x) => [x.scene_id, x.frames, x.note])).toEqual([
      [S1, 120, "Close up, eye level, static. Ama stirs a pot."], [S1, 48, "Wide, eye level, pan. Kofi waits."], [S2, 120, "Close up, eye level, static. Ama stirs a pot."]]);
  });
  it("refuses anything that is not a usable list, whole", () => {
    expect(ok(null)).toBe(false);
    expect(ok([])).toBe(false);
    expect(ok({ scenes: "x" })).toBe(false);
    expect(ok({ scenes: [{ scene_id: S1, shots: [shot()] }] })).toBe(false); // a scene asked about is missing
    expect(ok({ scenes: [{ scene_id: S1, shots: [shot()] }, { scene_id: S2, shots: [shot()] }, { scene_id: "33333333-3333-4333-8333-333333333333", shots: [shot()] }] })).toBe(false); // one that was not asked about
    expect(ok({ scenes: [{ scene_id: S1, shots: [shot()] }, { scene_id: S1, shots: [shot()] }] })).toBe(false);
    expect(ok({ scenes: [{ scene_id: S1, shots: [shot()] }, { scene_id: "33333333-3333-4333-8333-333333333333", shots: [shot()] }] })).toBe(false); // the right number of scenes, but one is not the one asked about
  });
  it("holds each shot to its limits", () => {
    expect(ok(answer([]))).toBe(false);
    expect(ok(answer(Array.from({ length: 13 }, () => shot())))).toBe(false);
    expect(ok(answer(Array.from({ length: 12 }, () => shot())))).toBe(true);
    for (const frames of [0, 23, 721, 1.5, "120", 100000]) expect(ok(answer([shot({ frames })])), String(frames)).toBe(false);
    for (const frames of [24, 720]) expect(ok(answer([shot({ frames })])), String(frames)).toBe(true);
    expect(ok(answer([shot({ shot_size: "huge" })]))).toBe(false);
    expect(ok(answer([shot({ angle: "sideways" })]))).toBe(false);
    expect(ok(answer([shot({ movement: "teleport" })]))).toBe(false);
    expect(ok(answer([shot({ note: "x".repeat(301) })]))).toBe(false);
    expect(ok(answer([shot({ note: "" })]))).toBe(false);
  });
  it("refuses more than 300 shots in all", () => {
    const many = Array.from({ length: 31 }, (_, i) => ({ scene_id: `${i.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`, shots: Array.from({ length: 10 }, () => shot()) }));
    expect(checkSuggestOutput({ scenes: many }, many.map((m) => m.scene_id)).ok).toBe(false);
  });
});

describe("the simulated writer", () => {
  const ask = (w: SimulatedShotWriter, sc: SuggestScenario, key = "k1", attempt = 1) => w.write(key, buildSuggestRequest(SCENES), sc, attempt);
  it("answers one shot per beat, at least one per scene, that passes the check", async () => {
    const out = await ask(new SimulatedShotWriter(), "succeed");
    const c = checkSuggestOutput(out, ASKED);
    expect(c.ok).toBe(true);
    if (c.ok) expect(c.shots.map((x) => x.scene_id)).toEqual([S1, S1, S2]);
  });
  it("runs once for one dispatch key, as a real writer would, so a retry never pays twice", async () => {
    const w = new SimulatedShotWriter();
    await ask(w, "succeed", "same"); await ask(w, "succeed", "same");
    expect(w.runs).toBe(1);
  });
  it("quotes from the length of the text sent, and cannot quote nothing", () => {
    const w = new SimulatedShotWriter();
    const chars = SCENES.reduce((n, s) => n + s.heading.length + s.beats.reduce((m, b) => m + b.action.length, 0), 0);
    expect(w.quote(buildSuggestRequest(SCENES))).toBe(Math.ceil(chars / 4) * 10);
  });
  it("has a failing scenario for each way a writer can go wrong", async () => {
    for (const sc of ["malformed", "too_big", "zero_shots"] as SuggestScenario[]) expect(checkSuggestOutput(await ask(new SimulatedShotWriter(), sc, sc), ASKED).ok, sc).toBe(false);
    const once = new SimulatedShotWriter();
    await expect(ask(once, "fail_once", "f", 1)).rejects.toThrow();
    await expect(ask(once, "fail_once", "f", 2)).resolves.toBeTruthy();
    await expect(ask(new SimulatedShotWriter(), "always_fail", "a", 3)).rejects.toThrow();
    const lost = new SimulatedShotWriter();
    await expect(ask(lost, "lose_result", "l", 1)).rejects.toThrow();
    expect(lost.lookup("l")).toBe("done");
    await expect(ask(lost, "lose_result", "l", 2)).resolves.toBeTruthy();
  });
  it("forgets an answer when told to, so no scene text stays in the process", async () => {
    const w = new SimulatedShotWriter();
    await ask(w, "succeed", "z"); expect(w.lookup("z")).toBe("done");
    w.forget("z"); expect(w.lookup("z")).toBe("none");
  });
});
