import { localStorageStore, type ResumeStore } from './resume-store.js';
import type { RetryOptions } from './retry.js';
import { ChunkUploadTask, type UploadTask } from './task.js';
import { xhrTransport, type Transport } from './transport.js';

type Headers = Record<string, string>;

export interface UploaderOptions {
  /** Where the server mounts the upload router, for example `/uploads`. */
  endpoint: string;
  /** Preferred chunk size in bytes. The server has the final say. */
  chunkSize?: number;
  /** Chunks sent at the same time. Default 3. */
  parallel?: number;
  retry?: Partial<RetryOptions>;
  /** Limit for sending one chunk, in milliseconds. 0 disables it. Default 60,000. */
  timeoutMs?: number;
  /** Continue an interrupted upload when the same file is chosen again. Default true. */
  resume?: boolean;
  /** Send a SHA-256 with every chunk. Needs HTTPS or localhost. Default false. */
  checksum?: boolean;
  /** Extra headers. A function is called again for every attempt. */
  headers?: Headers | (() => Headers | Promise<Headers>);
  /** Send cookies to another origin. Default false. */
  withCredentials?: boolean;
  /** Replaces XMLHttpRequest. */
  transport?: Transport;
  /** Replaces localStorage. */
  resumeStore?: ResumeStore;
}

export interface UploadOptions {
  /** Sent once when the upload starts; available to the server's hooks. */
  metadata?: Record<string, unknown>;
}

export interface Uploader {
  /** Starts immediately. */
  upload<R = unknown>(file: File, options?: UploadOptions): UploadTask<R>;
}

export function createUploader(options: UploaderOptions): Uploader {
  const { headers = {}, parallel = 3, timeoutMs = 60_000 } = options;
  const retry = { attempts: 5, baseDelayMs: 500, maxDelayMs: 30_000, ...options.retry };
  if (!Number.isInteger(parallel) || parallel < 1) {
    throw new RangeError('parallel must be a positive integer');
  }
  if (!Number.isInteger(retry.attempts) || retry.attempts < 1) {
    throw new RangeError('retry.attempts must be a positive integer');
  }
  const config = {
    endpoint: options.endpoint.replace(/\/+$/, ''),
    chunkSize: options.chunkSize,
    parallel,
    retry,
    timeoutMs,
    checksum: options.checksum ?? false,
    withCredentials: options.withCredentials ?? false,
    headers: async () => (typeof headers === 'function' ? headers() : headers),
    transport: options.transport ?? xhrTransport,
    store: options.resume === false ? null : (options.resumeStore ?? localStorageStore),
  };
  return {
    upload<R>(file: File, { metadata = {} }: UploadOptions = {}) {
      const task = new ChunkUploadTask<R>(file, metadata, config);
      task.start();
      return task;
    },
  };
}
