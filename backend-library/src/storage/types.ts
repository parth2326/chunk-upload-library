import type { Readable } from 'node:stream';

export interface UploadRecord {
  id: string;
  /** Name supplied by the browser. Display only: never build a path from it. */
  fileName: string;
  fileSize: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  metadata: Record<string, unknown>;
  /** Epoch milliseconds. */
  createdAt: number;
}

export type FileLocation =
  | { type: 'disk'; path: string }
  | { type: 's3'; bucket: string; key: string }
  | { type: 'custom'; [key: string]: unknown };

export type StoredUpload =
  | { state: 'uploading'; record: UploadRecord }
  /** The file is assembled, but `onComplete` has not succeeded yet. */
  | { state: 'merged'; record: UploadRecord; location: FileLocation }
  | { state: 'completed'; record: UploadRecord; location: FileLocation; result: unknown };

export interface StorageLimits {
  /** Smallest allowed chunk, except for the last one. */
  minChunkSize?: number;
  maxChunkSize?: number;
  maxChunks?: number;
}

/** Implement this to store uploads somewhere else. */
export interface StorageAdapter {
  readonly limits?: StorageLimits;
  create(record: UploadRecord): Promise<void>;
  get(id: string): Promise<StoredUpload | null>;
  /**
   * Store one chunk. `data` yields exactly `size` bytes or emits an error; on
   * error the chunk must not become visible in `listChunks`. Must be safe to
   * call in parallel, and again for a chunk that already exists.
   */
  writeChunk(record: UploadRecord, index: number, data: Readable, size: number): Promise<void>;
  /** Indexes of fully stored chunks, in any order. */
  listChunks(record: UploadRecord): Promise<number[]>;
  /** Join all chunks, persist the `merged` state and return the location. */
  complete(record: UploadRecord): Promise<FileLocation>;
  /** Persist the `completed` state and release temporary chunk data. */
  finalize(record: UploadRecord, location: FileLocation, result: unknown): Promise<void>;
  /** Forget the upload. The final file is kept only if the state is `completed`. */
  remove(id: string): Promise<void>;
  /** IDs of uploads last changed before `before`. */
  listExpired(before: Date): Promise<string[]>;
}

/** Size in bytes of the chunk at `index`. */
export function expectedChunkSize(record: UploadRecord, index: number): number {
  return index === record.totalChunks - 1
    ? record.fileSize - index * record.chunkSize
    : record.chunkSize;
}
