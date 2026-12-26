export type Line = { id: string; speaker: string; text: string };
export type Beat = { id: string; purpose: string; action?: string; dialogue: Line[] };
export type Scene = { id: string; scene_id?: string; heading: string; summary?: string; beats: Beat[] };
export type Screenplay = { revision: number; source?: "manual" | "ai_draft" | "imported"; scenes: Scene[] };
