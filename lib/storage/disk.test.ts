import { describe, it, expect } from 'vitest'
import { Readable } from 'node:stream'
import { chmod, readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { diskStorage, StorageReadError, StorageLimitError, MAX_UPLOAD_BYTES } from './disk'

const streamOf = (buf: Buffer): ReadableStream<Uint8Array> =>
  Readable.toWeb(Readable.from([buf])) as ReadableStream<Uint8Array>

// The spec pins this location, so the test is entitled to know it.
const UPLOAD_DIR = path.join(os.tmpdir(), 'pdf-epub-uploads')
const listUploads = async () => readdir(UPLOAD_DIR).catch(() => [] as string[])

describe('diskStorage', () => {
  it('round-trips bytes through a returned ref', async () => {
    const ref = await diskStorage.write(streamOf(Buffer.from('%PDF-1.7 hello')))
    try {
      expect(ref).toMatch(/^disk:[0-9a-f-]{36}$/)
      expect((await diskStorage.read(ref)).toString()).toBe('%PDF-1.7 hello')
    } finally {
      await diskStorage.remove(ref)
    }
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
  ])('rejects the malformed ref %s on its shape, not on the file being absent', async (ref) => {
    // Asserting the message, not just the class: a bad ref that happens to
    // resolve to a missing file would raise StorageReadError either way, so
    // the class alone would pass with no guard at all.
    await expect(diskStorage.read(ref)).rejects.toThrow(/Malformed storage reference/)
  })

  it('refuses to remove a malformed ref rather than unlinking a guessed path', async () => {
    await expect(diskStorage.remove('disk:../../etc/passwd')).rejects.toThrow(/Malformed storage reference/)
  })

  // Review Focus 3
  it('raises StorageReadError when a well-formed ref has no file', async () => {
    const ref = await diskStorage.write(streamOf(Buffer.from('x')))
    await diskStorage.remove(ref)
    const err = await diskStorage.read(ref).catch((e) => e)
    expect(err).toBeInstanceOf(StorageReadError)
    expect(err.message).toMatch(/No stored file/)
  })

  // os.tmpdir() is already per-user on macOS, but on Linux it is /tmp, shared
  // with every other account on the box. An uploaded book is the user's private
  // document either way.
  it('stores uploads unreadable to other users on the machine', async () => {
    const ref = await diskStorage.write(streamOf(Buffer.from('%PDF-1.7 private')))
    try {
      const file = path.join(UPLOAD_DIR, `${ref.slice('disk:'.length)}.pdf`)
      const { mode } = await stat(file)
      expect(mode & 0o077).toBe(0)
    } finally {
      await diskStorage.remove(ref)
    }
  })

  it('closes an upload directory that an earlier run left world-readable', async () => {
    await chmod(UPLOAD_DIR, 0o755)
    const ref = await diskStorage.write(streamOf(Buffer.from('x')))
    try {
      const { mode } = await stat(UPLOAD_DIR)
      expect(mode & 0o077).toBe(0)
    } finally {
      await diskStorage.remove(ref)
    }
  })

  // Review Focus 2
  it('aborts past the cap and leaves no file behind', async () => {
    const before = await listUploads()
    const oversized = Readable.toWeb(
      Readable.from(function* () {
        for (let sent = 0; sent <= MAX_UPLOAD_BYTES; sent += 1 << 20) yield Buffer.alloc(1 << 20)
      }())
    ) as ReadableStream<Uint8Array>
    await expect(diskStorage.write(oversized)).rejects.toBeInstanceOf(StorageLimitError)
    expect(await listUploads()).toEqual(before)
  })
})
