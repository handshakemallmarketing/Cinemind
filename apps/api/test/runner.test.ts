import { describe, expect, it, vi } from "vitest";
import { JobRunner } from "../src/runner";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("the background runner", () => {
  it("never runs more than its cap at once, and keeps order", async () => {
    const r = new JobRunner({ cap: 2 });
    let now = 0, peak = 0; const started: number[] = [];
    for (let i = 0; i < 5; i++) r.submit(async () => { started.push(i); now++; peak = Math.max(peak, now); await sleep(30); now--; });
    expect(r.active()).toBe(2); expect(r.waiting()).toBe(3);
    await r.idle();
    expect(peak).toBe(2); expect(started).toEqual([0, 1, 2, 3, 4]);
  });
  it("a job that throws frees its slot and the next one still runs, and the error text is never printed", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = new JobRunner({ cap: 1 }); let ran = false;
    r.submit(async () => { throw new Error("the secret scene text"); });
    r.submit(async () => { ran = true; });
    await r.idle();
    expect(ran).toBe(true);
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret scene text");
    log.mockRestore();
  });
  it("close waits for a running job, drops waiting ones, and ignores later submits", async () => {
    const r = new JobRunner({ cap: 1 }); const done: string[] = [];
    r.submit(async () => { await sleep(100); done.push("a"); });
    r.submit(async () => { done.push("b"); });
    await r.close();
    r.submit(async () => { done.push("c"); });
    await sleep(50);
    expect(done).toEqual(["a"]);
  });
  it("close gives up after the drain time", async () => {
    const r = new JobRunner({ cap: 1, drainMs: 50 }); const t = Date.now();
    r.submit(() => sleep(1000));
    await r.close();
    expect(Date.now() - t).toBeLessThan(500);
  });
});
