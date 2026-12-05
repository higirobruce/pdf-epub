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
