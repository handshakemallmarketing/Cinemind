import { describe, it, expect } from "vitest";
import { buildDraftRequest, checkDraftOutput, requestHash, SENT_FIELDS, MAX_SCRIPT_CHARS } from "../src/drafting/request";
import { SimulatedWriter, type DraftScenario } from "../src/drafting/provider";

const SCRIPT = "INT. KITCHEN - DAY\nAma stirs a pot.\nEXT. YARD - NIGHT\nKofi waits.";

describe("the fixed request", () => {
  it("contains the script text, the instruction and the shape, and nothing else", () => {
    const r = buildDraftRequest(SCRIPT);
    expect(Object.keys(r).sort()).toEqual(["instruction", "instruction_version", "screenplay_shape", "script_text"]);
    expect(SENT_FIELDS).toEqual(["script_text", "instruction", "screenplay_shape"]);
    expect(r.script_text).toBe(SCRIPT);
  });
  it("gives the same hash for the same script and a different one for a changed script", () => {
    expect(requestHash(buildDraftRequest(SCRIPT))).toBe(requestHash(buildDraftRequest(SCRIPT)));
    expect(requestHash(buildDraftRequest(SCRIPT))).not.toBe(requestHash(buildDraftRequest(SCRIPT + " ")));
  });
  it("refuses an empty script or one over the size limit with a plain sentence", () => {
    expect(() => buildDraftRequest("   ")).toThrow(/no script text/);
    expect(() => buildDraftRequest("x".repeat(MAX_SCRIPT_CHARS + 1))).toThrow(/longer than/);
    expect(() => buildDraftRequest("x".repeat(MAX_SCRIPT_CHARS))).not.toThrow();
  });
});

describe("the simulated writer", () => {
  const ask = (w: SimulatedWriter, sc: DraftScenario, key = "k1", attempt = 1) => w.write(key, buildDraftRequest(SCRIPT), sc, attempt);
  it("answers a valid screenplay that passes the draft check", async () => {
    const out = await ask(new SimulatedWriter(), "succeed");
    const c = checkDraftOutput(out, 0);
    expect(c.ok).toBe(true);
    if (c.ok) expect(c.doc.scenes.length).toBeGreaterThan(0);
  });
  it("each bad scenario gives something the draft check refuses", async () => {
    for (const sc of ["malformed", "too_big", "zero_scenes"] as const) {
      expect(checkDraftOutput(await ask(new SimulatedWriter(), sc), 0).ok, sc).toBe(false);
    }
    expect(checkDraftOutput("a string", 0).ok).toBe(false);
    expect(checkDraftOutput(null, 0).ok).toBe(false);
  });
  it("asking twice with one dispatch key runs once, even from a restarted writer", async () => {
    const memory = new Map<string, unknown>();
    const w1 = new SimulatedWriter(memory), w2 = new SimulatedWriter(memory);
    const a = await ask(w1, "succeed"); const b = await ask(w1, "succeed");
    expect(b).toEqual(a); expect(w1.runs).toBe(1);
    expect(w2.lookup("k1")).toBe("done");
    expect(await ask(w2, "succeed")).toEqual(a); expect(w2.runs).toBe(0);
  });
  it("fail_once fails the first attempt only; always_fail never succeeds; lose_result answers on the second ask without running again", async () => {
    const w = new SimulatedWriter();
    await expect(ask(w, "fail_once", "f", 1)).rejects.toThrow();
    await expect(ask(w, "fail_once", "f", 2)).resolves.toBeTruthy();
    await expect(ask(w, "always_fail", "g", 3)).rejects.toThrow();
    await expect(ask(w, "lose_result", "l", 1)).rejects.toThrow();
    const runsAfterLoss = w.runs;
    await expect(ask(w, "lose_result", "l", 2)).resolves.toBeTruthy();
    expect(w.runs).toBe(runsAfterLoss);
  });
  it("quotes by script length and gives no quote for no script", () => {
    const w = new SimulatedWriter();
    expect(w.quote(buildDraftRequest("x".repeat(400)))).toBe(1000);
    expect(w.quote({ ...buildDraftRequest(SCRIPT), script_text: "" })).toBeNull();
  });
});

describe("the simulated writer on a script that is not in screenplay form", () => {
  const MD = "# **GOLD COAST: THE WORLD BEFORE**\nOpening words.\n\n## **Episode 1: Before the Stranger**\nThe original script has a strong premise.\n\n## **Episode 2: The Fort**\nTraders arrive.";
  it("splits on markdown headings when there are no INT. or EXT. headings, and drops the markdown marks", async () => {
    const out = await new SimulatedWriter().write("md1", buildDraftRequest(MD), "succeed", 1) as { scenes: { heading: string; beats: { action?: string }[] }[] };
    expect(out.scenes.map((x) => x.heading)).toEqual(["GOLD COAST: THE WORLD BEFORE", "Episode 1: Before the Stranger", "Episode 2: The Fort"]);
    expect(out.scenes[1]!.beats[0]!.action).toContain("strong premise");
    expect(checkDraftOutput(out, 0).ok).toBe(true);
  });
  it("still uses INT. and EXT. headings when a script has them, even beside markdown headings", async () => {
    const out = await new SimulatedWriter().write("md2", buildDraftRequest(SCRIPT + "\n## A note\nNot a scene."), "succeed", 1) as { scenes: { heading: string }[] };
    expect(out.scenes.map((x) => x.heading)).toEqual(["INT. KITCHEN - DAY", "EXT. YARD - NIGHT\nKofi waits.\n## A note\nNot a scene.".split("\n")[0]]);
  });
});
