import { Problem } from "../problem";
import { sha, validateDoc, type Doc } from "../screenplay";

// What a writer is ever sent. This list is fixed here, shown on screen, and checked by a test:
// the script text, a fixed instruction and the screenplay shape. Nothing else leaves the system.
export const SENT_FIELDS = ["script_text", "instruction", "screenplay_shape"] as const;
export const INSTRUCTION_VERSION = "screenplay-draft-v1";
export const MAX_SCRIPT_CHARS = 200_000;

export type DraftRequest = { instruction_version: string; script_text: string; instruction: string; screenplay_shape: string };

const INSTRUCTION = "Turn the script into a screenplay made of scenes. Each scene has a heading, an optional summary, and beats. Each beat has a purpose, optional action, and optional dialogue lines. Keep the story of the script. Do not invent characters that the script does not name. Reply with the screenplay structure only.";
const SHAPE = "{ scenes: [{ heading, summary?, beats?: [{ purpose, action?, dialogue?: [{ speaker, text, parenthetical? }] }] }] } with at most 200 scenes, 50 beats per scene and 100 lines per beat.";

export function buildDraftRequest(scriptText: string): DraftRequest {
  if (typeof scriptText !== "string" || !scriptText.trim()) throw new Problem(422, "SCRIPT_EMPTY", "This film has no script text to draft from", "Save a script first, then ask for a draft.");
  if (scriptText.length > MAX_SCRIPT_CHARS) throw new Problem(422, "SCRIPT_TOO_LONG", `The script is longer than the ${MAX_SCRIPT_CHARS.toLocaleString("en-US")} characters a draft can use`, "Shorten the script, or write the screenplay by hand.");
  return { instruction_version: INSTRUCTION_VERSION, script_text: scriptText, instruction: INSTRUCTION, screenplay_shape: SHAPE };
}

export const requestHash = (r: DraftRequest) => sha(r);

// Plain text for "copy a request to use elsewhere": the same request a writer would get.
export const requestAsText = (r: DraftRequest) => `${r.instruction}\n\nShape: ${r.screenplay_shape}\n\nScript:\n${r.script_text}\n`;

// A reply is untrusted. It must fit the screenplay shape completely and have at least one scene;
// anything else is refused whole and nothing of it is kept.
export function checkDraftOutput(raw: unknown, baseRevision: number): { ok: true; doc: Doc } | { ok: false } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false };
  const scenes = (raw as { scenes?: unknown }).scenes;
  const checked = validateDoc({ base_revision: baseRevision, scenes });
  if (!checked.ok || checked.doc.scenes.length === 0) return { ok: false };
  return { ok: true, doc: checked.doc };
}
