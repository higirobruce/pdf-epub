import { StorageReadError } from './errors'

// Loaded on demand so a missing or unreachable @vercel/blob never breaks
// module load for the disk backend, mirroring the dynamic require for sharp
// in lib/pdf-to-epub.ts.
async function vercelBlob() {
  return import('@vercel/blob')
}

export const blobStorage = {
  mode: 'blob' as const,

  // Blob uploads stream from the browser straight to Vercel and never pass
  // through this server, so there is nothing for a server-side write to do.
  async write(): Promise<string> {
    throw new Error('Blob storage is written by the browser, not the server')
  },

  async read(ref: string): Promise<Buffer> {
    try {
      const response = await fetch(ref)
      if (!response.ok) {
        throw new StorageReadError(`No stored file for ${ref} (HTTP ${response.status})`)
      }
      // Inside the try: a body that fails mid-download is as much a read
      // failure as a refused connection.
      return Buffer.from(await response.arrayBuffer())
    } catch (error) {
      if (error instanceof StorageReadError) throw error
      throw new StorageReadError(`Could not reach stored file: ${(error as Error).message}`)
    }
  },

  async remove(ref: string): Promise<void> {
    const { del } = await vercelBlob()
    await del(ref)
  },
}
