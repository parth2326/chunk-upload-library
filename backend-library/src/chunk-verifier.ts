import { createHash, type Hash } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';
import { UploadError } from './errors.js';

/**
 * Passes a chunk through while checking its size and optional SHA-256. The last
 * buffer is held back until the checks pass, so storage never receives a
 * complete but invalid chunk.
 */
export class ChunkVerifier extends Transform {
  private received = 0;
  private held: Buffer | null = null;
  private readonly hash: Hash | null;

  constructor(
    private readonly expectedSize: number,
    private readonly expectedSha256?: string,
  ) {
    super();
    this.hash = expectedSha256 ? createHash('sha256') : null;
  }

  override _transform(data: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.received += data.length;
    if (this.received > this.expectedSize) {
      done(this.sizeError(`more than ${this.expectedSize}`));
      return;
    }
    this.hash?.update(data);
    if (this.held) this.push(this.held);
    this.held = data;
    done();
  }

  override _flush(done: TransformCallback): void {
    if (this.received !== this.expectedSize) {
      done(this.sizeError(String(this.received)));
      return;
    }
    if (this.hash && this.hash.digest('hex') !== this.expectedSha256) {
      done(new UploadError(422, 'CHECKSUM_MISMATCH', 'Chunk checksum does not match'));
      return;
    }
    if (this.held) this.push(this.held);
    done();
  }

  private sizeError(got: string): UploadError {
    return new UploadError(
      400,
      'CHUNK_SIZE_MISMATCH',
      `Expected ${this.expectedSize} bytes, received ${got}`,
    );
  }
}
