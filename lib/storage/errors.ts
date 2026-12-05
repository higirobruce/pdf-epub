/** The stored bytes could not be retrieved: bad reference, or the file is gone. */
export class StorageReadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StorageReadError'
  }
}

/** The upload exceeded the backend's size cap and was abandoned mid-stream. */
export class StorageLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StorageLimitError'
  }
}
