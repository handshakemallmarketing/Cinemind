export const FPS = 24;
const pad = (n: number) => String(n).padStart(2, "0");
// Hours:minutes:seconds:frames, the way an editor reads a position in a film.
export function timecode(frames: number, fps = FPS): string {
  const s = Math.floor(frames / fps);
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}:${pad(frames % fps)}`;
}
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const short = (id: string) => id.slice(0, 8);
export const when = (iso: string) => new Date(iso).toISOString().replace("T", " ").slice(0, 16) + " UTC";
