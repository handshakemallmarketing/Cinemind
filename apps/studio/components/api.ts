// Dev builds read the session from NEXT_PUBLIC_DEV_SESSION; real sign-in replaces this later.
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(`/api${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_DEV_SESSION ? { authorization: `Bearer ${process.env.NEXT_PUBLIC_DEV_SESSION}` } : {}), ...(init.headers ?? {}) },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error((body as any).title ?? "Request failed"), { code: (body as any).code, detail: (body as any).detail });
  return body as T;
}
