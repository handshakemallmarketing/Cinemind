# Studio screens on persisted data (CM-002 Phase F, first increment)

The studio now reads saved work and shows it. It does not yet edit it, except for the script text that was already editable.

## Screens
| Screen | Reads | Shows |
|---|---|---|
| Script | script versions | The written script, its versions and what would go stale if it changed (as before). The editor stays disabled until the script has loaded, so a late load can never overwrite typing. |
| Screenplay | `GET /v1/projects/:id/screenplay` | Scenes, beats and lines set like a script. |
| Shots | `GET /v1/projects/:id/shots` and the screenplay | Each shot by scene with its length (timecode and frames), what it is for, framing, each take and where that take's job stands. |
| Timeline | timeline revisions, compare, shots | Any saved revision drawn to scale in lanes (picture, sound, captions), with a ruler in timecode. Selecting a clip shows its position, length, source and take. Picture problems and ordinary gaps are listed separately, each naming the track and position. A button renders the revision. |
| Renders | renders, the film route | Each render with its technical checks in plain words, the film itself, captions as text, and a button that renders again to show the film is identical. |

Every project screen carries a status strip: "Simulated only", whether live providers are on, and what has been spent.

## How honesty is shown
Anything simulated or placeholder is **hatched**, a diagonal test-pattern texture, so it can be seen and not only read. A timeline clip is hatched when the take it cites has a simulated job; a job label always says "Simulated". Colours tell kinds of material apart on the timeline, but state is always also written in words ("Passed", "Needs a look", "Failed").

## New read-only routes this needed
- `GET /v1/projects/:id/shots`: every shot with its newest specification and each take's job state. Same project check as every other read; it cannot start, retry or cancel work.
- `GET /v1/projects/:id/renders/:rid/film`: the finished film for the preview. It uses the same project check, refuses a film that failed its checks or never existed, and compares the stored bytes with the recorded checksum before sending anything (a mismatch answers `FILM_CHANGED` and sends no film). Films over 64 MB are not previewed this way.

## Development server
The dev API now runs a worker loop for simulated jobs so the shot board shows finished takes. It can reach only the simulated provider, whose spend ceiling is zero. A browser test can name the media folder (`DEV_STORE_DIR`) so it can place placeholder media where the API reads it; that folder is emptied at every start of the isolated dev server.

## What this does not do
- No editing screens for the screenplay, shots or timeline. These are still saved through the API.
- The film is fetched whole and played from memory. It suits placeholder and short films; a storage adapter with browser links is the way to watch a long one.
- Sign-in is still the development session. Real authentication, service identities and revocation are not built.
- Nothing here changes what M2 certification needs. M2 is still NOT CERTIFIED.
