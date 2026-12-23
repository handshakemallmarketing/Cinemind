// Dev builds read the session from NEXT_PUBLIC_DEV_SESSION; real sign-in replaces this later.
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  // The server refuses a request that says it is JSON but has no body, so a change with nothing to send sends an empty object.
  const r = await fetch(`/api${path}`, {
    ...init,
    body: init.body === undefined && init.method && init.method !== "GET" ? "{}" : init.body,
    headers: { "content-type": "application/json", "x-cinemind-request": "1", ...(process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_DEV_SESSION ? { authorization: `Bearer ${process.env.NEXT_PUBLIC_DEV_SESSION}` } : {}), ...(init.headers ?? {}) },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error((body as any).title ?? "Request failed"), { code: (body as any).code, detail: (body as any).detail, problems: (body as any).problems as { path: string; message: string }[] | undefined, blockers: (body as any).blockers as { message: string; corrective_action?: string }[] | undefined });
  return body as T;
}

// A file from the API, such as a finished film. It carries the same session as every other call.
export async function apiBlob(path: string): Promise<Blob> {
  const r = await fetch(`/api${path}`, { headers: process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_DEV_SESSION ? { authorization: `Bearer ${process.env.NEXT_PUBLIC_DEV_SESSION}` } : {} });
  if (!r.ok) { const body = await r.json().catch(() => ({})) as { title?: string; detail?: string }; throw new Error([body.title ?? "The file could not be loaded.", body.detail].filter(Boolean).join(" ")); }
  return r.blob();
}
