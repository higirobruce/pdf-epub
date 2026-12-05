import { describe, it, expect } from 'vitest'
import { mkdir, rmdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { POST } from '../convert/route'

function convert(body: unknown) {
  return new Request('http://localhost/api/convert', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/convert with a storage reference', () => {
  it('rejects a request with no reference', async () => {
    const res = await POST(convert({}))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'No storage reference provided' })
  })

  it('reports a well-formed reference whose file is gone with the preserved message', async () => {
    const res = await POST(convert({ storageRef: `disk:${randomUUID()}` }))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Failed to retrieve uploaded file' })
  })

  it('reports a malformed reference with the same message, never a path error', async () => {
    const res = await POST(convert({ storageRef: 'disk:../../etc/passwd' }))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Failed to retrieve uploaded file' })
  })

  // A read failure that is NOT a missing file must still reach the user as a
  // described error, not a bodiless 500 the client renders as a bare string.
  it('describes a read failure that is not a missing file', async () => {
    const id = randomUUID()
    const blocker = path.join(os.tmpdir(), 'pdf-epub-uploads', `${id}.pdf`)
    await mkdir(blocker, { recursive: true })
    try {
      const res = await POST(convert({ storageRef: `disk:${id}` }))
      expect(res.status).toBe(500)
      const body = (await res.json()) as { error?: string }
      expect(body.error).toMatch(/^Conversion failed: /)
    } finally {
      await rmdir(blocker).catch(() => {})
    }
  })
})
