import { describe, it, expect } from "vitest";
import { validateTimeline, type Clip } from "../src/timeline";

const clip = (startFrame: number, inFrame: number, outFrame: number): Clip => ({ assetVersionId: "av", inFrame, outFrame, startFrame });

describe("validateTimeline (24 fps integer frames)", () => {
  it("passes a contiguous track", () => {
    expect(validateTimeline([clip(0, 0, 48), clip(48, 10, 58)])).toEqual([]);
  });
  it("flags a one-frame overlap", () => {
    expect(validateTimeline([clip(0, 0, 48), clip(47, 0, 10)])).toEqual([{ kind: "overlap", atFrame: 47, frames: 1 }]);
  });
  it("flags a one-frame gap", () => {
    expect(validateTimeline([clip(0, 0, 48), clip(49, 0, 10)])).toEqual([{ kind: "gap", atFrame: 48, frames: 1 }]);
  });
  it("flags a clip that ends before it starts or uses fractional frames", () => {
    expect(validateTimeline([clip(0, 10, 10)])[0]?.kind).toBe("invalid");
    expect(validateTimeline([clip(0.5, 0, 10)])[0]?.kind).toBe("invalid");
  });
  it("sorts clips given out of order", () => {
    expect(validateTimeline([clip(48, 0, 10), clip(0, 0, 48)])).toEqual([]);
  });
  it("measures overlaps against the furthest covered frame when a long clip contains later ones", () => {
    expect(validateTimeline([clip(0, 0, 100), clip(10, 0, 10), clip(30, 0, 10)])).toEqual([
      { kind: "overlap", atFrame: 10, frames: 10 },
      { kind: "overlap", atFrame: 30, frames: 10 },
    ]);
  });
});
