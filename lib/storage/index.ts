import { blobStorage } from './blob'
import { diskStorage } from './disk'
import { resolveMode, type StorageEnv, type StorageMode } from './mode'

export interface Storage {
  mode: StorageMode
  write(stream: ReadableStream<Uint8Array>): Promise<string>
  read(ref: string): Promise<Buffer>
  remove(ref: string): Promise<void>
}

export function getStorage(env: StorageEnv = process.env): Storage | null {
  switch (resolveMode(env)) {
    case 'blob':
      return blobStorage
    case 'disk':
      return diskStorage
    default:
      return null
  }
}

export { MAX_UPLOAD_BYTES } from './disk'
export { StorageLimitError, StorageReadError } from './errors'
export { resolveMode } from './mode'
export type { StorageEnv, StorageMode } from './mode'
