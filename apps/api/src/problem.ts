export class Problem extends Error {
  constructor(readonly status: number, readonly code: string, readonly title: string, readonly detail = "", readonly extra: Record<string, unknown> = {}) { super(title); }
}
export const problemBody = (p: Problem, traceId: string) => ({
  type: `https://cinemind.dev/problems/${p.code.toLowerCase()}`, title: p.title, status: p.status, code: p.code, detail: p.detail, trace_id: traceId, ...p.extra,
});
