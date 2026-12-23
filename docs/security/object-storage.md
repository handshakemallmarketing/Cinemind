# Object-store adapter (increment 23)

`apps/api/src/object-storage.ts` is the storage for a private bucket (S3 or anything that speaks it). It does the same job as the local-folder storage used in development, and the same 26-check contract test (`storage-contract.test.ts`) is run against both, so the rest of the system cannot tell them apart.

## What it promises

- **An upload is read once, into a private file, and that file is what is checked and published.** A rewrite of the upload after the check cannot change what becomes the permanent copy. A test rewrites the upload the instant after it is read, and the permanent copy is still the checked bytes.
- **A permanent copy is named by its own SHA-256 and created only if the name is free.** It can never be replaced. If the name is already taken it must hold exactly those bytes; anything else is an error ("immutable blob integrity conflict"), not an overwrite.
- **Every blob read back into the machine is checked against the hash in its name** before a decoder sees it, so a store that returns the wrong bytes is caught.
- **Private copies made for decoding are removed** whether the decoder succeeds, fails or crashes.
- Uploads are signed only for upload names, downloads only for permanent names, removal only for uploads, and nothing crosses from one company's space to another's. Links last 300 seconds and are limited to one name, one size and one type.

## How it is built

The adapter talks to the store through six calls (`head`, `getStream`, `putIfAbsentFromFile`, `delete`, `presignPut`, `presignGet`). `putIfAbsentFromFile` must be a conditional create (S3: `If-None-Match: *`) and must ask the store to check the checksum as it receives the bytes. Tests use an in-memory stand-in that behaves that way, including letting someone with the upload link overwrite an upload.

## What it does not do

- **No real client.** I have not written the thin wrapper that maps those six calls onto a real store, and I have not added an AWS SDK. Nothing connects to any bucket, no bucket or credential exists, and nothing selects this adapter: the server and the development entry point still use the local folder.
- **Not proven against a real store.** The conditional create and the store-side checksum are the two behaviours the whole design depends on. They are specified, and the stand-in models them, but a real store has to be shown to do them (S3 and Cloudflare R2 are documented to, but that is documentation, not a test).
- **No lifecycle rules, encryption settings, bucket policy, retention or cross-region copy.** Those are bucket configuration, and they are the owner's to decide.
- **No backup or restore rehearsal.** That is a separate open item.
- **Browser playback is unchanged.** Signed download links exist, but the film preview in the studio still fetches the whole file (CM-PF-F2).

## What the owner decides

Which store (and whether R2, S3 or another), the bucket and its access rules, and who creates the credentials. I will not create buckets or credentials.
