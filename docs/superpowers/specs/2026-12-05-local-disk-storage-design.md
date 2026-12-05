# Local disk storage for large-file uploads (dev-only)

**Date:** 2026-12-05
**Status:** approved 2026-12-05
**Review surface:** published separately as an HTML page

## Intent and why

Large PDFs cannot be tested on a local machine today. The app's large-file
path runs through Vercel Blob Storage, and without a `BLOB_READ_WRITE_TOKEN`
the client refuses any file over 4 MB (`app/page.tsx:189`, `needsBlob`).

The 4 MB ceiling is a Vercel serverless request-body limit, not a limit of
this app. Verified on 2026-12-05: a 9.5 MB PDF POSTed directly to
`/api/convert` on a local `next start` server returned 200 and a valid EPUB.
The server was never the problem; the client gate is.

The goal is to convert large PDFs locally **through the same two-step
upload-then-convert path production uses**, so that what gets exercised
locally is the code that actually ships. A direct-POST shortcut would lift
the limit but would test a path production never takes.

## Goals

- Convert PDFs well over 4 MB on a local dev server.
- Exercise the same upload → reference → convert → cleanup sequence as the
  Vercel Blob path.
- Zero configuration. Working on a fresh clone with no `.env.local` is the
  normal case, not a special one.
- Leave the deployed Vercel behaviour, including its error messages,
  byte-for-byte unchanged.

## Non-goals

- Replacing Vercel Blob in production. Blob remains the production backend.
- Supporting self-hosted deployment on the disk backend. See anti-goals.
- Changing the conversion logic in `lib/pdf-to-epub.ts`. Untouched.
- Changing the ≤ 4 MB direct-POST path. Untouched.

## Anti-goals

Things that would make this a failure even if large PDFs converted:

- **Shipping a disk backend reachable in production.** This backend is
  selected only when no Blob token is present. On Vercel, a missing token
  must continue to produce today's "add Blob Storage" message, never a
  silent fallback to a filesystem that is read-only and non-persistent
  across invocations.
- **Weakening the production error path.** A Vercel deploy without Blob
  must not start accepting 10 MB uploads that die at the platform edge
  with an opaque 413.
- **Writing security code that cannot be exercised.** Dev-only means the
  threat model is "my own laptop". Auth on file references, disk quotas and
  TTL sweeps belong to a production-capable backend, and building them here
  would be untestable ceremony.

## Constraints

- `@vercel/blob/client`'s `upload()` streams browser → Vercel directly and
  reports progress via `onUploadProgress`. A disk backend cannot reuse it;
  the browser must POST to our own server instead.
- `fetch()` gives no upload progress. Preserving the existing progress bar
  on the disk path requires `XMLHttpRequest`.
- `next start` ignores `maxDuration`; the binding local timeout is the
  client's 100 s abort at `app/page.tsx:97`.
- Environment detection uses `process.env.VERCEL`, set by Vercel in build
  and runtime environments.

## Approaches considered

**A. Server-reported size limit.** `/api/upload` GET returns a
`maxDirectBytes` the client obeys: 4 MB on Vercel, unlimited locally. Small
and correct, but large local files would take the direct-POST path, which
is not the path production takes — so large-file handling would still be
untested where it matters.

**B. Env var override.** `NEXT_PUBLIC_MAX_DIRECT_MB` in `.env.local`. Same
path-fidelity problem as A, plus a knob that can be set wrongly in
production.

**C. Local filesystem storage backend.** *(chosen)* Introduce a storage
interface with two implementations — Vercel Blob and local disk — selected
by environment. Local large-file uploads go through the same two-step flow
as production. More work than A or B, and the chosen dev-only scope keeps
that cost bounded.

C was chosen for path fidelity: the point of testing large PDFs locally is
to test the large-file code path, and A and B bypass it.

## Design

### The key simplification

The current flow stores a file, gets back a **public URL**, and
`/api/convert` does `fetch(blobUrl)` to retrieve the bytes
(`app/api/convert/route.ts:62`).

A disk backend does not need a URL, and so needs no route to serve files.
`/api/convert` runs in the same process that wrote the file, so it reads
the bytes straight off disk. The URL therefore generalises to an **opaque
storage reference** — a string only the storage layer interprets.

- Blob backend: the reference is the existing public blob URL.
- Disk backend: the reference is `disk:<uuid>`.

This removes an entire file-serving route from the design, along with the
server fetching from itself.

### Storage interface

New `lib/storage/index.ts`:

```ts
export type StorageMode = 'blob' | 'disk'

export class StorageReadError extends Error {}

export interface Storage {
  mode: StorageMode
  write(stream: ReadableStream, fileName: string): Promise<string>  // -> ref
  read(ref: string): Promise<Buffer>
  remove(ref: string): Promise<void>
}

export function getStorage(): Storage | null
```

`lib/storage/blob.ts` wraps today's behaviour: `read` is `fetch(ref)`,
`remove` is `del(ref)`. Its `write` throws — Blob uploads go browser →
Vercel directly and never pass through this server. The asymmetry is
real, not an oversight, and the type makes it explicit.

`write` belongs on the interface so that the temp directory, the uuid
and the `disk:` reference format all live inside `lib/storage/disk.ts`.
If the upload route constructed paths itself, the traversal guarantee
below would be split across two files and stop being structural.

**Read failures keep today's two distinct messages.** `read` throws
`StorageReadError` when the bytes cannot be retrieved, and anything else
on a genuine failure. `/api/convert` catches `StorageReadError` and
returns today's 500 `"Failed to retrieve uploaded file"`
(`app/api/convert/route.ts:62-65`); every other throw keeps producing
`"Conversion failed: …"`. Without this split, a `read` that merely
rejects would collapse two Vercel-visible messages into one, against the
goal of leaving deployed behaviour unchanged.

`lib/storage/disk.ts` stores files under
`os.tmpdir()/pdf-epub-uploads/<uuid>.pdf`. Outside the repo, so no
`.gitignore` change and no risk of a stray PDF being committed.

**Reference validation (builder's call, not a security boundary).** `read`
and `remove` accept only `/^disk:[0-9a-f-]{36}$/` and join the uuid to the
upload directory. Two lines, and it makes path traversal structurally
impossible rather than relying on the dev-only scope. Cheap, so worth doing.

### Backend selection

```ts
const diskAllowed =
  process.env.LOCAL_DISK_STORAGE === '1' ||
  (process.env.NODE_ENV !== 'production' && !process.env.VERCEL)

mode = BLOB_READ_WRITE_TOKEN ? 'blob' : diskAllowed ? 'disk' : null
```

A token always wins, so local-with-token still selects blob and the
production path stays testable locally for anyone who runs
`vercel env pull`.

The first draft keyed this on `process.env.VERCEL` alone, which was wrong:
that variable is unset on *any* non-Vercel host, so a token-less deploy to
a VPS, Fly or Railway would have silently selected disk in production —
the anti-goal reached through the stated rule. `NODE_ENV` closes that: a
production build cannot select disk unless someone sets the flag on
purpose.

`LOCAL_DISK_STORAGE=1` exists because `next start` runs with
`NODE_ENV=production`. Without the flag, `npm start` would be the one local
setup where this feature does not work — and that is the setup the 9.5 MB
measurement was taken on.

The `!process.env.VERCEL` clause keeps `vercel dev` honest. Vercel sets
`VERCEL=1` under `vercel dev` while `NODE_ENV` stays `development`, so
without this clause `vercel dev` would get disk mode and stop reproducing
the platform limit it exists to reproduce. With it, `vercel dev` behaves
like the deployment; the flag still overrides for anyone who wants
otherwise.

| | token present | token absent |
|---|---|---|
| `next dev` | blob | **disk** |
| `next start`, flag set | blob | **disk** |
| `next start`, no flag | blob | unavailable (today's error) |
| `vercel dev` | blob | unavailable (today's error) |
| Vercel / any production host | blob | unavailable (today's error) |

### API changes

**`GET /api/upload`** returns `{ mode }`, where `mode` is
`'blob' | 'disk' | null`.

The first draft said `configured` would be retained "so the existing client
check keeps working", which was self-contradicting: `configured` means
"token present", and the existing check it feeds — `needsBlob` at
`app/page.tsx:189` — is precisely what has to change, since it disables the
Convert button for every file over 4 MB. Left as-is, disk mode would be
unreachable through the UI and the feature would ship dead. `configured` is
dropped; this payload is internal to this app's own client and server, so
nothing external depends on it.

**`POST /api/upload`** branches on mode:
- blob — today's `handleUpload` handshake, unchanged.
- disk — rejects anything not `.pdf` and caps the upload at **200 MB**,
  both mirroring `onBeforeGenerateToken` (`app/api/upload/route.ts:26-30`),
  then writes the file and returns `{ ref: 'disk:<uuid>' }`.

  The body is **streamed** to disk rather than read through
  `request.formData()`. A 200 MB multipart parse buffers the file twice in
  memory and would OOM the dev server with an opaque crash — the exact
  failure this change exists to avoid. Streaming also lets the byte counter
  abort the write the moment it passes 200 MB, deleting the partial file.
  This settles the multipart-vs-raw question the first draft left open:
  filename, title and author travel as query parameters or headers, and the
  raw body is the PDF.

**`POST /api/convert`** JSON body takes `storageRef` in place of `blobUrl`.
It calls `storage.read(ref)` instead of `fetch`, and `storage.remove(ref)`
in place of `del` on both the success and failure paths, preserving today's
fire-and-forget `.catch(() => {})` semantics.

`blobUrl` is an internal field between this app's own client and server, so
renaming it breaks nothing external. The multipart direct-POST branch of
`/api/convert` is untouched.

### Client changes

`app/page.tsx`:

- Replace `blobConfigured: boolean | null` with `mode: StorageMode | null`.
- Large-file branch condition becomes `mode !== null && size > MAX_DIRECT_BYTES`.
- In `'blob'` mode, keep `upload()` exactly as now.
- In `'disk'` mode, POST the file to `/api/upload` via `XMLHttpRequest`,
  feeding `xhr.upload.onprogress` into `setProgress` so the progress bar
  behaves identically to the Blob path.
- The over-4 MB error at `app/page.tsx:143` fires only when `mode === null`
  — i.e. on Vercel without Blob, which is exactly where it is true today.
- `MAX_DIRECT_BYTES` stays 4 MB in both modes, so small files still take the
  direct path and both paths stay exercised locally.
- The banner at `app/page.tsx:199-203` ("Direct upload mode — files up to
  4 MB supported") is false in disk mode. It shows only when `mode === null`.
  In disk mode it is replaced with a note that uploads are stored on local
  disk and no size cap applies. The `mode === null` wording is untouched,
  since that is the Vercel string the goals pin.

### Timeout

The 100 s client abort at `app/page.tsx:97` will cut off large local
conversions. Blob mode keeps 100 s unchanged.

Disk mode raises it to **10 minutes** rather than disarming it. Removing
the abort entirely would be a trap: `Reset` is disabled while `busy`
(`app/page.tsx:322`), so a wedged conversion with no timeout leaves the UI
stuck until a page reload, with no way out. A long ceiling keeps the escape
hatch for one line of change, where a Cancel button would be a materially
larger piece of work for a dev-only tool.

The timeout message at `app/page.tsx:170` ("check your Vercel plan limits")
is wrong locally. In disk mode it should name the real cause: the
conversion exceeded 10 minutes.

### Cleanup

`remove` deletes the temp file, called on both outcomes as today. A crash
between upload and convert leaks one temp file in the OS temp directory,
which the OS reclaims. A TTL sweep is deliberately out of scope per the
anti-goals.

## Left to the builder

- Multipart vs raw-body for the disk upload POST. Multipart matches the
  existing direct path and reuses `request.formData()`; raw body streams
  more cleanly. Either is fine.
- Whether `lib/storage/blob.ts` imports `@vercel/blob` lazily, mirroring
  the dynamic `require` used for `sharp` (`lib/pdf-to-epub.ts:106`).
- Test shape. Minimum bar: a >4 MB PDF converts end-to-end through the
  browser UI in disk mode, with the progress bar advancing.

## Verification

Done when, with no `.env.local` present, a PDF of roughly 10 MB selected in
the browser converts to a valid, openable EPUB via the two-step disk path
with the progress bar advancing, and `vercel env pull` + restart still
routes through Blob unchanged.

Use whatever port the dev server picks; port 3100 in the earlier
measurement was an ad-hoc flag, not a project setting. `npm run dev` is
bare `next dev`.
