"use client";
import type { ReactNode } from "react";

export type Problem = { path: string; message: string };
export const fieldId = (path: string) => `f${path.replace(/\//g, "-")}`;
export const errorsFor = (problems: Problem[], path: string) => problems.filter((p) => p.path === path).map((p) => p.message);

// A labelled text box that shows the server's complaint about it right beside it and announces it to screen readers.
export function TextField(props: { label: string; path: string; value: string; onChange: (v: string) => void; problems: Problem[]; multiline?: boolean; hint?: string; type?: "text" | "number"; min?: number; step?: number; disabled?: boolean; narrow?: boolean }) {
  const id = fieldId(props.path), errs = errorsFor(props.problems, props.path), eid = `${id}-err`;
  const common = { id, value: props.value, disabled: props.disabled, "aria-invalid": errs.length > 0 || undefined, "aria-describedby": [errs.length ? eid : "", props.hint ? `${id}-hint` : ""].filter(Boolean).join(" ") || undefined, onChange: (e: { target: { value: string } }) => props.onChange(e.target.value) };
  return (
    <div className={`field ${props.narrow ? "narrow" : ""}`}>
      <label htmlFor={id}>{props.label}</label>
      {props.multiline ? <textarea rows={2} {...common} /> : <input type={props.type ?? "text"} min={props.min} step={props.step} {...common} />}
      {props.hint && <span className="note" id={`${id}-hint`}>{props.hint}</span>}
      {errs.length > 0 && <span className="field-error" id={eid}>{errs.join(" ")}</span>}
    </div>
  );
}

// Everything the server refused, in one place, each linking to the box it is about.
export function ProblemSummary({ problems, describe }: { problems: Problem[]; describe: (path: string) => string }) {
  if (problems.length === 0) return null;
  return (
    <div className="error" role="alert">
      <strong>{problems.length === 1 ? "One thing needs fixing before this can be saved." : `${problems.length} things need fixing before this can be saved.`}</strong>
      <ul>{problems.map((p, i) => <li key={i}><a href={`#${fieldId(p.path)}`}>{describe(p.path)}</a>: {p.message}</li>)}</ul>
    </div>
  );
}

export function Toolbar({ children, label }: { children: ReactNode; label: string }) { return <div className="toolbar" role="group" aria-label={label}>{children}</div>; }
