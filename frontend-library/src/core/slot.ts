import type { UploadState, UploadTask } from './task.js';
import { createUploader, type UploaderOptions, type UploadOptions } from './uploader.js';

export const idleState: UploadState = Object.freeze({
  status: 'idle',
  progress: 0,
  bytesSent: 0,
  bytesTotal: 0,
  speed: 0,
  error: null,
  uploadId: null,
});

/** Holds one upload at a time for a UI component. Shared by the wrappers. */
export class UploadSlot {
  private state = idleState;
  private task: UploadTask | null = null;
  private unsubscribe = () => {};
  private readonly listeners = new Set<() => void>();

  constructor(private readonly getOptions: () => UploaderOptions) {}

  readonly getState = (): UploadState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  readonly upload = <R = unknown>(file: File, options?: UploadOptions): UploadTask<R> => {
    this.release();
    const task = createUploader(this.getOptions()).upload<R>(file, options);
    this.task = task;
    this.unsubscribe = task.subscribe((state) => {
      this.state = state;
      for (const listener of [...this.listeners]) listener();
    });
    return task;
  };

  readonly pause = (): void => this.task?.pause();
  readonly resume = (): void => this.task?.resume();
  readonly cancel = (): void => this.task?.cancel();

  /** Pause and let go of the current upload. It stays resumable. */
  readonly release = (): void => {
    this.unsubscribe();
    this.unsubscribe = () => {};
    this.task?.pause();
    this.task = null;
  };
}
