# The 60-second placeholder fixture

`apps/api/test/fixture-60s.test.ts` rehearses the whole production path at film length using only
synthetic placeholder media. It is not a historical sequence and contains no evidence, people or places.

## What it uses
- Six 10-second picture clips, each a solid colour with a grid, made by FFmpeg test sources (red, lime, blue,
  yellow, cyan, magenta). Nothing is committed; the media is generated when the test runs.
- One 62-second sine tone as music, and six short sine tones standing in for narration.
- Six captions, each reading "PLACEHOLDER SCENE n". Every clip, track and caption is labelled PLACEHOLDER.

## What it proves
1. A screenplay of six scenes is approved shot by shot (creative approval, specification, take).
2. Each take runs as a simulated job at a zero budget. All six succeed, nothing is spent, no live provider is
   enabled, and the simulated jobs create no media (so the picture is the placeholder media, never a provider's).
3. A timeline of 1,440 frames (60 s at 24 fps) is saved: picture with each clip citing its take, music with gain,
   narration, and captions.
4. A private render builds the film locally. The film is 320x180, 24 fps, 1,440 frames, with sound of the right
   length, and each scene shows its own colour in order. It passes every technical check.
5. A rebuild from the saved inputs gives the identical file, and the manifest lists every source and take.

## What it does not prove
- Nothing about image or video quality from a real provider, since none is enabled.
- Nothing about Elmina or any historical content. That needs authorized material and review that do not exist yet.
- Reproducibility across different FFmpeg builds. The render record names the build that made each file.
