import type { StorageMode } from './storage'

/** Vercel's serverless request body cap, with margin. */
export const MAX_DIRECT_BYTES = 4 * 1024 * 1024

/**
 * What the client knows about the upload backend. `'loading'` is distinct
 * from `null`: the page is statically prerendered, so the first paint
 * happens before GET /api/upload answers, and treating "not yet known" as
 * "no backend" bakes the no-backend warning into the HTML every visitor
 * sees — including on deployments that do have Blob configured.
 */
export type UploadModeState = StorageMode | null | 'loading'

export type UploadNotice = 'four-mb-limit' | 'local-disk'

export function isResolved(state: UploadModeState): boolean {
  return state !== 'loading'
}

export function noticeFor(state: UploadModeState): UploadNotice | null {
  if (state === null) return 'four-mb-limit'
  if (state === 'disk') return 'local-disk'
  return null
}

/** Large files go through the two-step store-then-convert path. */
export function usesStoredUpload(state: UploadModeState, fileSize: number): boolean {
  return (state === 'blob' || state === 'disk') && fileSize > MAX_DIRECT_BYTES
}

/** A large file with no backend to store it in — the only blocking case. */
export function needsBackend(state: UploadModeState, fileSize: number): boolean {
  return state === null && fileSize > MAX_DIRECT_BYTES
}
