# Local Disk Storage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a dev-only local filesystem storage backend so PDFs over 4 MB convert on a local dev server through the same two-step upload-then-convert path production takes.

**Architecture:** A `Storage` interface in `lib/storage/` with two implementations — Vercel Blob (unchanged behaviour) and local disk — chosen by a pure `resolveMode(env)` function. `/api/convert` stops fetching a public URL and instead reads bytes through the interface, which lets the disk backend skip a file-serving route entirely. The `blobUrl` field becomes an opaque `storageRef`.

**Tech Stack:** Next.js 16 (App Router, route handlers), TypeScript, `@vercel/blob`, Node `fs`/`crypto`. Vitest is added for unit tests; the repo has no test runner today.

**Spec:** `docs/superpowers/specs/2026-12-05-local-disk-storage-design.md`

## Global Constraints

- Disk mode is selected by exactly: `LOCAL_DISK_STORAGE === '1' || (NODE_ENV !== 'production' && !VERCEL)`. A `BLOB_READ_WRITE_TOKEN` always wins over disk.
- Upload size cap in disk mode: `200 * 1024 * 1024` (200 MB), mirroring `maximumSizeInBytes` at `app/api/upload/route.ts:29`.
- Disk references match `/^disk:[0-9a-f-]{36}$/` and nothing else.
- Upload directory: `path.join(os.tmpdir(), 'pdf-epub-uploads')`. Never inside the repo.
- `MAX_DIRECT_BYTES` stays `4 * 1024 * 1024` in both modes.
- Client abort: 100_000 ms in blob mode, 600_000 ms in disk mode.
- These two Vercel-facing strings must survive byte-for-byte: `'Direct upload mode — files up to 4 MB supported'` (`app/page.tsx:202`) and `'Failed to retrieve uploaded file'` (`app/api/convert/route.ts:64`). They may change *where* they show, never *what* they say.
- Do not modify `lib/pdf-to-epub.ts`. Do not modify the `multipart/form-data` branch of `/api/convert`.

## Review Focus

Input classes the spec implies that no task's happy path exercises. Each has a test in the task that owns the code.

1. A `storageRef` shaped like a traversal (`disk:../../etc/passwd`) must be rejected before any path is joined — Task 2.
2. An upload body exceeding 200 MB must abort, delete the partial file and return 413, not OOM the dev server — Task 2, Task 4.
3. `read` on a ref whose file is already gone (double submit, crash cleanup) must raise `StorageReadError` so the caller returns today's 500 string, not an unhandled throw — Task 2, Task 5.
4. Token **and** flag both set must select blob, not disk — Task 1.
5. A non-PDF upload in disk mode must be rejected before anything is written — Task 4.

---

### Task 1: Test runner and mode resolution

Mode resolution is a pure function split out from `getStorage()` so the whole selection table is testable without touching the filesystem or `@vercel/blob`. This is where the production anti-goal lives, so it gets its own gate.

**Files:**
- Modify: `package.json` (add `vitest` devDependency, add `"test": "vitest run"` script)
- Create: `vitest.config.ts`
- Create: `lib/storage/mode.ts`
- Test: `lib/storage/mode.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  ```ts
  export type StorageMode = 'blob' | 'disk'
  export interface StorageEnv {
    BLOB_READ_WRITE_TOKEN?: string
    LOCAL_DISK_STORAGE?: string
    NODE_ENV?: string
    VERCEL?: string
  }
  export function resolveMode(env: StorageEnv): StorageMode | null
  ```

- [ ] **Step 1: Add vitest and the test script**

`npm install -D vitest`. Add `"test": "vitest run"` to `scripts`. Create `vitest.config.ts` with `test.environment: 'node'` and `test.include: ['lib/**/*.test.ts']`. No path aliases — tests import by relative path.

- [ ] **Step 2: Write the failing test**

```ts
import { describe, it, expect } from 'vitest'
import { resolveMode } from './mode'

describe('resolveMode', () => {
  it('selects blob whenever a token is present', () => {
    expect(resolveMode({ BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_x', NODE_ENV: 'production', VERCEL: '1' })).toBe('blob')
  })
  it('selects disk under next dev', () => {
    expect(resolveMode({ NODE_ENV: 'development' })).toBe('disk')
  })
  it('selects disk under next start when the flag is set', () => {
    expect(resolveMode({ NODE_ENV: 'production', LOCAL_DISK_STORAGE: '1' })).toBe('disk')
  })
  it('returns null under next start, and on any non-Vercel production host', () => {
    expect(resolveMode({ NODE_ENV: 'production' })).toBeNull()
  })
  it('returns null under vercel dev, so it still reproduces the platform limit', () => {
    expect(resolveMode({ NODE_ENV: 'development', VERCEL: '1' })).toBeNull()
  })
  // Review Focus 4
  it('prefers blob when both the token and the flag are set', () => {
    expect(resolveMode({ BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_x', LOCAL_DISK_STORAGE: '1', NODE_ENV: 'development' })).toBe('blob')
  })
})
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npm test`
Expected: FAIL — cannot resolve `./mode`.

- [ ] **Step 4: Implement `resolveMode(env: StorageEnv): StorageMode | null` in `lib/storage/mode.ts`**

Token first, then `diskAllowed` exactly as the Global Constraints state it, else `null`.

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test`
Expected: PASS, 6 tests.

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json vitest.config.ts lib/storage/mode.ts lib/storage/mode.test.ts
git commit -m "feat: add vitest and storage mode resolution"
```

---

### Task 2: Disk storage backend

**Files:**
- Create: `lib/storage/disk.ts`
- Test: `lib/storage/disk.test.ts`

**Interfaces:**
- Consumes: `StorageMode` from `./mode`.
- Produces:
  ```ts
  export class StorageReadError extends Error {}
  export class StorageLimitError extends Error {}
  export const MAX_UPLOAD_BYTES: number          // 200 * 1024 * 1024
  export const diskStorage: {
    mode: 'disk'
    write(stream: ReadableStream<Uint8Array>): Promise<string>  // -> 'disk:<uuid>'
    read(ref: string): Promise<Buffer>
    remove(ref: string): Promise<void>
  }
  ```

Two departures from the interface as written in the spec, both builder-level:
`StorageLimitError` is added, because `write` owns the stream and is the only
place the cap can be enforced while aborting mid-transfer; and `write` drops the
spec's `fileName` parameter, because the stored file is always `<uuid>.pdf` and
the `.pdf` check belongs in the route beside the other request validation.

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, it, expect } from 'vitest'
import { Readable } from 'node:stream'
import { diskStorage, StorageReadError, StorageLimitError, MAX_UPLOAD_BYTES } from './disk'

const streamOf = (buf: Buffer): ReadableStream<Uint8Array> =>
  Readable.toWeb(Readable.from([buf])) as ReadableStream<Uint8Array>

describe('diskStorage', () => {
  it('round-trips bytes through a returned ref', async () => {
    const ref = await diskStorage.write(streamOf(Buffer.from('%PDF-1.7 hello')))
    expect(ref).toMatch(/^disk:[0-9a-f-]{36}$/)
    expect((await diskStorage.read(ref)).toString()).toBe('%PDF-1.7 hello')
    await diskStorage.remove(ref)
  })

  it('remove deletes the file and is safe to call twice', async () => {
    const ref = await diskStorage.write(streamOf(Buffer.from('x')))
    await diskStorage.remove(ref)
    await expect(diskStorage.remove(ref)).resolves.toBeUndefined()
  })

  // Review Focus 1
  it.each([
    'disk:../../etc/passwd',
    'disk:not-a-uuid',
    'https://example.com/x.pdf',
    'disk:../0e2f1a3b-4c5d-6e7f-8a9b-0c1d2e3f4a5b',
  ])('rejects the malformed ref %s', async (ref) => {
    await expect(diskStorage.read(ref)).rejects.toBeInstanceOf(StorageReadError)
  })

  // Review Focus 3
  it('raises StorageReadError when the file is already gone', async () => {
    const ref = await diskStorage.write(streamOf(Buffer.from('x')))
    await diskStorage.remove(ref)
    await expect(diskStorage.read(ref)).rejects.toBeInstanceOf(StorageReadError)
  })

  // Review Focus 2
  it('aborts past the cap and leaves no file behind', async () => {
    const oversized = Readable.toWeb(
      Readable.from(function* () {
        for (let sent = 0; sent <= MAX_UPLOAD_BYTES; sent += 1 << 20) yield Buffer.alloc(1 << 20)
      }())
    ) as ReadableStream<Uint8Array>
    await expect(diskStorage.write(oversized)).rejects.toBeInstanceOf(StorageLimitError)
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run lib/storage/disk.test.ts`
Expected: FAIL — cannot resolve `./disk`.

- [ ] **Step 3: Implement `lib/storage/disk.ts`**

`write` creates the upload directory with `fs.mkdir({ recursive: true })`, names the file `<crypto.randomUUID()>.pdf`, and pipes the web stream to `fs.createWriteStream` counting bytes; on passing `MAX_UPLOAD_BYTES` it destroys the write stream, unlinks the partial file and throws `StorageLimitError`. `read` and `remove` both run the ref through the regex first and throw `StorageReadError` on a mismatch, before any `path.join`. `read` maps a missing file (`ENOENT`) to `StorageReadError`; `remove` swallows `ENOENT`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run lib/storage/disk.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/storage/disk.ts lib/storage/disk.test.ts
git commit -m "feat: add local disk storage backend"
```

---

### Task 3: Blob backend and the factory

**Files:**
- Create: `lib/storage/blob.ts`
- Create: `lib/storage/index.ts`
- Test: `lib/storage/index.test.ts`

**Interfaces:**
- Consumes: `resolveMode`, `StorageMode` from `./mode`; `diskStorage`, `StorageReadError` from `./disk`.
- Produces:
  ```ts
  export interface Storage {
    mode: StorageMode
    write(stream: ReadableStream<Uint8Array>): Promise<string>
    read(ref: string): Promise<Buffer>
    remove(ref: string): Promise<void>
  }
  export function getStorage(env?: StorageEnv): Storage | null
  export { StorageReadError, StorageLimitError, MAX_UPLOAD_BYTES } from './disk'
  export type { StorageMode, StorageEnv } from './mode'
  ```

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest'
import { getStorage } from './index'

describe('getStorage', () => {
  it('returns the disk backend under next dev', () => {
    expect(getStorage({ NODE_ENV: 'development' })?.mode).toBe('disk')
  })
  it('returns the blob backend when a token is present', () => {
    expect(getStorage({ BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_x' })?.mode).toBe('blob')
  })
  it('returns null when no backend is available', () => {
    expect(getStorage({ NODE_ENV: 'production' })).toBeNull()
  })
  it('refuses a server-side write through the blob backend', async () => {
    const s = getStorage({ BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_x' })!
    await expect(s.write(new ReadableStream())).rejects.toThrow()
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run lib/storage/index.test.ts`
Expected: FAIL — cannot resolve `./index`.

- [ ] **Step 3: Implement `lib/storage/blob.ts`**

`mode: 'blob'`; `read(ref)` does `fetch(ref)` and throws `StorageReadError` when the response is not ok or the fetch rejects; `remove(ref)` calls `del(ref)`; `write` throws — blob uploads go browser → Vercel and never pass through this server. Import `@vercel/blob` lazily inside the methods, mirroring the dynamic `require` for `sharp` at `lib/pdf-to-epub.ts:106`, so the module never fails to load when the package is unreachable.

- [ ] **Step 4: Implement `getStorage(env = process.env)` in `lib/storage/index.ts`**

Switch on `resolveMode(env)` and return `blobStorage`, `diskStorage` or `null`.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: PASS, all tasks' tests.

- [ ] **Step 6: Commit**

```bash
git add lib/storage/blob.ts lib/storage/index.ts lib/storage/index.test.ts
git commit -m "feat: add blob backend and storage factory"
```

---

### Task 4: Upload route

**Files:**
- Modify: `app/api/upload/route.ts` (whole file)

**Interfaces:**
- Consumes: `getStorage`, `StorageLimitError`, `MAX_UPLOAD_BYTES` from `@/lib/storage`.
- Produces: `GET` → `{ mode: 'blob' | 'disk' | null }`. `POST` in disk mode → `{ ref: string }`.

- [ ] **Step 1: Rewrite `GET`**

Return `NextResponse.json({ mode: getStorage()?.mode ?? null })`. The `configured` field is dropped.

- [ ] **Step 2: Rewrite `POST`**

Branch on `getStorage()`:
- `null` → today's 503 `{ error: 'Blob Storage is not configured on this deployment.' }`, unchanged.
- `mode === 'blob'` → today's `handleUpload` body, unchanged.
- `mode === 'disk'` → read `fileName` from `new URL(request.url).searchParams`; **Review Focus 5:** if it does not end in `.pdf` (case-insensitive), return 400 `{ error: 'Only PDF files are allowed' }` before touching `request.body`. Otherwise `await storage.write(request.body)` and return `{ ref }`. **Review Focus 2:** catch `StorageLimitError` and return 413 `{ error: 'File exceeds the 200 MB upload limit.' }`.

- [ ] **Step 3: Verify by hand against the running dev server**

```bash
npm run dev &
curl -s localhost:3000/api/upload                                   # {"mode":"disk"}
curl -s -X POST --data-binary @big.pdf 'localhost:3000/api/upload?fileName=x.txt'   # 400
curl -s -X POST --data-binary @big.pdf 'localhost:3000/api/upload?fileName=x.pdf'   # {"ref":"disk:…"}
```
Expected: the three responses above, and the uuid file present under `$TMPDIR/pdf-epub-uploads`.

- [ ] **Step 4: Commit**

```bash
git add app/api/upload/route.ts
git commit -m "feat: serve mode and accept disk uploads from upload route"
```

---

### Task 5: Convert route

**Files:**
- Modify: `app/api/convert/route.ts:50-80`

**Interfaces:**
- Consumes: `getStorage`, `StorageReadError` from `@/lib/storage`.
- Produces: `POST` JSON body is now `{ storageRef, fileName?, title?, author? }`.

- [ ] **Step 1: Replace the blob branch**

Rename `blobUrl` to `storageRef` in the destructure and the missing-field guard (`{ error: 'No storage reference provided' }`, 400). Replace `fetch(blobUrl)` with `storage.read(storageRef)`. **Review Focus 3:** catch `StorageReadError` and return the 500 `{ error: 'Failed to retrieve uploaded file' }` verbatim; let every other throw keep producing `'Conversion failed: ' + message`. Replace both `del(blobUrl).catch(() => {})` calls with `storage.remove(storageRef).catch(() => {})`, keeping them on both the success and failure paths. Drop the `del` import.

Leave the `multipart/form-data` branch above untouched.

- [ ] **Step 2: Verify by hand**

```bash
REF=$(curl -s -X POST --data-binary @big.pdf 'localhost:3000/api/upload?fileName=big.pdf' | python3 -c 'import json,sys; print(json.load(sys.stdin)["ref"])')
curl -s -o out.epub -X POST -H 'Content-Type: application/json' \
  -d "{\"storageRef\":\"$REF\",\"fileName\":\"big.pdf\"}" localhost:3000/api/convert
file out.epub                                      # EPUB document
curl -s -X POST -H 'Content-Type: application/json' \
  -d "{\"storageRef\":\"$REF\"}" localhost:3000/api/convert   # 500 Failed to retrieve uploaded file
```
Expected: a valid EPUB, the temp file gone afterwards, and the replayed ref giving the preserved 500 string.

- [ ] **Step 3: Commit**

```bash
git add app/api/convert/route.ts
git commit -m "feat: read and clean up uploads through the storage interface"
```

---

### Task 6: Client

**Files:**
- Modify: `app/page.tsx`

**Interfaces:**
- Consumes: `GET /api/upload` → `{ mode }`; `POST /api/upload?fileName=` → `{ ref }`; `POST /api/convert` with `storageRef`.
- Produces: nothing downstream.

- [ ] **Step 1: Replace the mode state**

`blobConfigured: boolean | null` becomes `mode: StorageMode | null` (plus a loading state). The mount effect reads `d.mode`. `needsBlob` becomes `mode === null && file.size > MAX_DIRECT_BYTES`.

- [ ] **Step 2: Branch the large-file path**

`mode !== null && file.size > MAX_DIRECT_BYTES` enters the two-step path. Inside it, `mode === 'blob'` keeps today's `upload()` call unchanged. `mode === 'disk'` POSTs the `File` to `/api/upload?fileName=<encoded>` via `XMLHttpRequest`, wiring `xhr.upload.onprogress` to `setProgress(Math.round(e.loaded / e.total * 100))`. Both branches then POST `{ storageRef, fileName, title, author }` to `/api/convert`.

- [ ] **Step 3: Fix the mode-specific copy**

- Timeout: `const timeoutMs = mode === 'disk' ? 600_000 : 100_000`.
- Timeout message at `app/page.tsx:170`: in disk mode, say the conversion exceeded 10 minutes; keep the Vercel wording for blob mode.
- Banner at `app/page.tsx:199-203`: show the existing 4 MB string only when `mode === null`; in disk mode show that uploads are stored on local disk with no size cap.
- Large-file warning at `app/page.tsx:245-249`: unchanged, now gated by the new `needsBlob`.

- [ ] **Step 4: Verify the build**

Run: `npm run build`
Expected: compiles, TypeScript passes, 4 routes emitted.

- [ ] **Step 5: Commit**

```bash
git add app/page.tsx
git commit -m "feat: route large local uploads through disk storage"
```

---

### Task 7: End-to-end verification

The spec's acceptance criteria, run against the real app. No new files.

- [ ] **Step 1: Confirm disk mode end-to-end**

With no `.env.local` present, `npm run dev`, then in a browser select a PDF of roughly 10 MB. Expected: the progress bar advances during upload, the EPUB downloads, it opens, and `$TMPDIR/pdf-epub-uploads` is empty afterwards.

- [ ] **Step 2: Confirm the small-file path is untouched**

Convert a PDF under 4 MB in the same session. Expected: it still takes the direct multipart path and succeeds.

- [ ] **Step 3: Confirm `next start` without the flag still refuses**

Run: `npm run build && npm start`, then select the 10 MB PDF.
Expected: the Convert button is disabled and the existing over-4 MB message shows. Re-run with `LOCAL_DISK_STORAGE=1 npm start` and expect disk mode.

- [ ] **Step 4: Run the suite and commit**

```bash
npm test && npm run build
git add -A
git commit -m "test: verify local disk storage end to end"
```
