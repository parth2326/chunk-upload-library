import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { ChunkVerifier } from './chunk-verifier.js';
import { UploadError } from './errors.js';
import {
  expectedChunkSize,
  type FileLocation,
  type StorageAdapter,
  type StoredUpload,
  type UploadRecord,
} from './storage/types.js';

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;
const HOUR = 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface UploadServiceOptions {
  storage: StorageAdapter;
  /** Bytes. The browser may ask for a size; it is clamped to `min` and `max`. */
  chunkSize?: { default?: number; min?: number; max?: number };
  /** Bytes. Default 5 GB. */
  maxFileSize?: number;
  /** Exact types or wildcards such as `image/*`. Default: any type. */
  allowedMimeTypes?: string[];
  /** Milliseconds from start until an upload is discarded. Default 24 hours. */
  expiresIn?: number;
}

export interface CompletedFile {
  id: string;
  /** Name supplied by the browser. Do not use it as a path. */
  originalName: string;
  size: number;
  /** Type claimed by the browser, not verified. */
  mimeType: string;
  metadata: Record<string, unknown>;
  location: FileLocation;
}

export type NewUpload = Pick<UploadRecord, 'fileName' | 'fileSize' | 'mimeType' | 'metadata'> & {
  chunkSize?: number;
};

export class UploadService {
  readonly expiresIn: number;
  private readonly storage: StorageAdapter;
  private readonly maxFileSize: number;
  private readonly allowedMimeTypes?: string[];
  private readonly chunkSize: { default: number; min: number; max: number };
  private readonly completing = new Map<string, Promise<unknown>>();

  constructor(options: UploadServiceOptions) {
    const { storage, chunkSize = {} } = options;
    this.storage = storage;
    this.maxFileSize = options.maxFileSize ?? 5 * GB;
    this.allowedMimeTypes = options.allowedMimeTypes?.map((type) => type.toLowerCase());
    this.expiresIn = options.expiresIn ?? 24 * HOUR;

    const min = Math.max(chunkSize.min ?? 256 * KB, storage.limits?.minChunkSize ?? 1);
    const max = Math.min(chunkSize.max ?? 50 * MB, storage.limits?.maxChunkSize ?? Infinity);
    const preferred = chunkSize.default ?? 5 * MB;
    if (![min, max, preferred].every((n) => Number.isSafeInteger(n) && n > 0) || min > max) {
      throw new RangeError(
        `Invalid chunkSize: min ${min}, max ${max}, default ${preferred} (after storage limits)`,
      );
    }
    if (!(this.expiresIn > 0)) throw new RangeError('expiresIn must be greater than 0');
    this.chunkSize = { min, max, default: preferred };
  }

  /** Validate an untrusted request body. */
  parse(body: unknown): NewUpload {
    const input = (isObject(body) ? body : {}) as Record<string, unknown>;
    const { fileName, fileSize, mimeType = '', chunkSize, metadata = {} } = input;
    if (typeof fileName !== 'string' || !fileName || fileName.length > 1024) {
      throw invalid('fileName must be a string of 1 to 1024 characters');
    }
    if (!Number.isSafeInteger(fileSize) || (fileSize as number) < 0) {
      throw invalid('fileSize must be a non-negative integer');
    }
    if (typeof mimeType !== 'string' || !/^[\x20-\x7e]{0,255}$/.test(mimeType)) {
      throw invalid('mimeType must be a string of up to 255 printable characters');
    }
    if (chunkSize !== undefined && !(Number.isSafeInteger(chunkSize) && (chunkSize as number) > 0)) {
      throw invalid('chunkSize must be a positive integer');
    }
    if (!isObject(metadata)) throw invalid('metadata must be an object');

    if ((fileSize as number) > this.maxFileSize) {
      throw new UploadError(413, 'FILE_TOO_LARGE', `Files may be up to ${this.maxFileSize} bytes`);
    }
    if (!this.isTypeAllowed(mimeType)) {
      throw new UploadError(415, 'TYPE_NOT_ALLOWED', `File type "${mimeType}" is not allowed`);
    }
    return {
      fileName: fileName.split(/[\\/]/).pop() || 'file',
      fileSize: fileSize as number,
      mimeType,
      chunkSize: chunkSize as number | undefined,
      metadata,
    };
  }

  async create(input: NewUpload): Promise<UploadRecord> {
    const { chunkSize: requested, ...file } = input;
    const chunkSize = this.chooseChunkSize(file.fileSize, requested);
    const record: UploadRecord = {
      ...file,
      id: randomUUID(),
      chunkSize,
      totalChunks: Math.ceil(file.fileSize / chunkSize),
      createdAt: Date.now(),
    };
    await this.stored(() => this.storage.create(record));
    return record;
  }

  async load(id: string): Promise<StoredUpload> {
    // Validated here so an ID can never escape a storage path or key.
    const upload = UUID.test(id) ? await this.stored(() => this.storage.get(id)) : null;
    if (!upload || upload.record.createdAt + this.expiresIn < Date.now()) {
      throw new UploadError(404, 'UPLOAD_NOT_FOUND', 'Upload does not exist or has expired');
    }
    return upload;
  }

  async receivedChunks(upload: StoredUpload): Promise<number[]> {
    const { record } = upload;
    if (upload.state !== 'uploading') return Array.from({ length: record.totalChunks }, (_, i) => i);
    const chunks = await this.stored(() => this.storage.listChunks(record));
    return chunks.sort((a, b) => a - b);
  }

  async writeChunk(
    upload: StoredUpload,
    indexText: string,
    source: Readable,
    options: { contentLength?: number; sha256?: string } = {},
  ): Promise<void> {
    const { record } = upload;
    const index = /^\d{1,9}$/.test(indexText) ? Number(indexText) : -1;
    if (index < 0 || index >= record.totalChunks) {
      throw new UploadError(400, 'INVALID_CHUNK_INDEX', 'Chunk index is out of range');
    }
    const sha256 = options.sha256?.toLowerCase();
    if (sha256 !== undefined && !/^[0-9a-f]{64}$/.test(sha256)) {
      throw invalid('X-Chunk-SHA256 must be 64 hexadecimal characters');
    }
    if (upload.state !== 'uploading' || this.completing.has(record.id)) {
      throw new UploadError(409, 'UPLOAD_LOCKED', 'Upload is already being completed');
    }
    const size = expectedChunkSize(record, index);
    const { contentLength } = options;
    if (contentLength !== undefined && contentLength !== size) {
      throw new UploadError(
        400,
        'CHUNK_SIZE_MISMATCH',
        `Expected ${size} bytes, received ${contentLength}`,
      );
    }

    const verifier = new ChunkVerifier(size, sha256);
    const disconnected = () =>
      verifier.destroy(new UploadError(400, 'REQUEST_ABORTED', 'Request ended early'));
    const onClose = () => {
      if (!source.readableEnded) disconnected();
    };
    // On failure, drain the request instead of destroying it: destroying would
    // close the connection before the error response is sent.
    verifier.on('error', () => {
      source.unpipe(verifier);
      source.resume();
    });
    source.on('error', disconnected);
    source.on('close', onClose);
    source.pipe(verifier);
    try {
      await this.stored(() => this.storage.writeChunk(record, index, verifier, size));
    } catch (error) {
      verifier.destroy();
      source.unpipe(verifier);
      source.resume();
      throw error;
    } finally {
      source.off('close', onClose);
    }
  }

  /** Merge the file and run `hook`. Simultaneous calls share one run. */
  complete(id: string, hook: (file: CompletedFile) => unknown): Promise<unknown> {
    const running = this.completing.get(id);
    if (running) return running;
    const run = this.runComplete(id, hook).finally(() => this.completing.delete(id));
    this.completing.set(id, run);
    return run;
  }

  async cancel(id: string): Promise<void> {
    const upload = await this.load(id);
    if (upload.state === 'completed' || this.completing.has(id)) {
      throw new UploadError(409, 'UPLOAD_LOCKED', 'Upload is already being completed');
    }
    await this.stored(() => this.storage.remove(id));
  }

  /** Remove expired uploads. Files of completed uploads are kept. */
  async cleanup(): Promise<number> {
    const ids = await this.storage.listExpired(new Date(Date.now() - this.expiresIn));
    let removed = 0;
    for (const id of ids) {
      if (!UUID.test(id) || this.completing.has(id)) continue;
      await this.storage.remove(id);
      removed++;
    }
    return removed;
  }

  private async runComplete(id: string, hook: (file: CompletedFile) => unknown): Promise<unknown> {
    const upload = await this.load(id);
    if (upload.state === 'completed') return upload.result ?? null;

    const { record } = upload;
    let location: FileLocation;
    if (upload.state === 'merged') {
      location = upload.location;
    } else {
      const received = new Set(await this.stored(() => this.storage.listChunks(record)));
      const missing: number[] = [];
      for (let i = 0; i < record.totalChunks; i++) if (!received.has(i)) missing.push(i);
      if (missing.length > 0) {
        throw new UploadError(409, 'MISSING_CHUNKS', `${missing.length} chunk(s) are missing`, {
          missing,
        });
      }
      location = await this.stored(() => this.storage.complete(record));
    }

    let result: unknown;
    try {
      result = (await hook({
        id: record.id,
        originalName: record.fileName,
        size: record.fileSize,
        mimeType: record.mimeType,
        metadata: record.metadata,
        location,
      })) ?? null;
    } catch (error) {
      if (error instanceof UploadError) throw error;
      throw new UploadError(
        500,
        'COMPLETE_HOOK_FAILED',
        'The file was received but could not be processed',
        {},
        { cause: error },
      );
    }
    await this.stored(() => this.storage.finalize(record, location, result));
    return result;
  }

  private chooseChunkSize(fileSize: number, requested = this.chunkSize.default): number {
    const { min, max } = this.chunkSize;
    const maxChunks = this.storage.limits?.maxChunks ?? Infinity;
    const needed = Math.ceil(fileSize / maxChunks);
    if (needed > max) {
      throw new UploadError(413, 'FILE_TOO_LARGE', 'File needs more chunks than storage allows');
    }
    return Math.max(needed, Math.min(Math.max(requested, min), max));
  }

  private isTypeAllowed(mimeType: string): boolean {
    if (!this.allowedMimeTypes) return true;
    const type = mimeType.toLowerCase().split(';')[0]!.trim();
    return this.allowedMimeTypes.some((allowed) =>
      allowed.endsWith('/*') ? type.startsWith(allowed.slice(0, -1)) : type === allowed,
    );
  }

  /** Storage failures become a retryable 503. */
  private async stored<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof UploadError) throw error;
      throw new UploadError(503, 'STORAGE_ERROR', 'Storage is unavailable', {}, { cause: error });
    }
  }
}

function invalid(message: string): UploadError {
  return new UploadError(400, 'INVALID_REQUEST', message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
