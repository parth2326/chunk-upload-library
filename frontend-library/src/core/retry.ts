import { UploadError } from './errors.js';

export interface RetryOptions {
  /** Total tries per request, including the first. Default 5. */
  attempts: number;
  /** Default 500. Doubles after every failure. */
  baseDelayMs: number;
  /** Default 30,000. */
  maxDelayMs: number;
}

const RETRYABLE_STATUS = new Set([408, 425, 429]);
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;

export function isRetryable(error: unknown): boolean {
  if (!(error instanceof UploadError)) return false;
  if (error.status === undefined) return error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT';
  return (
    error.status >= 500 || RETRYABLE_STATUS.has(error.status) || error.code === 'CHECKSUM_MISMATCH'
  );
}

/** Between 50% and 100% of the exponential delay, so clients spread out. */
export function retryDelay(failures: number, options: RetryOptions, retryAfterMs = 0): number {
  const delay = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** (failures - 1));
  return Math.max(delay * (0.5 + Math.random() * 0.5), Math.min(retryAfterMs, MAX_RETRY_AFTER_MS));
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

export async function withRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions,
  signal: AbortSignal,
): Promise<T> {
  for (let failures = 1; ; failures++) {
    try {
      return await operation();
    } catch (error) {
      if (signal.aborted || failures >= options.attempts || !isRetryable(error)) throw error;
      await sleep(retryDelay(failures, options, (error as UploadError).retryAfterMs), signal);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(new UploadError('CANCELLED', 'Request was cancelled'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
}
