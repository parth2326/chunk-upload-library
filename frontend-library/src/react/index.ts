import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { idleState, UploadSlot } from '../core/slot.js';
import type { UploadState, UploadTask } from '../core/task.js';
import type { UploaderOptions, UploadOptions } from '../core/uploader.js';

export interface UseChunkUpload {
  state: UploadState;
  /** Starts a file. An upload already running in this hook is paused first. */
  upload: <R = unknown>(file: File, options?: UploadOptions) => UploadTask<R>;
  pause: () => void;
  resume: () => void;
  cancel: () => void;
}

/**
 * Manages one upload at a time. `options` may be an inline object: the latest
 * values are used for the next upload. Unmounting pauses the upload, which can
 * be continued by choosing the same file again.
 */
export function useChunkUpload(options: UploaderOptions): UseChunkUpload {
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });
  const [slot] = useState(() => new UploadSlot(() => latest.current));
  const state = useSyncExternalStore(slot.subscribe, slot.getState, () => idleState);
  useEffect(() => slot.release, [slot]);
  const { upload, pause, resume, cancel } = slot;
  return { state, upload, pause, resume, cancel };
}
