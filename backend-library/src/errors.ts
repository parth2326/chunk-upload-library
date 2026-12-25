export type UploadErrorCode =
  | 'INVALID_REQUEST'
  | 'FORBIDDEN'
  | 'UPLOAD_NOT_FOUND'
  | 'FILE_TOO_LARGE'
  | 'TYPE_NOT_ALLOWED'
  | 'INVALID_CHUNK_INDEX'
  | 'CHUNK_SIZE_MISMATCH'
  | 'CHECKSUM_MISMATCH'
  | 'MISSING_CHUNKS'
  | 'UPLOAD_LOCKED'
  | 'REQUEST_ABORTED'
  | 'STORAGE_ERROR'
  | 'COMPLETE_HOOK_FAILED'
  | 'INTERNAL_ERROR';

/**
 * An error whose code and message are sent to the browser. Throw one from
 * `authorize` or `onComplete` to control the response.
 */
export class UploadError extends Error {
  override readonly name = 'UploadError';

  constructor(
    readonly status: number,
    readonly code: UploadErrorCode | (string & {}),
    message: string,
    readonly details: Record<string, unknown> = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}
