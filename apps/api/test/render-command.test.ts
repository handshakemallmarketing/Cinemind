import { describe, expect, it } from "vitest";
import { buildPlan } from "../src/render";

// PR #4 thread 5027885269: the encoder must be held to one thread so a render cannot take every core. This reads the command the
// renderer will run, not the film it makes.
describe("the render command", () => {
  const edl = { schema: "cm.timeline.v1", fps: 24, width: 64, height: 36, tracks: [{ id: "t1", kind: "video", name: "V", items: [{ asset_version_id: "aa", src_in_frame: 0, src_out_frame: 12, start_frame: 0 }, { asset_version_id: "bb", src_in_frame: 0, src_out_frame: 12, start_frame: 12 }] }] } as never;
  const plan = buildPlan(edl, 24, [{ asset_version_id: "aa", mime: "video/mp4" }, { asset_version_id: "bb", mime: "video/mp4" }]);
  it("limits filter graphs, every input decoder and the encoder to one thread", () => {
    const a = plan.args;
    expect(a[a.indexOf("-filter_complex_threads") + 1]).toBe("1");
    const inputs = a.reduce<number[]>((acc, x, i) => (x === "-i" ? [...acc, i] : acc), []);
    expect(inputs).toHaveLength(2);
    // FFmpeg file options apply to the next file only. Check each input's own
    // option group, not the entire prefix (which would accept a missing second limit).
    const threadOptions = (group: string[]) => group.flatMap((arg, i) =>
      /^-threads(?::.*)?$/.test(arg) ? [group[i + 1]] : []);
    for (const [n, i] of inputs.entries()) {
      const start = n === 0 ? 0 : inputs[n - 1]! + 2;
      expect(a[i + 1]).toBe(`$IN${n}`);
      expect(threadOptions(a.slice(start, i))).toEqual(["1"]);
    }
    // The output is a separate option group. A decoder limit does not constrain it.
    const output = a.slice(inputs[inputs.length - 1]! + 2);
    expect(output.at(-1)).toBe("$OUT");
    expect(output[output.indexOf("-c:v") + 1]).toBe("libx264");
    expect(threadOptions(output)).toEqual(["1"]);
    const enc = output.indexOf("libx264");
    expect(output.slice(enc - 3, enc)).toEqual(["-threads", "1", "-c:v"]);
  });
  it("allows only local files and never a network protocol", () => { expect(plan.args[plan.args.indexOf("-protocol_whitelist") + 1]).toBe("file"); expect(plan.args.join(" ")).not.toMatch(/https?:|tcp|udp|rtmp/); });
});
