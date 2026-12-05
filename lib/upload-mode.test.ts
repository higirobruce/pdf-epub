import { describe, it, expect } from 'vitest'
import { MAX_DIRECT_BYTES, needsBackend, noticeFor, isResolved, usesStoredUpload } from './upload-mode'

const BIG = MAX_DIRECT_BYTES + 1
const SMALL = 1024

describe('noticeFor', () => {
  // The defect this module exists to prevent: `/` is statically prerendered,
  // so whatever renders before GET /api/upload resolves is baked into the
  // HTML every visitor sees first — including on a Vercel deploy with Blob.
  it('shows no notice until the backend is known', () => {
    expect(noticeFor('loading')).toBeNull()
  })
  it('shows the 4 MB notice only once we know there is no backend', () => {
    expect(noticeFor(null)).toBe('four-mb-limit')
  })
  it('shows the local-disk notice in disk mode', () => {
    expect(noticeFor('disk')).toBe('local-disk')
  })
  it('shows no notice in blob mode', () => {
    expect(noticeFor('blob')).toBeNull()
  })
})

describe('isResolved', () => {
  it.each([null, 'blob', 'disk'] as const)('treats %s as resolved', (state) => {
    expect(isResolved(state)).toBe(true)
  })
  it('treats loading as unresolved, so Convert stays disabled', () => {
    expect(isResolved('loading')).toBe(false)
  })
})

describe('usesStoredUpload', () => {
  it('routes a large file through storage when a backend exists', () => {
    expect(usesStoredUpload('disk', BIG)).toBe(true)
    expect(usesStoredUpload('blob', BIG)).toBe(true)
  })
  it('keeps small files on the direct path in every mode', () => {
    expect(usesStoredUpload('disk', SMALL)).toBe(false)
    expect(usesStoredUpload('blob', SMALL)).toBe(false)
  })
  it('never routes through storage while the mode is still loading', () => {
    expect(usesStoredUpload('loading', BIG)).toBe(false)
  })
  it('never routes through storage when there is no backend', () => {
    expect(usesStoredUpload(null, BIG)).toBe(false)
  })
})

describe('needsBackend', () => {
  it('blocks a large file only when we know there is no backend', () => {
    expect(needsBackend(null, BIG)).toBe(true)
  })
  it('does not blame a missing backend while still loading', () => {
    expect(needsBackend('loading', BIG)).toBe(false)
  })
  it('does not block large files when a backend exists', () => {
    expect(needsBackend('disk', BIG)).toBe(false)
    expect(needsBackend('blob', BIG)).toBe(false)
  })
  it('does not block small files', () => {
    expect(needsBackend(null, SMALL)).toBe(false)
  })
})
