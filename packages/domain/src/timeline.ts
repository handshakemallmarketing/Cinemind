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
  for (let i = 1; i < good.length; i++) {
    const prev = good[i - 1]!, next = good[i]!;
    const prevEnd = prev.startFrame + (prev.outFrame - prev.inFrame);
    if (next.startFrame < prevEnd) issues.push({ kind: "overlap", atFrame: next.startFrame, frames: prevEnd - next.startFrame });
    else if (next.startFrame > prevEnd) issues.push({ kind: "gap", atFrame: prevEnd, frames: next.startFrame - prevEnd });
  }
  return issues;
}
