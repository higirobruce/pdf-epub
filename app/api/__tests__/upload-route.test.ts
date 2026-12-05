import { describe, it, expect, vi, afterEach } from 'vitest'
import { Readable } from 'node:stream'
import { GET, POST } from '../upload/route'
import { MAX_UPLOAD_BYTES } from '@/lib/storage'

afterEach(() => vi.unstubAllEnvs())

// Vitest runs with NODE_ENV=test and no blob token, so disk is the default mode.
function post(query: string, body?: BodyInit) {
  return new Request(`http://localhost/api/upload${query}`, {
    method: 'POST',
    body,
    // Node requires this for a streamed request body.
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit)
}

const pdfStream = () =>
  Readable.toWeb(Readable.from([Buffer.from('%PDF-1.7 tiny')])) as ReadableStream<Uint8Array>

describe('GET /api/upload', () => {
  it('reports the disk backend in a dev environment', async () => {
    expect(await (await GET()).json()).toEqual({ mode: 'disk' })
  })

  it('reports no backend on a production host without a token', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect(await (await GET()).json()).toEqual({ mode: null })
  })
})

describe('POST /api/upload', () => {
  it('rejects a non-PDF name before reading the body', async () => {
    const res = await POST(post('?fileName=notes.txt', pdfStream()))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Only PDF files are allowed' })
  })

  it('rejects a missing fileName', async () => {
    const res = await POST(post('', pdfStream()))
    expect(res.status).toBe(400)
  })

  it('stores a PDF and returns a disk reference', async () => {
    const res = await POST(post('?fileName=book.pdf', pdfStream()))
    expect(res.status).toBe(200)
    const { ref } = (await res.json()) as { ref: string }
    expect(ref).toMatch(/^disk:[0-9a-f-]{36}$/)
    const { getStorage } = await import('@/lib/storage')
    await getStorage()!.remove(ref)
  })

  it('answers 413 with a readable message when the body exceeds the cap', async () => {
    const oversized = Readable.toWeb(
      Readable.from(function* () {
        for (let sent = 0; sent <= MAX_UPLOAD_BYTES; sent += 1 << 20) yield Buffer.alloc(1 << 20)
      }())
    ) as ReadableStream<Uint8Array>
    const res = await POST(post('?fileName=huge.pdf', oversized))
    expect(res.status).toBe(413)
    expect(await res.json()).toEqual({ error: 'File exceeds the 200 MB upload limit.' })
  })

  it('answers 503 when the deployment has no upload backend', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const res = await POST(post('?fileName=book.pdf', pdfStream()))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Blob Storage is not configured on this deployment.' })
  })
})
