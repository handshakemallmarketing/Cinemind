export type Line = { id: string; speaker: string; text: string };
export type Beat = { id: string; purpose: string; action?: string; dialogue: Line[] };
export type Scene = { id: string; scene_id?: string; heading: string; summary?: string; beats: Beat[] };
export type Provenance = { source: "ai_draft" | "imported"; revision_no: number; reviewed: boolean; reviewed_at: string | null; reviewed_by_you: boolean; can_review: boolean };
export type Screenplay = { revision: number; source?: "manual" | "ai_draft" | "imported"; provenance?: Provenance | null; scenes: Scene[] };
