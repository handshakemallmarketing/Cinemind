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

## The store: Cloudflare R2 (increment 34)

`apps/api/src/r2-client.ts` is the thin wrapper that maps the six calls onto R2 through the AWS S3 library (`@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`, both pinned to one exact version). It adds `If-None-Match: *` and the SHA-256 to every permanent-copy upload, reads a 412 answer as "name already taken", and makes upload links that sign the exact size and type. Settings come from four environment variables, `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`; a wrong or missing one is reported by name and never by value.

Why R2: its documentation covers the create-only upload and says concurrent creates of one new name let at most one succeed. I did not find its documentation on the checksum check, and I did not compare prices.

## What it does not do

- **Start-up against real R2 is not shown.** `main.ts` uses R2 when the four `R2_*` settings are set (and not `STORE_DIR`; both is refused), asks the bucket once at start, and stops with a plain sentence if it is not found, the key is refused or it cannot be reached. The settings rules and the sentences are tested without a network; the start itself, against a real bucket, has not been run. Without the R2 settings the server keeps using the folder.
- **Not proven against R2.** `apps/api/test/r2-live.test.ts` holds six tests that show the two behaviours the design depends on (create-only, store-side checksum) plus upload and download links, against a real bucket. They have never run, because no bucket exists; without the four settings they are skipped, and a skip proves nothing. The 15 tests that do run every time use no network and check what the client sends and how it reads the store's answers.
- **No lifecycle rules, encryption settings, bucket policy, retention or cross-region copy.** Those are bucket configuration, and they are the owner's to decide.
- **No backup or restore rehearsal.** That is a separate open item.
- **Browser playback is unchanged.** Signed download links exist, but the film preview in the studio still fetches the whole file (CM-PF-F2).

## What the owner decides

The store is chosen: R2 (decision CM-002-INC34-01). What is still the owner's, and what I will not do for them:

1. **Make a bucket for testing** in the Cloudflare dashboard. Leave public access off.
2. **Make an access key limited to that bucket** (read and write on that one bucket, nothing account-wide). Keep it out of chat and out of the repository.
3. **Run the live test** with the four settings in your own terminal, from the repository folder: `R2_ACCOUNT_ID=… R2_BUCKET=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… pnpm vitest run apps/api/test/r2-live.test.ts`. It writes only under a random company id and deletes what it made. Send me the result, including any failure.
4. **Before the studio uploads from the browser**, the bucket will need a cross-origin rule that allows PUT and GET from the studio's address. That is a bucket setting and is not done or tested yet.
5. Lifecycle rules (for example, clearing abandoned uploads), encryption settings, retention and a separate production bucket and key.
