import { UploadError } from './errors.js';
import { runParallel } from './queue.js';
import type { ResumeStore } from './resume-store.js';
import { parseRetryAfter, withRetry, type RetryOptions } from './retry.js';
import type { Transport, TransportRequest, TransportResponse } from './transport.js';

export type UploadStatus =
  | 'idle'
  | 'uploading'
  | 'paused'
  | 'completing'
  | 'done'
  | 'error'
  | 'cancelled';

export interface UploadState {
  readonly status: UploadStatus;
  /** 0 to 100. */
  readonly progress: number;
  readonly bytesSent: number;
  readonly bytesTotal: number;
  /** Bytes per second over the last few seconds. */
  readonly speed: number;
  readonly error: UploadError | null;
  readonly uploadId: string | null;
}

export interface UploadResult<R = unknown> {
  uploadId: string;
  /** What the server's `onComplete` returned. */
  result: R;
}

export interface UploadTask<R = unknown> {
  getState(): UploadState;
  /** Calls `listener` now and on every change. Returns an unsubscribe function. */
  subscribe(listener: (state: UploadState) => void): () => void;
  pause(): void;
  /** Continue after `pause()`, or try again after an error. */
  resume(): void;
  /** Stop for good and delete the chunks on the server. */
  cancel(): void;
  /**
   * Settles when the upload ends. After an error, `resume()` replaces it with a
   * new promise, so read the property again.
   */
  readonly done: Promise<UploadResult<R>>;
}

export interface TaskConfig {
  endpoint: string;
  chunkSize?: number;
  parallel: number;
  retry: RetryOptions;
  timeoutMs: number;
  checksum: boolean;
  withCredentials: boolean;
  headers: () => Promise<Record<string, string>>;
  transport: Transport;
  store: ResumeStore | null;
}

interface Session {
  uploadId: string;
  chunkSize: number;
  totalChunks: number;
  received: Set<number>;
}

const SPEED_WINDOW_MS = 5000;
/** Rounds of re-sending chunks that the server reports missing on completion. */
const MAX_COMPLETE_ROUNDS = 3;

/** Files being sent by a running task, so two tasks never share one upload. */
const activeTasks = new Map<string, object>();

export class ChunkUploadTask<R> implements UploadTask<R> {
  private state: UploadState;
  private readonly listeners = new Set<(state: UploadState) => void>();
  private readonly inFlight = new Map<number, number>();
  private readonly resumeKey: string | null;
  /** Whether this task reads and writes the resume store entry of its file. */
  private usesStore = false;
  private samples: Array<{ time: number; bytes: number }> = [];
  private session: Session | null = null;
  private controller = new AbortController();
  private deferred = createDeferred<UploadResult<R>>();

  constructor(
    private readonly file: File,
    private readonly metadata: Record<string, unknown>,
    private readonly config: TaskConfig,
  ) {
    this.state = {
      status: 'idle',
      progress: 0,
      bytesSent: 0,
      bytesTotal: file.size,
      speed: 0,
      error: null,
      uploadId: null,
    };
    this.resumeKey = config.store
      ? [config.endpoint, file.name, file.size, file.lastModified].join('|')
      : null;
  }

  get done(): Promise<UploadResult<R>> {
    return this.deferred.promise;
  }

  getState(): UploadState {
    return this.state;
  }

  subscribe(listener: (state: UploadState) => void): () => void {
    // Wrapped so that subscribing one function twice gives two subscriptions.
    const entry = (state: UploadState) => listener(state);
    this.listeners.add(entry);
    entry(this.state);
    return () => void this.listeners.delete(entry);
  }

  start(): void {
    if (this.state.status === 'idle') void this.run();
  }

  pause(): void {
    // Completion is a single server-side step, so there is nothing to pause.
    if (this.state.status !== 'uploading') return;
    this.stopRequests();
    this.update({ status: 'paused', speed: 0 });
  }

  resume(): void {
    if (this.state.status === 'error') this.deferred = createDeferred();
    else if (this.state.status !== 'paused') return;
    void this.run();
  }

  cancel(): void {
    if (this.state.status === 'done' || this.state.status === 'cancelled') return;
    this.stopRequests();
    const uploadId = this.session?.uploadId;
    // A newer task for the same file may have continued this upload.
    if (uploadId && !this.isTakenOver()) {
      this.forget();
      // Best effort: the server also removes abandoned uploads itself.
      const { signal } = new AbortController();
      this.request({ method: 'DELETE', path: `/${uploadId}` }, signal).catch(() => {});
    }
    const error = new UploadError('CANCELLED', 'Upload was cancelled');
    this.update({ status: 'cancelled', speed: 0 });
    this.deferred.reject(error);
  }

  private async run(): Promise<void> {
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.samples = [];
    this.claimResumeKey();
    this.update({ status: 'uploading', error: null });
    try {
      const completed = await this.transfer(signal);
      if (signal.aborted) return;
      this.stopRequests();
      this.forget();
      this.update({ status: 'done', progress: 100, bytesSent: this.file.size, speed: 0 });
      this.deferred.resolve(completed);
    } catch (cause) {
      if (signal.aborted) return;
      const error =
        cause instanceof UploadError
          ? cause
          : new UploadError('NETWORK_ERROR', cause instanceof Error ? cause.message : String(cause));
      this.stopRequests();
      this.update({ status: 'error', error, speed: 0 });
      this.deferred.reject(error);
    }
  }

  private async transfer(signal: AbortSignal): Promise<UploadResult<R>> {
    for (let round = 1; ; round++) {
      const session = (await this.restoreSession(signal)) ?? (await this.createSession(signal));
      signal.throwIfAborted();
      this.session = session;
      if (this.usesStore) this.config.store!.set(this.resumeKey!, session.uploadId);
      this.update({ status: 'uploading', uploadId: session.uploadId });
      this.reportProgress();

      const missing: number[] = [];
      for (let i = 0; i < session.totalChunks; i++) if (!session.received.has(i)) missing.push(i);
      await runParallel(missing, this.config.parallel, signal, (index, laneSignal) =>
        this.sendChunk(session, index, laneSignal),
      );
      signal.throwIfAborted();

      this.update({ status: 'completing', speed: 0 });
      try {
        // No timeout: merging a large file and running onComplete can be slow.
        const response = await this.requestWithRetry(
          { method: 'POST', path: `/${session.uploadId}/complete`, timeoutMs: 0 },
          signal,
        );
        const { result } = parseJson<{ result: R }>(response);
        return { uploadId: session.uploadId, result };
      } catch (error) {
        const missingChunks = error instanceof UploadError && error.code === 'MISSING_CHUNKS';
        if (!missingChunks || round >= MAX_COMPLETE_ROUNDS) throw error;
      }
    }
  }

  /** Ask the server what it already has, or null when starting fresh. */
  private async restoreSession(signal: AbortSignal): Promise<Session | null> {
    const uploadId =
      this.session?.uploadId ?? (this.usesStore && this.config.store!.get(this.resumeKey!));
    if (!uploadId) return null;
    try {
      const status = parseJson<{
        fileSize: number;
        chunkSize: number;
        totalChunks: number;
        receivedChunks: number[];
      }>(await this.requestWithRetry({ method: 'GET', path: `/${uploadId}` }, signal));
      if (status.fileSize === this.file.size) {
        const { chunkSize, totalChunks, receivedChunks } = status;
        return { uploadId, chunkSize, totalChunks, received: new Set(receivedChunks) };
      }
    } catch (error) {
      if (!(error instanceof UploadError) || error.status !== 404) throw error;
    }
    this.session = null;
    if (this.usesStore) this.config.store!.remove(this.resumeKey!);
    return null;
  }

  private async createSession(signal: AbortSignal): Promise<Session> {
    const response = await this.requestWithRetry(
      {
        method: 'POST',
        path: '',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: this.file.name,
          fileSize: this.file.size,
          mimeType: this.file.type,
          chunkSize: this.config.chunkSize,
          metadata: this.metadata,
        }),
      },
      signal,
    );
    const { uploadId, chunkSize, totalChunks } = parseJson<Omit<Session, 'received'>>(response);
    if (
      typeof uploadId !== 'string' ||
      !(chunkSize > 0) ||
      totalChunks !== Math.ceil(this.file.size / chunkSize)
    ) {
      throw new UploadError('INVALID_RESPONSE', 'Unexpected response; check the endpoint');
    }
    return { uploadId, chunkSize, totalChunks, received: new Set() };
  }

  private async sendChunk(session: Session, index: number, signal: AbortSignal): Promise<void> {
    const start = index * session.chunkSize;
    const chunk = this.file.slice(start, start + session.chunkSize);
    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
    if (this.config.checksum) headers['X-Chunk-SHA256'] = await sha256(chunk);

    await withRetry(
      async () => {
        try {
          await this.request(
            {
              method: 'PUT',
              path: `/${session.uploadId}/chunks/${index}`,
              headers,
              body: chunk,
              onProgress: (bytes) => {
                if (signal.aborted) return;
                this.inFlight.set(index, Math.min(bytes, chunk.size));
                this.reportProgress();
              },
            },
            signal,
          );
          session.received.add(index);
        } finally {
          this.inFlight.delete(index);
          if (!signal.aborted) this.reportProgress();
        }
      },
      this.config.retry,
      signal,
    );
  }

  private requestWithRetry(options: RequestOptions, signal: AbortSignal) {
    return withRetry(() => this.request(options, signal), this.config.retry, signal);
  }

  private async request(options: RequestOptions, signal: AbortSignal): Promise<TransportResponse> {
    const { path, headers, ...rest } = options;
    // Read on every attempt, so a refreshed token is picked up.
    const custom = await this.config.headers();
    const response = await this.config.transport({
      timeoutMs: this.config.timeoutMs,
      withCredentials: this.config.withCredentials,
      ...rest,
      url: this.config.endpoint + path,
      headers: { ...custom, ...headers },
      signal,
    });
    if (response.status >= 200 && response.status < 300) return response;
    throw toHttpError(response);
  }

  private reportProgress(): void {
    const { session, file } = this;
    if (!session) return;
    let bytes = 0;
    for (const index of session.received) {
      bytes += Math.min(session.chunkSize, file.size - index * session.chunkSize);
    }
    for (const [index, sent] of this.inFlight) if (!session.received.has(index)) bytes += sent;
    const bytesSent = Math.min(bytes, file.size);

    const now = Date.now();
    this.samples.push({ time: now, bytes: bytesSent });
    while (this.samples.length > 2 && now - this.samples[0]!.time > SPEED_WINDOW_MS) {
      this.samples.shift();
    }
    const first = this.samples[0]!;
    const elapsed = (now - first.time) / 1000;
    this.update({
      bytesSent,
      progress: file.size ? (bytesSent / file.size) * 100 : 0,
      speed: elapsed > 0 ? Math.max(0, (bytesSent - first.bytes) / elapsed) : 0,
    });
  }

  private stopRequests(): void {
    this.controller.abort();
    if (this.resumeKey && activeTasks.get(this.resumeKey) === this) {
      activeTasks.delete(this.resumeKey);
    }
    this.inFlight.clear();
    this.reportProgress();
  }

  private claimResumeKey(): void {
    if (!this.resumeKey) return;
    if (activeTasks.has(this.resumeKey)) {
      if (this.isTakenOver()) this.session = null;
      this.usesStore = false;
    } else {
      activeTasks.set(this.resumeKey, this);
      this.usesStore = true;
    }
  }

  private isTakenOver(): boolean {
    if (!this.usesStore) return false;
    const active = activeTasks.get(this.resumeKey!);
    return active !== undefined && active !== this;
  }

  private forget(): void {
    if (this.usesStore) this.config.store!.remove(this.resumeKey!);
  }

  private update(change: Partial<UploadState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of [...this.listeners]) listener(this.state);
  }
}

type RequestOptions = Pick<TransportRequest, 'method' | 'body' | 'onProgress'> & {
  path: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
};

function toHttpError(response: TransportResponse): UploadError {
  let code = 'HTTP_ERROR';
  let message = `Server answered ${response.status}`;
  try {
    const { error } = JSON.parse(response.body) as { error?: { code?: string; message?: string } };
    code = error?.code ?? code;
    message = error?.message ?? message;
  } catch {
    // A proxy may answer with HTML; keep the defaults.
  }
  return new UploadError(
    code,
    message,
    response.status,
    parseRetryAfter(response.header('Retry-After')),
  );
}

function parseJson<T>(response: TransportResponse): T {
  try {
    return JSON.parse(response.body) as T;
  } catch {
    throw new UploadError('INVALID_RESPONSE', 'Server did not answer with JSON; check the endpoint');
  }
}

async function sha256(chunk: Blob): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new UploadError('CHECKSUM_UNAVAILABLE', 'checksum needs HTTPS or localhost');
  }
  const digest = await crypto.subtle.digest('SHA-256', await chunk.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Callers may use subscribe() only; do not report an unhandled rejection.
  promise.catch(() => {});
  return { promise, resolve, reject };
}
