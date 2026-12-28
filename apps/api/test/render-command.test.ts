import { describe, expect, it } from "vitest";
import { buildPlan } from "../src/render";

// PR #4 thread 5027885269: the encoder must be held to one thread so a render cannot take every core. This reads the command the
// renderer will run, not the film it makes.
describe("the render command", () => {
  const edl = { schema: "cm.timeline.v1", fps: 24, width: 64, height: 36, tracks: [{ id: "t1", kind: "video", name: "V", items: [{ asset_version_id: "aa", src_in_frame: 0, src_out_frame: 12, start_frame: 0 }] }] } as never;
  const plan = buildPlan(edl, 12, [{ asset_version_id: "aa", mime: "video/mp4" }]);
  it("limits filter graphs, every input decoder and the encoder to one thread", () => {
    const a = plan.args;
    expect(a[a.indexOf("-filter_complex_threads") + 1]).toBe("1");
    const inputs = a.reduce<number[]>((acc, x, i) => (x === "-i" ? [...acc, i] : acc), []);
    expect(inputs.length).toBeGreaterThan(0);
    for (const i of inputs) expect(a.slice(0, i)).toContain("-threads");
    const enc = a.indexOf("libx264"); expect(a[enc - 3]).toBe("-threads"); expect(a[enc - 2]).toBe("1");
  });
  it("allows only local files and never a network protocol", () => { expect(plan.args[plan.args.indexOf("-protocol_whitelist") + 1]).toBe("file"); expect(plan.args.join(" ")).not.toMatch(/https?:|tcp|udp|rtmp/); });
});
