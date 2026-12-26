import { Problem } from "../problem";
import { sha } from "../screenplay";
import { ANGLES, MOVEMENTS, SHOT_SIZES } from "../shot-spec";

// What a writer is ever sent when it is asked for shots. This list is fixed here, shown on screen, and checked by a test:
// the text of the scenes, a fixed instruction and the shot shape. Nothing else leaves the system.
export const SUGGEST_SENT_FIELDS = ["scenes", "instruction", "shot_shape"] as const;
export const SUGGEST_INSTRUCTION_VERSION = "shot-suggest-v1";
export const MAX_SUGGEST_CHARS = 200_000;
export const MIN_FRAMES = 24, MAX_FRAMES = 720; // one to thirty seconds at 24 frames a second
export const MAX_SHOTS_PER_SCENE = 12, MAX_SHOTS_TOTAL = 300, MAX_NOTE_CHARS = 300;

export type SceneText = { scene_id: string; heading: string; beats: { action: string }[] };
export type SuggestRequest = { instruction_version: string; scenes: SceneText[]; instruction: string; shot_shape: string };

const INSTRUCTION = "For each scene, suggest how to cover it as a short list of shots. For each shot give its length in frames at 24 a second, a shot size, a camera angle, a camera movement and a short note saying what it shows. Use only what is in the scene. Do not invent characters or events.";
const SHAPE = `{ scenes: [{ scene_id, shots: [{ frames, shot_size, angle, movement, note }] }] } with ${MAX_SHOTS_PER_SCENE} shots at most per scene, frames from ${MIN_FRAMES} to ${MAX_FRAMES}, shot_size one of ${SHOT_SIZES.join("/")}, angle one of ${ANGLES.join("/")}, movement one of ${MOVEMENTS.join("/")}, and a note of at most ${MAX_NOTE_CHARS} characters.`;

export const textLength = (scenes: SceneText[]) => scenes.reduce((n, s) => n + s.heading.length + s.beats.reduce((m, b) => m + b.action.length, 0), 0);

export function buildSuggestRequest(scenes: SceneText[]): SuggestRequest {
  if (!Array.isArray(scenes) || scenes.length === 0) throw new Problem(422, "NO_SCENES", "There are no scenes without shots to suggest for", "Every scene already has shots, or the film has no screenplay yet.");
  if (textLength(scenes) > MAX_SUGGEST_CHARS) throw new Problem(422, "TEXT_TOO_LONG", `The scenes are longer than the ${MAX_SUGGEST_CHARS.toLocaleString("en-US")} characters a suggestion can use`, "Add shots to some of the scenes by hand first, then ask again for the rest.");
  return { instruction_version: SUGGEST_INSTRUCTION_VERSION, scenes, instruction: INSTRUCTION, shot_shape: SHAPE };
}

export const suggestRequestHash = (r: SuggestRequest) => sha(r);

const words = (s: string) => s.replace(/_/g, " ");
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A reply is untrusted. Every scene that was asked about must be answered once and no other, every shot must fit its limits,
// and anything else is refused whole: nothing of it is kept. The framing goes into the one note a shot keeps.
export function checkSuggestOutput(raw: unknown, asked: string[]): { ok: true; shots: { scene_id: string; frames: number; note: string }[] } | { ok: false } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false };
  const scenes = (raw as { scenes?: unknown }).scenes;
  if (!Array.isArray(scenes) || scenes.length !== asked.length) return { ok: false };
  const want = new Set(asked.map((a) => a.toLowerCase())), seen = new Set<string>();
  const out: { scene_id: string; frames: number; note: string }[] = [];
  for (const sc of scenes) {
    if (typeof sc !== "object" || sc === null) return { ok: false };
    const id = (sc as { scene_id?: unknown }).scene_id, shots = (sc as { shots?: unknown }).shots;
    if (typeof id !== "string" || !UUID.test(id) || !want.has(id.toLowerCase()) || seen.has(id.toLowerCase())) return { ok: false };
    seen.add(id.toLowerCase());
    if (!Array.isArray(shots) || shots.length < 1 || shots.length > MAX_SHOTS_PER_SCENE) return { ok: false };
    for (const s of shots) {
      if (typeof s !== "object" || s === null) return { ok: false };
      const { frames, shot_size, angle, movement, note } = s as Record<string, unknown>;
      if (typeof frames !== "number" || !Number.isInteger(frames) || frames < MIN_FRAMES || frames > MAX_FRAMES) return { ok: false };
      if (typeof shot_size !== "string" || !(SHOT_SIZES as readonly string[]).includes(shot_size)) return { ok: false };
      if (typeof angle !== "string" || !(ANGLES as readonly string[]).includes(angle)) return { ok: false };
      if (typeof movement !== "string" || !(MOVEMENTS as readonly string[]).includes(movement)) return { ok: false };
      if (typeof note !== "string" || !note.trim() || note.length > MAX_NOTE_CHARS) return { ok: false };
      out.push({ scene_id: id.toLowerCase(), frames, note: `${sentence(words(shot_size))}, ${words(angle)}, ${movement}. ${note.trim()}` });
    }
  }
  return out.length > MAX_SHOTS_TOTAL ? { ok: false } : { ok: true, shots: out };
}
