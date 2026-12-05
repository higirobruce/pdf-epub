import { createWriteStream } from 'node:fs'
import { chmod, mkdir, readFile, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import os from 'node:os'
import path from 'node:path'
import { StorageLimitError, StorageReadError } from './errors'

export { StorageLimitError, StorageReadError } from './errors'

/** Mirrors maximumSizeInBytes in the Vercel Blob upload handshake. */
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024

const UPLOAD_DIR = path.join(os.tmpdir(), 'pdf-epub-uploads')

// os.tmpdir() is per-user on macOS but /tmp on Linux, shared with every other
// account on the machine. An uploaded book is the user's private document, so
// neither it nor the directory listing its names is readable by anyone else.
const DIR_MODE = 0o700
const FILE_MODE = 0o600

async function ensureUploadDir(): Promise<void> {
  await mkdir(UPLOAD_DIR, { recursive: true, mode: DIR_MODE })
  // mkdir leaves an existing directory's mode alone, so a directory from an
  // earlier run is still open. Best effort: if we do not own it, the 0600 on
  // the file itself is what actually keeps the contents private.
  await chmod(UPLOAD_DIR, DIR_MODE).catch(() => {})
}
const REF_PATTERN = /^disk:[0-9a-f-]{36}$/

// Every path this module touches is built from a uuid it generated itself.
// Refs arrive over HTTP, so they are checked against that shape before the
// id is ever joined to a directory — traversal is impossible by construction
// rather than by convention.
function fileFor(ref: string): string {
  if (!REF_PATTERN.test(ref)) throw new StorageReadError(`Malformed storage reference: ${ref}`)
  return path.join(UPLOAD_DIR, `${ref.slice('disk:'.length)}.pdf`)
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

export const diskStorage = {
  mode: 'disk' as const,

  async write(stream: ReadableStream<Uint8Array>): Promise<string> {
    await ensureUploadDir()
    const id = randomUUID()
    const file = path.join(UPLOAD_DIR, `${id}.pdf`)

    let written = 0
    const capped = Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0])
    capped.on('data', (chunk: Buffer) => {
      written += chunk.length
      if (written > MAX_UPLOAD_BYTES) {
        capped.destroy(new StorageLimitError(`Upload exceeds ${MAX_UPLOAD_BYTES} bytes`))
      }
    })

    try {
      await pipeline(capped, createWriteStream(file, { mode: FILE_MODE }))
    } catch (error) {
      await unlink(file).catch(() => {})
      throw error
    }
    return `disk:${id}`
  },

  async read(ref: string): Promise<Buffer> {
    const file = fileFor(ref)
    try {
      return await readFile(file)
    } catch (error) {
      if (isMissing(error)) throw new StorageReadError(`No stored file for ${ref}`)
      throw error
    }
  },

  async remove(ref: string): Promise<void> {
    const file = fileFor(ref)
    await unlink(file).catch((error) => {
      if (!isMissing(error)) throw error
    })
  },
}
