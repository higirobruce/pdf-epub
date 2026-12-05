export type StorageMode = 'blob' | 'disk'

/** The slice of the environment that decides which storage backend is used. */
export interface StorageEnv {
  BLOB_READ_WRITE_TOKEN?: string
  LOCAL_DISK_STORAGE?: string
  NODE_ENV?: string
  VERCEL?: string
}

// Disk is a development convenience: a deployed host has a read-only,
// non-persistent filesystem, so it must never be selected by accident there.
// NODE_ENV keeps production out; the flag is the deliberate way back in,
// because `next start` runs production-mode locally. The VERCEL check keeps
// `vercel dev` reproducing the platform's 4 MB request limit, which is the
// whole reason to run it.
function diskAllowed(env: StorageEnv): boolean {
  if (env.LOCAL_DISK_STORAGE === '1') return true
  return env.NODE_ENV !== 'production' && !env.VERCEL
}

export function resolveMode(env: StorageEnv): StorageMode | null {
  if (env.BLOB_READ_WRITE_TOKEN) return 'blob'
  return diskAllowed(env) ? 'disk' : null
}
