/** Remembers which server upload belongs to which file. */
export interface ResumeStore {
  get(key: string): string | null;
  set(key: string, uploadId: string): void;
  remove(key: string): void;
}

const PREFIX = 'chunk-upload:';

/** Falls back to not remembering when localStorage is blocked or full. */
export const localStorageStore: ResumeStore = {
  get: (key) => attempt(() => localStorage.getItem(PREFIX + key)) ?? null,
  set: (key, uploadId) => void attempt(() => localStorage.setItem(PREFIX + key, uploadId)),
  remove: (key) => void attempt(() => localStorage.removeItem(PREFIX + key)),
};

function attempt<T>(operation: () => T): T | undefined {
  try {
    return operation();
  } catch {
    return undefined;
  }
}
