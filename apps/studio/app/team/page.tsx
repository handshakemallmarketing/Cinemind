"use client";
import { useState, type FormEvent } from "react";
import { api } from "../../components/api";
import { ProblemSummary, TextField, Toolbar, errorsFor, fieldId, type Problem } from "../../components/form";
import { when } from "../../components/format";
import { useLoad } from "../../components/useLoad";
import { SecondStepSetting } from "../../components/SecondStepSetting";

type Invitation = { id: string; email: string; role: string; project_scope: "all" | "assigned"; expires_at: string; status: "open" | "accepted" | "withdrawn" | "expired" };
type Film = { id: string; brief: string };
type Member = { principal_id: string; email: string | null; role: string; project_scope: "all" | "assigned"; status: string; is_you: boolean };
const ROLE_WORDS: Record<string, string> = { owner: "Owner: decides everything, including who else is invited", director: "Director: decides approvals and rights", editor: "Editor: makes changes, cannot decide" };
const STATUS_WORDS: Record<Invitation["status"], string> = { open: "Waiting for them", accepted: "Accepted", withdrawn: "Withdrawn", expired: "Expired" };
const describe = (path: string) => ({ "/email": "Email address", "/role": "Role", "/project_scope": "Which films", "/project_ids": "Which films", "/days": "Days it lasts" }[path] ?? "Invitation");

// An owner invites people by email address. No email is sent: the code is shown once, and the owner passes it on.
export default function Team() {
  const { data, error, loading, reload } = useLoad(async () => ({
    invitations: (await api<{ invitations: Invitation[] }>("/v1/invitations")).invitations, films: await api<Film[]>("/v1/projects"),
    members: (await api<{ members: Member[] }>("/v1/members")).members.filter((m) => m.status === "active"),
  }), []);
  const [removing, setRemoving] = useState<Member | null>(null), [mnote, setMnote] = useState("");
  // Changing what a person can do: their role and which films they can open. `was` is the film list they have now.
  const [chg, setChg] = useState<{ m: Member; role: string; scope: "all" | "assigned"; picked: string[]; was: string[]; ready: boolean; err: string } | null>(null);
  const [email, setEmail] = useState(""), [role, setRole] = useState("editor"), [scope, setScope] = useState<"all" | "assigned">("assigned"), [days, setDays] = useState("7");
  const [picked, setPicked] = useState<string[]>([]), [problems, setProblems] = useState<Problem[]>([]), [busy, setBusy] = useState(false), [note, setNote] = useState("");
  const [fresh, setFresh] = useState<{ email: string; token: string } | null>(null), [copied, setCopied] = useState("");
  const wide = role === "owner" ? "all" : scope;
  const notOwner = !!error && /role|access|owner/i.test(error);

  async function invite(e: FormEvent) {
    e.preventDefault(); setNote(""); setFresh(null); setCopied("");
    const local: Problem[] = [];
    if (wide === "assigned" && picked.length === 0) local.push({ path: "/project_ids", message: "Pick at least one film, or choose all films." });
    const n = Number(days);
    if (!Number.isInteger(n) || n < 1 || n > 30) local.push({ path: "/days", message: "Whole days, 1 to 30." });
    if (local.length) { setProblems(local); return; }
    setBusy(true); setProblems([]);
    try {
      const r = await api<{ email: string; token: string }>("/v1/invitations", { method: "POST", body: JSON.stringify({ email, role, project_scope: wide, project_ids: wide === "assigned" ? picked : [], days: n }) });
      setFresh({ email: r.email, token: r.token }); setEmail(""); setPicked([]); reload();
    } catch (err: any) { setProblems(err.problems?.length ? err.problems : [{ path: "/email", message: err.message }]); }
    finally { setBusy(false); }
  }
  async function withdraw(i: Invitation) {
    setNote(""); setBusy(true);
    try { await api(`/v1/invitations/${i.id}/revoke`, { method: "POST" }); setNote(`The invitation for ${i.email} was withdrawn. Its code no longer works.`); reload(); }
    catch (err: any) { setNote(`Could not withdraw it. ${err.message}`); }
    finally { setBusy(false); }
  }
  async function remove(m: Member) {
    setMnote(""); setBusy(true);
    try { await api(`/v1/members/${m.principal_id}/remove`, { method: "POST" }); setRemoving(null); setMnote(`${m.email ?? "That person"} was removed. They lose access on their next request. Their work stays.`); reload(); }
    catch (err: any) { setRemoving(null); setMnote(`Could not remove them. ${err.message}${err.detail ? ` ${err.detail}` : ""}`); }
    finally { setBusy(false); }
  }
  async function openChange(m: Member) {
    setRemoving(null); setMnote("");
    setChg({ m, role: m.role, scope: m.project_scope, picked: [], was: [], ready: m.project_scope === "all", err: "" });
    if (m.project_scope === "assigned") {
      try {
        const a = await api<{ projects: { project_id: string }[] }>(`/v1/members/${m.principal_id}/project-access`);
        const ids = a.projects.map((x) => x.project_id);
        setChg((c) => (c && c.m.principal_id === m.principal_id ? { ...c, picked: ids, was: ids, ready: true } : c));
      } catch (err: any) { setChg((c) => (c ? { ...c, err: `Could not load their films. ${err.message}` } : c)); }
    }
  }
  async function saveChange(e: FormEvent) {
    e.preventDefault(); if (!chg) return;
    const { m } = chg, wide = chg.role === "owner" ? "all" : chg.scope;
    const sameFilms = chg.picked.length === chg.was.length && chg.picked.every((x) => chg.was.includes(x));
    const roleChanged = chg.role !== m.role, accessChanged = chg.role !== "owner" && (wide !== m.project_scope || (wide === "assigned" && !sameFilms));
    // A list of films is only asked for when the list is what is being changed, so a role can still be changed for someone who has no films yet.
    if (accessChanged && wide === "assigned" && chg.picked.length === 0) { setChg((c) => c && { ...c, err: "Pick at least one film, or choose all films." }); return; }
    if (!roleChanged && !accessChanged) { setChg(null); setMnote(`Nothing was changed for ${m.email ?? "that person"}.`); return; }
    setBusy(true); setChg((c) => c && { ...c, err: "" });
    const who = m.email ?? "That person";
    try {
      if (roleChanged) await api(`/v1/members/${m.principal_id}/role`, { method: "POST", body: JSON.stringify({ role: chg.role }) });
    } catch (err: any) { setChg((c) => (c ? { ...c, err: `Could not change the role. ${err.message}${err.detail ? ` ${err.detail}` : ""}` } : c)); setBusy(false); return; }
    try {
      if (accessChanged) await api(`/v1/members/${m.principal_id}/project-access`, { method: "PUT", body: JSON.stringify({ scope: wide, project_ids: wide === "assigned" ? chg.picked : [] }) });
    } catch (err: any) { setChg(null); setMnote(`${who}'s role was changed, but their films were not: ${err.message}${err.detail ? ` ${err.detail}` : ""}`); setBusy(false); reload(); return; }
    const films = wide === "all" ? "all films" : chg.picked.length === 0 ? "no films yet" : `${chg.picked.length} chosen ${chg.picked.length === 1 ? "film" : "films"}`;
    setChg(null);
    setMnote(`${who} is now ${/^[aeiou]/.test(chg.role) ? "an" : "a"} ${chg.role} with ${films}.${roleChanged && chg.role !== "editor" ? " They will be asked for a second sign-in step on their next request." : ""}`);
    setBusy(false); reload();
  }
  async function copy(token: string) {
    try { await navigator.clipboard.writeText(token); setCopied("Copied."); } catch { setCopied("Could not copy. Select the code and copy it by hand."); }
  }

  return (
    <main className="content">
      <h1>People and invitations</h1>
      <p className="lede">Invite someone by email address. They sign in with that address and enter the code you give them. No email is sent from here.</p>
      {error && <div className="error" role="alert">{notOwner ? "Only owners can invite people." : `The invitations could not be loaded. ${error}`} {!notOwner && <button className="quiet" onClick={reload}>Try again</button>}</div>}
      {!notOwner && <>
        <SecondStepSetting />
        <section aria-labelledby="invite-h">
          <h2 id="invite-h">Invite someone</h2>
          <form onSubmit={invite}>
            <fieldset className="bare" disabled={busy}>
              <ProblemSummary problems={problems} describe={describe} />
              <TextField label="Email address" path="/email" value={email} onChange={setEmail} problems={problems} hint="They must sign in with this address, and their provider must have confirmed it." />
              <div className="field">
                <label htmlFor="inv-role">Role</label>
                <select id="inv-role" value={role} onChange={(e) => setRole(e.target.value)}>
                  {Object.entries(ROLE_WORDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </div>
              <fieldset className="bare field" aria-describedby={errorsFor(problems, "/project_ids").length ? `${fieldId("/project_ids")}-err` : undefined}>
                <legend>Films they can open</legend>
                {role === "owner" ? <p className="note">Owners can always open every film.</p> : <>
                  <label><input type="radio" name="scope" checked={scope === "all"} onChange={() => setScope("all")} /> All films</label>
                  <label><input type="radio" name="scope" checked={scope === "assigned"} onChange={() => setScope("assigned")} /> Only these films</label>
                  {scope === "assigned" && (data?.films.length ? data.films.map((f) => (
                    <label key={f.id} className="indent"><input type="checkbox" checked={picked.includes(f.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, f.id] : picked.filter((x) => x !== f.id))} /> {f.brief}</label>
                  )) : <p className="note">There are no films yet. Choose all films, or make one first.</p>)}
                </>}
                {errorsFor(problems, "/project_ids").map((m, k) => <span key={k} className="field-error" id={`${fieldId("/project_ids")}-err`}>{m}</span>)}
              </fieldset>
              <TextField label="Days it lasts" path="/days" value={days} onChange={setDays} problems={problems} type="number" min={1} step={1} narrow hint="1 to 30. After that the code stops working." />
              <button type="submit" className="act">Create invitation</button>
            </fieldset>
          </form>
          {fresh && (
            <div className="good" role="status">
              <p><strong>Invitation created for {fresh.email}.</strong> Give them this code. <strong>It is shown only now</strong>; if you lose it, withdraw this invitation and make another.</p>
              <p><code aria-label="Invitation code">{fresh.token}</code></p>
              <p><button type="button" className="quiet" onClick={() => copy(fresh.token)}>Copy code</button> <span role="status">{copied}</span></p>
            </div>)}
        </section>
        <section aria-labelledby="members-h">
          <h2 id="members-h">People in this company</h2>
          {mnote && <p className="good" role="status">{mnote}</p>}
          {data && (
            <div className="scroll"><table className="shots">
              <caption className="sr">People in this company</caption>
              <thead><tr><th scope="col">Person</th><th scope="col">Role</th><th scope="col">Films</th><th scope="col"><span className="sr">Action</span></th></tr></thead>
              <tbody>{data.members.map((m) => (
                <tr key={m.principal_id}>
                  <td>{m.email ?? "No email on record"}{m.is_you && <> <span className="note">(you)</span></>}</td><td>{m.role}</td><td>{m.project_scope === "all" ? "All films" : "Chosen films"}</td>
                  <td>{!m.is_you && <>
                    <button type="button" className="quiet" disabled={busy} onClick={() => openChange(m)} aria-label={`Change what ${m.email ?? "this person"} can do`}>Change</button>{" "}
                    <button type="button" className="quiet" disabled={busy} onClick={() => { setChg(null); setRemoving(m); }} aria-label={`Remove ${m.email ?? "this person"} from the company`}>Remove</button></>}</td>
                </tr>))}</tbody>
            </table></div>)}
          {chg && (
            <form className="confirm" aria-label={`Change what ${chg.m.email ?? "this person"} can do`} onSubmit={saveChange}>
              <fieldset className="bare" disabled={busy}>
                <p><strong>Change what {chg.m.email ?? "this person"} can do</strong></p>
                <div className="field">
                  <label htmlFor="chg-role">Role</label>
                  <select id="chg-role" value={chg.role} onChange={(e) => { const v = e.target.value; setChg((c) => c && { ...c, role: v, err: "" }); }}>
                    {Object.entries(ROLE_WORDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                  </select>
                  {chg.role !== chg.m.role && chg.role !== "editor" && <span className="note"> They will be asked for a second sign-in step.</span>}
                </div>
                <fieldset className="bare field">
                  <legend>Films they can open</legend>
                  {chg.role === "owner" ? <p className="note">Owners can always open every film.</p> : !chg.ready ? <p role="status">Loading their films</p> : <>
                    <label><input type="radio" name="chg-scope" checked={chg.scope === "all"} onChange={() => setChg((c) => c && { ...c, scope: "all", err: "" })} /> All films</label>
                    <label><input type="radio" name="chg-scope" checked={chg.scope === "assigned"} onChange={() => setChg((c) => c && { ...c, scope: "assigned", err: "" })} /> Only these films</label>
                    {chg.scope === "assigned" && (data?.films.length ? data.films.map((f) => (
                      <label key={f.id} className="indent"><input type="checkbox" checked={chg.picked.includes(f.id)} onChange={(e) => { const on = e.target.checked; setChg((c) => c && { ...c, picked: on ? (c.picked.includes(f.id) ? c.picked : [...c.picked, f.id]) : c.picked.filter((x) => x !== f.id), err: "" }); }} /> {f.brief}</label>
                    )) : <p className="note">There are no films yet. Choose all films.</p>)}
                  </>}
                </fieldset>
                {chg.err && <p className="error" role="alert">{chg.err}</p>}
                <Toolbar label="Confirm"><button type="submit" className="act" disabled={!chg.ready}>Save changes</button><button type="button" className="quiet" onClick={() => setChg(null)}>Cancel</button></Toolbar>
              </fieldset>
            </form>)}
          {removing && (
            <div className="confirm" role="alertdialog" aria-label="Confirm removing a person">
              <p><strong>Remove {removing.email ?? "this person"} from the company?</strong> They lose access on their next request. What they made stays, and so does the record of who made it. You can invite them again later.</p>
              <Toolbar label="Confirm"><button type="button" className="act" disabled={busy} onClick={() => remove(removing)}>Remove them</button><button type="button" className="quiet" onClick={() => setRemoving(null)}>Keep them</button></Toolbar>
            </div>)}
        </section>
        <section aria-labelledby="list-h">
          <h2 id="list-h">Invitations</h2>
          {note && <p className="good" role="status">{note}</p>}
          {loading && !data && <p role="status">Loading the invitations</p>}
          {data && data.invitations.length === 0 && <p className="empty">No invitations yet.</p>}
          {data && data.invitations.length > 0 && (
            <div className="scroll"><table className="shots">
              <caption className="sr">Invitations, newest first</caption>
              <thead><tr><th scope="col">Email</th><th scope="col">Role</th><th scope="col">Films</th><th scope="col">State</th><th scope="col">Lasts until</th><th scope="col"><span className="sr">Action</span></th></tr></thead>
              <tbody>{data.invitations.map((i) => (
                <tr key={i.id}>
                  <td>{i.email}</td><td>{i.role}</td><td>{i.project_scope === "all" ? "All films" : "Chosen films"}</td>
                  <td>{STATUS_WORDS[i.status]}</td><td>{when(i.expires_at)}</td>
                  <td>{i.status === "open" && <button type="button" className="quiet" disabled={busy} onClick={() => withdraw(i)} aria-label={`Withdraw the invitation for ${i.email}`}>Withdraw</button>}</td>
                </tr>))}</tbody>
            </table></div>)}
        </section>
      </>}
    </main>
  );
}
