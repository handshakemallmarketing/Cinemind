"use client";
import { createContext, useCallback, useContext, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api } from "./api";

// Who is using the studio. A person signs in with the company's identity provider; the server holds the session in a cookie
// this code never sees. A development build with a test session skips all of this, so the tests that use it are unchanged.
type Company = { tenant_id: string; name: string; role: string; needs_second_factor: boolean };
type Me = { principal_id: string; email: string | null; email_verified: boolean; second_factor: boolean; waiting_invitations?: number; active_tenant_id: string | null; companies: Company[] };
type State = { phase: "loading" } | { phase: "out" } | { phase: "failed"; message: string } | { phase: "in"; me: Me };
const DEV = process.env.NODE_ENV !== "production" && !!process.env.NEXT_PUBLIC_DEV_SESSION;
type Ctx = { state: State; switching: boolean; setSwitching: (v: boolean) => void; reload: () => void };
const AccountContext = createContext<Ctx | null>(null);
const useAccount = () => { const c = useContext(AccountContext); if (!c) throw new Error("No account provider"); return c; };

export function AccountProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ phase: DEV ? "out" : "loading" });
  const [switching, setSwitching] = useState(false), [tick, setTick] = useState(0);
  useEffect(() => {
    if (DEV) return;
    let live = true;
    setState({ phase: "loading" });
    api<Me>("/v1/me").then((me) => { if (live) setState({ phase: "in", me }); })
      .catch((e: { code?: string; message?: string }) => { if (live) setState(e.code === "UNAUTHENTICATED" ? { phase: "out" } : { phase: "failed", message: e.message || "Something went wrong." }); });
    return () => { live = false; };
  }, [tick]);
  return <AccountContext.Provider value={{ state, switching, setSwitching, reload: () => setTick((t) => t + 1) }}>{children}</AccountContext.Provider>;
}

// A change of company or sign-in changes what every screen would show, so the page is loaded afresh rather than patched.
const refresh = () => window.location.reload();

export function AccountBar() {
  const { state, switching, setSwitching } = useAccount();
  const [error, setError] = useState("");
  if (DEV) return <nav className="account" aria-label="Account"><a href="/projects">Projects</a><a href="/team">People</a><span className="note">Development session</span></nav>;
  if (state.phase !== "in") return null;
  const active = state.me.companies.find((c) => c.tenant_id === state.me.active_tenant_id);
  // The studio forgets the person first. If the sign-in provider has a logout address the browser then goes there, so the provider
  // forgets them too and comes back to the sign-in screen; otherwise the page just reloads.
  const out = async () => {
    try {
      const r = await api<{ provider_sign_out_url?: string | null }>("/v1/auth/sign-out", { method: "POST" });
      if (typeof r.provider_sign_out_url === "string" && /^https?:\/\//.test(r.provider_sign_out_url)) window.location.assign(r.provider_sign_out_url); else refresh();
    } catch (e) { setError((e as Error).message); }
  };
  return (
    <nav className="account" aria-label="Account">
      {active && <span>{active.name} <span className="note">({active.role})</span></span>}
      <a href="/projects">Projects</a>
      {active?.role === "owner" && <a href="/team">People</a>}
      <button type="button" className="linkish" aria-pressed={switching} onClick={() => setSwitching(!switching)}>{switching ? "Stay here" : "Switch company"}</button>
      <button type="button" className="linkish" onClick={out}>Sign out</button>
      {error && <span className="field-error" role="alert">{error}</span>}
    </nav>
  );
}

export function AccountGate({ children }: { children: ReactNode }) {
  const { state, switching, reload } = useAccount();
  if (DEV) return <>{children}</>;
  if (state.phase === "loading") return <main className="panel"><p role="status">Checking your sign-in…</p></main>;
  if (state.phase === "failed") return <main className="panel"><h1>Sign-in could not be checked</h1><p className="error" role="alert">{state.message}</p><button type="button" className="act" onClick={reload}>Try again</button></main>;
  if (state.phase === "out") return <SignedOut />;
  const me = state.me, active = me.companies.find((c) => c.tenant_id === me.active_tenant_id);
  if (!active || switching) return <Chooser me={me} />;
  if (active.needs_second_factor) return <SecondStep me={me} company={active} />;
  return <>{children}</>;
}

const here = () => (typeof window === "undefined" ? "/" : window.location.pathname);
const signInHref = () => `/api/v1/auth/sign-in?return_to=${encodeURIComponent(here())}`; // here() is a path only, so ?sign_in=failed is never carried forward

function SignedOut() {
  const [configured, setConfigured] = useState<boolean | null>(null), [err, setErr] = useState(""), [failed, setFailed] = useState(false);
  // The server sends a browser here with ?sign_in=failed when the provider did not complete a sign-in.
  useEffect(() => { setFailed(new URLSearchParams(window.location.search).get("sign_in") === "failed"); }, []);
  useEffect(() => { api<{ configured: boolean }>("/v1/auth/status").then((r) => setConfigured(r.configured)).catch((e: Error) => setErr(e.message)); }, []);
  return (
    <main className="panel">
      <h1>Sign in to Cinemind</h1>
      {failed && <p className="error" role="alert">Sign-in did not finish. This usually means the sign-in page was left open for a while, or was open in two tabs. Nothing was changed. Press Sign in to start again.</p>}
      {err && <p className="error" role="alert">Could not check whether sign-in is set up. {err}</p>}
      {configured === null && !err && <p role="status">Checking…</p>}
      {configured === true && <>
        <p>You will go to your company&rsquo;s sign-in page, then come back here.</p>
        <a className="act" href={signInHref()}>Sign in</a>
      </>}
      {configured === false && <p className="note">Sign-in is not set up on this server yet. Whoever runs it needs to connect an identity provider first.</p>}
    </main>
  );
}

// Signed in, in a company where owners and directors must use a second step, without having used one.
function SecondStep({ me, company }: { me: Me; company: Company }) {
  const { setSwitching } = useAccount();
  return (
    <main className="panel">
      <h1>{company.name} needs a second sign-in step</h1>
      <p>You are {company.role === "owner" ? "an owner" : "a director"} here, and owners and directors must sign in with a security key or an authenticator code. Your last sign-in did not use one.</p>
      <Toolbar>
        <a className="act" href={signInHref()}>Sign in again</a>
        <button type="button" className="linkish" onClick={() => setSwitching(true)}>Choose another company</button>
      </Toolbar>
    </main>
  );
}

function Toolbar({ children }: { children: ReactNode }) { return <div className="toolbar">{children}</div>; }

function Chooser({ me }: { me: Me }) {
  const [startAnyway, setStartAnyway] = useState(false);
  // Someone with an invitation waiting is most likely here to join it, so Join comes first and starting a company is one step further
  // away. That way they do not end up as the owner of an empty company by mistake. It is still there for anyone who wants it.
  const invited = (me.waiting_invitations ?? 0) > 0;
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [name, setName] = useState(""), [code, setCode] = useState("");
  const run = async (fn: () => Promise<unknown>) => { setBusy(true); setError(""); try { await fn(); refresh(); } catch (e) { setError((e as Error).message + ((e as { detail?: string }).detail ? ` ${(e as { detail?: string }).detail}` : "")); setBusy(false); } };
  const choose = (c: Company) => run(() => api("/v1/auth/active-company", { method: "POST", body: JSON.stringify({ tenant_id: c.tenant_id }) }));
  const create = (e: FormEvent) => { e.preventDefault(); void run(() => api("/v1/companies", { method: "POST", body: JSON.stringify({ name }) })); };
  const join = (e: FormEvent) => { e.preventDefault(); void run(() => api("/v1/invitations/accept", { method: "POST", body: JSON.stringify({ token: code.trim() }) })); };
  return (
    <main className="panel">
      <h1>Choose a company</h1>
      <p className="note">Signed in{me.email ? <> as {me.email}</> : null}{me.second_factor ? "" : ", without a second step"}.</p>
      {error && <p className="error" role="alert">{error}</p>}
      <section aria-labelledby="your-companies">
        <h2 id="your-companies">Your companies</h2>
        {me.companies.length === 0 ? <p>You are not in a company yet. Start one below, or join with an invitation code.</p> : (
          <ul className="plain">
            {me.companies.map((c) => (
              <li key={c.tenant_id}>
                <button type="button" className="act" disabled={busy || c.needs_second_factor} onClick={() => choose(c)} aria-describedby={`co-${c.tenant_id}`}>{c.name}</button>{" "}
                <span className="note" id={`co-${c.tenant_id}`}>{c.role}{c.tenant_id === me.active_tenant_id ? ", where you are now" : ""}{c.needs_second_factor ? ". This needs a second sign-in step; sign in again with a security key or authenticator code." : ""}</span>
              </li>))}
          </ul>)}
      </section>
      {invited ? <>
        <p className="note" role="status">You have an invitation waiting for {me.email}. Paste the code you were given below. If you were not given one, ask whoever invited you.</p>
      <section aria-labelledby="join-company">
        <h2 id="join-company">Join with an invitation code</h2>
        <form onSubmit={join}>
          <fieldset className="bare" disabled={busy}>
            <div className="field"><label htmlFor="invite-code">Invitation code</label><input id="invite-code" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false} />
              <span className="note">An owner gives you this. It only works for the email address you signed in with.</span></div>
            <button type="submit" className="act">Join</button>
          </fieldset>
        </form>
      </section>
        {startAnyway ? <>
      <section aria-labelledby="start-company">
        <h2 id="start-company">Start a company</h2>
        <form onSubmit={create}>
          <fieldset className="bare" disabled={busy}>
            <div className="field"><label htmlFor="company-name">Company name</label><input id="company-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} /></div>
            <button type="submit" className="act">Start company</button>
          </fieldset>
        </form>
      </section>
        </> : <p><button type="button" className="linkish" onClick={() => setStartAnyway(true)}>I am setting up a new company instead</button></p>}
      </> : <>
      <section aria-labelledby="start-company">
        <h2 id="start-company">Start a company</h2>
        <form onSubmit={create}>
          <fieldset className="bare" disabled={busy}>
            <div className="field"><label htmlFor="company-name">Company name</label><input id="company-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} /></div>
            <button type="submit" className="act">Start company</button>
          </fieldset>
        </form>
      </section>
      <section aria-labelledby="join-company">
        <h2 id="join-company">Join with an invitation code</h2>
        <form onSubmit={join}>
          <fieldset className="bare" disabled={busy}>
            <div className="field"><label htmlFor="invite-code">Invitation code</label><input id="invite-code" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false} />
              <span className="note">An owner gives you this. It only works for the email address you signed in with.</span></div>
            <button type="submit" className="act">Join</button>
          </fieldset>
        </form>
      </section>
      </>}
    </main>
  );
}
