"use client";
import { useState } from "react";
import { api } from "./api";
import { useLoad } from "./useLoad";

type Setting = { required: boolean; can_change: boolean; session_has_second_factor: boolean };

// An owner decides whether this company's owners and directors must sign in with a second step. It is on until an owner turns it off.
export function SecondStepSetting() {
  const { data, error, loading, reload } = useLoad(() => api<Setting>("/v1/security/second-factor"), []);
  const [asking, setAsking] = useState(false), [busy, setBusy] = useState(false), [fail, setFail] = useState(""), [note, setNote] = useState("");
  if (error && !data) return null; // Only owners can see this, and the page already says so for anyone else.
  if (loading && !data) return null;
  if (!data) return null;
  async function change(required: boolean) {
    setBusy(true); setFail(""); setNote("");
    try {
      await api("/v1/security/second-factor", { method: "POST", body: JSON.stringify({ required }) });
      setAsking(false); setNote(required ? "The second step is required again for owners and directors." : "The second step is now optional for this company."); reload();
    } catch (e) { const x = e as { message?: string; detail?: string }; setFail(`${x.message ?? "That did not work."}${x.detail ? ` ${x.detail}` : ""}`); }
    finally { setBusy(false); }
  }
  return (
    <section aria-labelledby="sf-h">
      <h2 id="sf-h">Second sign-in step</h2>
      <p>{data.required
        ? "Owners and directors of this company must sign in with a second step, such as an authenticator code or a security key."
        : "The second step is optional for this company. Owners and directors can get in with a password alone."}</p>
      {note && <p className="good" role="status">{note}</p>}
      {fail && <div className="error" role="alert">{fail}</div>}
      {data.required && !asking && <p><button className="quiet" onClick={() => { setNote(""); setAsking(true); }}>Make the second step optional</button></p>}
      {data.required && asking && (
        <div className="note-box" role="group" aria-label="Confirm making the second step optional">
          <p>Anyone who is an owner or director here will be able to get in with only a password. Your sign-in provider must also stop forcing the second step, or people will still be asked for it.</p>
          <p>
            <button className="act" disabled={busy} onClick={() => change(false)}>Yes, make it optional</button>{" "}
            <button className="quiet" disabled={busy} onClick={() => setAsking(false)}>Keep it required</button>
          </p>
        </div>
      )}
      {!data.required && (
        <>
          <p><button className="act" disabled={busy || !data.session_has_second_factor} aria-describedby={data.session_has_second_factor ? undefined : "sf-why"} onClick={() => change(true)}>Require the second step</button></p>
          {!data.session_has_second_factor && <p className="note" id="sf-why">You are signed in without a second step. Sign in again and complete it before switching this on, or it would lock you out.</p>}
        </>
      )}
    </section>
  );
}
