/**
 * Runs `worker` for every item with at most `limit` running at once. After the
 * first failure it aborts the others, waits for them to stop, and rethrows.
 */
export async function runParallel<T>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal,
  worker: (item: T, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) abort();
  signal.addEventListener('abort', abort);

  let next = 0;
  let failed = false;
  let failure: unknown;
  const lane = async () => {
    while (next < items.length && !controller.signal.aborted) {
      try {
        await worker(items[next++]!, controller.signal);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
        abort();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  signal.removeEventListener('abort', abort);
  if (failed) throw failure;
}
