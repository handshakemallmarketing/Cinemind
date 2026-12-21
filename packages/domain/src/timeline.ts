// Timeline positions are whole frames at 24 fps, so a one-frame error is visible and countable.
export const FPS = 24;

export type Clip = { assetVersionId: string; inFrame: number; outFrame: number; startFrame: number };
export type TimelineIssue = { kind: "overlap" | "gap" | "invalid"; atFrame: number; frames: number };

// Checks one track. Clips reference source frames only; nothing here edits the media.
export function validateTimeline(clips: Clip[]): TimelineIssue[] {
  const issues: TimelineIssue[] = [];
  const good: Clip[] = [];
  for (const c of clips) {
    const whole = [c.inFrame, c.outFrame, c.startFrame].every(Number.isInteger);
    if (!whole || c.outFrame <= c.inFrame || c.startFrame < 0) issues.push({ kind: "invalid", atFrame: c.startFrame, frames: 0 });
    else good.push(c);
  }
  good.sort((a, b) => a.startFrame - b.startFrame);
  // Compare each clip with the furthest frame covered so far, so a long clip that contains later ones is not mistaken for a gap.
  let coveredTo = good.length ? good[0]!.startFrame + (good[0]!.outFrame - good[0]!.inFrame) : 0;
  for (let i = 1; i < good.length; i++) {
    const next = good[i]!;
    const nextEnd = next.startFrame + (next.outFrame - next.inFrame);
    if (next.startFrame < coveredTo) issues.push({ kind: "overlap", atFrame: next.startFrame, frames: Math.min(coveredTo, nextEnd) - next.startFrame });
    else if (next.startFrame > coveredTo) issues.push({ kind: "gap", atFrame: coveredTo, frames: next.startFrame - coveredTo });
    coveredTo = Math.max(coveredTo, nextEnd);
  }
  return issues;
}
