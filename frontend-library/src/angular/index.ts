import {
  DestroyRef,
  InjectionToken,
  inject,
  makeEnvironmentProviders,
  signal,
  type EnvironmentProviders,
  type Signal,
} from '@angular/core';
import { UploadSlot } from '../core/slot.js';
import type { UploadState, UploadTask } from '../core/task.js';
import type { UploaderOptions, UploadOptions } from '../core/uploader.js';

const UPLOADER_OPTIONS = new InjectionToken<UploaderOptions>('chunk-upload options');

/**
 * Sets the defaults for `injectChunkUpload()`. Pass a function to use
 * `inject()`, for example to read a token from an auth service.
 */
export function provideChunkUpload(
  options: UploaderOptions | (() => UploaderOptions),
): EnvironmentProviders {
  return makeEnvironmentProviders([
    {
      provide: UPLOADER_OPTIONS,
      useFactory: () => (typeof options === 'function' ? options() : options),
    },
  ]);
}

export interface ChunkUpload {
  state: Signal<UploadState>;
  /** Starts a file. An upload already running here is paused first. */
  upload: <R = unknown>(file: File, options?: UploadOptions) => UploadTask<R>;
  pause: () => void;
  resume: () => void;
  cancel: () => void;
}

/**
 * Manages one upload at a time. Call it in an injection context, such as a
 * component field. Destroying the owner pauses the upload, which can be
 * continued by choosing the same file again.
 */
export function injectChunkUpload(overrides: Partial<UploaderOptions> = {}): ChunkUpload {
  const options = { ...inject(UPLOADER_OPTIONS), ...overrides };
  const slot = new UploadSlot(() => options);
  const state = signal(slot.getState());
  slot.subscribe(() => state.set(slot.getState()));
  inject(DestroyRef).onDestroy(slot.release);
  const { upload, pause, resume, cancel } = slot;
  return { state: state.asReadonly(), upload, pause, resume, cancel };
}
