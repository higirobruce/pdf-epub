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
