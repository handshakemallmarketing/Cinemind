# Private render: how it is built and what it does not do

A private render turns one saved timeline revision into an MP4 using only the local FFmpeg and the
stored source files. It does not call a generation provider, spend credits or use the network.

## What decides the bytes
- The saved revision and the media it froze (checksum, size, verification record).
- A fixed profile (`cm.render.v1`): one thread, bit-exact flags, stripped metadata, H.264 and AAC in MP4.
- The filter plan itself. Its hash and the FFmpeg version are stored with every render, so a rebuild can
  be compared. A rebuild on the same FFmpeg build gives the same file; a different FFmpeg build may not,
  and the record shows which build made which file.

## Before a render starts
The policy engine decides (`private_render`: owner, director or editor on the project). Every source must
still pass its media checks and still match the checksum saved with the revision; the stored file is
hashed again before FFmpeg opens it. A mismatch is recorded as a failed render, never trusted.

## Technical checks on the result
The film is fully decoded again by the same decoder policy used for uploads, then checked for picture
size, exact frame count, 24 frames per second, a sound track of the right length, peak level (clipping or
near silence) and planned black picture. A film that fails a check is kept as evidence but no link to it is given.

## Privacy
The output is stored under the company's private blob namespace, named by its checksum, and is only
reachable through a short-lived link from a route that checks company and project access.

## Limits (be honest about these)
- FFmpeg runs as a subprocess with a time, CPU, memory and file-size limit and a cleared environment. It is
  not an OS sandbox. Production should run renders in an isolated worker (same open item as media decoding).
- Renders happen inside the API process, at most two at a time, up to 40 clips, 16 source files and 10 minutes.
- Picture clips contribute picture only; sound comes from audio tracks. Later tracks are laid over earlier ones.
- Captions are delivered as WebVTT beside the film, not burned into the picture.
- No transitions, effects, colour, speed change or stills yet. Output size comes from the timeline.
- This is a review render, not a final export. Final export needs approvals that do not exist yet.
