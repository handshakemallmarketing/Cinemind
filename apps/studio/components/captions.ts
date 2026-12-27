// WebVTT escapes &, < and > in cue text. The transcript is shown as plain text, so they are turned back into what was typed.
// "&amp;" is undone last so that a caption that really contains "&lt;" stays as typed.
const unescape = (t: string) => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

// The cues of a WebVTT file as plain text lines, for people who read captions rather than watch them.
export const cuesOf = (vtt: string) => vtt.trim().split(/\n\n+/).slice(1).map((c) => { const [, time, ...text] = c.split("\n"); return { time: (time ?? "").replace(/\.\d+/g, "").replace(" --> ", " to "), text: unescape(text.join(" ")) }; });
