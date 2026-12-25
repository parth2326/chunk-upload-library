import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRetryAfter, retryDelay } from '../src/core/retry.js';
import { createUploader, type UploadState, type UploaderOptions, type UploadTask } from '../src/index.js';
import { createFakeServer } from './fake-server.js';

const text = 'abcdefghijklmnopqrstuvwxyz'.repeat(4); // 104 bytes: 11 chunks of 10
const makeFile = (name = 'a.txt') => new File([text], name, { lastModified: 1 });

let server: ReturnType<typeof createFakeServer>;
beforeEach(() => {
  server = createFakeServer();
  localStorage.clear();
});

const create = (options: Partial<UploaderOptions> = {}) =>
  createUploader({
    endpoint: '/uploads/',
    transport: server.transport,
    retry: { attempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
    ...options,
  });
const until = (task: UploadTask, test: (state: UploadState) => boolean) =>
  new Promise<void>((resolve) => {
    let finished = false;
    const stop = task.subscribe((state) => {
      if (finished || !test(state)) return;
      finished = true;
      queueMicrotask(() => stop());
      resolve();
    });
  });
const sentAtLeast = (bytes: number) => (state: UploadState) => state.bytesSent >= bytes;

describe('uploading', () => {
  it('sends every chunk once, within the parallel limit', async () => {
    const states: UploadState[] = [];
    const task = create({ parallel: 4 }).upload<string>(makeFile(), { metadata: { a: 1 } });
    task.subscribe((state) => states.push(state));
    expect(await task.done).toEqual({ uploadId: 'u1', result: text });
    expect(server.puts().sort((a, b) => a - b)).toEqual([...Array(11).keys()]);
    expect(server.maxParallel).toBe(4);
    expect(JSON.parse(server.requests[0]!.body as string)).toMatchObject({
      fileName: 'a.txt',
      fileSize: 104,
      metadata: { a: 1 },
    });
    expect(states.every((s) => s.progress >= 0 && s.progress <= 100 && s.bytesSent <= 104)).toBe(true);
    expect(states.at(-1)).toMatchObject({ status: 'done', progress: 100, bytesSent: 104 });
    expect(localStorage.length).toBe(0);
  });

  it('uploads an empty file', async () => {
    const task = create().upload(new File([], 'empty'));
    expect((await task.done).result).toBe('');
    expect(task.getState().progress).toBe(100);
  });

  it('sends a checksum when asked', async () => {
    const file = makeFile();
    const digest = vi.spyOn(crypto.subtle, 'digest').mockResolvedValue(new Uint8Array([1, 255]).buffer);
    Blob.prototype.arrayBuffer ??= async () => new ArrayBuffer(0);
    await create({ checksum: true }).upload(file).done;
    digest.mockRestore();
    expect(server.requests.find((r) => r.method === 'PUT')!.headers['X-Chunk-SHA256']).toBe('01ff');
  });

  it('rejects invalid options', () => {
    expect(() => create({ parallel: 0 })).toThrow(RangeError);
    expect(() => create({ retry: { attempts: 0 } })).toThrow(RangeError);
  });

  it('explains a wrong endpoint', async () => {
    server.intercept = () => ({ status: 200, body: '<html>' });
    await expect(create().upload(makeFile()).done).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});

describe('retry', () => {
  it('retries only the failed chunk and re-reads headers', async () => {
    let failures = 0;
    let token = 0;
    server.intercept = (r) => {
      if (r.url.endsWith('/chunks/4') && failures < 2) return failures++ ? { status: 503 } : 'network';
    };
    const task = create({ headers: async () => ({ Authorization: `t${++token}` }) }).upload(makeFile());
    await task.done;
    expect(server.puts().filter((i) => i === 4)).toHaveLength(3);
    expect(server.puts()).toHaveLength(13);
    expect(new Set(server.requests.map((r) => r.headers.Authorization)).size).toBe(server.requests.length);
  });

  it('gives up after the configured attempts, then resume() continues', async () => {
    server.intercept = (r) => (r.url.endsWith('/chunks/2') ? { status: 500 } : undefined);
    const task = create({ parallel: 1 }).upload(makeFile());
    await expect(task.done).rejects.toMatchObject({ status: 500 });
    expect(server.puts()).toEqual([0, 1, 2, 2, 2]);
    expect(task.getState()).toMatchObject({ status: 'error', bytesSent: 20 });
    server.intercept = undefined;
    task.resume();
    expect((await task.done).result).toBe(text);
    expect(server.puts().filter((i) => i < 2)).toEqual([0, 1]);
  });

  it('fails at once on errors that cannot succeed', async () => {
    server.intercept = (r) =>
      r.method === 'PUT'
        ? { status: 403, body: '{"error":{"code":"FORBIDDEN","message":"no"}}' }
        : undefined;
    const task = create({ parallel: 1 }).upload(makeFile());
    await expect(task.done).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'no', status: 403 });
    expect(server.puts()).toEqual([0]);
  });

  it('retries a checksum mismatch', async () => {
    let once = true;
    server.intercept = (r) => {
      if (r.method !== 'PUT' || !once) return;
      once = false;
      return { status: 422, body: '{"error":{"code":"CHECKSUM_MISMATCH","message":""}}' };
    };
    await create().upload(makeFile()).done;
    expect(server.puts()).toHaveLength(12);
  });

  it('re-sends chunks reported missing on completion', async () => {
    let once = true;
    server.intercept = (r) => {
      if (once && r.url.endsWith('/complete')) {
        once = false;
        server.uploads.get('u1')!.chunks.delete(5);
      }
    };
    expect((await create().upload(makeFile()).done).result).toBe(text);
    expect(server.puts().filter((i) => i === 5)).toHaveLength(2);
  });

  it('computes delays', () => {
    const options = { attempts: 9, baseDelayMs: 100, maxDelayMs: 1000 };
    for (let i = 0; i < 50; i++) {
      expect(retryDelay(1, options)).toBeLessThanOrEqual(100);
      expect(retryDelay(3, options)).toBeGreaterThanOrEqual(200);
      expect(retryDelay(20, options)).toBeLessThanOrEqual(1000);
    }
    expect(retryDelay(1, options, 5000)).toBe(5000);
    expect(parseRetryAfter('2')).toBe(2000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4000)).toBe(6000);
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});

describe('pause, resume and cancel', () => {
  it('stops requests while paused and then sends only the rest', async () => {
    const task = create({ parallel: 2 }).upload(makeFile());
    await until(task, sentAtLeast(40));
    task.pause();
    const requests = server.requests.length;
    await new Promise((done) => setTimeout(done, 30));
    expect(server.requests.length).toBe(requests);
    expect(task.getState().status).toBe('paused');
    const stored = new Set(server.uploads.get('u1')!.chunks.keys());
    const before = server.puts().length;
    task.resume();
    expect((await task.done).result).toBe(text);
    expect(server.puts().slice(before).filter((i) => stored.has(i))).toEqual([]);
    expect(server.count('POST', '/uploads')).toBe(1);
  });

  it('cancels and deletes the upload', async () => {
    const task = create().upload(makeFile());
    await until(task, sentAtLeast(30));
    task.cancel();
    await expect(task.done).rejects.toMatchObject({ code: 'CANCELLED' });
    await vi.waitFor(() => expect(server.uploads.size).toBe(0));
    expect(localStorage.length).toBe(0);
    task.resume();
    expect(task.getState().status).toBe('cancelled');
  });
});

describe('resume after refresh', () => {
  const interrupt = async () => {
    const task = create().upload(makeFile());
    await until(task, sentAtLeast(40));
    task.pause();
    await new Promise((done) => setTimeout(done, 10));
    return { task, before: server.puts().length, stored: new Set(server.uploads.get('u1')!.chunks.keys()) };
  };

  it('continues when the same file is chosen again', async () => {
    const { before, stored } = await interrupt();
    expect(stored.size).toBeGreaterThan(0);
    expect((await create().upload(makeFile()).done).uploadId).toBe('u1');
    expect(server.puts().slice(before)).toHaveLength(11 - stored.size);
  });

  it('starts fresh for another file, a stale entry, or resume: false', async () => {
    await interrupt();
    expect((await create().upload(makeFile('b.txt')).done).uploadId).toBe('u2');
    expect((await create({ resume: false }).upload(makeFile()).done).uploadId).toBe('u3');
    localStorage.setItem(localStorage.key(0)!, 'missing');
    expect((await create().upload(makeFile()).done).uploadId).toBe('u4');
    expect(localStorage.length).toBe(0);
  });

  it('starts fresh when the stored upload has another size', async () => {
    await interrupt();
    server.uploads.get('u1')!.size = 5;
    expect((await create().upload(makeFile()).done).uploadId).toBe('u2');
  });

  it('does not share one upload between two running tasks', async () => {
    const uploader = create();
    const results = await Promise.all([uploader.upload(makeFile()).done, uploader.upload(makeFile()).done]);
    expect(new Set(results.map((r) => r.uploadId)).size).toBe(2);
  });

  it('cancelling a replaced task leaves the newer one alone', async () => {
    const { task } = await interrupt();
    const newer = create().upload(makeFile());
    task.cancel();
    expect((await newer.done).uploadId).toBe('u1');
    expect(server.count('DELETE')).toBe(0);
  });

  it('works when localStorage is blocked', async () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    await create().upload(makeFile()).done;
    spy.mockRestore();
  });
});
