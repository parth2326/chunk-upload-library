export type UploadClientErrorCode =
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'INVALID_RESPONSE'
  | 'CHECKSUM_UNAVAILABLE'
  | 'HTTP_ERROR';

/** `code` is a client code above, or the code sent by the server. */
export class UploadError extends Error {
  override readonly name = 'UploadError';

  constructor(
    readonly code: UploadClientErrorCode | (string & {}),
    message: string,
    /** HTTP status, when the server answered. */
    readonly status?: number,
    /** Delay the server asked for through `Retry-After`. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}
