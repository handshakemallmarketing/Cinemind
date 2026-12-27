# Media verification

## What happens to an upload

1. The client asks for an upload and declares type, size and SHA-256.
2. After the file is sent, **complete** checks the bytes against the declaration and publishes them as an immutable blob. The upload is then saved as `quarantined` before anything decodes it.
3. A second transaction takes the upload's row lock, decodes the blob, and records the result. A verified file becomes an asset version with a `verified` evidence row. A bad file is `rejected` with a reason and never becomes an asset.
4. Completing again, or at the same moment, returns the saved result (HTTP 200, `replayed: true`). It never makes a second asset. If the server stops mid-way, the next completion resumes from `quarantined`.
5. The staged upload is removed after the transaction commits. The removal is recorded as a cleanup debt in the same transaction, so a crash or storage outage leaves a task for `POST /v1/assets/cleanup/reconcile` (owner or director, this company only).

## Decoder policy

The file must start with the right signature. FFmpeg is then forced to read it as the declared format with only the `file` protocol, and every stream is decoded to the end (`-xerror`).

| Type | Container | Allowed codecs | Other limits |
|---|---|---|---|
| image/png | png | png | 1 stream, at most 8192 px a side |
| image/jpeg | jpeg | mjpeg | 1 stream, at most 8192 px a side |
| video/mp4 | mov/mp4 | video h264, hevc, av1; audio aac, mp3 | at most 4 streams, at least 1 video, at most 600 s, no data or subtitle streams |
| audio/wav | wav | pcm_s16le, pcm_s24le, pcm_f32le, pcm_u8 | 1 stream, at most 3600 s |
| audio/mpeg | mp3 | mp3 | 1 stream, at most 3600 s |

Each verified record stores the FFmpeg and ffprobe versions and the streams, sizes and duration the tools actually found. A decoder upgrade does not change old records; run re-verification to add new evidence.

## Old media and re-verification

Migration `0014` adds a `legacy_unverified` evidence row for every asset version that existed before it. Nothing else about those rows changes. An asset version counts as verified only if its newest evidence row (ignoring `quarantined`) is `verified`.

Unverified media returns 409 `MEDIA_UNVERIFIED` from `GET /v1/assets/:id/url` and is refused as a character reference with 422. An owner or director can run `POST /v1/asset-versions/:id/reverify` to decode the stored blob again and append the result. `GET /v1/asset-versions/:id/verification` lists the evidence.

## Limits you should know about

- This is a subprocess with a timeout, address-space, CPU and process caps and a cleared environment. It is not an operating-system sandbox. A decoder vulnerability could still run with the API's privileges.
- MP4 files can point at other local files. The `file` protocol is allowed, and the decode output is discarded, but this is a read-exposure risk until decoding runs in an isolated worker with no access to other data.
- Decoding currently holds a database connection and a row lock for up to 60 seconds per upload.
- Only the local-disk storage adapter exists. A production object-store adapter must provide `withLocalFile` by copying the blob to a private temporary file.
- A file that decodes cleanly is well formed. That does not make its content appropriate or licensed.
