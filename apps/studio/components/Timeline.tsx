"use client";
import { validateTimeline, type Clip } from "../../../packages/domain/src/timeline";

// Mock timeline: shows clips as blocks in frame order and names any overlap or gap in words.
export function Timeline({ clips }: { clips: Clip[] }) {
  const issues = validateTimeline(clips);
  const total = Math.max(1, ...clips.map((c) => c.startFrame + (c.outFrame - c.inFrame)));
  return (
    <section aria-label="Timeline">
      <h2>Timeline</h2>
      <ul role="list" style={{ display: "flex", listStyle: "none", padding: 0, gap: 2, height: 48 }}>
        {clips.map((c, i) => (
          <li key={i} tabIndex={0} aria-label={`Clip ${i + 1}, frames ${c.startFrame} to ${c.startFrame + c.outFrame - c.inFrame}`}
            style={{ flex: (c.outFrame - c.inFrame) / total, background: "#3b5bdb", borderRadius: 4, outlineOffset: 2 }}>Clip {i + 1}</li>
        ))}
      </ul>
      <p role="status" aria-live="polite">
        {issues.length === 0 ? "Timeline has no gaps or overlaps." : issues.map((x) => `${x.kind} of ${x.frames} frame(s) at frame ${x.atFrame}`).join("; ")}
      </p>
    </section>
  );
}
